/**
 * An in-memory log of media links a browser tab requested. Pure logic: no browser APIs, no I/O,
 * no console output. Links can contain secrets, so they are never logged, put in an error, or
 * returned for another tab.
 */
export type MediaLinkKind = 'manifest' | 'file'

export interface MediaLink {
  url: string
  kind: MediaLinkKind
  frameId: number
  at: number
}

/** Most links a tab may keep before the oldest ones are dropped. */
export const MAX_LINKS_PER_TAB = 20

/** Longer texts are refused before parsing. */
export const MAX_URL_LENGTH = 4096

/**
 * Classifies a URL by its lowercased pathname only. Query strings and host names never count.
 * Returns null for over-long, unparseable, or non-http(s) URLs.
 */
export function mediaLinkKind(url: string): MediaLinkKind | null {
  if (url.length > MAX_URL_LENGTH) return null
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
  const path = u.pathname.toLowerCase()
  if (path.endsWith('.m3u8') || path.endsWith('.mpd')) return 'manifest'
  if (path.endsWith('.mp4') || path.endsWith('.webm')) return 'file'
  return null
}

/**
 * Stores the media links each tab requested, newest first with manifests before files. The map is
 * private so JSON.stringify on the log gives '{}'.
 */
export class MediaRequestLog {
  readonly #tabs = new Map<number, Map<string, MediaLink>>()

  /**
   * Stores one link and returns true, or returns false and stores nothing when tabId is negative or
   * the URL is not a media link. The same URL in the same tab and frame is stored once: its "at" is
   * updated and it moves to newest. When a tab exceeds MAX_LINKS_PER_TAB links, the oldest file is
   * dropped first, then the oldest manifest.
   */
  record(tabId: number, frameId: number, url: string, at: number): boolean {
    const kind = tabId < 0 ? null : mediaLinkKind(url)
    if (kind === null) return false
    const links = this.#tabs.get(tabId) ?? new Map<string, MediaLink>()
    this.#tabs.set(tabId, links)
    const key = `${frameId} ${url}`
    // Deleting first moves a repeated link to the end: the map's order is oldest to newest.
    links.delete(key)
    links.set(key, { url, kind, frameId, at })
    if (links.size > MAX_LINKS_PER_TAB) {
      const keys = [...links.keys()]
      links.delete(keys.find((k) => links.get(k)?.kind === 'file') ?? keys[0]!)
    }
    return true
  }

  /** Returns that tab's links as fresh copies, newest first with manifests before files. */
  links(tabId: number): MediaLink[] {
    const newest = [...(this.#tabs.get(tabId)?.values() ?? [])].reverse().map((l) => ({ ...l }))
    return [
      ...newest.filter((l) => l.kind === 'manifest'),
      ...newest.filter((l) => l.kind === 'file'),
    ]
  }

  /** Removes the links of every tab. */
  clear(): void {
    this.#tabs.clear()
  }

  /** Removes every link of that tab. */
  clearTab(tabId: number): void {
    this.#tabs.delete(tabId)
  }

  /** Removes only that frame's links. frameId 0 clears the whole tab because the page navigated. */
  clearFrame(tabId: number, frameId: number): void {
    if (frameId === 0) return this.clearTab(tabId)
    const links = this.#tabs.get(tabId)
    for (const [key, link] of links ?? []) if (link.frameId === frameId) links?.delete(key)
  }
}
