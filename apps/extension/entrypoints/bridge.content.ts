import { BRIDGE_SOURCE_APP, BRIDGE_SOURCE_EXT } from '@watchroom/protocol/constants'
import { APP_ORIGINS } from '../src/origins'

/**
 * Runs only on the Watchroom web app origin. Forwards the app's window messages to the
 * background, which validates them again and checks this script's origin.
 */
export default defineContentScript({
  // Match patterns ignore ports in some browsers; the background checks the exact origin.
  matches: [...new Set(APP_ORIGINS.map((o) => `${new URL(o).protocol}//${new URL(o).hostname}/*`))],
  runAt: 'document_start',
  main() {
    const toApp = (payload: unknown) =>
      window.postMessage({ source: BRIDGE_SOURCE_EXT, payload }, location.origin)
    // What the extension says without being asked, such as a video found in another tab.
    browser.runtime.onMessage.addListener((msg: unknown) => {
      const m = msg as { kind?: unknown; payload?: unknown } | null
      if (m?.kind === 'toApp' && APP_ORIGINS.includes(location.origin)) toApp(m.payload)
    })
    window.addEventListener('message', (ev: MessageEvent) => {
      if (ev.source !== window || ev.origin !== location.origin || !APP_ORIGINS.includes(ev.origin))
        return
      const data = ev.data as { source?: unknown; payload?: unknown } | null
      if (!data || data.source !== BRIDGE_SOURCE_APP) return
      void browser.runtime
        .sendMessage({ kind: 'bridge', payload: data.payload })
        .then((reply: unknown) => {
          if (reply) toApp(reply)
        })
    })
  },
})
