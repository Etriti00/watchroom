import { BridgeToExtension, type BridgeFromExtension } from '@watchroom/protocol'
import { MediaDetector } from '../src/media-detector'
import { APP_ORIGINS, Binding, PortFrame, RuntimeRequest, wsUrlAllowed } from '../src/shared'
import { urlForMediaId } from '../src/sites'

const BINDING_KEY = 'binding'

async function getBinding(): Promise<Binding | null> {
  const raw = (await browser.storage.session.get(BINDING_KEY))[BINDING_KEY]
  const parsed = Binding.safeParse(raw)
  return parsed.success ? parsed.data : null
}

function senderOrigin(sender: Browser.runtime.MessageSender): string | null {
  try {
    return sender.url ? new URL(sender.url).origin : null
  } catch {
    return null
  }
}

async function handleBridge(
  payload: unknown,
  origin: string | null,
): Promise<BridgeFromExtension | null> {
  // Only the bridge script running on our own app origin may bind rooms.
  if (!origin || !APP_ORIGINS.includes(origin)) return null
  const msg = BridgeToExtension.safeParse(payload)
  if (!msg.success) return null
  switch (msg.data.type) {
    case 'ext.ping':
      return { type: 'ext.pong', version: browser.runtime.getManifest().version }
    case 'ext.bindRoom': {
      if (!wsUrlAllowed(msg.data.wsUrl)) return null
      const binding: Binding = {
        roomId: msg.data.roomId,
        token: msg.data.token,
        name: msg.data.name,
        wsUrl: msg.data.wsUrl,
      }
      await browser.storage.session.set({ [BINDING_KEY]: binding })
      return { type: 'ext.bound', roomId: binding.roomId }
    }
    case 'ext.unbind':
      await browser.storage.session.remove(BINDING_KEY)
      return null
  }
}

export default defineBackground(() => {
  const detector = new MediaDetector()
  // A restarted worker starts empty, so it asks every tab to report again.
  const ready = detector
    .resume()
    .catch((err: unknown) => console.error('[watchroom] detector start failed', err))

  browser.runtime.onMessage.addListener((raw, sender, sendResponse) => {
    const req = RuntimeRequest.safeParse(raw)
    if (!req.success || sender.id !== browser.runtime.id) return false
    const r = req.data
    const run = async () => {
      if (r.kind === 'bridge') {
        const reply = await handleBridge(r.payload, senderOrigin(sender))
        if (reply?.type === 'ext.bound' && sender.tab?.id !== undefined)
          await detector.setPartyTab(sender.tab.id)
        return reply
      }
      if (r.kind === 'inParty') return (await detector.partyTab()) !== null
      if (r.kind === 'mediaReport') {
        await ready
        if (sender.tab?.id !== undefined && sender.frameId !== undefined)
          detector.report(sender.tab.id, sender.frameId, r)
        return null
      }
      if (r.kind === 'getBinding') return getBinding()
      if (r.kind === 'openTitle') {
        const target = urlForMediaId(r.mediaId)
        if (target && sender.tab?.id !== undefined)
          await browser.tabs.update(sender.tab.id, { url: target.url })
        return null
      }
      return null
    }
    run().then(sendResponse, () => sendResponse(null))
    return true
  })

  // Relay: one WebSocket per content script port, so playback survives service worker restarts
  // (the content script keeps playing and reconnects through a new port).
  browser.runtime.onConnect.addListener((port) => {
    if (port.name !== 'ws' || port.sender?.id !== browser.runtime.id) return
    let ws: WebSocket | null = null
    const send = (f: PortFrame) => {
      try {
        port.postMessage(f)
      } catch {
        ws?.close()
      }
    }
    const onFrame = async (raw: unknown) => {
      const f = PortFrame.safeParse(raw)
      if (!f.success) return
      if (f.data.type === 'open') {
        // One socket per port: a repeated open must not leak the first one.
        if (ws) return
        const binding = await getBinding()
        // The tab's party must still be the bound one, or a stale tab would join the new party.
        if (
          !binding ||
          !wsUrlAllowed(binding.wsUrl) ||
          (f.data.roomId !== undefined && f.data.roomId !== binding.roomId)
        ) {
          send({ type: 'close', code: 4404 })
          return
        }
        ws = new WebSocket(binding.wsUrl, f.data.protocols ?? [])
        ws.onopen = () => send({ type: 'open' })
        ws.onmessage = (ev) =>
          typeof ev.data === 'string' && send({ type: 'message', data: ev.data })
        ws.onclose = (ev) => send({ type: 'close', code: ev.code })
      } else if (f.data.type === 'message') {
        if (ws?.readyState === WebSocket.OPEN) ws.send(f.data.data)
      } else {
        ws?.close(f.data.code === 1000 ? 1000 : 4000)
      }
    }
    port.onMessage.addListener((raw) => {
      onFrame(raw).catch((err: unknown) => {
        console.error('[watchroom] relay frame failed', err)
        send({ type: 'close', code: 1011 })
      })
    })
    port.onDisconnect.addListener(() => ws?.close(1000))
  })
})
