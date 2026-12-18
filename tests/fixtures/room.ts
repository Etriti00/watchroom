import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, type Browser, type BrowserContext, type Page } from '@playwright/test'

/** A third party media host, stubbed at the network boundary with HTTP range support. */
export const MEDIA_URL = 'https://media.example.test/movies/clip.webm'
const clip = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'media', 'clip.webm'))

export async function stubMediaHost(ctx: BrowserContext): Promise<void> {
  await ctx.route('https://media.example.test/**', async (route) => {
    const range = route.request().headers()['range']
    const m = range?.match(/bytes=(\d+)-(\d*)/)
    if (!m) {
      await route.fulfill({
        status: 200,
        body: clip,
        headers: {
          'content-type': 'video/webm',
          'accept-ranges': 'bytes',
          'access-control-allow-origin': '*',
        },
      })
      return
    }
    const start = Number(m[1])
    const end = m[2] ? Math.min(Number(m[2]), clip.length - 1) : clip.length - 1
    await route.fulfill({
      status: 206,
      body: clip.subarray(start, end + 1),
      headers: {
        'content-type': 'video/webm',
        'accept-ranges': 'bytes',
        'content-range': `bytes ${start}-${end}/${clip.length}`,
        'access-control-allow-origin': '*',
      },
    })
  })
}

export async function newPerson(browser: Browser, name: string) {
  const ctx = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] })
  await stubMediaHost(ctx)
  const page = await ctx.newPage()
  return { ctx, page, name }
}

/** Host starts a party from the landing page and lands in the live room. Returns the invite URL. */
export async function startParty(page: Page, name: string): Promise<string> {
  await page.goto('/')
  await page.getByRole('button', { name: 'Start a party' }).click()
  await page.waitForURL(/\/r\/[A-Za-z0-9_-]{22}$/)
  await page.getByLabel('Your name').fill(name)
  await page.getByRole('button', { name: 'Join party' }).click()
  await expect(page.getByTestId('connection')).toContainText('Live')
  return page.url()
}

export async function joinParty(page: Page, url: string, name: string): Promise<void> {
  await page.goto(url)
  await page.getByLabel('Your name').fill(name)
  await page.getByRole('button', { name: 'Join party' }).click()
  await expect(page.getByTestId('connection')).toContainText('Live')
}

export async function loadLink(page: Page, url = MEDIA_URL): Promise<void> {
  await page.getByLabel('Paste a video link').fill(url)
  await page.getByRole('button', { name: 'Play', exact: true }).click()
}

/**
 * Resolves once every page's video has played at normal speed for `quietMs` in a row, which
 * means the drift controller has finished its corrections and sync can be measured. Fails when
 * that takes longer than `timeoutMs`: getting into sync quickly is part of what is tested.
 * Returns the longest wait in ms.
 */
export async function waitUntilSettled(
  pages: Page[],
  quietMs = 1500,
  timeoutMs = 5000,
  roomRate = 1,
) {
  const waits = await Promise.all(
    pages.map((p) =>
      p.evaluate(
        ({ quietMs, timeoutMs, roomRate }) =>
          new Promise<number>((resolve, reject) => {
            const v = document.querySelector<HTMLVideoElement>('[data-testid="room-video"]')!
            const started = performance.now()
            let calmSince = started
            const id = setInterval(() => {
              const now = performance.now()
              // The adapter leaves rates within 0.0005 of the target alone.
              if (v.paused || Math.abs(v.playbackRate - roomRate) > 0.0005) calmSince = now
              if (now - calmSince >= quietMs) {
                clearInterval(id)
                resolve(now - started)
              } else if (now - started > timeoutMs) {
                clearInterval(id)
                reject(new Error(`drift controller still correcting after ${timeoutMs} ms`))
              }
            }, 50)
          }),
        { quietMs, timeoutMs, roomRate },
      ),
    ),
  )
  return Math.max(...waits)
}

/** Sample (wall clock, media time) pairs in the page so two pages can be compared on a shared clock. */
export async function sampleVideo(page: Page, count: number, gapMs: number) {
  return page.evaluate(
    async ({ count, gapMs }) => {
      const v = document.querySelector<HTMLVideoElement>('[data-testid="room-video"]')!
      // late: how long after the frame was shown its callback ran (diagnostics only).
      const out: Array<{ t: number; pos: number; rate: number; late: number }> = []
      for (let i = 0; i < count; i++) {
        await new Promise<void>((r) => {
          const rv = v as HTMLVideoElement & {
            requestVideoFrameCallback?: (
              cb: (now: number, meta: { mediaTime: number; expectedDisplayTime?: number }) => void,
            ) => void
          }
          if (rv.requestVideoFrameCallback) {
            rv.requestVideoFrameCallback((now, meta) => {
              // Stamp the frame with when it was shown, as the product's adapter does: the callback
              // can run vsyncs late on a loaded machine, which looked like a playback stutter.
              const shown = meta.expectedDisplayTime ?? now
              out.push({
                t: performance.timeOrigin + shown,
                pos: meta.mediaTime * 1000,
                rate: v.playbackRate,
                late: now - shown,
              })
              r()
            })
          } else {
            out.push({
              t: performance.timeOrigin + performance.now(),
              pos: v.currentTime * 1000,
              rate: v.playbackRate,
              late: 0,
            })
            r()
          }
        })
        await new Promise((r) => setTimeout(r, gapMs))
      }
      return out
    },
    { count, gapMs },
  )
}

type Sample = { t: number; pos: number }

/** Least squares line through (wall clock, media position) samples. */
function fitLine(samples: Sample[]) {
  const n = samples.length
  const meanT = samples.reduce((sum, s) => sum + s.t, 0) / n
  const meanPos = samples.reduce((sum, s) => sum + s.pos, 0) / n
  let stt = 0
  let stp = 0
  for (const s of samples) {
    stt += (s.t - meanT) ** 2
    stp += (s.t - meanT) * (s.pos - meanPos)
  }
  const rate = stp / stt
  const at = (t: number) => meanPos + rate * (t - meanT)
  const maxResidual = Math.max(...samples.map((s) => Math.abs(s.pos - at(s.t))))
  return { at, rate, maxResidual }
}

/**
 * Sync between two players measured on each one's fitted playback line, so single frame timing
 * (33 ms at 30 fps) is not counted as sync error. The residual shows whether a line describes
 * the playback at all: a stutter shows up there. The fitted rates are reported, not asserted:
 * both players may legitimately speed up together after a shared CPU stall.
 */
export function lineFitSync(a: Sample[], b: Sample[]) {
  const fa = fitLine(a)
  const fb = fitLine(b)
  const diffs = [...a, ...b].map((s) => Math.abs(fa.at(s.t) - fb.at(s.t))).sort((x, y) => x - y)
  return {
    p95: diffs[Math.ceil(diffs.length * 0.95) - 1] ?? Infinity,
    maxResidual: Math.max(fa.maxResidual, fb.maxResidual),
    rates: [fa.rate, fb.rate] as const,
  }
}

/**
 * How far B's video is ahead of A's, in ms, from currentTime against the wall clock.
 * Unlike frame callbacks, which snap to the display's vsync and so read a few ms as 0 or 16.7,
 * currentTime is precise to the millisecond. Both pages must be playing at rate 1.
 *
 * Each page's timeline (timeOrigin + now) is related to Date.now(), the system clock both
 * browsers share, so pages in different browsers compare too: Chromium and Firefox timelines
 * were measured up to 3 ms apart, and Firefox rounds its own to whole milliseconds.
 */
export async function currentTimeOffset(a: Page, b: Page): Promise<number> {
  const line = (p: Page) =>
    p.evaluate(async () => {
      const v = document.querySelector<HTMLVideoElement>('[data-testid="room-video"]')!
      const med = (xs: number[]) => xs.sort((x, y) => x - y)[xs.length >> 1]!
      const bias: number[] = []
      for (let i = 0; i < 200; i++)
        bias.push(performance.timeOrigin + performance.now() - Date.now())
      const xs: number[] = []
      for (let i = 0; i < 100; i++) {
        await new Promise((r) => setTimeout(r, 10))
        xs.push(v.currentTime * 1000 - (performance.timeOrigin + performance.now()))
      }
      return med(xs) + med(bias)
    })
  const [la, lb] = await Promise.all([line(a), line(b)])
  return lb - la
}

/** p95 absolute offset between two players, interpolating B at A's sample times. */
export function offsetP95(
  a: Array<{ t: number; pos: number }>,
  b: Array<{ t: number; pos: number; rate: number }>,
): number {
  const diffs: number[] = []
  for (const s of a) {
    const nearest = b.reduce((x, y) => (Math.abs(y.t - s.t) < Math.abs(x.t - s.t) ? y : x))
    if (Math.abs(nearest.t - s.t) > 1000) continue
    const bAt = nearest.pos + (s.t - nearest.t) * nearest.rate
    diffs.push(Math.abs(s.pos - bAt))
  }
  diffs.sort((x, y) => x - y)
  return diffs[Math.min(diffs.length - 1, Math.ceil(diffs.length * 0.95) - 1)] ?? Infinity
}
