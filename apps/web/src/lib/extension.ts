import {
  BRIDGE_SOURCE_APP,
  BRIDGE_SOURCE_EXT,
  BridgeFromExtension,
  type BridgeToExtension,
} from '@watchroom/protocol'

/**
 * Talks to the Watchroom extension through its bridge content script on this origin.
 * Messages stay on this window and origin; the extension validates every message again.
 */
function request(msg: BridgeToExtension, expect: BridgeFromExtension['type'], timeoutMs = 600) {
  return new Promise<BridgeFromExtension | null>((resolve) => {
    const onMsg = (ev: MessageEvent) => {
      if (ev.source !== window || ev.origin !== location.origin) return
      const data = ev.data as { source?: string; payload?: unknown } | null
      if (data?.source !== BRIDGE_SOURCE_EXT) return
      const parsed = BridgeFromExtension.safeParse(data.payload)
      if (!parsed.success || parsed.data.type !== expect) return
      window.removeEventListener('message', onMsg)
      clearTimeout(timer)
      resolve(parsed.data)
    }
    const timer = setTimeout(() => {
      window.removeEventListener('message', onMsg)
      resolve(null)
    }, timeoutMs)
    window.addEventListener('message', onMsg)
    window.postMessage({ source: BRIDGE_SOURCE_APP, payload: msg }, location.origin)
  })
}

export async function detectExtension(): Promise<string | null> {
  const r = await request({ type: 'ext.ping' }, 'ext.pong')
  return r?.type === 'ext.pong' ? r.version : null
}

export async function bindExtension(args: {
  roomId: string
  name: string
  token: string
  wsUrl: string
}) {
  const r = await request({ type: 'ext.bindRoom', ...args }, 'ext.bound', 2000)
  return r !== null
}

/** The party is over for this tab, so the extension forgets it. There is no reply. */
export function unbindExtension(): void {
  const payload: BridgeToExtension = { type: 'ext.unbind' }
  window.postMessage({ source: BRIDGE_SOURCE_APP, payload }, location.origin)
}
