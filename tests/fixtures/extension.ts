import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type BrowserContext, type Page } from '@playwright/test'
import { API } from './wsclient'
import { MEDIA_URL, stubMediaHost } from './room'

// The E2E build (open shadow root) lands in its own folder, apart from the sideload build.
export const EXT = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'apps',
  'extension',
  '.output',
  'chrome-mv3-e2e',
)

export const YT_ID = 'dQw4w9WgXcQ'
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

export async function launchWithExtension(): Promise<BrowserContext> {
  return launchVideoBrowser({ extension: true })
}

/**
 * The browser the extension tests use, with the stub YouTube and Netflix pages. Without the
 * extension it is the control for measuring what the extension itself costs (issue #21): same
 * build, flags and pages.
 */
export async function launchVideoBrowser(opts: { extension: boolean }): Promise<BrowserContext> {
  const ctx = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), 'wr-ext-')), {
    channel: 'chromium',
    headless: true,
    baseURL: API,
    permissions: ['clipboard-read', 'clipboard-write'],
    args: [
      ...(opts.extension ? [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`] : []),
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

export async function useTab(ctx: BrowserContext, url: string): Promise<Page> {
  const tab = await ctx.newPage()
  await tab.goto(url)
  await tab.getByRole('button', { name: /Watch with your party/ }).click()
  return tab
}

export const video = (p: Page) => p.locator('video').first()
