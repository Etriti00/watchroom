import type { MediaEnd, MediaSignal } from '@watchroom/protocol'

type Capturable = HTMLMediaElement & { captureStream?: () => MediaStream }

/** Enough for 1080p film. This link stays inside the browser, so it costs no upload. */
const MAX_VIDEO_BITRATE = 16_000_000

/**
 * Sends the picture and sound of one media element to the party tab, and nothing else of the page.
 * It takes what the browser hands out for the element: encrypted media and files from a site that
 * does not allow it are refused, never worked around. Runs on any page, so it knows no party,
 * token or room.
 */
export class MediaSender {
  private readonly pc = new RTCPeerConnection()
  /** Tells the other side at once when this page ends, without the extension's background. */
  private readonly line = this.pc.createDataChannel('line')
  private readonly senders = {
    video: this.pc.addTransceiver('video', { direction: 'sendonly' }).sender,
    audio: this.pc.addTransceiver('audio', { direction: 'sendonly' }).sender,
  }
  private stream: MediaStream | undefined
  private readonly waiting: RTCIceCandidateInit[] = []
  private closed = false

  constructor(
    private readonly el: Capturable,
    private readonly on: { signal: (s: MediaSignal) => void; ended: (reason: MediaEnd) => void },
  ) {}

  async start(): Promise<void> {
    if (this.el.mediaKeys) return this.end('encrypted')
    if (!this.el.captureStream) return this.end('unsupported')
    try {
      this.stream = this.el.captureStream()
    } catch {
      return this.end('blocked')
    }
    this.el.addEventListener('encrypted', this.onEncrypted)
    // The next episode, or the film after an ad, comes as new tracks in the same stream.
    this.stream.addEventListener('addtrack', (ev) => void this.use(ev.track))
    for (const track of this.stream.getTracks()) void this.use(track)

    this.pc.addEventListener('icecandidate', ({ candidate: c }) => {
      if (c)
        this.on.signal({
          candidate: {
            candidate: c.candidate,
            sdpMid: c.sdpMid,
            sdpMLineIndex: c.sdpMLineIndex,
          },
        })
    })
    this.pc.addEventListener('connectionstatechange', () => {
      if (this.pc.connectionState === 'failed') this.end('gone')
    })
    this.line.addEventListener('close', () => this.end('gone'))

    await this.pc.setLocalDescription()
    const sdp = this.pc.localDescription?.sdp
    if (sdp) this.on.signal({ description: { type: 'offer', sdp } })
  }

  async signal(s: MediaSignal): Promise<void> {
    if (this.closed) return
    if ('description' in s) {
      await this.pc.setRemoteDescription(s.description)
      for (const c of this.waiting.splice(0)) await this.pc.addIceCandidate(c)
    } else if (this.pc.remoteDescription) await this.pc.addIceCandidate(s.candidate)
    else this.waiting.push(s.candidate)
  }

  end(reason: MediaEnd): void {
    if (this.closed) return
    this.closed = true
    this.el.removeEventListener('encrypted', this.onEncrypted)
    for (const track of this.stream?.getTracks() ?? []) track.stop()
    this.pc.close()
    this.on.ended(reason)
  }

  private readonly onEncrypted = () => this.end('encrypted')

  private async use(track: MediaStreamTrack): Promise<void> {
    const sender = track.kind === 'video' ? this.senders.video : this.senders.audio
    track.contentHint = track.kind === 'video' ? 'motion' : 'music'
    await sender.replaceTrack(track)
    if (track.kind !== 'video') return
    const p = sender.getParameters()
    p.degradationPreference = 'maintain-resolution'
    for (const e of p.encodings) e.maxBitrate = MAX_VIDEO_BITRATE
    await sender.setParameters(p)
  }
}
