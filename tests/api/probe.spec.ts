import { spawn } from 'node:child_process'
import { expect, test } from '@playwright/test'
import { ChaosProxy } from '../fixtures/chaos'
import { LOG_SALT } from '../fixtures/logs'
import { ManagedWorker } from '../fixtures/worker'
import { API, ORIGIN } from '../fixtures/wsclient'

// J10 (hardening 17l): the synthetic probe script passes against the real server, names the
// failed step, and never prints the code, room ids or tokens.

const STEPS = ['create', 'hello_a', 'hello_b', 'clock', 'load', 'play']

interface ProbeRun {
  code: number | null
  lines: string[]
}

function runProbe(env: Record<string, string>): Promise<ProbeRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['scripts/probe.mjs'], {
      env: { PATH: process.env.PATH ?? '', PROBE_RETRY_DELAY_MS: '100', ...env },
    })
    let out = ''
    child.stdout.on('data', (d: Buffer) => (out += d.toString()))
    child.stderr.on('data', (d: Buffer) => (out += d.toString()))
    child.on('error', reject)
    child.on('exit', (code) => resolve({ code, lines: out.split('\n').filter(Boolean) }))
  })
}

test('the probe passes every step against the real server and reports a positive lead', async () => {
  const run = await runProbe({ PROBE_URL: API, PROBE_ORIGIN: ORIGIN })
  expect(run.code, run.lines.join('\n')).toBe(0)
  // One line per step, in order, then the final ok.
  expect(run.lines.map((l) => l.split(' ').slice(0, 2).join(' '))).toEqual([
    ...STEPS.map((s) => `ok ${s}`),
    'ok probe',
  ])
  const lead = Number(/lead=(-?\d+)ms/.exec(run.lines.join('\n'))?.[1])
  expect(lead).toBeGreaterThan(0)
  // Only step names, durations and the two measurements: no ids or tokens.
  for (const line of run.lines)
    expect(line).toMatch(/^ok [a-z_]+ \d+ms( (rtt|lead)=-?\d+ms)?$|^ok probe$/)
})

test('with a creation code, the right code passes and a wrong one fails naming create', async () => {
  test.setTimeout(120_000)
  const CODE = 'probe-creation-code-for-tests-0001'
  const worker = await ManagedWorker.start({
    ENVIRONMENT: 'local',
    LOG_SALT,
    APP_ORIGINS: ORIGIN,
    CREATE_CODE: CODE,
  })
  try {
    const good = await runProbe({ PROBE_URL: worker.url, PROBE_ORIGIN: ORIGIN, PROBE_CODE: CODE })
    expect(good.code, good.lines.join('\n')).toBe(0)
    const bad = await runProbe({
      PROBE_URL: worker.url,
      PROBE_ORIGIN: ORIGIN,
      PROBE_CODE: 'not-the-code',
      PROBE_RETRIES: '0',
    })
    expect(bad.code).not.toBe(0)
    expect(bad.lines).toEqual(['FAILED create'])
    for (const run of [good, bad]) {
      expect(run.lines.join('\n')).not.toContain(CODE)
      expect(run.lines.join('\n')).not.toContain('not-the-code')
    }
  } finally {
    await worker.dispose()
  }
})

test('when connections are refused after the first, the probe fails naming the first refused step', async () => {
  const proxy = await ChaosProxy.start({ refuseAfter: 1 })
  try {
    const run = await runProbe({ PROBE_URL: proxy.url, PROBE_ORIGIN: ORIGIN, PROBE_RETRIES: '0' })
    expect(run.code).not.toBe(0)
    // Node reuses the create request's keep alive connection for client A's upgrade, so the
    // first new connection, and the first refused one, is client B's.
    expect(run.lines[0]).toMatch(/^ok create \d+ms$/)
    expect(run.lines[1]).toMatch(/^ok hello_a \d+ms$/)
    expect(run.lines.slice(2)).toEqual(['FAILED hello_b'])
  } finally {
    await proxy.close()
  }
})

test('one retry recovers from a failure on the first attempt', async () => {
  // The proxy refuses everything during the first attempt and is opened before the retry.
  const proxy = await ChaosProxy.start()
  proxy.refuse(true)
  try {
    const child = runProbe({
      PROBE_URL: proxy.url,
      PROBE_ORIGIN: ORIGIN,
      PROBE_RETRIES: '1',
      PROBE_RETRY_DELAY_MS: '1500',
    })
    await new Promise((r) => setTimeout(r, 700))
    proxy.refuse(false)
    const run = await child
    expect(run.code, run.lines.join('\n')).toBe(0)
    expect(run.lines).toContain('retry after create failed')
    expect(run.lines.at(-1)).toBe('ok probe')
  } finally {
    await proxy.close()
  }
})
