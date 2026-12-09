import { expect, test } from '@playwright/test'
import { joinParty, newPerson, startParty } from '../fixtures/room'

// Needs a LiveKit dev server on 127.0.0.1:7880 (see README). Skipped when it is not running.
test.beforeAll(async () => {
  const up = await fetch('http://127.0.0.1:7880/').then(
    (r) => r.ok,
    () => false,
  )
  test.skip(!up, 'LiveKit dev server is not running')
})

test('friends see and hear each other, and status reflects the microphone', async ({ browser }) => {
  const host = await newPerson(browser, 'Alex')
  const guest = await newPerson(browser, 'Sam')
  const url = await startParty(host.page, 'Alex')
  await joinParty(guest.page, url, 'Sam')

  const mic = host.page.getByRole('button', { name: 'Microphone (M)', pressed: false })
  await expect(mic).toBeVisible({ timeout: 15_000 })
  await mic.click()
  await host.page.getByRole('button', { name: 'Camera (C)', pressed: false }).click()

  // The guest sees the host's camera tile with live video.
  const tile = guest.page.getByRole('figure').filter({ hasText: 'Alex' })
  await expect(tile.locator('video')).toBeVisible({ timeout: 15_000 })
  await expect
    .poll(() => tile.locator('video').evaluate((v: HTMLVideoElement) => v.videoWidth), {
      timeout: 15_000,
    })
    .toBeGreaterThan(0)

  // The microphone state shows up in the people list.
  await guest.page.getByRole('tab', { name: /People/ }).click()
  await expect(
    guest.page.getByRole('list', { name: 'People' }).getByLabel('Microphone on'),
  ).toBeVisible()

  // Keyboard shortcut M mutes again.
  await host.page.locator('body').press('m')
  await expect(
    host.page.getByRole('button', { name: 'Microphone (M)', pressed: false }),
  ).toBeVisible()
  await host.ctx.close()
  await guest.ctx.close()
})

test('a host shares a browser tab and the guest watches it live', async ({ browser }) => {
  const host = await newPerson(browser, 'Alex')
  const guest = await newPerson(browser, 'Sam')
  // A moving test pattern in another tab of the host's browser.
  const fixture = await host.ctx.newPage()
  await fixture.setContent(`<title>Watchroom Tab Fixture</title><canvas id=c width=640 height=360></canvas>
    <script>const g=c.getContext('2d');let f=0;setInterval(()=>{g.fillStyle='hsl('+(f++*7%360)+' 80% 50%)';g.fillRect(0,0,640,360)},33)</script>`)
  const url = await startParty(host.page, 'Alex')
  await joinParty(guest.page, url, 'Sam')
  const share = host.page.getByRole('button', { name: /Share a browser tab/ }).first()
  await expect(share).toBeEnabled({ timeout: 15_000 })
  await host.page.bringToFront()
  await share.click()
  await expect(host.page.getByRole('heading', { name: 'You are sharing a tab' })).toBeVisible({
    timeout: 15_000,
  })
  const tv = guest.page.getByTestId('tab-video')
  await expect
    .poll(() => tv.evaluate((v: HTMLVideoElement) => v.videoWidth), { timeout: 15_000 })
    .toBeGreaterThan(0)
  await host.ctx.close()
  await guest.ctx.close()
})

test('after someone is removed, everyone else stays in the call with their camera on', async ({
  browser,
}) => {
  const host = await newPerson(browser, 'Alex')
  const guest = await newPerson(browser, 'Sam')
  const other = await newPerson(browser, 'Kim')
  const url = await startParty(host.page, 'Alex')
  await joinParty(guest.page, url, 'Sam')
  await joinParty(other.page, url, 'Kim')

  const cam = host.page.getByRole('button', { name: 'Camera (C)', pressed: false })
  await expect(cam).toBeVisible({ timeout: 15_000 })
  await cam.click()
  const hostTile = other.page.getByRole('figure').filter({ hasText: 'Alex' })
  await expect(hostTile.locator('video')).toBeVisible({ timeout: 15_000 })

  await host.page.getByRole('tab', { name: /People/ }).click()
  await host.page.getByRole('button', { name: 'Remove: Sam' }).click()
  await host.page.getByRole('button', { name: 'Remove Sam' }).click()

  // The call moves to a new room; the host's camera comes back on and Kim still sees it.
  await expect(host.page.getByRole('button', { name: 'Camera (C)', pressed: true })).toBeVisible()
  await expect
    .poll(() => hostTile.locator('video').evaluate((v: HTMLVideoElement) => v.videoWidth), {
      timeout: 15_000,
    })
    .toBeGreaterThan(0)
  await host.ctx.close()
  await guest.ctx.close()
  await other.ctx.close()
})
