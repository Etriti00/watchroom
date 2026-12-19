import { BridgeToExtension, type BridgeFromExtension } from '@watchroom/protocol'
import { MediaDetector } from '../src/media-detector'
import { APP_ORIGINS, Binding, PortFrame, RuntimeRequest, wsUrlAllowed } from '../src/shared'
import { SITES, urlForMediaId } from '../src/sites'

const BINDING_KEY = 'binding'

async function getBinding(): Promise<Binding | null> {
  const raw = (await browser.storage.session.get(BINDING_KEY))[BINDING_KEY]
  const parsed = Binding.safeParse(raw)
  return parsed.success ? parsed.data : null
}

const SITE_ORIGINS = new Set(SITES.flatMap((s) => s.hosts.map((h) => `https://${h}`)))

/**
 * Which of our scripts may be talking, from what the browser says about the sender. The detector
 * runs on every page, so a site that took over its own page process can send any message.
 */
function senderRole(sender: Browser.runtime.MessageSender | undefined): 'app' | 'player' | 'page' {
  if (sender?.frameId !== 0 || !sender.url) return 'page'
  const origin = sender.origin ?? new URL(sender.url).origin
  if (APP_ORIGINS.includes(origin)) return 'app'
  return SITE_ORIGINS.has(origin) ? 'player' : 'page'
}

async function handleBridge(payload: unknown): Promise<BridgeFromExtension | null> {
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
    default:
      // Handled by the caller, which knows the tab.
      return null
  }
}

export default defineBackground(() => {
  const detector = new MediaDetector()

  browser.runtime.onMessage.addListener((raw, sender, sendResponse) => {
    const req = RuntimeRequest.safeParse(raw)
    if (!req.success || sender.id !== browser.runtime.id) return false
    const r = req.data
    const role = senderRole(sender)
    const tabId = sender.tab?.id
    const { frameId, documentId } = sender
    const run = async () => {
      // Every page may send these three. They reveal only whether a party is open.
      if (r.kind === 'inParty') return detector.isOn()
      if (
        r.kind === 'mediaReport' ||
        r.kind === 'frameGone' ||
        r.kind === 'mediaSignal' ||
        r.kind === 'mediaEnded'
      ) {
        if (tabId === undefined || frameId === undefined) return null
        const origin = sender.origin ?? sender.url ?? ''
        const host = URL.canParse(origin) ? new URL(origin).hostname : ''
        const page = { tabId, frameId, documentId, host }
        if (r.kind === 'mediaReport') await detector.report(page, r)
        else if (r.kind === 'frameGone') await detector.frameGone(page)
        // Any page may send these two, but only the document the host picked is listened to.
        else if (r.kind === 'mediaSignal')
          await detector.fromPage(page, {
            type: 'ext.media.signal',
            session: r.session,
            signal: r.signal,
          })
        else
          await detector.fromPage(page, {
            type: 'ext.media.ended',
            session: r.session,
            reason: r.reason,
          })
        return null
      }
      if (r.kind === 'bridge') {
        // Only the bridge script running on our own app origin may bind rooms.
        if (role !== 'app') return null
        const msg = BridgeToExtension.safeParse(r.payload).data
        if (tabId !== undefined) {
          if (msg?.type === 'ext.media.list') return detector.list(tabId)
          if (msg?.type === 'ext.media.open') return detector.open(tabId, msg.session, msg.id)
          if (msg?.type === 'ext.media.answer') {
            await detector.answer(tabId, msg.session, msg.sdp)
            return null
          }
          if (msg?.type === 'ext.media.close') {
            await detector.close(tabId, msg.session)
            return null
          }
        }
        // A tab whose party ended may not end a newer party that another tab joined.
        if (msg?.type === 'ext.unbind') {
          if (tabId !== undefined && (await detector.leave(tabId)))
            await browser.storage.session.remove(BINDING_KEY)
          return null
        }
        const reply = await handleBridge(r.payload)
        // The room works without the detector, so a failure there must not hide the reply.
        if (reply?.type === 'ext.bound' && tabId !== undefined)
          detector
            .join(tabId, reply.roomId)
            .catch((err: unknown) => console.error('[watchroom] detector start failed', err))
        return reply
      }
      // The rest reaches the room as this member, so only the streaming sites' player may ask.
      if (role !== 'player') return null
      if (r.kind === 'getBinding') return getBinding()
      if (r.kind === 'openTitle') {
        const target = urlForMediaId(r.mediaId)
        if (target && tabId !== undefined) await browser.tabs.update(tabId, { url: target.url })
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
    if (senderRole(port.sender) !== 'player') return port.disconnect()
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
