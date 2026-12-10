/**
 * Site registry: the single source of truth for supported hosts, media identity and canonical URLs.
 * Manifest host permissions and content script matches are generated from it.
 */
export interface SiteDef {
  id: 'youtube' | 'netflix' | 'disney' | 'prime' | 'hulu' | 'max' | 'crunchyroll'
  name: string
  hosts: string[]
  /** Extract a stable content id from the page URL, or null if this page is not a title. */
  contentId(url: URL): string | null
  /** Build the canonical title URL locally from a validated id. Never from server data. */
  canonicalUrl(id: string): string
  idPattern: RegExp
  /** Use the main world bridge for seeking (Netflix rejects currentTime assignment). */
  mainWorldSeek?: boolean
  /** Selector whose presence means an ad is playing. */
  adSelector?: string
  videoSelector?: string
}

export const SITES: SiteDef[] = [
  {
    id: 'youtube',
    name: 'YouTube',
    hosts: ['www.youtube.com', 'm.youtube.com'],
    contentId: (u) => (u.pathname === '/watch' ? u.searchParams.get('v') : null),
    canonicalUrl: (id) => `https://www.youtube.com/watch?v=${id}`,
    idPattern: /^[A-Za-z0-9_-]{11}$/,
    adSelector: '#movie_player.ad-showing',
    videoSelector: 'video.html5-main-video',
  },
  {
    id: 'netflix',
    name: 'Netflix',
    hosts: ['www.netflix.com'],
    contentId: (u) => u.pathname.match(/^\/watch\/(\d+)/)?.[1] ?? null,
    canonicalUrl: (id) => `https://www.netflix.com/watch/${id}`,
    idPattern: /^\d{1,12}$/,
    mainWorldSeek: true,
  },
  {
    id: 'disney',
    name: 'Disney+',
    hosts: ['www.disneyplus.com'],
    contentId: (u) => u.pathname.match(/\/(?:video|play)\/([A-Za-z0-9-]{8,64})/)?.[1] ?? null,
    canonicalUrl: (id) => `https://www.disneyplus.com/play/${id}`,
    idPattern: /^[A-Za-z0-9-]{8,64}$/,
  },
  {
    id: 'prime',
    name: 'Prime Video',
    hosts: ['www.primevideo.com', 'www.amazon.com'],
    contentId: (u) => u.pathname.match(/\/(?:detail|dp)\/([A-Za-z0-9]{10,20})/)?.[1] ?? null,
    canonicalUrl: (id) => `https://www.primevideo.com/detail/${id}`,
    idPattern: /^[A-Za-z0-9]{10,20}$/,
    adSelector: '.atvwebplayersdk-ad-timer',
  },
  {
    id: 'hulu',
    name: 'Hulu',
    hosts: ['www.hulu.com'],
    contentId: (u) => u.pathname.match(/^\/watch\/([a-f0-9-]{36})/)?.[1] ?? null,
    canonicalUrl: (id) => `https://www.hulu.com/watch/${id}`,
    idPattern: /^[a-f0-9-]{36}$/,
    adSelector: '.AdUnitView',
  },
  {
    id: 'max',
    name: 'Max',
    hosts: ['play.max.com', 'www.max.com', 'play.hbomax.com'],
    contentId: (u) =>
      u.pathname.match(/\/video\/watch\/([A-Za-z0-9-]+\/[A-Za-z0-9-]+)/)?.[1]?.replace('/', '.') ??
      null,
    canonicalUrl: (id) => `https://play.max.com/video/watch/${id.replace('.', '/')}`,
    idPattern: /^[A-Za-z0-9-]+\.[A-Za-z0-9-]+$/,
  },
  {
    id: 'crunchyroll',
    name: 'Crunchyroll',
    hosts: ['www.crunchyroll.com', 'static.crunchyroll.com'],
    contentId: (u) => u.pathname.match(/\/watch\/([A-Z0-9]{6,12})/)?.[1] ?? null,
    canonicalUrl: (id) => `https://www.crunchyroll.com/watch/${id}`,
    idPattern: /^[A-Z0-9]{6,12}$/,
  },
]

export const SITE_MATCHES = SITES.flatMap((s) => s.hosts.map((h) => `https://${h}/*`))

export function siteForUrl(url: URL): SiteDef | null {
  return SITES.find((s) => s.hosts.includes(url.hostname)) ?? null
}

export function mediaIdFor(site: SiteDef, id: string): string | null {
  return site.idPattern.test(id) ? `${site.id}:${id}` : null
}

/** Rebuild a title URL from a room media id, only for registered sites and valid ids. */
export function urlForMediaId(mediaId: string): { site: SiteDef; url: string } | null {
  const i = mediaId.indexOf(':')
  const site = SITES.find((s) => s.id === mediaId.slice(0, i))
  const id = mediaId.slice(i + 1)
  if (!site || !site.idPattern.test(id)) return null
  return { site, url: site.canonicalUrl(id) }
}
