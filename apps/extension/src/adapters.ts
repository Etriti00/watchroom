import { Html5Adapter } from '@watchroom/client'
import type { PlayerAdapter, PlayerEvent, RateCapability } from '@watchroom/sync-core'
import type { SiteDef } from './sites'

/** Wait for the main video element of the page (largest one), without polling faster than needed. */
export function waitForVideo(
  selector = 'video',
  timeoutMs = 15_000,
): Promise<HTMLVideoElement | null> {
  const pick = () => {
    const all = [...document.querySelectorAll<HTMLVideoElement>(selector)]
    return (
      all.sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0] ?? null
    )
  }
  const found = pick()
  if (found) return Promise.resolve(found)
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | null = null
    let throttle: ReturnType<typeof setTimeout> | null = null
    const obs = new MutationObserver(() => {
      if (throttle) return
      throttle = setTimeout(() => {
        throttle = null
        const v = pick()
        if (v) done(v)
      }, 150)
    })
    const done = (v: HTMLVideoElement | null) => {
      obs.disconnect()
      if (timer) clearTimeout(timer)
      resolve(v)
    }
    obs.observe(document.documentElement, { childList: true, subtree: true })
    timer = setTimeout(() => done(pick()), timeoutMs)
  })
}

/** Calls into the page's own player API (main world) through DOM events carrying JSON. */
function mainWorldSeek(ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const id = Math.random().toString(36).slice(2)
    const onReply = (ev: Event) => {
      const detail = (ev as CustomEvent<string>).detail
      if (typeof detail !== 'string') return
      let parsed: { id?: string; ok?: boolean }
      try {
        parsed = JSON.parse(detail) as { id?: string; ok?: boolean }
      } catch {
        return
      }
      if (parsed.id !== id) return
      document.removeEventListener('watchroom:reply', onReply)
      resolve(parsed.ok === true)
    }
    document.addEventListener('watchroom:reply', onReply)
    document.dispatchEvent(
      new CustomEvent('watchroom:cmd', { detail: JSON.stringify({ id, op: 'seek', ms }) }),
    )
    setTimeout(() => {
      document.removeEventListener('watchroom:reply', onReply)
      resolve(false)
    }, 2000)
  })
}

/** Site adapter: an HTML5 video plus site specific seek, rate and ad handling. */
export class SiteAdapter implements PlayerAdapter {
  readonly id: string
  readonly rate: RateCapability
  private readonly base: Html5Adapter

  constructor(
    private readonly site: SiteDef | null,
    readonly video: HTMLVideoElement,
  ) {
    this.base = new Html5Adapter(video, site?.id ?? 'html5')
    this.id = site?.id ?? 'html5'
    // Rate nudging is avoided where seeks go through a site API; those sites correct with seeks.
    this.rate = site?.mainWorldSeek ? 'none' : 'continuous'
  }

  getPosition(): number {
    return this.base.getPosition()
  }
  isPaused(): boolean {
    return this.base.isPaused()
  }
  isBuffering(): boolean {
    return this.base.isBuffering()
  }
  isAdActive(): boolean {
    return this.site?.adSelector ? document.querySelector(this.site.adSelector) !== null : false
  }
  play(): Promise<void> {
    return this.base.play()
  }
  pause(): void {
    this.base.pause()
  }
  async seek(ms: number): Promise<void> {
    if (this.site?.mainWorldSeek) {
      // Never assign currentTime here: Netflix treats that as tampering (error M7375).
      await mainWorldSeek(ms)
      return
    }
    await this.base.seek(ms)
  }
  setRate(rate: number): void {
    if (this.rate === 'continuous') this.base.setRate(rate)
  }
  setVolume(v: number): void {
    this.video.volume = v
  }
  on(event: PlayerEvent, cb: () => void): () => void {
    return this.base.on(event, cb)
  }
  dispose(): void {
    this.base.dispose()
  }
}
