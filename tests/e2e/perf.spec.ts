import { expect, test, type Page } from '@playwright/test'
import {
  launchVideoBrowser,
  launchWithExtension,
  useTab,
  video,
  YT_ID,
} from '../fixtures/extension'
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

/** Task time share the extension may add over the control page (the spec's 1 percent). */
const EXTENSION_COST = 0.01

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

async function playOnLoop(tab: Page): Promise<void> {
  await video(tab).evaluate((v: HTMLVideoElement) => {
    v.loop = true
    return v.play()
  })
  await expect(video(tab)).toHaveJSProperty('paused', false)
}

/** What the video page costs with no extension at all: Chromium playing and painting the video. */
async function measureControl(windowMs: number): Promise<PerfResult> {
  const ctx = await launchVideoBrowser({ extension: false })
  try {
    await observeLongTasks(ctx)
    const tab = await ctx.newPage()
    await tab.goto(`https://www.youtube.com/watch?v=${YT_ID}`)
    await playOnLoop(tab)
    return await measureMainThread(tab, 'control-video-page', windowMs)
  } finally {
    await ctx.close()
  }
}

test('the extension on a video page stays off the main thread', { tag: '@perf' }, async () => {
  test.setTimeout(SOAK_MS + 180_000)
  // Half the window without the extension, half with it, so CI time stays the same (issue #21).
  const half = SOAK_MS / 2
  const control = await measureControl(half)
  test.info().annotations.push({ type: 'control page', description: summary(control) })
  process.stdout.write(`[perf] control page: ${summary(control)}\n`)

  const ctx = await launchWithExtension()
  try {
    await observeLongTasks(ctx)
    const app = await ctx.newPage()
    await startParty(app, 'Alex')
    const tab = await useTab(ctx, `https://www.youtube.com/watch?v=${YT_ID}`)
    await expect(app.getByRole('heading', { name: 'Playing on YouTube' })).toBeVisible({
      timeout: 15_000,
    })
    await playOnLoop(tab)

    const r = await measureMainThread(tab, 'extension-video-page', half)
    const cost = r.taskShare - control.taskShare
    test.info().annotations.push({
      type: 'extension cost',
      description: `${(cost * 100).toFixed(2)} % task time over the control`,
    })
    // Budgets from the spec, now on what the extension adds: the page's total also counts
    // Chromium playing the video, which a Chromium or runner change can move on its own.
    await gate('extension page', r, () => {
      expect(r.longTasks.length, 'long tasks over 50 ms').toBeLessThan(5)
      expect(cost, 'main thread task time added by the extension').toBeLessThan(EXTENSION_COST)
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
