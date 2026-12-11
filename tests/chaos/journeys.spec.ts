import { expect, test, type Browser, type BrowserContext } from '@playwright/test'
import { ChaosProxy } from '../fixtures/chaos'
import {
  joinParty,
  lineFitSync,
  loadLink,
  newPerson,
  sampleVideo,
  startParty,
  waitUntilSettled,
} from '../fixtures/room'

// UI journeys J1 and J2 (hardening 10.1): the guest's browser reaches the server only through a
// ChaosProxy, so its connections can be cut or refused while the host's stay up.

const RECOVERY_BUDGET_MS = 15_000

let proxy: ChaosProxy
const contexts: BrowserContext[] = []
test.beforeEach(async () => {
  proxy = await ChaosProxy.start()
})
test.afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.close()
  await proxy.close()
})

async function party(browser: Browser) {
  const host = await newPerson(browser, 'Alex')
  const guest = await newPerson(browser, 'Sam')
  contexts.push(host.ctx, guest.ctx)
  const url = await startParty(host.page, 'Alex')
  await joinParty(guest.page, proxy.via(url), 'Sam')
  await host.page.getByRole('tab', { name: /People/ }).click()
  const sam = host.page.getByRole('list', { name: 'People' }).getByRole('listitem').filter({
    hasText: 'Sam',
  })
  await expect(sam).toHaveCount(1)
  return { host, guest, sam }
}

test('J1: a guest whose connections are severed during playback recovers in sync', async ({
  browser,
}) => {
  const { host, guest } = await party(browser)
  await loadLink(host.page)
  await guest.page.getByRole('button', { name: 'Allow' }).click()
  const hv = host.page.getByTestId('room-video')
  const gv = guest.page.getByTestId('room-video')
  await expect(gv).toHaveJSProperty('readyState', 4, { timeout: 15_000 })
  await host.page.getByRole('button', { name: 'Play (Space)' }).click()
  await expect(gv).toHaveJSProperty('paused', false)
  await expect.poll(() => gv.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(1)

  // Hold the outage open (refuse reconnects) so it is observable, then cut every connection.
  proxy.refuse(true)
  proxy.severAll('rst')
  const connection = guest.page.getByTestId('connection')
  await expect(connection).toContainText('Reconnecting')
  // The video keeps playing while the guest is offline.
  const during = await gv.evaluate((v: HTMLVideoElement) => v.currentTime)
  await expect
    .poll(() => gv.evaluate((v: HTMLVideoElement) => v.currentTime))
    .toBeGreaterThan(during + 1)
  await expect(connection).toContainText('Reconnecting')
  proxy.refuse(false)
  await expect(connection).toContainText('Live', { timeout: RECOVERY_BUDGET_MS })

  // Back in sync within the same budget as the sync gate.
  await waitUntilSettled([host.page, guest.page])
  const [a, b] = await Promise.all([
    sampleVideo(host.page, 25, 120),
    sampleVideo(guest.page, 25, 120),
  ])
  const sync = lineFitSync(a, b)
  test
    .info()
    .annotations.push({ type: 'sync p95 ms after recovery', description: sync.p95.toFixed(1) })
  expect(sync.p95).toBeLessThan(50)

  // The room still works both ways: the guest's pause reaches the host.
  await guest.page.keyboard.press('Space')
  await expect(hv).toHaveJSProperty('paused', true)
})

test('J2: while new connections are refused the guest backs off, then recovers', async ({
  browser,
}) => {
  const { guest, sam } = await party(browser)
  proxy.refuse(true)
  proxy.severAll('rst')
  await expect(guest.page.getByTestId('connection')).toContainText('Reconnecting')
  // The room saw the guest go.
  await expect(sam).toHaveCount(0, { timeout: RECOVERY_BUDGET_MS })
  await expect.poll(() => proxy.stats.refused, { timeout: 30_000 }).toBeGreaterThanOrEqual(6)

  // Backoff, not a fixed interval. The client waits a random time up to 250 ms doubled per
  // attempt, so refusals 1 to 6 are five waits capped at 0.5, 1, 2, 4 and 8 s. Those add up to
  // under 600 ms about twice in 100,000 runs; a retry every 120 ms or faster always does.
  const [first, , , , , sixth] = proxy.refusedAt
  expect(sixth! - first!).toBeGreaterThan(600)

  proxy.refuse(false)
  await expect(guest.page.getByTestId('connection')).toContainText('Live', {
    timeout: RECOVERY_BUDGET_MS,
  })
  // Back as one member, not a duplicate.
  await expect(sam).toHaveCount(1)
})
