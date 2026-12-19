import { chromium, expect, test, type Page } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { launchWithExtension } from '../fixtures/extension'
import { API, TestClient } from '../fixtures/wsclient'
import { MEDIA_URL, joinParty, newPerson, startParty } from '../fixtures/room'
import { stopWorker } from '../fixtures/service-worker'

// The host picks a video that plays in another tab, and friends get that video alone (ADR 0021).
test.beforeAll(async () => {
  const up = await fetch('http://127.0.0.1:7880/').then(
    (r) => r.ok,
    () => false,
  )
  expect(up, 'These tests need a LiveKit dev server on 127.0.0.1:7880, see README').toBe(true)
})

const video = (attrs: string) =>
  `<title>Night train</title><h1>Other things on the page</h1><video src="${MEDIA_URL}" width="640" height="360" loop ${attrs}></video>`

const PAGES: Record<string, string> = {
  '/film': video('crossorigin autoplay'),
  // The file is on another host and the page did not ask for permission to read it.
  '/closed': video('autoplay'),
  '/protected': `${video('crossorigin autoplay')}<script>
    navigator.requestMediaKeySystemAccess('org.w3.clearkey', [{
      initDataTypes: ['webm'], videoCapabilities: [{ contentType: 'video/webm; codecs="vp9"' }],
    }]).then((a) => a.createMediaKeys()).then((k) => document.querySelector('video').setMediaKeys(k))
  </script>`,
}

async function launch(path: string) {
  const ctx = await launchWithExtension()
  await ctx.route('https://films.example.test/**', (r) =>
    r.fulfill({
      contentType: 'text/html',
      body: `<!doctype html>${PAGES[new URL(r.request().url()).pathname] ?? ''}`,
    }),
  )
  const party = await ctx.newPage()
  // With the camera allowed, the browser stops hiding this computer's addresses from the page.
  await ctx.grantPermissions(['camera', 'microphone'], { origin: new URL(API).origin })
  await party.addInitScript(() => {
    const sent: string[] = []
    Object.assign(window, { sent })
    addEventListener('message', (ev) => {
      const d = ev.data as { source?: string; payload?: unknown }
      if (d.source === 'watchroom-app') sent.push(JSON.stringify(d.payload))
    })
  })
  const url = await startParty(party, 'Alex')
  const film = await ctx.newPage()
  await film.goto(`https://films.example.test${path}`)
  return { ctx, party, film, url }
}

const playButton = (party: Page) =>
  party.getByRole('button', { name: 'Play for everyone: Night train, films.example.test' })

const sendingCard = (party: Page) =>
  party.getByRole('heading', { name: 'Your friends are watching your video' })

async function playForEveryone(party: Page): Promise<void> {
  await expect(playButton(party)).toHaveAttribute('aria-disabled', 'false', { timeout: 15_000 })
  await playButton(party).click()
  await expect(sendingCard(party)).toBeVisible({ timeout: 15_000 })
}

/** A friend in a browser of their own, without the extension. */
async function friend(url: string) {
  const browser = await chromium.launch({
    channel: 'chromium',
    args: ['--autoplay-policy=no-user-gesture-required'],
  })
  const { page } = await newPerson(browser, 'Sam')
  await joinParty(page, url, 'Sam')
  return { browser, page }
}

/** How many pictures the guest's player has shown so far. */
async function framesShown(page: Page): Promise<number> {
  return page
    .getByTestId('tab-video')
    .evaluate((v: HTMLVideoElement) => v.getVideoPlaybackQuality().totalVideoFrames)
}

async function expectMoving(page: Page): Promise<void> {
  const before = await framesShown(page)
  await expect.poll(() => framesShown(page), { timeout: 15_000 }).toBeGreaterThan(before + 30)
}

/** The loudest sample in the sound the guest receives, measured over a short while. */
const loudness = (page: Page) =>
  page.evaluate(async () => {
    const el = [...document.querySelectorAll('audio')].find((a) => a.srcObject)
    if (!el) return 0
    const audio = new AudioContext()
    await audio.resume()
    const meter = audio.createAnalyser()
    audio.createMediaStreamSource(el.srcObject as MediaStream).connect(meter)
    const samples = new Float32Array(meter.fftSize)
    let peak = 0
    for (let i = 0; i < 30; i++) {
      await new Promise(requestAnimationFrame)
      meter.getFloatTimeDomainData(samples)
      peak = Math.max(peak, ...samples.map(Math.abs))
    }
    await audio.close()
    return peak
  })

test('friends get only the video a host picked from another tab, until that tab closes', async () => {
  test.setTimeout(90_000)
  const { ctx, party, film, url } = await launch('/film')
  const guest = await friend(url)
  await playForEveryone(party)
  await expect(sendingCard(party)).toBeFocused()
  await expect(party.getByText('Night train')).toBeVisible()

  // The film's page was told none of this computer's addresses.
  const answers = await party.evaluate(() =>
    (window as unknown as { sent: string[] }).sent.filter((x) => x.includes('ext.media.answer')),
  )
  expect(answers).toHaveLength(1)
  expect(answers[0]).not.toContain('a=candidate')

  // The size of the video itself, not of the tab around it.
  const tv = guest.page.getByTestId('tab-video')
  await expect
    .poll(() => tv.evaluate((v: HTMLVideoElement) => [v.videoWidth, v.videoHeight]), {
      timeout: 20_000,
    })
    .toEqual([640, 360])
  await expectMoving(guest.page)
  await expect.poll(() => loudness(guest.page), { timeout: 10_000 }).toBeGreaterThan(0.02)

  // The site starts another video in the same player, such as the next episode.
  await film.evaluate(() => {
    const v = document.querySelector('video')!
    v.src = `${v.src}?next`
    return v.play()
  })
  await expect
    .poll(() => film.evaluate(() => document.querySelector('video')!.currentTime))
    .toBeGreaterThan(1)
  await expectMoving(guest.page)
  await expect.poll(() => loudness(guest.page), { timeout: 10_000 }).toBeGreaterThan(0.02)

  await film.close()
  await expect(party.getByText('That video is no longer available.')).toBeVisible({
    timeout: 15_000,
  })
  await expect(party.getByRole('heading', { name: 'What are we watching?' })).toBeVisible()
  await guest.browser.close()
  await ctx.close()
})

test('the list of found videos is accessible', async () => {
  const { ctx, party } = await launch('/film')
  await expect(playButton(party)).toHaveAttribute('aria-disabled', 'false', { timeout: 15_000 })
  await expect(party.getByText('1 video found in your other tabs')).toBeAttached()
  for (const colorScheme of ['light', 'dark'] as const) {
    await party.emulateMedia({ colorScheme, reducedMotion: 'reduce' })
    const { violations } = await new AxeBuilder({ page: party }).include('main').analyze()
    expect(violations).toEqual([])
  }
  await ctx.close()
})

test('a host can stop sending a video and pick it again', async () => {
  const { ctx, party } = await launch('/film')
  for (let i = 0; i < 2; i++) {
    await playForEveryone(party)
    await party.getByRole('button', { name: 'Stop sharing', exact: true }).click()
    await expect(sendingCard(party)).toBeHidden()
  }
  await ctx.close()
})

test('a video the browser may not read says so, and the party stays as it was', async () => {
  const { ctx, party } = await launch('/closed')
  await expect(playButton(party)).toHaveAttribute('aria-disabled', 'false', { timeout: 15_000 })
  await playButton(party).click()
  await expect(
    party.getByText('This site does not let the browser pass on its video.'),
  ).toBeVisible()
  await expect(party.getByRole('heading', { name: 'What are we watching?' })).toBeVisible()
  await ctx.close()
})

test('a protected video is offered only on everyone’s own account', async () => {
  const { ctx, party, film } = await launch('/protected')
  await expect(party.getByText('This site protects its videos, so it cannot be sent.')).toBeVisible(
    { timeout: 15_000 },
  )
  await expect(playButton(party)).toBeHidden()

  // On a supported site everyone can play it themselves.
  await ctx.route('https://www.netflix.com/**', (r) =>
    r.fulfill({ contentType: 'text/html', body: `<!doctype html>${PAGES['/protected']}` }),
  )
  await film.goto('https://www.netflix.com/watch/123')
  await expect(party.getByText('Go to that tab and click “Watch with your party”')).toBeVisible({
    timeout: 15_000,
  })
  await ctx.close()
})

test('the first click works after the extension has been resting', async () => {
  const { ctx, party } = await launch('/film')
  await expect(playButton(party)).toHaveAttribute('aria-disabled', 'false', { timeout: 15_000 })
  await stopWorker(ctx, party)
  await playButton(party).click()
  await expect(sendingCard(party)).toBeVisible({ timeout: 15_000 })
  await ctx.close()
})

test('the video stops going out when a friend plays something else', async () => {
  const { ctx, party, url } = await launch('/film')
  await playForEveryone(party)
  const friendSocket = new TestClient(new URL(url).pathname.split('/').pop()!)
  const { state } = await friendSocket.hello('Sam')
  friendSocket.send({
    t: 'ctl',
    id: 'other-film',
    a: 'load',
    br: state.revision,
    m: {
      mediaId: 'url:0123456789abcdef',
      title: 'Other film',
      source: { kind: 'url', url: MEDIA_URL },
    },
  })
  await expect(party.getByText('The party is playing something else')).toBeVisible()
  await expect(
    party.getByRole('button', { name: 'Share a browser tab', pressed: false }),
  ).toBeVisible()
  const closed = await party.evaluate(() =>
    (window as unknown as { sent: string[] }).sent.some((x) => x.includes('ext.media.close')),
  )
  expect(closed).toBe(true)
  friendSocket.close()
  await ctx.close()
})

test('a next video the browser may not read ends the share, and the host is told why', async () => {
  const { ctx, party, film } = await launch('/film')
  await playForEveryone(party)
  await film.evaluate(() => {
    const v = document.querySelector('video')!
    v.removeAttribute('crossorigin')
    v.src = `${v.src}?other`
    return v.play()
  })
  await expect(
    party.getByText('This site does not let the browser pass on its video.'),
  ).toBeVisible({ timeout: 15_000 })
  await expect(sendingCard(party)).toBeHidden()
  await ctx.close()
})

test('the host is told when the call moves and the video stops', async () => {
  const { ctx, party, url } = await launch('/film')
  const guest = await friend(url)
  await playForEveryone(party)
  await party.getByRole('tab', { name: /People/ }).click()
  await party.getByRole('button', { name: 'Remove: Sam' }).click()
  await party.getByRole('button', { name: 'Remove Sam' }).click()
  await expect(party.getByText('The call was interrupted, so your video stopped.')).toBeVisible({
    timeout: 15_000,
  })
  await playForEveryone(party)
  await ctx.close()
  await guest.browser.close()
})
