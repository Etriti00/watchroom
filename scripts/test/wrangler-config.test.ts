import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

interface WorkerConfig {
  observability?: { logs?: { invocation_logs?: boolean } }
  env?: Record<string, WorkerConfig>
}

/** wrangler.jsonc as data: whole line comments and trailing commas removed (the file uses no others). */
function readConfig(): WorkerConfig {
  const raw = readFileSync(new URL('../../workers/room/wrangler.jsonc', import.meta.url), 'utf8')
  const json = raw
    .split('\n')
    .filter((l) => !l.trim().startsWith('//'))
    .join('\n')
    .replace(/,(\s*[}\]])/g, '$1')
  return JSON.parse(json) as WorkerConfig
}

describe('platform request logs stay off (F12 regression)', () => {
  it('wrangler config disables invocation logs, which would record room ids, in every environment', () => {
    const cfg = readConfig()
    // A named environment does not inherit observability, so each one must set it itself.
    const envs: Array<[string, WorkerConfig]> = [
      ['top level', cfg],
      ...Object.entries(cfg.env ?? {}),
    ]
    for (const [name, env] of envs)
      expect(env.observability?.logs?.invocation_logs, `${name}: invocation_logs`).toBe(false)
    expect(Object.keys(cfg.env ?? {})).toContain('staging')
  })
})
