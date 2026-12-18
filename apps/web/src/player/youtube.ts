import type { PlayerAdapter, PlayerEvent } from '@watchroom/sync-core'

interface YTPlayer {
  playVideo(): void
  pauseVideo(): void
  seekTo(seconds: number, allowSeekAhead: boolean): void
  getCurrentTime(): number
  getDuration(): number
  getPlayerState(): number
  setVolume(v: number): void
  setPlaybackRate(rate: number): void
  mute(): void
  unMute(): void
  destroy(): void
}

interface YTNamespace {
  Player: new (
    el: HTMLElement,
    opts: {
      videoId: string
      host?: string
      playerVars?: Record<string, number | string>
      events?: Record<string, (e: { data: number; target: YTPlayer }) => void>
    },
  ) => YTPlayer
}

declare global {
  interface Window {
    YT?: YTNamespace
    onYouTubeIframeAPIReady?: () => void
  }
}

let apiPromise: Promise<YTNamespace> | null = null

function loadApi(): Promise<YTNamespace> {
  if (window.YT?.Player) return Promise.resolve(window.YT)
  apiPromise ??= new Promise((resolve, reject) => {
    const prev = window.onYouTubeIframeAPIReady
    window.onYouTubeIframeAPIReady = () => {
      prev?.()
      if (window.YT) resolve(window.YT)
    }
    const s = document.createElement('script')
    s.src = 'https://www.youtube.com/iframe_api'
    s.onerror = () => reject(new Error('Could not load the YouTube player'))
    document.head.appendChild(s)
  })
  return apiPromise
}

const STATE = { ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 }

/** YouTube IFrame player. Discrete playback rates, so drift is corrected with seeks only. */
export class YouTubeAdapter implements PlayerAdapter {
  readonly id = 'youtube-embed'
  readonly rate = 'discrete' as const
  private player: YTPlayer | null = null
  private handlers = new Map<PlayerEvent, Set<() => void>>()
  private lastState = -1
  private seekTarget: number | null = null

  static async create(el: HTMLElement, videoId: string): Promise<YouTubeAdapter> {
    const YT = await loadApi()
    const a = new YouTubeAdapter()
    await new Promise<void>((resolve) => {
      a.player = new YT.Player(el, {
        videoId,
        host: 'https://www.youtube-nocookie.com',
        playerVars: {
          controls: 0,
          disablekb: 1,
          modestbranding: 1,
          rel: 0,
          playsinline: 1,
          iv_load_policy: 3,
        },
        events: {
          onReady: () => resolve(),
          onStateChange: (e) => a.onState(e.data),
        },
      })
    })
    return a
  }

  private emit(ev: PlayerEvent): void {
    this.handlers.get(ev)?.forEach((cb) => cb())
  }

  private onState(s: number): void {
    const prev = this.lastState
    this.lastState = s
    if (s === STATE.PLAYING) {
      if (this.seekTarget !== null) {
        this.seekTarget = null
        this.emit('seeked')
      }
      this.emit(prev === STATE.BUFFERING ? 'playing' : 'play')
    } else if (s === STATE.PAUSED) this.emit('pause')
    else if (s === STATE.BUFFERING) this.emit('waiting')
  }

  getPosition(): number {
    return (this.player?.getCurrentTime() ?? 0) * 1000
  }

  getDuration(): number {
    return (this.player?.getDuration() ?? 0) * 1000
  }

  isPaused(): boolean {
    const s = this.player?.getPlayerState()
    return s !== STATE.PLAYING && s !== STATE.BUFFERING
  }

  isBuffering(): boolean {
    return this.player?.getPlayerState() === STATE.BUFFERING
  }

  play(): Promise<void> {
    this.player?.playVideo()
    return Promise.resolve()
  }

  pause(): void {
    this.player?.pauseVideo()
  }

  seek(ms: number): void {
    this.seekTarget = ms
    this.player?.seekTo(ms / 1000, true)
  }

  /** Only ever a shared speed (SPEEDS), which YouTube offers: drift is corrected with seeks here. */
  setRate(rate: number): void {
    this.player?.setPlaybackRate(rate)
  }

  setVolume(v: number): void {
    this.player?.setVolume(Math.round(v * 100))
  }

  on(event: PlayerEvent, cb: () => void): () => void {
    const set = this.handlers.get(event) ?? new Set()
    set.add(cb)
    this.handlers.set(event, set)
    return () => set.delete(cb)
  }

  dispose(): void {
    this.player?.destroy()
    this.player = null
  }
}
