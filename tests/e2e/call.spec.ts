import { expect, test } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { BRIDGE_SOURCE_APP, BRIDGE_SOURCE_EXT } from '@watchroom/protocol'
import { joinParty, newPerson, startParty } from '../fixtures/room'
import { callIdentities, dropPartySocket, lastCallGrant, recordSockets } from '../fixtures/livekit'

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
  // Keeps the host's connections, to read what is really sent.
  await host.page.addInitScript(() => {
    const w = window as unknown as { pcs: RTCPeerConnection[] }
    w.pcs = []
    window.RTCPeerConnection = class extends RTCPeerConnection {
      constructor(config?: RTCConfiguration) {
        super(config)
        w.pcs.push(this)
      }
    }
  })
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

  const sent = () =>
    host.page.evaluate(async () => {
      const out: { codec: string; maxBitrate: number }[] = []
      for (const pc of (window as unknown as { pcs: RTCPeerConnection[] }).pcs)
        for (const s of pc.getSenders()) {
          if (s.track?.kind !== 'video') continue
          const stats = [...(await s.getStats()).values()] as {
            id: string
            type: string
            codecId?: string
            mimeType?: string
          }[]
          const codecId = stats.find((x) => x.type === 'outbound-rtp' && x.codecId)?.codecId
          out.push({
            codec: stats.find((x) => x.id === codecId)?.mimeType ?? '',
            maxBitrate: Math.max(0, ...s.getParameters().encodings.map((e) => e.maxBitrate ?? 0)),
          })
        }
      return out
    })
  await expect.poll(sent).toContainEqual({ codec: 'video/VP9', maxBitrate: 8_000_000 })

  // The cursor hides while nobody moves it, and comes back on the first movement.
  const cursor = () => tv.evaluate((v) => getComputedStyle(v).cursor)
  await tv.hover()
  await expect.poll(cursor).toBe('auto')
  await expect.poll(cursor, { timeout: 6000 }).toBe('none')
  // Other people's activity is not a movement.
  const chat = host.page.getByPlaceholder('Say something nice')
  await chat.fill('Great scene')
  await chat.press('Enter')
  await expect(guest.page.getByText('Great scene').first()).toBeVisible()
  expect(await cursor()).toBe('none')
  await guest.page.mouse.move(200, 200)
  await expect.poll(cursor).toBe('auto')
  await host.ctx.close()
  await guest.ctx.close()
})

test('the host is told when guests get no sound or a black picture', async ({ browser }) => {
  const host = await newPerson(browser, 'Alex')
  // The test browser always picks this very page, so the picker returns a picture we control.
  await host.page.addInitScript(() => {
    const test = { color: '#000', sound: false, end: () => {} }
    Object.assign(window, { test })
    navigator.mediaDevices.getDisplayMedia = () => {
      const canvas = Object.assign(document.createElement('canvas'), { width: 1280, height: 720 })
      const g = canvas.getContext('2d')!
      setInterval(() => {
        g.fillStyle = test.color
        g.fillRect(0, 0, 1280, 720)
      }, 33)
      const stream = canvas.captureStream(30)
      test.end = () => {
        for (const t of stream.getTracks()) {
          t.stop()
          t.dispatchEvent(new Event('ended'))
        }
      }
      if (test.sound)
        new AudioContext()
          .createMediaStreamDestination()
          .stream.getTracks()
          .forEach((t) => stream.addTrack(t))
      return Promise.resolve(stream)
    }
  })
  const set = (next: { color?: string; sound?: boolean }) =>
    host.page.evaluate((n) => {
      Object.assign((window as unknown as { test: object }).test, n)
    }, next)
  // Answers like the extension's bridge, which the browser in this project does not have.
  await host.page.addInitScript(
    ([app, ext]) =>
      addEventListener('message', (ev) => {
        const msg = ev.data as { source?: string; payload?: { type?: string; roomId?: string } }
        if (msg.source !== app || !location.search.includes('ext')) return
        const { type, roomId } = msg.payload ?? {}
        if (type === 'ext.ping')
          postMessage({ source: ext, payload: { type: 'ext.pong', version: '1' } }, location.origin)
        if (type === 'ext.bindRoom')
          postMessage({ source: ext, payload: { type: 'ext.bound', roomId } }, location.origin)
      }),
    [BRIDGE_SOURCE_APP, BRIDGE_SOURCE_EXT] as const,
  )
  const url = await startParty(host.page, 'Alex')
  const share = host.page.getByRole('button', { name: /Share a browser tab/ }).first()
  const stop = host.page.getByRole('button', { name: 'Stop sharing', exact: true })
  const black = host.page.getByText('The shared picture is black')
  const silent = host.page.getByText('Your friends hear no sound')
  const pick = host.page.getByRole('heading', { name: 'What are we watching?' })
  const useExtension = host.page.getByRole('button', { name: 'Use the extension' })
  await expect(share).toBeEnabled({ timeout: 15_000 })
  await share.click()
  await expect(black).toBeVisible({ timeout: 15_000 })
  // The tab's name says so too, for a host who is looking at the shared tab.
  await expect(host.page).toHaveTitle(/The shared picture is black/)
  await expect(host.page.getByText('Install the Watchroom extension')).toBeVisible()
  await expect(useExtension).toBeHidden()
  const { violations } = await new AxeBuilder({ page: host.page }).include('main').analyze()
  expect(violations).toEqual([])

  // A picture returns, still without sound.
  await set({ color: '#3a7' })
  await expect(silent).toBeVisible({ timeout: 10_000 })
  await expect(black).toBeHidden()

  // Stopping leads back to the choices, and a share with sound has nothing to report.
  await set({ sound: true })
  await stop.click()
  await expect(pick).toBeFocused()
  await expect(host.page).toHaveTitle('Watchroom')
  await share.click()
  await expect(host.page.getByRole('heading', { name: 'You are sharing a tab' })).toBeVisible()
  await expect(silent).toBeHidden()

  // A share that ends by itself leaves the focus in the chat, where letters are not shortcuts.
  const chat = host.page.getByLabel('Say something nice')
  await chat.focus()
  await host.page.evaluate(() => {
    const { test } = window as unknown as { test: { end: () => void } }
    test.end()
  })
  await expect(pick).toBeVisible()
  await expect(chat).toBeFocused()

  // With the extension, a black share can be swapped for it.
  await host.page.goto(`${url}?ext`)
  await expect(pick).toBeVisible({ timeout: 15_000 })
  await expect(share).toBeEnabled({ timeout: 15_000 })
  await share.click()
  await useExtension.click({ timeout: 15_000 })
  await expect(host.page.getByText('click “Watch with your party”').first()).toBeVisible()
  await expect(pick).toBeVisible()
  await host.ctx.close()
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

test('someone who reconnected still follows the call when another person is removed', async ({
  browser,
}) => {
  const host = await newPerson(browser, 'Alex')
  const guest = await newPerson(browser, 'Sam')
  const other = await newPerson(browser, 'Kim')
  await recordSockets(host.page)
  await recordSockets(other.page)
  const url = await startParty(host.page, 'Alex')
  await joinParty(guest.page, url, 'Sam')
  await joinParty(other.page, url, 'Kim')
  await expect(other.page.getByRole('button', { name: 'Microphone (M)' })).toBeVisible({
    timeout: 15_000,
  })
  await expect.poll(() => lastCallGrant(host.page)).not.toBeNull()
  await expect.poll(() => lastCallGrant(other.page)).not.toBeNull()
  const before = (await lastCallGrant(host.page))!
  const kim = (await lastCallGrant(other.page))!.identity

  // Kim's party connection drops and comes back on a new socket; the call itself stays up.
  await dropPartySocket(other.page)
  await expect
    .poll(
      () =>
        other.page.evaluate(
          () =>
            (window as unknown as { __sockets: WebSocket[] }).__sockets.filter((ws) =>
              ws.url.includes('/v1/rooms/'),
            ).length,
        ),
      { timeout: 15_000 },
    )
    .toBe(2)
  await expect(other.page.getByTestId('connection')).toContainText('Live', { timeout: 15_000 })

  await host.page.getByRole('tab', { name: /People/ }).click()
  await host.page.getByRole('button', { name: 'Remove: Sam' }).click()
  await host.page.getByRole('button', { name: 'Remove Sam' }).click()

  // The host moves to a new call room, and Kim is in it too.
  await expect.poll(async () => (await lastCallGrant(host.page))?.room).not.toBe(before.room)
  const after = (await lastCallGrant(host.page))!
  await expect
    .poll(() => callIdentities('ws://127.0.0.1:7880', after.room), { timeout: 15_000 })
    .toContain(kim)
  await host.ctx.close()
  await guest.ctx.close()
  await other.ctx.close()
})

test('if the camera cannot come back after the call moves, the microphone can still be muted', async ({
  browser,
}) => {
  const host = await newPerson(browser, 'Alex')
  const guest = await newPerson(browser, 'Sam')
  const url = await startParty(host.page, 'Alex')
  await joinParty(guest.page, url, 'Sam')
  const mic = host.page.getByRole('button', { name: 'Microphone (M)', pressed: false })
  await expect(mic).toBeVisible({ timeout: 15_000 })
  await mic.click()
  await host.page.getByRole('button', { name: 'Camera (C)', pressed: false }).click()
  await expect(host.page.getByRole('button', { name: 'Camera (C)', pressed: true })).toBeVisible()

  // From now on the camera is unavailable (busy in another app, or permission revoked).
  await host.page.evaluate(() => {
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
    navigator.mediaDevices.getUserMedia = (c?: MediaStreamConstraints) =>
      c?.video ? Promise.reject(new DOMException('Camera busy', 'NotReadableError')) : original(c)
  })
  await host.page.getByRole('tab', { name: /People/ }).click()
  await host.page.getByRole('button', { name: 'Remove: Sam' }).click()
  await host.page.getByRole('button', { name: 'Remove Sam' }).click()
  await expect(guest.page.getByText('You were removed from this party.')).toBeVisible()

  // The call moved; the microphone came back and the camera did not. Muting still works.
  await expect(host.page.getByRole('button', { name: 'Camera (C)', pressed: false })).toBeVisible({
    timeout: 15_000,
  })
  const live = host.page.getByRole('button', { name: 'Microphone (M)', pressed: true })
  await expect(live).toBeVisible()
  await live.click()
  await expect(
    host.page.getByRole('button', { name: 'Microphone (M)', pressed: false }),
  ).toBeVisible()
  await host.ctx.close()
  await guest.ctx.close()
})
