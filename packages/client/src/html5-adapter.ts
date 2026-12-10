import type { PlayerAdapter, PlayerEvent } from '@watchroom/sync-core'

/** Adapter for any HTML5 `<video>` element: our web player and the generic extension adapter. */
export class Html5Adapter implements PlayerAdapter {
  readonly id: string
  readonly rate = 'continuous' as const
  private frameTime: { media: number; at: number } | null = null
  private rvfcHandle: number | null = null
  private disposed = false

  constructor(
    readonly video: HTMLVideoElement,
    id = 'html5',
  ) {
    this.id = id
    this.watchFrames()
  }

  /**
   * requestVideoFrameCallback gives the media time of the frame actually presented,
   * which is more precise than currentTime. Extrapolate from it between frames, starting
   * from when the frame was shown: the callback itself can run a vsync late, and stamping
   * frames with the callback time made the reading jump by about 17 ms between ticks.
   */
  private watchFrames(): void {
    const v = this.video as HTMLVideoElement & {
      requestVideoFrameCallback?: (
        cb: (now: number, meta: { mediaTime: number; expectedDisplayTime?: number }) => void,
      ) => number
    }
    if (!v.requestVideoFrameCallback) return
    const onFrame = (now: number, meta: { mediaTime: number; expectedDisplayTime?: number }) => {
      if (this.disposed) return
      this.frameTime = { media: meta.mediaTime * 1000, at: meta.expectedDisplayTime ?? now }
      this.rvfcHandle = v.requestVideoFrameCallback(onFrame)
    }
    this.rvfcHandle = v.requestVideoFrameCallback(onFrame)
  }

  getPosition(): number {
    const v = this.video
    const ct = v.currentTime * 1000
    const f = this.frameTime
    if (!f || v.paused || v.seeking) return ct
    const extrapolated = f.media + (performance.now() - f.at) * v.playbackRate
    // Trust the frame clock only while it agrees with currentTime (no seek in between).
    return Math.abs(extrapolated - ct) < 250 ? extrapolated : ct
  }

  isPaused(): boolean {
    return this.video.paused
  }

  isBuffering(): boolean {
    const v = this.video
    return !v.ended && v.readyState < HTMLMediaElement.HAVE_FUTURE_DATA && v.currentSrc !== ''
  }

  play(): Promise<void> {
    return this.video.play()
  }

  pause(): void {
    this.video.pause()
  }

  seek(ms: number): Promise<void> {
    const v = this.video
    return new Promise((resolve) => {
      const done = () => {
        v.removeEventListener('seeked', done)
        resolve()
      }
      v.addEventListener('seeked', done)
      this.frameTime = null
      v.currentTime = Math.max(0, ms / 1000)
      setTimeout(done, 3000)
    })
  }

  setRate(rate: number): void {
    if (Math.abs(this.video.playbackRate - rate) > 0.0005) this.video.playbackRate = rate
  }

  on(event: PlayerEvent, cb: () => void): () => void {
    this.video.addEventListener(event, cb)
    return () => this.video.removeEventListener(event, cb)
  }

  dispose(): void {
    this.disposed = true
    const v = this.video as HTMLVideoElement & { cancelVideoFrameCallback?: (h: number) => void }
    if (this.rvfcHandle !== null) v.cancelVideoFrameCallback?.(this.rvfcHandle)
  }
}
