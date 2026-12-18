import type { MediaReport } from './media-message'

type Candidate = MediaReport['candidates'][number]

/** Fast enough to find a video well within 2 s, slow enough not to load busy pages. */
const SCAN_DELAY_MS = 400
const MAX_CANDIDATES = 20
const MEDIA_EVENTS = [
  'loadedmetadata',
  'loadeddata',
  'durationchange',
  'play',
  'pause',
  'volumechange',
  'emptied',
  'encrypted',
] as const

/** A custom element's shadow root, closed ones included, through the extension only API. */
function shadowRootOf(el: Element): ShadowRoot | null {
  return el instanceof HTMLElement && el.localName.includes('-')
    ? browser.dom.openOrClosedShadowRoot(el)
    : null
}

function visibleArea(r: DOMRect): number {
  const w = Math.min(r.right, innerWidth) - Math.max(r.left, 0)
  const h = Math.min(r.bottom, innerHeight) - Math.max(r.top, 0)
  return w > 0 && h > 0 ? w * h : 0
}

/**
 * Finds the media elements of one frame and reports when something relevant changes. It reads
 * sizes and playback flags only: no URLs, page text, storage or cookies.
 */
export class MediaScanner {
  private readonly roots = new Set<Document | ShadowRoot>()
  private readonly ids = new WeakMap<HTMLMediaElement, string>()
  private readonly encrypted = new WeakSet<HTMLMediaElement>()
  private nextId = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private last = ''
  private readonly observer = new MutationObserver(() => this.schedule())
  private readonly onMedia = (ev: Event) => {
    if (ev.type === 'encrypted' && ev.target instanceof HTMLMediaElement)
      this.encrypted.add(ev.target)
    this.schedule()
  }

  constructor(private readonly report: (r: MediaReport) => void) {}

  start(): void {
    this.watch(document)
    addEventListener('resize', this.onMedia)
    this.scan()
  }

  stop(): void {
    this.observer.disconnect()
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    removeEventListener('resize', this.onMedia)
    for (const root of this.roots)
      for (const type of MEDIA_EVENTS) root.removeEventListener(type, this.onMedia, true)
    this.roots.clear()
    this.last = ''
  }

  private watch(root: Document | ShadowRoot): void {
    if (this.roots.has(root)) return
    this.roots.add(root)
    this.observer.observe(root, { childList: true, subtree: true })
    // Media events do not bubble or leave a shadow root, so capture them in each one.
    for (const type of MEDIA_EVENTS) root.addEventListener(type, this.onMedia, true)
  }

  /** Runs at most once per delay. Not a debounce: a page that never rests is still scanned. */
  private schedule(): void {
    this.timer ??= setTimeout(() => {
      this.timer = null
      this.scan()
    }, SCAN_DELAY_MS)
  }

  private collect(root: Document | ShadowRoot, found: HTMLMediaElement[]): void {
    this.watch(root)
    for (const el of root.querySelectorAll('*')) {
      if (el instanceof HTMLMediaElement) found.push(el)
      const shadow = shadowRootOf(el)
      if (shadow) this.collect(shadow, found)
    }
  }

  private scan(): void {
    const found: HTMLMediaElement[] = []
    this.collect(document, found)
    const media = found.slice(0, MAX_CANDIDATES)
    // Without metadata an element has no duration, so it can never be the main video.
    const known = found.filter((el) => el.readyState >= HTMLMediaElement.HAVE_METADATA)
    const report: MediaReport = {
      kind: 'mediaReport',
      candidates: media.map((el) => this.measure(el)),
      encrypted: found.some((el) => el.mediaKeys !== null || this.encrypted.has(el)),
      // Once a frame of the video is decoded, the page has set up its keys if it needs any.
      settled:
        known.length > 0 &&
        known.every((el) => el.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA),
    }
    const key = JSON.stringify(report)
    if (key === this.last) return
    this.last = key
    this.report(report)
  }

  private measure(el: HTMLMediaElement): Candidate {
    let id = this.ids.get(el)
    if (!id) this.ids.set(el, (id = String(this.nextId++)))
    const r = el.getBoundingClientRect()
    return {
      id,
      kind: el instanceof HTMLVideoElement ? 'video' : 'audio',
      width: Math.round(r.width),
      height: Math.round(r.height),
      visibleArea: Math.round(visibleArea(r)),
      muted: el.muted,
      volume: el.volume,
      paused: el.paused,
      duration: Number.isNaN(el.duration)
        ? 'unknown'
        : Number.isFinite(el.duration)
          ? Math.round(el.duration)
          : 'live',
      adActive: false,
    }
  }
}
