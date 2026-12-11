import { expect, test } from '@playwright/test'
import { launchWithExtension, useTab, video, YT_ID } from '../fixtures/extension'
import {
  measureMainThread,
  observeLongTasks,
  SOAK_MS,
  summary,
  type PerfResult,
} from '../fixtures/perf'
import { joinParty, loadLink, newPerson, startParty } from '../fixtures/room'

// Main thread budgets (hardening 17h). Runs in the serialized perf project: a shared CPU would
// distort the numbers. Each test measures for SOAK_MS.

/**
 * Long tasks the web player guest may have in a window. First measured run (Windows, 120 s): 0
 * long tasks and 2.74 % task time; the same budget as the extension until CI gives a baseline.
 */
const LONG_TASK_BUDGET_WEB = 5

async function gate(name: string, r: PerfResult, check: () => void) {
  test.info().annotations.push({ type: name, description: summary(r) })
  // Also in the job log, so the numbers survive when no report is uploaded.
  process.stdout.write(`[perf] ${name}: ${summary(r)}\n`)
  try {
    check()
  } catch (err) {
    // A trace is a diagnostic: if recording it fails, the budget failure is still what is reported.
    const trace = await r.saveTrace().catch((e: unknown) => `unavailable: ${String(e)}`)
    test.info().annotations.push({ type: `${name} trace`, description: trace })
    throw err
  }
}

test('the extension on a video page stays off the main thread', { tag: '@perf' }, async () => {
  test.setTimeout(SOAK_MS + 120_000)
  const ctx = await launchWithExtension()
  try {
    await observeLongTasks(ctx)
    const app = await ctx.newPage()
    await startParty(app, 'Alex')
    const tab = await useTab(ctx, `https://www.youtube.com/watch?v=${YT_ID}`)
    await expect(app.getByRole('heading', { name: 'Playing on YouTube' })).toBeVisible({
      timeout: 15_000,
    })
    await video(tab).evaluate((v: HTMLVideoElement) => {
      v.loop = true
      return v.play()
    })
    await expect(video(tab)).toHaveJSProperty('paused', false)

    const r = await measureMainThread(tab, 'extension-video-page')
    // Budgets from the spec. First measured run (Windows, 120 s): 0 long tasks, 0.84 % task time,
    // which includes Chromium playing the video itself.
    await gate('extension page', r, () => {
      expect(r.longTasks.length, 'long tasks over 50 ms').toBeLessThan(5)
      expect(r.taskShare, 'main thread task time share').toBeLessThan(0.01)
    })
  } finally {
    await ctx.close()
  }
})

test('the web player in a party of two stays responsive', { tag: '@perf' }, async ({ browser }) => {
  test.setTimeout(SOAK_MS + 120_000)
  const host = await newPerson(browser, 'Alex')
  const guest = await newPerson(browser, 'Sam')
  try {
    await observeLongTasks(guest.ctx)
    const url = await startParty(host.page, 'Alex')
    await joinParty(guest.page, url, 'Sam')
    await loadLink(host.page)
    await guest.page.getByRole('button', { name: 'Allow' }).click()
    const gv = guest.page.getByTestId('room-video')
    await expect(gv).toHaveJSProperty('readyState', 4, { timeout: 15_000 })
    await host.page.getByRole('button', { name: 'Play (Space)' }).click()
    await expect(gv).toHaveJSProperty('paused', false)

    const r = await measureMainThread(guest.page, 'web-player-guest')
    // Gated on long tasks only until a baseline exists (spec); task time is recorded.
    await gate('web player', r, () => {
      expect(r.longTasks.length, 'long tasks over 50 ms').toBeLessThan(LONG_TASK_BUDGET_WEB)
    })
  } finally {
    await host.ctx.close()
    await guest.ctx.close()
  }
})
