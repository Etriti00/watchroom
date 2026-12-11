import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { expect, test } from '@playwright/test'
import { LOG_SALT } from '../fixtures/logs'
import { ManagedWorker } from '../fixtures/worker'
import { ORIGIN } from '../fixtures/wsclient'
import { Fleet, type FleetStats } from './fleet'
import { cpuSeconds, findWorkerd, rssMb } from './proc'

// Manual load scenarios (hardening 17i), run with `pnpm test:load` or the Load workflow. A
// regression gate, not a capacity claim: one machine runs both the server and every member.

/**
 * The spec's fleet is 100 rooms of 8, which the Load workflow runs on Linux. Locally the default
 * is 30: wrangler dev on one Windows machine refuses connections from about 350 simultaneous
 * joins on (measured during 17i), and the members' retries then measure the machine, not us.
 */
const ROOMS = Number(process.env.LOAD_ROOMS ?? (process.env.CI ? 100 : 30))
const MEMBERS = Number(process.env.LOAD_MEMBERS ?? 8)
const SECONDS = Number(process.env.LOAD_SECONDS ?? 60)

/**
 * p99 fan out budget in ms: the spec's first calibration value. Replace with the measured value
 * plus margin after the first three manual runs.
 */
const P99_BUDGET_MS = 500

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const REPORT = 'load-report.json'
/** Set by scripts/run-load.mjs, or by the Load workflow's first step so setup time counts too. */
const startedAt = Number(process.env.LOAD_STARTED_AT ?? Date.now())

// Every member connects from one address, so the per address limits are raised; the per
// connection limits, which the members stay under, are unchanged.
const VARS = {
  ENVIRONMENT: 'local',
  LOG_SALT,
  APP_ORIGINS: ORIGIN,
  RATE_LIMIT_SCALE: '1000',
}

interface ScenarioReport extends FleetStats {
  seconds: number
  errorLogLines: number
  doWakes: number
  alarmRuns: number
  workerdCpuSeconds: number | null
  workerdMaxRssMb: number | null
  [extra: string]: unknown
}

function record(name: string, scenario: ScenarioReport): void {
  const report = existsSync(REPORT)
    ? (JSON.parse(readFileSync(REPORT, 'utf8')) as Record<string, unknown>)
    : {}
  const scenarios = { ...(report.scenarios as object), [name]: scenario }
  writeFileSync(
    REPORT,
    JSON.stringify(
      {
        config: { rooms: ROOMS, members: MEMBERS, seconds: SECONDS, platform: process.platform },
        minutesUsed: Math.round(((Date.now() - startedAt) / 60_000) * 10) / 10,
        scenarios,
      },
      null,
      2,
    ),
  )
  test.info().annotations.push({ type: name, description: JSON.stringify(scenario) })
}

/** Runs a scenario on its own worker, sampling the runtime, and records the report. */
async function scenario(
  name: string,
  body: (w: ManagedWorker) => Promise<{ fleet: Fleet; extra?: Record<string, unknown> }>,
): Promise<ScenarioReport> {
  const w = await ManagedWorker.start(VARS)
  let fleet: Fleet | undefined
  try {
    const workerd = findWorkerd(w.pid)
    const cpuBefore = workerd ? cpuSeconds(workerd) : null
    let maxRss: number | null = null
    const sampler = setInterval(() => {
      const rss = workerd ? rssMb(workerd) : null
      if (rss !== null) maxRss = Math.max(maxRss ?? 0, rss)
    }, 1000)
    const started = Date.now()
    try {
      const result = await body(w)
      fleet = result.fleet
      const cpuAfter = workerd ? cpuSeconds(workerd) : null
      const lines = w.lines()
      const report: ScenarioReport = {
        ...fleet.stats(),
        seconds: Math.round((Date.now() - started) / 1000),
        errorLogLines: lines.filter((l) => l.level === 'error').length,
        doWakes: lines.filter((l) => l.event === 'do.wake').length,
        alarmRuns: lines.filter((l) => l.event === 'alarm.run').length,
        workerdCpuSeconds:
          cpuBefore !== null && cpuAfter !== null
            ? Math.round((cpuAfter - cpuBefore) * 10) / 10
            : null,
        workerdMaxRssMb: maxRss,
        ...result.extra,
      }
      record(name, report)
      return report
    } finally {
      clearInterval(sampler)
    }
  } finally {
    fleet?.close()
    await w.dispose()
  }
}

function expectHealthy(r: ScenarioReport): void {
  expect(r.connectFailures, 'members that could not join').toBe(0)
  expect(r.unacked, 'controls never acknowledged').toBe(0)
  expect(r.errors, 'error replies').toEqual({})
  expect(r.closeCodes, 'unexpected closes').toEqual({})
  expect(r.lost, 'state messages lost').toBe(0)
  expect(r.regressions, 'revisions out of order').toBe(0)
  expect(r.errorLogLines, 'error log lines').toBe(0)
  expect(r.latency.p99, 'p99 fan out latency (ms)').toBeLessThan(P99_BUDGET_MS)
}

test('steady: every room plays for the whole window', async () => {
  const r = await scenario('steady', async (w) => {
    const fleet = await Fleet.start({ base: w.url, rooms: ROOMS, members: MEMBERS })
    await fleet.drive(SECONDS * 1000)
    return { fleet }
  })
  // Guests join one by one in this scenario, so a refused connection is a finding, not load.
  expect(r.connectRetries, 'refused connections while joining one by one').toBe(0)
  expectHealthy(r)
})

test('join storm: every member of every room joins at once', async () => {
  const r = await scenario('joinStorm', async (w) => {
    // Every guest joins at once while every room is already playing and changing state.
    const fleet = await Fleet.rooms({ base: w.url, rooms: ROOMS, members: MEMBERS })
    fleet.startTraffic()
    const joining = Date.now()
    await fleet.joinGuests(true)
    const joinMs = Date.now() - joining
    await sleep(Math.min(SECONDS, 20) * 1000)
    await fleet.finish()
    return { fleet, extra: { joinMs } }
  })
  expect(r.members).toBe(ROOMS * MEMBERS)
  expectHealthy(r)
})

test('reconnect storm: every guest drops and resumes as the same member', async () => {
  const r = await scenario('reconnectStorm', async (w) => {
    const fleet = await Fleet.start({ base: w.url, rooms: ROOMS, members: MEMBERS })
    // Traffic keeps running while every guest drops and resumes, so states are sent while
    // members are away (covered by their welcome) and while they come back.
    const half = (Math.min(SECONDS, 40) * 1000) / 2
    fleet.startTraffic()
    await sleep(half)
    const storm = await fleet.reconnectStorm()
    await sleep(half)
    await fleet.finish()
    return { fleet, extra: { storm } }
  })
  expect(r.storm).toEqual({ resumed: ROOMS * (MEMBERS - 1), changed: 0, failed: 0 })
  expectHealthy(r)
})
