import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Test only HMAC key for roomHash, passed to the test Worker by playwright.config.ts. */
export const LOG_SALT = 'e2e-log-salt-0123456789abcdefghijklmnop'

/** Written by scripts/serve-test-worker.mjs while the test Worker runs. */
const LOG_FILE = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'test-logs',
  'worker.log',
)

export interface LogLine {
  ts: string
  level: string
  service: string
  event: string
  [key: string]: unknown
}

/** The test Worker's own JSON log lines (wrangler's request lines are dev server output, skipped). */
export function workerLogLines(): LogLine[] {
  const lines: LogLine[] = []
  for (const raw of readFileSync(LOG_FILE, 'utf8').split('\n')) {
    const start = raw.indexOf('{"ts":')
    if (start < 0) continue
    try {
      lines.push(JSON.parse(raw.slice(start)) as LogLine)
    } catch {
      // A partially written last line; the next read sees it whole.
    }
  }
  return lines
}

export interface MetricLine {
  index: string
  blobs: [string, string, string]
  doubles: [number, number]
}

/** Data points the test Worker echoes (METRICS_ECHO, local only). */
export function metricLines(): MetricLine[] {
  const out: MetricLine[] = []
  for (const raw of readFileSync(LOG_FILE, 'utf8').split('\n')) {
    const start = raw.indexOf('{"metric":')
    if (start < 0) continue
    try {
      out.push((JSON.parse(raw.slice(start)) as { metric: MetricLine }).metric)
    } catch {
      // A partially written last line; the next read sees it whole.
    }
  }
  return out
}
