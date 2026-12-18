import { expect, test, type BrowserContext, type Worker } from '@playwright/test'
import { launchWithExtension } from '../fixtures/extension'
import { MEDIA_URL, startParty } from '../fixtures/room'

// The detector (ADR 0020) marks a tab's toolbar button when the page has a main video.

const SITE = 'https://films.example.test'
const VIDEO = `<video src="${MEDIA_URL}" width="640" height="360"></video>`

const PAGES: Record<string, string> = {
  '/plain': VIDEO,
  '/nothing': '<p>No video here</p>',
  '/muted': `<video src="${MEDIA_URL}" width="640" height="360" muted autoplay loop></video>`,
  '/tiny': `<video src="${MEDIA_URL}" width="200" height="112"></video>`,
  '/embedded': '<iframe src="https://player.example.test/" width="800" height="450"></iframe>',
}
/** The player sits in a closed shadow root. */
const PLAYER = `<movie-player></movie-player><script>
  customElements.define('movie-player', class extends HTMLElement {
    connectedCallback() {
      this.attachShadow({ mode: 'closed' }).innerHTML = ${JSON.stringify(VIDEO)}
    }
  })
</script>`

async function launch(): Promise<{ ctx: BrowserContext; worker: Worker }> {
  const ctx = await launchWithExtension()
  await ctx.route(`${SITE}/**`, (r) =>
    r.fulfill({
      contentType: 'text/html',
      body: `<!doctype html>${PAGES[new URL(r.request().url()).pathname] ?? ''}`,
    }),
  )
  await ctx.route('https://player.example.test/', (r) =>
    r.fulfill({ contentType: 'text/html', body: `<!doctype html>${PLAYER}` }),
  )
  const worker = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'))
  return { ctx, worker }
}

interface ExtensionApi {
  tabs: { query(q: { url: string }): Promise<Array<{ id: number }>> }
  action: { getBadgeText(d: { tabId: number }): Promise<string> }
  webRequest: { onBeforeRequest: { hasListeners(): boolean } }
  storage: Record<'session' | 'local', { get(k: null): Promise<unknown> }>
}

const badge = (worker: Worker, path: string) =>
  worker.evaluate(async (url) => {
    const { tabs, action } = (globalThis as unknown as { chrome: ExtensionApi }).chrome
    const [tab] = await tabs.query({ url })
    return tab ? action.getBadgeText({ tabId: tab.id }) : null
  }, SITE + path)

const listening = (worker: Worker) =>
  worker.evaluate(() =>
    (
      globalThis as unknown as { chrome: ExtensionApi }
    ).chrome.webRequest.onBeforeRequest.hasListeners(),
  )

test('a video is found within 2 seconds, also in a closed shadow root in a foreign iframe', async () => {
  const { ctx, worker } = await launch()
  await startParty(await ctx.newPage(), 'Alex')
  for (const path of ['/plain', '/embedded']) {
    const page = await ctx.newPage()
    await page.goto(SITE + path)
    await expect.poll(() => badge(worker, path), { timeout: 2000, intervals: [100] }).toBe('1')
  }
  // Closing the embedded player takes its video away again.
  const embedded = ctx.pages().find((p) => p.url().endsWith('/embedded'))!
  await embedded.locator('iframe').evaluate((el) => el.remove())
  await expect.poll(() => badge(worker, '/embedded')).toBe('')
  await ctx.close()
})

test('muted, tiny and missing videos are not offered, until the video qualifies', async () => {
  const { ctx, worker } = await launch()
  await startParty(await ctx.newPage(), 'Alex')
  for (const path of ['/nothing', '/muted', '/tiny']) await (await ctx.newPage()).goto(SITE + path)
  // A video found in a tab opened last proves the detector had time to look at the others.
  await (await ctx.newPage()).goto(`${SITE}/plain`)
  await expect.poll(() => badge(worker, '/plain')).toBe('1')
  for (const path of ['/nothing', '/muted', '/tiny']) expect(await badge(worker, path)).toBe('')

  const muted = ctx.pages().find((p) => p.url().endsWith('/muted'))!
  await muted.locator('video').evaluate((v: HTMLVideoElement) => (v.muted = false))
  await expect.poll(() => badge(worker, '/muted')).toBe('1')
  await muted.goto(`${SITE}/nothing`)
  await expect.poll(() => badge(worker, '/nothing')).toBe('')
  await ctx.close()
})

test('the detector works only while the party tab is open, and stores no link', async () => {
  const { ctx, worker } = await launch()
  const site = await ctx.newPage()
  await site.goto(`${SITE}/plain`)
  await expect(site.locator('video')).toHaveJSProperty('readyState', 4)
  expect(await listening(worker)).toBe(false)
  expect(await badge(worker, '/plain')).toBe('')

  // Joining a party turns it on for pages that were already open.
  const app = await ctx.newPage()
  await startParty(app, 'Alex')
  await expect.poll(() => badge(worker, '/plain')).toBe('1')
  expect(await listening(worker)).toBe(true)
  await site.reload()
  await expect.poll(() => badge(worker, '/plain')).toBe('1')
  const stored = await worker.evaluate(async () => {
    const { storage } = (globalThis as unknown as { chrome: ExtensionApi }).chrome
    return JSON.stringify([await storage.session.get(null), await storage.local.get(null)])
  })
  expect(stored).toContain('partyTab')
  expect(stored).not.toContain('example.test')

  await app.close()
  await expect.poll(() => listening(worker)).toBe(false)
  await expect.poll(() => badge(worker, '/plain')).toBe('')
  // A change on the page is no longer noticed.
  await site.locator('video').evaluate((v: HTMLVideoElement) => v.play())
  await expect(site.locator('video')).toHaveJSProperty('paused', false)
  expect(await badge(worker, '/plain')).toBe('')
  await ctx.close()
})
