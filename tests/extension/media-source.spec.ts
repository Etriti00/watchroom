import { chromium, expect, test, type Page } from '@playwright/test'
import { launchWithExtension } from '../fixtures/extension'
import { MEDIA_URL, joinParty, newPerson, startParty } from '../fixtures/room'

// The host picks a video that plays in another tab, and friends get that video alone (ADR 0021).
test.beforeAll(async () => {
  const up = await fetch('http://127.0.0.1:7880/').then(
    (r) => r.ok,
    () => false,
  )
  expect(up, 'These tests need a LiveKit dev server on 127.0.0.1:7880, see README').toBe(true)
})

const video = (attrs: string) =>
  `<h1>Other things on the page</h1><video src="${MEDIA_URL}" width="640" height="360" loop ${attrs}></video>`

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
  const url = await startParty(party, 'Alex')
  const film = await ctx.newPage()
  await film.goto(`https://films.example.test${path}`)
  return { ctx, party, film, url }
}

const playButton = (party: Page) =>
  party.getByRole('button', { name: 'Play for everyone: Video on films.example.test' })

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
  const guests = await chromium.launch({
    channel: 'chromium',
    args: ['--autoplay-policy=no-user-gesture-required'],
  })
  const guest = await newPerson(guests, 'Sam')
  await joinParty(guest.page, new URL(url, party.url()).href, 'Sam')

  await expect(playButton(party)).toBeEnabled({ timeout: 15_000 })
  await playButton(party).click()
  await expect(
    party.getByRole('heading', { name: 'Your friends are watching your video' }),
  ).toBeVisible({ timeout: 15_000 })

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
  await guests.close()
  await ctx.close()
})

test('a host can stop sending a video and pick it again', async () => {
  const { ctx, party } = await launch('/film')
  const sending = party.getByRole('heading', { name: 'Your friends are watching your video' })
  for (let i = 0; i < 2; i++) {
    await expect(playButton(party)).toBeEnabled({ timeout: 15_000 })
    await playButton(party).click()
    await expect(sending).toBeVisible({ timeout: 15_000 })
    await party.getByRole('button', { name: 'Stop sharing', exact: true }).click()
    await expect(sending).toBeHidden()
  }
  await ctx.close()
})

test('a video the browser may not read says so, and the party stays as it was', async () => {
  const { ctx, party } = await launch('/closed')
  await expect(playButton(party)).toBeEnabled({ timeout: 15_000 })
  await playButton(party).click()
  await expect(
    party.getByText('This site does not let the browser pass on its video.'),
  ).toBeVisible()
  await expect(party.getByRole('heading', { name: 'What are we watching?' })).toBeVisible()
  await ctx.close()
})

test('a protected video is offered only on everyone’s own account', async () => {
  const { ctx, party, film } = await launch('/protected')
  await expect(
    party.getByText('This site protects its videos, and the extension does not support it yet.'),
  ).toBeVisible({ timeout: 15_000 })
  await expect(playButton(party)).toBeHidden()

  // On a supported site everyone can play it themselves.
  await ctx.route('https://www.netflix.com/**', (r) =>
    r.fulfill({ contentType: 'text/html', body: `<!doctype html>${PAGES['/protected']}` }),
  )
  await film.goto('https://www.netflix.com/watch/123')
  await expect(
    party.getByRole('button', { name: 'Use the extension: Video on www.netflix.com' }),
  ).toBeVisible({ timeout: 15_000 })
  await ctx.close()
})
