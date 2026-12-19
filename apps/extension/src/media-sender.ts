import type { MediaEnd, MediaSignal } from '@watchroom/protocol'

type Capturable = HTMLMediaElement & { captureStream?: () => MediaStream }

/** Enough for 1080p film. This link stays inside the browser, so it costs no upload. */
const MAX_VIDEO_BITRATE = 16_000_000
/** Time for the last message to leave before the connection goes. */
const GOODBYE_MS = 500

/**
 * Sends the picture and sound of one media element to the party tab, and nothing else of the page.
 * It takes what the browser hands out for the element: encrypted media and files from a site that
 * does not allow it are refused, never worked around. Runs on any page, so it knows no party,
 * token or room.
 */
export class MediaSender {
  private readonly pc = new RTCPeerConnection()
  /** Tells the other side when and why this ends, without the extension's background. */
  private readonly line = this.pc.createDataChannel('line')
  private readonly senders = {
    video: this.pc.addTransceiver('video', { direction: 'sendonly' }).sender,
    audio: this.pc.addTransceiver('audio', { direction: 'sendonly' }).sender,
  }
  private readonly tracks = new Set<MediaStreamTrack>()
  /** Removes every listener at the end, so a later video in this player starts nothing. */
  private readonly life = new AbortController()

  constructor(
    private readonly el: Capturable,
    private readonly on: { signal: (s: MediaSignal) => void; ended: (reason: MediaEnd) => void },
  ) {}

  async start(): Promise<void> {
    const { signal } = this.life
    if (this.el.mediaKeys) return this.end('encrypted')
    if (!this.el.captureStream) return this.end('unsupported')
    let stream: MediaStream
    try {
      stream = this.el.captureStream()
    } catch {
      return this.end('blocked')
    }
    this.el.addEventListener('encrypted', () => this.end('encrypted'), { signal })
    // The next episode, or the film after an ad, comes as new tracks in the same stream.
    stream.addEventListener('addtrack', (ev) => this.use(ev.track), { signal })
    for (const track of stream.getTracks()) this.use(track)

    this.pc.addEventListener('icecandidate', ({ candidate: c }) => {
      if (!c) return
      const { candidate, sdpMid, sdpMLineIndex } = c
      this.on.signal({ candidate: { candidate, sdpMid, sdpMLineIndex } })
    })
    this.pc.addEventListener('connectionstatechange', () => {
      if (this.pc.connectionState === 'failed') this.end('gone')
    })
    this.line.addEventListener('close', () => this.end('gone'))

    await this.pc.setLocalDescription()
    const sdp = this.pc.localDescription?.sdp
    if (sdp) this.on.signal({ offer: sdp })
  }

  async answer(sdp: string): Promise<void> {
    if (!this.life.signal.aborted) await this.pc.setRemoteDescription({ type: 'answer', sdp })
  }

  end(reason: MediaEnd): void {
    if (this.life.signal.aborted) return
    this.life.abort()
    for (const track of this.tracks) track.stop()
    if (this.line.readyState === 'open') this.line.send(reason)
    // Closing at once would lose the reason. A page that is leaving closes it anyway.
    setTimeout(() => this.pc.close(), GOODBYE_MS)
    this.on.ended(reason)
  }

  private use(track: MediaStreamTrack): void {
    // A source this page may not read still gets tracks, but they are over from the start.
    if (track.readyState === 'ended') return this.end('blocked')
    this.tracks.add(track)
    track.contentHint = track.kind === 'video' ? 'motion' : 'music'
    this.send(track).catch(() => this.end('unsupported'))
  }

  private async send(track: MediaStreamTrack): Promise<void> {
    const sender = track.kind === 'video' ? this.senders.video : this.senders.audio
    await sender.replaceTrack(track)
    if (track.kind !== 'video') return
    const p = sender.getParameters()
    p.degradationPreference = 'maintain-resolution'
    for (const e of p.encodings) e.maxBitrate = MAX_VIDEO_BITRATE
    await sender.setParameters(p)
  }
}
