import { expect, firefox, test } from '@playwright/test'
import {
  currentTimeOffset,
  joinParty,
  lineFitSync,
  loadLink,
  newPerson,
  sampleVideo,
  startParty,
  stubMediaHost,
  waitUntilSettled,
} from '../fixtures/room'

/**
 * Viewers on different engines (issue #3). The host is Chromium (this project's browser) and the
 * guest Firefox, in one room. Safari is checked by hand: docs/manual/site_verification.md.
 */
test.describe('mixed browser party', () => {
  test(
    'a Chromium viewer and a Firefox viewer stay in sync',
    { tag: '@perf' },
    async ({ browser, baseURL }) => {
      const ff = await firefox.launch({
        firefoxUserPrefs: { 'media.autoplay.default': 0, 'media.autoplay.blocking_policy': 0 },
      })
      const host = await newPerson(browser, 'Alex').catch(async (e: unknown) => {
        await ff.close()
        throw e
      })
      try {
        // The test runner applies the project's options here too, and Firefox has no clipboard
        // permissions to grant.
        const gctx = await ff.newContext({ baseURL, permissions: [] })
        await stubMediaHost(gctx)
        const guest = await gctx.newPage()

        const url = await startParty(host.page, 'Alex')
        await joinParty(guest, url, 'Sam')
        await loadLink(host.page)
        await guest.getByRole('button', { name: 'Allow' }).click()
        const hv = host.page.getByTestId('room-video')
        const gv = guest.getByTestId('room-video')
        await expect(hv).toHaveJSProperty('readyState', 4, { timeout: 15_000 })
        await expect(gv).toHaveJSProperty('readyState', 4, { timeout: 15_000 })
        await host.page.getByRole('button', { name: 'Play (Space)' }).click()
        await expect(gv).toHaveJSProperty('paused', false)
        await expect(hv).toHaveJSProperty('paused', false)
        await expect
          .poll(() => hv.evaluate((v: HTMLVideoElement) => v.currentTime))
          .toBeGreaterThan(3)
        const settleMs = await waitUntilSettled([host.page, guest], 1500, 10_000)

        const offset = await currentTimeOffset(host.page, guest)
        // Diagnostics only: Firefox stamps frames with the callback time, not when they are shown,
        // so its frame line is too jittery (6 to 16 ms residuals measured) to assert on.
        const [a, b] = await Promise.all([
          sampleVideo(host.page, 25, 120),
          sampleVideo(guest, 25, 120),
        ])
        const frames = lineFitSync(a, b)
        test
          .info()
          .annotations.push(
            { type: 'offset ms (Firefox minus Chromium)', description: offset.toFixed(1) },
            { type: 'frame p95 ms', description: frames.p95.toFixed(1) },
            { type: 'max frame residual ms', description: frames.maxResidual.toFixed(1) },
            { type: 'settle wait ms', description: settleMs.toFixed(0) },
          )
        // The inter viewer goal (50 ms), by the position each engine reports. A constant engine
        // difference in how long a frame takes to reach the screen is not visible here; the
        // manual camera check covers it.
        expect(Math.abs(offset)).toBeLessThan(50)

        // Control crosses engines both ways: the Firefox guest pauses, the Chromium host follows.
        await guest.keyboard.press('Space')
        await expect(hv).toHaveJSProperty('paused', true)
      } finally {
        // Both, even if one close throws.
        await Promise.allSettled([host.ctx.close(), ff.close()])
      }
    },
  )
})
