import { mkdirSync, createWriteStream } from 'node:fs'
import { join } from 'node:path'
import type { BrowserContext, CDPSession, Page } from '@playwright/test'

/** Measurement window: 120 s on every PR, PERF_SOAK_MS=600000 for the 10 minute release run. */
export const SOAK_MS = Number(process.env.PERF_SOAK_MS ?? 120_000)

/** Records every long task (over 50 ms) in each page of the context, from its first script on. */
export async function observeLongTasks(ctx: BrowserContext): Promise<void> {
  await ctx.addInitScript(() => {
    const w = window as unknown as { __longTasks: number[] }
    w.__longTasks = []
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) w.__longTasks.push(e.duration)
    }).observe({ type: 'longtask', buffered: true })
  })
}

export interface PerfResult {
  /** Durations (ms) of long tasks during the window. */
  longTasks: number[]
  /** Main thread task time as a share of the window (0.01 is 1 percent). */
  taskShare: number
  windowMs: number
  /** Writes the Chromium trace of the window to test-results/traces; call when a budget fails. */
  saveTrace(): Promise<string>
}

async function taskSeconds(cdp: CDPSession): Promise<number> {
  const { metrics } = await cdp.send('Performance.getMetrics')
  return metrics.find((m) => m.name === 'TaskDuration')?.value ?? 0
}

/**
 * Measures one page's main thread over a window while it plays: long tasks from the page's own
 * observer, task time from CDP Performance metrics, and a trace kept only if it is needed.
 */
export async function measureMainThread(
  page: Page,
  name: string,
  windowMs = SOAK_MS,
): Promise<PerfResult> {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Performance.enable')
  const seen = await page.evaluate(
    () => (window as unknown as { __longTasks: number[] }).__longTasks.length,
  )
  const before = await taskSeconds(cdp)
  await cdp.send('Tracing.start', {
    categories: 'devtools.timeline,disabled-by-default-devtools.timeline,v8.execute',
    transferMode: 'ReturnAsStream',
  })
  // The measurement window itself, not a wait for an outcome.
  await page.waitForTimeout(windowMs)
  const after = await taskSeconds(cdp)
  const longTasks = await page.evaluate(
    (from) => (window as unknown as { __longTasks: number[] }).__longTasks.slice(from),
    seen,
  )
  const complete = new Promise<string>((resolve) =>
    cdp.once('Tracing.tracingComplete', (e) => resolve(e.stream!)),
  )
  await cdp.send('Tracing.end')
  const stream = await complete
  let consumed = false
  const result: PerfResult = {
    longTasks,
    taskShare: (after - before) / (windowMs / 1000),
    windowMs,
    async saveTrace() {
      const dir = join('test-results', 'traces')
      mkdirSync(dir, { recursive: true })
      const path = join(dir, `${name}.json`)
      const out = createWriteStream(path)
      for (;;) {
        const chunk = await cdp.send('IO.read', { handle: stream })
        out.write(chunk.base64Encoded ? Buffer.from(chunk.data, 'base64') : chunk.data)
        if (chunk.eof) break
      }
      await new Promise<void>((resolve) => out.end(resolve))
      await cdp.send('IO.close', { handle: stream })
      consumed = true
      return path
    },
  }
  // Release the trace in the browser once the test is done with it.
  page.once('close', () => {
    if (!consumed) void cdp.send('IO.close', { handle: stream }).catch(() => {})
  })
  return result
}

/** Rounded summary for annotations. */
export function summary(r: PerfResult): string {
  const max = r.longTasks.length ? Math.max(...r.longTasks).toFixed(0) : '0'
  return `${r.longTasks.length} long tasks (max ${max} ms), task time ${(r.taskShare * 100).toFixed(2)} % over ${r.windowMs / 1000} s`
}
