import { expect, test, type BrowserContext, type Page, type Worker } from '@playwright/test'
import { BRIDGE_SOURCE_APP, BRIDGE_SOURCE_EXT } from '@watchroom/protocol'
import { launchWithExtension } from '../fixtures/extension'
import { MEDIA_URL, joinParty, startParty } from '../fixtures/room'
import { stopWorker } from '../fixtures/service-worker'

// The detector (ADR 0020) marks a tab's toolbar button when the page has a main video.

const SITE = 'https://films.example.test'
const VIDEO = `<video src="${MEDIA_URL}" width="640" height="360"></video>`

const PAGES: Record<string, string> = {
  '/plain': VIDEO,
  '/nothing': '<p>No video here</p>',
  '/muted': `<video src="${MEDIA_URL}" width="640" height="360" muted autoplay loop></video>`,
  '/tiny': `<video src="${MEDIA_URL}" width="200" height="112"></video>`,
  '/div': `<div></div><script>
    document.querySelector('div').attachShadow({ mode: 'closed' }).innerHTML = ${JSON.stringify(VIDEO)}
  </script>`,
  // The player comes last in the page, after more previews than one report holds.
  '/previews': `${'<video width="300" height="170" muted></video>'.repeat(25)}<div style="position:fixed;top:0">${VIDEO}</div>`,
  // A large page whose player builds itself on demand, which changes nothing the page's own tree shows.
  '/late': `<movie-player></movie-player>${'<div><span></span></div>'.repeat(15_000)}<script>
    window.build = () => {
      document.querySelector('movie-player').attachShadow({ mode: 'closed' }).innerHTML = ${JSON.stringify(VIDEO)}
    }
  </script>`,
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
  storage: Record<'session' | 'local', { get(k: null): Promise<unknown> }>
}

const badge = (worker: Worker, path: string) =>
  worker.evaluate(async (url) => {
    const { tabs, action } = (globalThis as unknown as { chrome: ExtensionApi }).chrome
    const [tab] = await tabs.query({ url })
    return tab ? action.getBadgeText({ tabId: tab.id }) : null
  }, SITE + path)

const partyTab = (worker: Worker) =>
  worker.evaluate(async () => {
    const { storage } = (globalThis as unknown as { chrome: ExtensionApi }).chrome
    const all = (await storage.session.get(null)) as { partyTab?: { tabId: number } }
    return { id: all.partyTab?.tabId ?? null }
  })

/** The web app remembers the name, so a second party skips the join form. */
async function startNextParty(page: Page): Promise<void> {
  await page.goto('/')
  await page.getByRole('button', { name: 'Start a party' }).click()
  await expect(page.getByTestId('connection')).toContainText('Live')
}

/** Runs code in our content script's own context, as a site that took over its process could. */
async function inContentScript(page: Page, expression: string): Promise<unknown> {
  const cdp = await page.context().newCDPSession(page)
  const contexts: { id: number; name: string }[] = []
  cdp.on('Runtime.executionContextCreated', (e) => contexts.push(e.context))
  await cdp.send('Runtime.enable')
  const contextId = contexts.find((c) => c.name === 'Watchroom')?.id
  expect(contextId, 'our content script runs on the page').toBeDefined()
  const { result } = await cdp.send('Runtime.evaluate', {
    expression,
    contextId: contextId!,
    awaitPromise: true,
    returnByValue: true,
  })
  await cdp.detach()
  return result.value
}

test('a video is found within 2 seconds, also in a closed shadow root in a foreign iframe', async () => {
  const { ctx, worker } = await launch()
  await startParty(await ctx.newPage(), 'Alex')
  for (const path of ['/plain', '/embedded', '/div', '/previews']) {
    const page = await ctx.newPage()
    await page.goto(SITE + path)
    await expect
      .poll(() => badge(worker, path), { message: path, timeout: 2000, intervals: [100] })
      .toBe('1')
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

test('the detector works only while the party tab is open, and stores no page address', async () => {
  const { ctx, worker } = await launch()
  const site = await ctx.newPage()
  await site.goto(`${SITE}/plain`)
  await expect(site.locator('video')).toHaveJSProperty('readyState', 4)
  expect(await badge(worker, '/plain')).toBe('')

  // Joining a party turns it on for pages that were already open.
  const app = await ctx.newPage()
  await startParty(app, 'Alex')
  await expect.poll(() => badge(worker, '/plain')).toBe('1')
  await site.reload()
  await expect.poll(() => badge(worker, '/plain')).toBe('1')
  const stored = await worker.evaluate(async () => {
    const { storage } = (globalThis as unknown as { chrome: ExtensionApi }).chrome
    return JSON.stringify([await storage.session.get(null), await storage.local.get(null)])
  })
  expect(stored).toContain('partyTab')
  expect(stored).not.toContain('example.test')

  await app.close()
  await expect.poll(() => badge(worker, '/plain')).toBe('')
  // A change on the page is no longer noticed.
  await site.locator('video').evaluate((v: HTMLVideoElement) => v.play())
  await expect(site.locator('video')).toHaveJSProperty('paused', false)
  expect(await badge(worker, '/plain')).toBe('')
  await ctx.close()
})

test('the detector stops when the party tab leaves the party, and follows a new one', async () => {
  const { ctx, worker } = await launch()
  await (await ctx.newPage()).goto(`${SITE}/plain`)
  const first = await ctx.newPage()
  await startParty(first, 'Alex')
  await expect.poll(() => badge(worker, '/plain')).toBe('1')

  // Within the web app, without loading a page.
  await first.goBack()
  await expect.poll(() => badge(worker, '/plain')).toBe('')

  await startNextParty(first)
  await expect.poll(() => badge(worker, '/plain')).toBe('1')
  // Another tab takes over, so closing the first one changes nothing.
  const second = await ctx.newPage()
  await startNextParty(second)
  const { id } = await partyTab(worker)
  await first.close()
  await (await ctx.newPage()).goto(`${SITE}/div`)
  await expect.poll(() => badge(worker, '/div')).toBe('1')
  expect((await partyTab(worker)).id).toBe(id)

  // A browser page gives no address and loads nothing over the network.
  await second.goto('about:blank')
  await expect.poll(() => badge(worker, '/plain')).toBe('')
  await ctx.close()
})

test('the detector also stops when the party tab closes while the worker is stopped', async () => {
  const { ctx, worker } = await launch()
  const site = await ctx.newPage()
  await site.goto(`${SITE}/plain`)
  const app = await ctx.newPage()
  await startParty(app, 'Alex')
  await expect.poll(() => badge(worker, '/plain')).toBe('1')
  await stopWorker(ctx, site)
  await app.close()
  await expect.poll(() => badge(worker, '/plain')).toBe('')
  expect((await partyTab(worker)).id).toBeNull()
  await ctx.close()
})

test('a script on an ordinary site cannot get the party token or its socket', async () => {
  const { ctx, worker } = await launch()
  await startParty(await ctx.newPage(), 'Alex')
  const site = await ctx.newPage()
  await site.goto(`${SITE}/plain`)
  await expect.poll(() => badge(worker, '/plain')).toBe('1')
  const ask = `chrome.runtime.sendMessage({ kind: 'getBinding' })`
  expect(await inContentScript(site, ask)).toBeNull()
  const socket = `new Promise((done) => {
    const port = chrome.runtime.connect({ name: 'ws' })
    port.onMessage.addListener((m) => done(m.type))
    port.onDisconnect.addListener(() => done('refused'))
    port.postMessage({ type: 'open' })
  })`
  expect(await inContentScript(site, socket)).toBe('refused')

  // The player script on a supported site still gets both.
  const youtube = await ctx.newPage()
  await youtube.goto('https://www.youtube.com/watch?v=dQw4w9WgXcQ')
  expect(await inContentScript(youtube, ask)).toMatchObject({ name: 'Alex' })
  await ctx.close()
})

test('a player that appears in a shadow root on a quiet page is found within 2 seconds', async () => {
  const { ctx, worker } = await launch()
  await startParty(await ctx.newPage(), 'Alex')
  const late = await ctx.newPage()
  await late.goto(`${SITE}/late`)
  // By the time a later tab is marked, the first scan of this one is over.
  await (await ctx.newPage()).goto(`${SITE}/plain`)
  await expect.poll(() => badge(worker, '/plain')).toBe('1')
  expect(await badge(worker, '/late')).toBe('')
  await late.bringToFront()
  await late.evaluate(() => (window as unknown as { build: () => void }).build())
  await expect.poll(() => badge(worker, '/late'), { timeout: 2000, intervals: [100] }).toBe('1')
  await ctx.close()
})

test('being removed from the party stops the detector and forgets the party', async ({
  browser,
}) => {
  const { ctx, worker } = await launch()
  await (await ctx.newPage()).goto(`${SITE}/plain`)
  const host = await (await browser.newContext()).newPage()
  const url = await startParty(host, 'Alex')
  await joinParty(await ctx.newPage(), url, 'Sam')
  await expect.poll(() => badge(worker, '/plain')).toBe('1')
  await host.getByRole('tab', { name: /People/ }).click()
  await host.getByRole('button', { name: 'Remove: Sam' }).click()
  await host.getByRole('button', { name: 'Remove Sam' }).click()
  await expect.poll(() => badge(worker, '/plain')).toBe('')
  const stored = await worker.evaluate(async () => {
    const { storage } = (globalThis as unknown as { chrome: ExtensionApi }).chrome
    return storage.session.get(null)
  })
  expect(stored).toEqual({})
  await host.context().close()
  await ctx.close()
})

test('a party tab refused for too many connections leaves the streaming tab its party', async () => {
  const { ctx, worker } = await launch()
  const app = await ctx.newPage()
  await startParty(app, 'Alex')
  const binding = () =>
    worker.evaluate(async () => {
      const { storage } = (globalThis as unknown as { chrome: ExtensionApi }).chrome
      return ((await storage.session.get(null)) as { binding?: object }).binding ?? null
    })
  await expect.poll(binding).not.toBeNull()
  await app.routeWebSocket(/\/ws$/, (ws) => ws.close({ code: 4409 }))
  await app.reload()
  await expect(app.getByText('This party is open in too many tabs.')).toBeVisible()
  // The page has heard from the extension twice, so anything it sent before was handled.
  for (let i = 0; i < 2; i++)
    await app.evaluate(
      ([from, to]) =>
        new Promise<void>((done) => {
          addEventListener('message', (ev) => {
            if ((ev.data as { source?: string }).source === to) done()
          })
          postMessage({ source: from, payload: { type: 'ext.ping' } }, location.origin)
        }),
      [BRIDGE_SOURCE_APP, BRIDGE_SOURCE_EXT] as const,
    )
  expect(await binding()).not.toBeNull()
  await ctx.close()
})
