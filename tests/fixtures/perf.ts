import { mkdirSync, createWriteStream } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { BrowserContext, CDPSession, Page } from '@playwright/test'

/**
 * Measurement window: 120 s on every PR, PERF_SOAK_MS=600000 for the 10 minute release run. On PRs the
 * extension test splits it between a control and the extension; the release run keeps the full
 * window on the extension.
 */
export const PR_SOAK_MS = 120_000
export const SOAK_MS = Number(process.env.PERF_SOAK_MS ?? PR_SOAK_MS)

/** How long a diagnostic trace runs after a budget fails. */
const TRACE_MS = 10_000

/**
 * Records every long task (over 50 ms) in each page of the context. Installed before the page's
 * own scripts; the measurement window starts well after load, so startup order does not matter.
 */
export async function observeLongTasks(ctx: BrowserContext): Promise<void> {
  await ctx.addInitScript(() => {
    const w = window as unknown as { __longTasks: number[] }
    w.__longTasks = []
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) w.__longTasks.push(e.duration)
    }).observe({ type: 'longtask' })
  })
}

export interface PerfResult {
  /** Durations (ms) of long tasks during the window. */
  longTasks: number[]
  /** Main thread task time as a share of the elapsed window (0.01 is 1 percent). */
  taskShare: number
  windowMs: number
  /**
   * Records a short Chromium trace of the page now and writes it to test-results/traces. Only
   * after a budget fails: tracing adds work to the thread being measured, so it never runs
   * during the measurement itself. The trace covers the seconds after the window, so it can miss
   * an intermittent long task from the window: a quiet trace does not mean the failure was spurious.
   */
  saveTrace(): Promise<string>
}

async function metrics(cdp: CDPSession): Promise<{ task: number; at: number }> {
  const { metrics } = await cdp.send('Performance.getMetrics')
  const value = (name: string) => {
    const metric = metrics.find((m) => m.name === name)
    if (!metric) throw new Error(`Performance.getMetrics has no ${name} metric`)
    return metric.value
  }
  return { task: value('TaskDuration'), at: value('Timestamp') }
}

const pageState = (page: Page) =>
  page.evaluate(() => ({
    origin: performance.timeOrigin,
    count: (window as unknown as { __longTasks: number[] }).__longTasks.length,
  }))

/**
 * Measures one page's main thread over a window while it plays: long tasks from the page's own
 * observer and task time from CDP Performance metrics, with nothing else instrumenting the page.
 */
export async function measureMainThread(
  page: Page,
  name: string,
  windowMs = SOAK_MS,
): Promise<PerfResult> {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Performance.enable')
  const start = await pageState(page)
  const before = await metrics(cdp)
  // The measurement window itself, not a wait for an outcome.
  await page.waitForTimeout(windowMs)
  const after = await metrics(cdp)
  const end = await pageState(page)
  if (end.origin !== start.origin) {
    throw new Error(`${name}: the page reloaded during the window, so long tasks were lost`)
  }
  const longTasks = await page.evaluate(
    (from) => (window as unknown as { __longTasks: number[] }).__longTasks.slice(from),
    start.count,
  )
  return {
    longTasks,
    taskShare: (after.task - before.task) / (after.at - before.at),
    windowMs,
    async saveTrace() {
      const complete = new Promise<string>((resolve) =>
        cdp.once('Tracing.tracingComplete', (e) => resolve(e.stream!)),
      )
      await cdp.send('Tracing.start', {
        categories: 'devtools.timeline,disabled-by-default-devtools.timeline,v8.execute',
        transferMode: 'ReturnAsStream',
      })
      await page.waitForTimeout(TRACE_MS)
      await cdp.send('Tracing.end')
      const handle = await complete
      const dir = join('test-results', 'traces')
      mkdirSync(dir, { recursive: true })
      const path = join(dir, `${name}.json`)
      async function* chunks() {
        for (;;) {
          const chunk = await cdp.send('IO.read', { handle })
          yield chunk.base64Encoded ? Buffer.from(chunk.data, 'base64') : chunk.data
          if (chunk.eof) break
        }
      }
      try {
        await pipeline(Readable.from(chunks()), createWriteStream(path))
      } finally {
        await cdp.send('IO.close', { handle })
      }
      return path
    },
  }
}

/** Rounded summary for annotations. */
export function summary(r: PerfResult): string {
  const max = r.longTasks.length ? Math.max(...r.longTasks).toFixed(0) : '0'
  return `${r.longTasks.length} long tasks (max ${max} ms), task time ${(r.taskShare * 100).toFixed(2)} % over ${r.windowMs / 1000} s`
}
