import { expect, test, type BrowserContext, type Page } from '@playwright/test'
import { randomBytes } from 'node:crypto'
import { workerLogLines } from '../fixtures/logs'
import { joinParty, startParty } from '../fixtures/room'
import { YT_ID, launchWithExtension, useTab, video } from '../fixtures/extension'
import { marked, stopWorker } from '../fixtures/service-worker'

// J5 (hardening R3): Chrome may stop an idle MV3 service worker at any time. The guest's worker is
// stopped three times during playback; the video never stops, the room sees the guest's player
// again each time, and a later host pause still reaches the guest.
// Nothing in the test wakes the worker; the content script's reconnect through a new port has to.

const RECONNECT_BUDGET_MS = 15_000
/** Resumed extension hellos in one room, from the test Worker's log. */
function extensionHellos(roomHash: string): number {
  return workerLogLines().filter(
    (l) =>
      l.event === 'hello.ok' && l.roomHash === roomHash && l.kind === 'ext' && l.resumed === true,
  ).length
}

const position = (page: Page) => page.evaluate(() => document.querySelector('video')!.currentTime)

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
      const worker = await stopWorker(guestCtx, guestTab)
      // From the stop until a fresh worker answers and the room saw the player's new hello, the
      // video must keep advancing. The new hello proves the room noticed (no pass on a stale view).
      const deadline = Date.now() + RECONNECT_BUDGET_MS
      let last = await position(guestTab)
      let samples = 0
      for (;;) {
        await guestTab.waitForTimeout(200)
        const now = await position(guestTab)
        expect(now, `round ${round}: video advances while the worker restarts`).toBeGreaterThan(
          last,
        )
        last = now
        samples++
        const back = (await marked(worker)) === false && extensionHellos(roomHash) > hellosBefore
        if (back && samples >= 5) break
        expect(Date.now(), `round ${round}: worker and room connection back`).toBeLessThan(deadline)
      }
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
