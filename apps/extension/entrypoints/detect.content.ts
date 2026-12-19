import { APP_ORIGINS } from '../src/origins'
import { MediaScanner } from '../src/media-scanner'
import { MediaSender } from '../src/media-sender'
import type { RuntimeRequest } from '../src/shared'

type SendCommand =
  | { kind: 'mediaOpen'; session: string; id: string }
  | { kind: 'mediaAnswer'; session: string; sdp: string }
  | { kind: 'mediaClose'; session: string }

/**
 * Finds videos on any page, in every frame, but only while a Watchroom party tab is open.
 * Otherwise it waits for a single on or off message and reads nothing. When the host picks one of
 * those videos, it sends that video's picture and sound to the party tab.
 */
export default defineContentScript({
  matches: ['http://*/*', 'https://*/*'],
  allFrames: true,
  runAt: 'document_idle',
  main(ctx) {
    if (APP_ORIGINS.includes(location.origin)) return
    // The background may be restarting, or the extension may have been updated.
    const send = (r: RuntimeRequest) => void browser.runtime.sendMessage(r).catch(() => {})
    const scanner = new MediaScanner(send)
    let on = false
    let sender: { session: string; media: MediaSender } | null = null
    const stopSending = () => {
      sender?.media.end('gone')
      sender = null
    }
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
      if (m?.kind === 'detect' && typeof m.on === 'boolean') {
        set(m.on)
        if (!m.on) stopSending()
      }
      // Only our background can send these. It checked them.
      const c = msg as SendCommand
      if (c.kind === 'mediaOpen') {
        stopSending()
        const { session, id } = c
        const el = scanner.element(id)
        if (!el) return send({ kind: 'mediaEnded', session, reason: 'gone' })
        const media = new MediaSender(el, {
          signal: (signal) => send({ kind: 'mediaSignal', session, signal }),
          ended: (reason) => send({ kind: 'mediaEnded', session, reason }),
        })
        sender = { session, media }
        media.start().catch(() => media.end('unsupported'))
      }
      if (c.kind === 'mediaAnswer' && c.session === sender?.session) {
        const { media } = sender
        media.answer(c.sdp).catch(() => media.end('unsupported'))
      }
      if (c.kind === 'mediaClose' && c.session === sender?.session) stopSending()
    })
    // A removed iframe or a page left behind has no video any more. It can come back from the
    // back and forward cache.
    ctx.addEventListener(window, 'pagehide', () => {
      stopSending()
      if (on) send({ kind: 'frameGone' })
      set(false)
    })
    ctx.addEventListener(window, 'pageshow', (ev) => {
      if (ev.persisted) ask()
    })
    ctx.onInvalidated(() => {
      set(false)
      stopSending()
    })
    // A page loaded ahead of time is not in the tab yet. The page it replaces reports after it.
    if ('prerendering' in document && document.prerendering)
      ctx.addEventListener(document, 'prerenderingchange' as 'visibilitychange', ask, {
        once: true,
      })
    else ask()
  },
})
