import { APP_ORIGINS } from '../src/origins'
import type { MediaReport } from '../src/media-message'
import { MediaScanner } from '../src/media-scanner'

/**
 * Finds videos on any page, in every frame, but only while a Watchroom party tab is open.
 * Otherwise it waits for a single on or off message and reads nothing.
 */
export default defineContentScript({
  matches: ['http://*/*', 'https://*/*'],
  allFrames: true,
  runAt: 'document_idle',
  main(ctx) {
    if (APP_ORIGINS.includes(location.origin)) return
    // The background may be restarting, or the extension may have been updated.
    const send = (r: MediaReport | { kind: 'frameGone' }) =>
      void browser.runtime.sendMessage(r).catch(() => {})
    const scanner = new MediaScanner(send)
    let on = false
    const set = (next: boolean) => {
      // Always from a clean start: a restarted background has lost the earlier report.
      scanner.stop()
      on = next
      if (on) scanner.start()
    }
    const ask = () =>
      void browser.runtime
        .sendMessage({ kind: 'inParty' })
        .then((reply: unknown) => {
          if (reply === true) set(true)
        })
        .catch(() => {})

    browser.runtime.onMessage.addListener((msg: unknown) => {
      const m = msg as { kind?: unknown; on?: unknown } | null
      if (m?.kind === 'detect' && typeof m.on === 'boolean') set(m.on)
    })
    // A removed iframe or a page left behind has no video any more. It can come back from the
    // back and forward cache.
    ctx.addEventListener(window, 'pagehide', () => {
      if (on) send({ kind: 'frameGone' })
      set(false)
    })
    ctx.addEventListener(window, 'pageshow', (ev) => {
      if (ev.persisted) ask()
    })
    ctx.onInvalidated(() => set(false))
    // A page loaded ahead of time is not in the tab yet. The page it replaces reports after it.
    if ('prerendering' in document && document.prerendering)
      ctx.addEventListener(document, 'prerenderingchange' as 'visibilitychange', ask, {
        once: true,
      })
    else ask()
  },
})
