import { expect, type BrowserContext, type Page, type Worker } from '@playwright/test'

// Mechanism (assumption A3): `Target.closeTarget` on the worker's CDP target stops it. Chrome
// restarts the worker under the same target, and Playwright keeps the same `Worker` handle for it
// (no new `serviceworker` event), so a restart is proven by a fresh global scope: `stopWorker`
// marks the old global first, and the test waits until the handle answers without the mark.

const MARK = '__evictionTestMark'

/** Whether the worker's global carries the mark; null while the worker is not answering. */
export async function marked(worker: Worker): Promise<boolean | null> {
  const answer = worker.evaluate((m) => (globalThis as Record<string, unknown>)[m] === true, MARK)
  const silent = new Promise<null>((r) => setTimeout(() => r(null), 1000))
  return Promise.race([answer.catch(() => null), silent])
}

/** Marks and stops the extension worker; resolves once Chrome has closed it. */
export async function stopWorker(ctx: BrowserContext, page: Page): Promise<Worker> {
  const [found] = ctx.serviceWorkers()
  const worker = found ?? (await ctx.waitForEvent('serviceworker'))
  await worker.evaluate((m) => {
    ;(globalThis as Record<string, unknown>)[m] = true
  }, MARK)
  expect(await marked(worker)).toBe(true)
  const cdp = await ctx.newCDPSession(page)
  const { targetInfos } = await cdp.send('Target.getTargets')
  const target = targetInfos.find((t) => t.type === 'service_worker' && t.url === worker.url())
  expect(target, 'the extension worker has a CDP target').toBeTruthy()
  await cdp.send('Target.closeTarget', { targetId: target!.targetId })
  await cdp.detach()
  return worker
}
