import { expect, test, type BrowserContext, type Page, type Worker } from '@playwright/test'
import { randomBytes } from 'node:crypto'
import { workerLogLines } from '../fixtures/logs'
import { joinParty, startParty } from '../fixtures/room'
import { YT_ID, launchWithExtension, useTab, video } from '../fixtures/extension'

// J5 (hardening R3): Chrome may stop an idle MV3 service worker at any time. The guest's worker is
// stopped three times during playback; the video never stops, the room sees the guest's player
// again each time, and a later host pause still reaches the guest.
//
// Mechanism (assumption A3): `Target.closeTarget` on the worker's CDP target stops it. Chrome
// restarts the worker under the same target, and Playwright keeps the same `Worker` handle for it
// (no new `serviceworker` event), so a restart is proven by a fresh global scope: the test marks
// the old global first and waits until the handle answers without the mark. Nothing in the test
// wakes the worker; the content script's reconnect through a new port has to.

const RECONNECT_BUDGET_MS = 15_000
const MARK = '__evictionTestMark'

/** Whether the worker's global carries the mark; null while the worker is not answering. */
async function marked(worker: Worker): Promise<boolean | null> {
  const answer = worker.evaluate((m) => (globalThis as Record<string, unknown>)[m] === true, MARK)
  const silent = new Promise<null>((r) => setTimeout(() => r(null), 1000))
  return Promise.race([answer.catch(() => null), silent])
}

/** Stops the extension worker and resolves once a fresh instance of it is running. */
async function evict(ctx: BrowserContext, page: Page): Promise<void> {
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
  await expect
    .poll(() => marked(worker), {
      message: 'a fresh worker (without the mark) answers again',
      timeout: RECONNECT_BUDGET_MS,
    })
    .toBe(false)
}

/** Resumed extension hellos in one room, from the test Worker's log. */
function extensionHellos(roomHash: string): number {
  return workerLogLines().filter(
    (l) =>
      l.event === 'hello.ok' && l.roomHash === roomHash && l.kind === 'ext' && l.resumed === true,
  ).length
}

/** Positions sampled over about two seconds; each must be later than the one before. */
async function positions(page: Page): Promise<number[]> {
  return page.evaluate(async () => {
    const v = document.querySelector('video')!
    const out: number[] = []
    for (let i = 0; i < 10; i++) {
      out.push(v.currentTime)
      await new Promise((r) => setTimeout(r, 200))
    }
    return out
  })
}

test('playback survives the extension service worker being stopped three times', async () => {
  test.setTimeout(120_000)
  const contexts: BrowserContext[] = []
  try {
    const hostCtx = await launchWithExtension()
    const guestCtx = await launchWithExtension()
    contexts.push(hostCtx, guestCtx)
    const hostApp = await hostCtx.newPage()
    // Tag the creation request so the room's lines can be found in the Worker log.
    const createId = `evict_${randomBytes(6).toString('hex')}`
    await hostApp.route('**/v1/rooms', (route) =>
      route.continue({ headers: { ...route.request().headers(), 'x-request-id': createId } }),
    )
    const url = await startParty(hostApp, 'Alex')
    await expect
      .poll(() => workerLogLines().find((l) => l.requestId === createId)?.roomHash)
      .toMatch(/^[0-9a-f]{16}$/)
    const roomHash = workerLogLines().find((l) => l.requestId === createId)!.roomHash as string
    const hostTab = await useTab(hostCtx, `https://www.youtube.com/watch?v=${YT_ID}`)
    await expect(hostApp.getByRole('heading', { name: 'Playing on YouTube' })).toBeVisible({
      timeout: 15_000,
    })

    const guestApp = await guestCtx.newPage()
    await joinParty(guestApp, url, 'Sam')
    const guestTab = await useTab(guestCtx, `https://www.youtube.com/watch?v=${YT_ID}`)
    await expect(video(guestTab)).toHaveJSProperty('readyState', 4, { timeout: 15_000 })
    await video(hostTab).evaluate((v: HTMLVideoElement) => v.play())
    await expect(video(guestTab)).toHaveJSProperty('paused', false, { timeout: 5000 })

    await hostApp.getByRole('tab', { name: /People/ }).click()
    const people = hostApp.getByRole('list', { name: 'People' })
    const samStatus = people.getByRole('listitem').filter({ hasText: 'Sam' })
    await expect(samStatus).toContainText('In sync', { timeout: RECONNECT_BUDGET_MS })

    for (let round = 1; round <= 3; round++) {
      const hellosBefore = extensionHellos(roomHash)
      const replaced = evict(guestCtx, guestTab)
      const pos = await positions(guestTab)
      for (let i = 1; i < pos.length; i++)
        expect(pos[i]!, `round ${round}: video advances while the worker restarts`).toBeGreaterThan(
          pos[i - 1]!,
        )
      await replaced
      // The room really saw the player come back (not a pass on a status that never changed).
      await expect
        .poll(() => extensionHellos(roomHash), { timeout: RECONNECT_BUDGET_MS })
        .toBeGreaterThan(hellosBefore)
      await expect(samStatus, `round ${round}: guest back in sync`).toContainText('In sync', {
        timeout: RECONNECT_BUDGET_MS,
      })
    }

    // The tab is still bound to the party: a host pause reaches the guest.
    await video(hostTab).evaluate((v: HTMLVideoElement) => v.pause())
    await expect(video(guestTab)).toHaveJSProperty('paused', true, { timeout: 5000 })
  } finally {
    for (const ctx of contexts) await ctx.close()
  }
})
