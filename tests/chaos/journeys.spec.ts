import { expect, test } from '@playwright/test'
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
test.beforeEach(async () => {
  proxy = await ChaosProxy.start()
})
test.afterEach(async () => {
  await proxy.close()
})

async function party(browser: import('@playwright/test').Browser) {
  const host = await newPerson(browser, 'Alex')
  const guest = await newPerson(browser, 'Sam')
  const url = await startParty(host.page, 'Alex')
  await joinParty(guest.page, proxy.via(url), 'Sam')
  return { host, guest }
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

  proxy.severAll('rst')
  const connection = guest.page.getByTestId('connection')
  await expect(connection).toContainText('Reconnecting')
  // The video does not stop while the connection is down.
  await expect(gv).toHaveJSProperty('paused', false)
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
  await host.ctx.close()
  await guest.ctx.close()
})

test('J2: while new connections are refused the guest backs off, then recovers', async ({
  browser,
}) => {
  const { host, guest } = await party(browser)
  proxy.refuse(true)
  proxy.severAll('rst')
  const connection = guest.page.getByTestId('connection')
  await expect(connection).toContainText('Reconnecting')
  await expect
    .poll(() => proxy.stats.refused, { timeout: RECOVERY_BUDGET_MS })
    .toBeGreaterThanOrEqual(4)

  // Backoff, not a tight loop: a loop retries hundreds of times in 300 ms. With the client's
  // jittered exponential backoff, six attempts that fast happen about twice in 100,000 runs.
  const first = proxy.refusedAt[0]!
  expect(proxy.refusedAt.filter((t) => t - first <= 300).length).toBeLessThanOrEqual(5)

  proxy.refuse(false)
  await expect(connection).toContainText('Live', { timeout: RECOVERY_BUDGET_MS })
  await host.page.getByRole('tab', { name: /People/ }).click()
  await expect(host.page.getByRole('list', { name: 'People' })).toContainText('Sam')
  await host.ctx.close()
  await guest.ctx.close()
})
