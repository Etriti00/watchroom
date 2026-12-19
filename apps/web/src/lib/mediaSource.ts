import {
  BRIDGE_SOURCE_APP,
  BRIDGE_SOURCE_EXT,
  BridgeFromExtension,
  MediaEnd,
  type BridgeToExtension,
  type FoundMedia,
  type MediaSignal,
} from '@watchroom/protocol'

/** Connecting stays inside the browser, so this is generous. */
const CONNECT_TIMEOUT_MS = 10_000

function send(payload: BridgeToExtension): void {
  window.postMessage({ source: BRIDGE_SOURCE_APP, payload }, location.origin)
}

function listen(on: (msg: BridgeFromExtension) => void, signal: AbortSignal): void {
  const onMsg = (ev: MessageEvent) => {
    if (ev.source !== window || ev.origin !== location.origin) return
    const data = ev.data as { source?: string; payload?: unknown } | null
    if (data?.source !== BRIDGE_SOURCE_EXT) return
    const parsed = BridgeFromExtension.safeParse(data.payload)
    if (parsed.success) on(parsed.data)
  }
  window.addEventListener('message', onMsg, { signal })
}

/** Videos the extension finds in this browser's other tabs, now and whenever that changes. */
export function watchFoundMedia(on: (media: FoundMedia[]) => void, signal: AbortSignal): void {
  listen((msg) => {
    if (msg.type === 'ext.media.found') on(msg.media)
  }, signal)
  send({ type: 'ext.media.list' })
}

export class MediaEndedError extends Error {
  constructor(readonly reason: MediaEnd) {
    super(`The video is not available: ${reason}`)
  }
}

export interface TabVideo {
  video: MediaStreamTrack
  audio: MediaStreamTrack
}

/**
 * Receives the picture and sound of another tab's video, without the rest of that tab. Resolves
 * once the picture arrives, and rejects with `MediaEndedError` if it never does. Aborting `signal`
 * ends it at any time, in silence; `onEnd` runs when a video that did arrive stops by itself.
 */
export function openTabVideo(
  id: string,
  signal: AbortSignal,
  onEnd: (reason: MediaEnd) => void,
): Promise<TabVideo> {
  const session = crypto.randomUUID()
  // It only receives: the other page gets nothing from this one.
  const pc = new RTCPeerConnection()
  const waiting: RTCIceCandidateInit[] = []
  // Chrome decodes received sound only while something plays it. Muted: the host hears the other tab.
  const player = new Audio()
  player.muted = true

  return new Promise((resolve, reject) => {
    const life = new AbortController()
    let arrived = false
    const close = () => {
      life.abort()
      clearTimeout(timer)
      pc.close()
      player.srcObject = null
      send({ type: 'ext.media.close', session })
    }
    const end = (reason: MediaEnd) => {
      if (life.signal.aborted) return
      close()
      if (arrived) onEnd(reason)
      else reject(new MediaEndedError(reason))
    }
    const apply = async (s: MediaSignal) => {
      if ('candidate' in s) {
        if (pc.remoteDescription) await pc.addIceCandidate(s.candidate)
        else waiting.push(s.candidate)
        return
      }
      await pc.setRemoteDescription({ type: 'offer', sdp: s.offer })
      for (const c of waiting.splice(0)) await pc.addIceCandidate(c)
      await pc.setLocalDescription()
      // Once the camera is allowed, the browser puts this computer's real addresses in here. The
      // other page does not need them: this side can reach it by its own.
      const sdp = pc.localDescription?.sdp.replace(/^a=candidate:.*\r\n/gm, '')
      if (sdp) send({ type: 'ext.media.answer', session, sdp })
    }
    signal.addEventListener(
      'abort',
      () => {
        close()
        reject(new DOMException('No longer needed', 'AbortError'))
      },
      { signal: life.signal },
    )
    listen((msg) => {
      if (!('session' in msg) || msg.session !== session) return
      if (msg.type === 'ext.media.ended') end(msg.reason)
      else apply(msg.signal).catch(() => end('unsupported'))
    }, life.signal)
    const timer = setTimeout(() => end('unsupported'), CONNECT_TIMEOUT_MS)

    const tracks: Partial<TabVideo> = {}
    const ready = () => {
      const { video, audio } = tracks
      // A track exists before its first picture does.
      if (arrived || !video || video.muted || !audio) return
      arrived = true
      clearTimeout(timer)
      resolve({ video, audio })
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
    pc.addEventListener('datachannel', ({ channel }) => {
      channel.addEventListener('message', (ev) => end(MediaEnd.safeParse(ev.data).data ?? 'gone'))
      channel.addEventListener('close', () => end('gone'))
    })
    pc.addEventListener('connectionstatechange', () => {
      if (pc.connectionState === 'failed') end('gone')
    })
    send({ type: 'ext.media.open', session, id })
  })
}
