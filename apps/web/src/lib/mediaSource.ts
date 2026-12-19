import {
  BRIDGE_SOURCE_APP,
  BRIDGE_SOURCE_EXT,
  BridgeFromExtension,
  type BridgeToExtension,
  type FoundMedia,
  type MediaEnd,
  type MediaSignal,
} from '@watchroom/protocol'

/** Connecting stays inside the browser, so this is generous. */
const CONNECT_TIMEOUT_MS = 8000

function send(payload: BridgeToExtension): void {
  window.postMessage({ source: BRIDGE_SOURCE_APP, payload }, location.origin)
}

function listen(on: (msg: BridgeFromExtension) => void): () => void {
  const onMsg = (ev: MessageEvent) => {
    if (ev.source !== window || ev.origin !== location.origin) return
    const data = ev.data as { source?: string; payload?: unknown } | null
    if (data?.source !== BRIDGE_SOURCE_EXT) return
    const parsed = BridgeFromExtension.safeParse(data.payload)
    if (parsed.success) on(parsed.data)
  }
  window.addEventListener('message', onMsg)
  return () => window.removeEventListener('message', onMsg)
}

/** Videos the extension finds in this browser's other tabs, now and whenever that changes. */
export function watchFoundMedia(on: (media: FoundMedia[]) => void): () => void {
  const stop = listen((msg) => {
    if (msg.type === 'ext.media.found') on(msg.media)
  })
  send({ type: 'ext.media.list' })
  return stop
}

export class MediaEndedError extends Error {
  constructor(readonly reason: MediaEnd) {
    super(`The video is not available: ${reason}`)
  }
}

export interface TabVideo {
  video: MediaStreamTrack
  audio: MediaStreamTrack
  close: () => void
}

/**
 * Receives the picture and sound of another tab's video, without the rest of that tab. Resolves
 * once the picture arrives, and rejects with `MediaEndedError` if it never does. `onEnd` runs at
 * most once, when a video that did arrive stops by itself.
 */
export function openTabVideo(tabId: number, onEnd: (reason: MediaEnd) => void): Promise<TabVideo> {
  const session = crypto.randomUUID()
  // It only receives: the other page gets nothing from this one.
  const pc = new RTCPeerConnection()
  const waiting: RTCIceCandidateInit[] = []
  // Chrome decodes received sound only while something plays it. Muted: the host hears the other tab.
  const player = new Audio()
  player.muted = true

  return new Promise((resolve, reject) => {
    let state: 'connecting' | 'open' | 'closed' = 'connecting'
    const close = () => {
      state = 'closed'
      clearTimeout(timer)
      stop()
      pc.close()
      player.srcObject = null
    }
    const end = (reason: MediaEnd) => {
      const before = state
      if (before === 'closed') return
      close()
      if (before === 'open') onEnd(reason)
      else reject(new MediaEndedError(reason))
    }
    const signal = (s: MediaSignal) => send({ type: 'ext.media.signal', session, signal: s })
    const apply = async (s: MediaSignal) => {
      if ('candidate' in s) {
        if (pc.remoteDescription) await pc.addIceCandidate(s.candidate)
        else waiting.push(s.candidate)
        return
      }
      if (s.description.type !== 'offer') return
      await pc.setRemoteDescription(s.description)
      for (const c of waiting.splice(0)) await pc.addIceCandidate(c)
      await pc.setLocalDescription()
      const sdp = pc.localDescription?.sdp
      if (sdp) signal({ description: { type: 'answer', sdp } })
    }
    const stop = listen((msg) => {
      if (!('session' in msg) || msg.session !== session) return
      if (msg.type === 'ext.media.ended') end(msg.reason)
      else apply(msg.signal).catch(() => end('unsupported'))
    })
    const timer = setTimeout(() => end('gone'), CONNECT_TIMEOUT_MS)

    const tracks: { video?: MediaStreamTrack; audio?: MediaStreamTrack } = {}
    const ready = () => {
      const { video, audio } = tracks
      // A track exists before its first picture does.
      if (state !== 'connecting' || !video || video.muted || !audio) return
      state = 'open'
      clearTimeout(timer)
      resolve({ video, audio, close })
    }
    pc.addEventListener('track', ({ track }) => {
      if (track.kind === 'audio') {
        tracks.audio = track
        player.srcObject = new MediaStream([track])
        player.play().catch(() => {})
      } else {
        tracks.video = track
        track.contentHint = 'motion'
        track.addEventListener('unmute', ready)
      }
      ready()
    })
    pc.addEventListener('datachannel', ({ channel }) =>
      channel.addEventListener('close', () => end('gone')),
    )
    pc.addEventListener('connectionstatechange', () => {
      if (pc.connectionState === 'failed') end('gone')
    })
    pc.addEventListener('icecandidate', ({ candidate: c }) => {
      if (c)
        signal({
          candidate: {
            candidate: c.candidate,
            sdpMid: c.sdpMid,
            sdpMLineIndex: c.sdpMLineIndex,
          },
        })
    })
    send({ type: 'ext.media.open', session, tabId })
  })
}
