/**
 * Decides how a detected video can reach the room. Detection only ever suggests: the first URL on
 * a page is often an ad, a dead mirror or a link tied to the host's session, so tab capture is the
 * default and a direct link is offered only after a clean check, for the host to confirm.
 */
export type DirectFormat = 'mp4' | 'webm' | 'hls' | 'dash'

/** Why a detected URL must not be shared with guests. */
export type DirectBlock =
  'no_url' | 'not_https' | 'private_host' | 'credentials_in_url' | 'unknown_format' | 'probe_failed'

export type DirectCheck =
  { ok: true; url: string; format: DirectFormat } | { ok: false; reason: DirectBlock }

const FORMATS: Record<string, DirectFormat> = {
  mp4: 'mp4',
  webm: 'webm',
  m3u8: 'hls',
  mpd: 'dash',
}

/** Names that resolve to the viewer's own machine or network, or to an address in the name. */
const PRIVATE_NAME =
  /(?:^|\.)(?:localhost|local|localdomain|internal|intranet|private|corp|lan|home|arpa|fritz\.box|ts\.net|plex\.direct|nip\.io|sslip\.io|xip\.io|localtest\.me|lvh\.me|lacolhost\.com|traefik\.me|test|ip|router\.asus\.com|routerlogin\.net)$/

/** A name check only: it cannot see where DNS points, so the player must not rely on it alone. */
function isPrivateHost(host: string): boolean {
  // Public media is served by name. Refusing every IP literal also covers private ranges.
  if (host.startsWith('[')) return true
  const name = host.replace(/\.$/, '')
  if (/(?:^|[.-])\d{1,3}(?:[.-]\d{1,3}){3}(?:[.-]|$)/.test(name)) return true
  return !name.includes('.') || PRIVATE_NAME.test(name)
}

const UUID = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i

/** Words that mix letters and digits but are ordinary: `1080p60fps`, `episode12`, `Season1`. */
const ORDINARY_MIX =
  /^(?:\d{3,4}p\d{0,3}(?:fps)?|[a-z]+\d{1,4}p?|[A-Z]+\d{1,4}|(?:[A-Z][a-z]{2,})+\d{1,4}p?)$/

/**
 * Whether a path part could be a signature or token rather than a name. It must look like an
 * ordinary name to pass: unknown shapes are refused, because only a false pass leaks access.
 */
function mayCarryAccess(segment: string, isFile: boolean): boolean {
  let s: string
  try {
    s = decodeURIComponent(segment)
  } catch {
    return true
  }
  if (!(isFile ? /^[A-Za-z0-9._ -]{1,100}$/ : /^[A-Za-z0-9._ -]{0,32}$/).test(s)) return true
  if (UUID.test(s)) return true
  return s.split(/[._ -]/).some((w) => {
    if (w.length >= 24 || /^\d{10,}$/.test(w)) return true
    if (!/\d/.test(w) || !/[a-z]/i.test(w)) return false
    if (w.length < 16 && ORDINARY_MIX.test(w)) return false
    return w.length >= 8 || (/[a-z]/.test(w) && /[A-Z]/.test(w))
  })
}

/**
 * Whether a detected URL is safe to show to other people. Any query string or fragment is refused,
 * not just known token names: signing parameters vary by CDN, and a missed one would leak the
 * host's access. Path parts that do not look like names are refused too: some CDNs sign in the path.
 * A refused URL is never worth logging or sending; only the reason is.
 */
export function checkDirectUrl(raw: string | null): DirectCheck {
  if (!raw) return { ok: false, reason: 'no_url' }
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return { ok: false, reason: 'no_url' }
  }
  if (u.protocol === 'blob:' || u.protocol === 'data:') return { ok: false, reason: 'no_url' }
  if (u.protocol !== 'https:') return { ok: false, reason: 'not_https' }
  // A custom port usually means a home server.
  if (u.port || isPrivateHost(u.hostname)) return { ok: false, reason: 'private_host' }
  // Some sites give each session its own host name.
  const signedHost = UUID.test(u.hostname) || /[0-9a-f]{16}/.test(u.hostname)
  const segments = u.pathname.split('/')
  const signedPath = segments.some((s, i) => mayCarryAccess(s, i === segments.length - 1))
  if (u.username || u.password || u.search || u.hash || signedHost || signedPath)
    return { ok: false, reason: 'credentials_in_url' }
  const ext = segments
    .at(-1)
    ?.match(/\.([a-z0-9]+)$/i)?.[1]
    ?.toLowerCase()
  const format = ext === undefined ? undefined : FORMATS[ext]
  if (!format) return { ok: false, reason: 'unknown_format' }
  return { ok: true, url: u.toString(), format }
}

export interface Detection {
  /** The element's or manifest's URL as seen on the host's page; null when hidden. */
  mediaUrl: string | null
  /** The page uses encrypted media (EME), so capture would show a black picture. */
  encrypted: boolean
}

export type Tier = 'capture' | 'cobrowse'

export interface TierPlan {
  /** What the host's main button does. */
  tier: Tier
  reason: 'default' | 'drm'
  /** An extra choice the host may confirm. Never started automatically. */
  direct: { url: string; format: DirectFormat } | null
  directBlocked: DirectBlock | null
}

/**
 * `probe` must load the URL without the host's cookies, headers or referrer, and must fail on any
 * redirect. For HLS and DASH it must also run every URL in the manifest through `checkDirectUrl`.
 * It still uses the host's IP address, so a link tied to that address can pass and then fail for
 * guests: their players must report that.
 */
export async function planTier(
  d: Detection,
  probe: (url: string, format: DirectFormat) => Promise<boolean>,
): Promise<TierPlan> {
  if (d.encrypted) return { tier: 'cobrowse', reason: 'drm', direct: null, directBlocked: null }
  const check = checkDirectUrl(d.mediaUrl)
  if (!check.ok)
    return { tier: 'capture', reason: 'default', direct: null, directBlocked: check.reason }
  let playable = false
  try {
    playable = await probe(check.url, check.format)
  } catch {
    // Network and CORS errors mean guests could not play it either; capture still works.
  }
  return playable
    ? {
        tier: 'capture',
        reason: 'default',
        direct: { url: check.url, format: check.format },
        directBlocked: null,
      }
    : { tier: 'capture', reason: 'default', direct: null, directBlocked: 'probe_failed' }
}

export interface CaptureFacts {
  surface: 'browser' | 'window' | 'monitor' | 'unknown'
  hasAudio: boolean
  /** Null until enough frames were sampled to tell. */
  black: boolean | null
}

export type CaptureIssue = 'black_picture' | 'no_tab_audio' | 'no_audio_for_surface'

/**
 * What is wrong with a share that did start, most serious first. Tab audio is dependable in
 * Chromium; window and screen audio depend on the OS and browser, so the advice differs.
 */
export function captureIssues(f: CaptureFacts): CaptureIssue[] {
  const issues: CaptureIssue[] = []
  if (f.black === true) issues.push('black_picture')
  if (!f.hasAudio) issues.push(f.surface === 'browser' ? 'no_tab_audio' : 'no_audio_for_surface')
  return issues
}
