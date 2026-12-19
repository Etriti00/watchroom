import type { MediaReport } from './media-message'

type Candidate = MediaReport['candidates'][number]

/** How soon a change is looked at. */
const SCAN_DELAY_MS = 400
/**
 * Looking for shadow roots asks the browser about nearly every element, 0.3 s on a page with
 * 50,000 of them. So that search runs in short slices, at most about 5 % of the time.
 */
const SLICE_MS = 4
const SLICE_GAP_MS = 80
/** Attaching a shadow root changes nothing an observer sees, so likely hosts are asked again. */
const RECHECK_MS = 1000
const FULL_SEARCH_EVERY = 15
const MAX_RECHECKED = 200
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

/** The built in elements that can have a shadow root (DOM standard, attachShadow). */
const SHADOW_HOSTS = new Set(
  'article aside blockquote body div footer h1 h2 h3 h4 h5 h6 header main nav p section span'.split(
    ' ',
  ),
)

/** An element's shadow root, closed ones included, through the extension only API. */
function shadowRootOf(el: Element): ShadowRoot | null {
  return el instanceof HTMLElement && (SHADOW_HOSTS.has(el.localName) || el.localName.includes('-'))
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
  private media = new Set<HTMLMediaElement>()
  private last = ''
  private scanTimer: ReturnType<typeof setTimeout> | undefined
  private searchTimer: ReturnType<typeof setTimeout> | undefined
  private recheckTimer: ReturnType<typeof setInterval> | undefined
  /** The page changed since the current search for shadow roots began. */
  private changed = false
  /** Custom elements without a shadow root so far. */
  private readonly hosts = new Set<Element>()

  private readonly observer = new MutationObserver(() => {
    this.schedule()
    this.search()
  })
  // A player can grow through CSS or scroll into view without any change to the page itself.
  private readonly sizes = new ResizeObserver(() => this.schedule())
  private readonly views = new IntersectionObserver(() => this.schedule(), {
    threshold: [0, 0.25, 0.5, 0.75, 1],
  })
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
    this.runSearch()
    let ticks = 0
    this.recheckTimer = setInterval(() => {
      if (document.hidden) return
      if (++ticks % FULL_SEARCH_EVERY === 0) this.search()
      this.recheckHosts()
    }, RECHECK_MS)
  }

  stop(): void {
    clearTimeout(this.scanTimer)
    clearTimeout(this.searchTimer)
    clearInterval(this.recheckTimer)
    this.scanTimer = this.searchTimer = undefined
    this.changed = false
    this.hosts.clear()
    this.observer.disconnect()
    this.sizes.disconnect()
    this.views.disconnect()
    this.media.clear()
    removeEventListener('resize', this.onMedia)
    for (const root of this.roots) this.unwatch(root)
    this.last = ''
  }

  /** The element a report named, while it is still on the page. */
  element(id: string): HTMLMediaElement | null {
    return [...this.media].find((el) => el.isConnected && this.ids.get(el) === id) ?? null
  }

  private watch(root: Document | ShadowRoot): void {
    if (this.roots.has(root)) return
    this.roots.add(root)
    this.observer.observe(root, { childList: true, subtree: true })
    // Media events do not bubble or leave a shadow root, so capture them in each one.
    for (const type of MEDIA_EVENTS) root.addEventListener(type, this.onMedia, true)
    this.schedule()
  }

  private unwatch(root: Document | ShadowRoot): void {
    for (const type of MEDIA_EVENTS) root.removeEventListener(type, this.onMedia, true)
    this.roots.delete(root)
  }

  /** Runs at most once per delay. Not a debounce: a page that never rests is still scanned. */
  private schedule(): void {
    this.scanTimer ??= setTimeout(() => {
      this.scanTimer = undefined
      this.scan()
    }, SCAN_DELAY_MS)
  }

  /** Searches for shadow roots soon, or once more after a search that is under way. */
  private search(): void {
    this.changed = true
    this.searchTimer ??= setTimeout(() => this.runSearch(), SCAN_DELAY_MS)
  }

  private runSearch(): void {
    this.changed = false
    const steps = this.walk(document)
    const slice = () => {
      const end = performance.now() + SLICE_MS
      while (performance.now() < end)
        if (steps.next().done) {
          this.searchTimer = undefined
          this.forgetRoots()
          if (this.changed) this.search()
          return
        }
      this.searchTimer = setTimeout(slice, SLICE_GAP_MS)
    }
    slice()
  }

  /** Visits every element of a root and of the shadow roots inside it, one per step. */
  private *walk(root: Document | ShadowRoot): Generator<void> {
    this.watch(root)
    for (const el of root.querySelectorAll('*')) {
      const shadow = shadowRootOf(el)
      if (shadow) yield* this.walk(shadow)
      else if (el.localName.includes('-') && this.hosts.size < MAX_RECHECKED) this.hosts.add(el)
      yield
    }
  }

  /** Looks straight into a late shadow root: a full search of a large page takes seconds. */
  private recheckHosts(): void {
    for (const el of this.hosts) {
      const shadow = shadowRootOf(el)
      if (shadow) {
        this.watch(shadow)
        // It can hold shadow roots of its own.
        this.search()
      }
      if (shadow || !el.isConnected) this.hosts.delete(el)
    }
  }

  /** Lets go of shadow roots that left the page. An observer can only drop everything at once. */
  private forgetRoots(): void {
    const gone = [...this.roots].filter((r) => r instanceof ShadowRoot && !r.host.isConnected)
    if (gone.length === 0) return
    gone.forEach((root) => this.unwatch(root))
    this.observer.disconnect()
    for (const root of this.roots) this.observer.observe(root, { childList: true, subtree: true })
  }

  private watchMedia(media: Set<HTMLMediaElement>): void {
    for (const el of this.media)
      if (!media.has(el)) {
        this.sizes.unobserve(el)
        this.views.unobserve(el)
      }
    for (const el of media)
      if (!this.media.has(el)) {
        this.sizes.observe(el)
        this.views.observe(el)
      }
    this.media = media
  }

  private scan(): void {
    const found = [...this.roots]
      .flatMap((root) => [...root.querySelectorAll<HTMLMediaElement>('video, audio')])
      .filter((el) => el.isConnected)
    this.watchMedia(new Set(found))
    // With many previews on a page, the ones that can be the main video must make the cut.
    const candidates = found
      .map((el) => this.measure(el))
      .sort((a, b) => Number(a.muted) - Number(b.muted) || b.visibleArea - a.visibleArea)
      .slice(0, MAX_CANDIDATES)
    // Without metadata an element has no duration, so it can never be the main video.
    const known = found.filter((el) => el.readyState >= HTMLMediaElement.HAVE_METADATA)
    const report: MediaReport = {
      kind: 'mediaReport',
      candidates,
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
