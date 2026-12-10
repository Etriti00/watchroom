import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, expect, test, type BrowserContext, type Page } from '@playwright/test'
import { API } from '../fixtures/wsclient'
import { MEDIA_URL, joinParty, offsetP95, startParty, stubMediaHost } from '../fixtures/room'

// The E2E build (open shadow root) lands in its own folder, apart from the sideload build.
const EXT = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'apps',
  'extension',
  '.output',
  'chrome-mv3-e2e',
)

const YT_ID = 'dQw4w9WgXcQ'
const YT_PAGE = `<!doctype html><title>Fixture clip - YouTube</title>
<div id="movie_player"><video class="html5-main-video" src="${MEDIA_URL}" playsinline width="640" height="360"></video></div>`

// Mimics Netflix: seeking must go through the page's player API.
const NF_PAGE = `<!doctype html><title>Netflix</title><video src="${MEDIA_URL}" playsinline width="640" height="360"></video>
<script>
  window.__seeks = []
  window.netflix = { appContext: { state: { playerApp: { getAPI: () => ({ videoPlayer: {
    getAllPlayerSessionIds: () => ['watch-123'],
    getVideoPlayerBySessionId: () => ({ seek: (ms) => { window.__seeks.push(ms); document.querySelector('video').currentTime = ms / 1000 } }),
  } }) } } } }
</script>`

async function launchWithExtension(): Promise<BrowserContext> {
  const ctx = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), 'wr-ext-')), {
    channel: 'chromium',
    headless: true,
    baseURL: API,
    permissions: ['clipboard-read', 'clipboard-write'],
    args: [
      `--disable-extensions-except=${EXT}`,
      `--load-extension=${EXT}`,
      '--autoplay-policy=no-user-gesture-required',
    ],
  })
  await stubMediaHost(ctx)
  await ctx.route('https://www.youtube.com/**', (r) =>
    r.fulfill({ contentType: 'text/html', body: YT_PAGE }),
  )
  await ctx.route('https://www.netflix.com/**', (r) =>
    r.fulfill({ contentType: 'text/html', body: NF_PAGE }),
  )
  return ctx
}

async function useTab(ctx: BrowserContext, url: string): Promise<Page> {
  const tab = await ctx.newPage()
  await tab.goto(url)
  await tab.getByRole('button', { name: /Watch with your party/ }).click()
  return tab
}

const video = (p: Page) => p.locator('video').first()

async function samples(page: Page) {
  return page.evaluate(async () => {
    const v = document.querySelector('video')!
    const out: Array<{ t: number; pos: number; rate: number }> = []
    for (let i = 0; i < 20; i++) {
      out.push({
        t: performance.timeOrigin + performance.now(),
        pos: v.currentTime * 1000,
        rate: v.playbackRate,
      })
      await new Promise((r) => setTimeout(r, 120))
    }
    return out
  })
}

test.describe('extension', () => {
  test('the manifest asks for the minimum permissions', async () => {
    const ctx = await launchWithExtension()
    let [sw] = ctx.serviceWorkers()
    sw ??= await ctx.waitForEvent('serviceworker')
    const manifest = await sw.evaluate(() =>
      (
        globalThis as unknown as {
          chrome: {
            runtime: { getManifest(): { permissions?: string[]; host_permissions?: string[] } }
          }
        }
      ).chrome.runtime.getManifest(),
    )
    expect(manifest.permissions).toEqual(['storage'])
    expect(manifest.host_permissions ?? []).toEqual([])
    expect(JSON.stringify(manifest)).not.toContain('<all_urls>')
    await ctx.close()
  })

  test('two friends sync a YouTube tab through the extension', { tag: '@perf' }, async () => {
    const hostCtx = await launchWithExtension()
    const guestCtx = await launchWithExtension()
    const hostApp = await hostCtx.newPage()
    const url = await startParty(hostApp, 'Alex')

    // The host's streaming tab chooses the title for the room.
    const hostTab = await useTab(hostCtx, `https://www.youtube.com/watch?v=${YT_ID}`)
    await expect(hostApp.getByRole('heading', { name: 'Playing on YouTube' })).toBeVisible({
      timeout: 15_000,
    })

    const guestApp = await guestCtx.newPage()
    await joinParty(guestApp, url, 'Sam')
    const guestTab = await useTab(guestCtx, `https://www.youtube.com/watch?v=${YT_ID}`)
    await expect(video(guestTab)).toHaveJSProperty('readyState', 4, { timeout: 15_000 })

    // Pressing play on the real site player is a room action.
    await video(hostTab).evaluate((v: HTMLVideoElement) => v.play())
    await expect(video(guestTab)).toHaveJSProperty('paused', false, { timeout: 5000 })
    await expect
      .poll(() => video(hostTab).evaluate((v: HTMLVideoElement) => v.currentTime))
      .toBeGreaterThan(3)
    const [a, b] = await Promise.all([samples(hostTab), samples(guestTab)])
    const p95 = offsetP95(a, b)
    test.info().annotations.push({ type: 'extension sync p95 ms', description: p95.toFixed(1) })
    expect(p95).toBeLessThan(80)

    // A guest pausing on the site pauses the host too.
    await video(guestTab).evaluate((v: HTMLVideoElement) => v.pause())
    await expect(video(hostTab)).toHaveJSProperty('paused', true, { timeout: 5000 })
    await hostCtx.close()
    await guestCtx.close()
  })

  test('a guest on a different title is offered the party title instead of taking over', async () => {
    const hostCtx = await launchWithExtension()
    const guestCtx = await launchWithExtension()
    const hostApp = await hostCtx.newPage()
    const url = await startParty(hostApp, 'Alex')
    await useTab(hostCtx, `https://www.youtube.com/watch?v=${YT_ID}`)
    await expect(hostApp.getByRole('heading', { name: 'Playing on YouTube' })).toBeVisible({
      timeout: 15_000,
    })

    const guestApp = await guestCtx.newPage()
    await joinParty(guestApp, url, 'Sam')
    const guestTab = await useTab(guestCtx, 'https://www.youtube.com/watch?v=aaaaaaaaaaa')
    await expect(guestTab.getByText('The party is watching a different title.')).toBeVisible({
      timeout: 10_000,
    })
    await expect(hostApp.getByRole('heading', { name: 'Playing on YouTube' })).toBeVisible()
    await guestTab.getByRole('button', { name: 'Open it' }).click()
    await expect(guestTab).toHaveURL(`https://www.youtube.com/watch?v=${YT_ID}`)
    await hostCtx.close()
    await guestCtx.close()
  })

  test('a streaming tab leaves the old party when another party is bound', async () => {
    const ctx = await launchWithExtension()
    const app = await ctx.newPage()
    await startParty(app, 'Alex')
    const tab = await useTab(ctx, `https://www.youtube.com/watch?v=${YT_ID}`)
    await expect(app.getByRole('heading', { name: 'Playing on YouTube' })).toBeVisible({
      timeout: 15_000,
    })
    // Starting a new party rebinds the extension to it.
    await app.bringToFront()
    // The app remembers the name now, so the second party goes live without the join card.
    await app.goto('/')
    await app.getByRole('button', { name: 'Start a party' }).click()
    await expect(app.getByTestId('connection')).toContainText('Live')
    // Coming back to the tab offers the new party instead of staying in the old one.
    await tab.bringToFront()
    await tab.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect(tab.getByRole('button', { name: /Watch with your party/ })).toBeVisible({
      timeout: 10_000,
    })
    await ctx.close()
  })

  test('Netflix seeks go through the player API, never currentTime', async () => {
    const hostCtx = await launchWithExtension()
    const guestCtx = await launchWithExtension()
    const hostApp = await hostCtx.newPage()
    const url = await startParty(hostApp, 'Alex')
    const hostTab = await useTab(hostCtx, 'https://www.netflix.com/watch/80100172')
    await expect(hostApp.getByRole('heading', { name: 'Playing on Netflix' })).toBeVisible({
      timeout: 15_000,
    })
    const guestApp = await guestCtx.newPage()
    await joinParty(guestApp, url, 'Sam')
    const guestTab = await useTab(guestCtx, 'https://www.netflix.com/watch/80100172')
    await expect(video(guestTab)).toHaveJSProperty('readyState', 4, { timeout: 15_000 })

    // The host jumps ahead on the site; the guest follows through the Netflix API.
    await video(hostTab).evaluate((v: HTMLVideoElement) => {
      v.currentTime = 42
    })
    await expect
      .poll(
        () => guestTab.evaluate(() => (window as unknown as { __seeks: number[] }).__seeks.length),
        { timeout: 8000 },
      )
      .toBeGreaterThan(0)
    await expect
      .poll(() => video(guestTab).evaluate((v: HTMLVideoElement) => Math.round(v.currentTime)), {
        timeout: 8000,
      })
      .toBe(42)
    await hostCtx.close()
    await guestCtx.close()
  })
})
