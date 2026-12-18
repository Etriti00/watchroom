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

function isPrivateHost(host: string): boolean {
  // Public media is served by name. Refusing every IP literal also covers private ranges.
  if (host.startsWith('[') || /^\d+\.\d+\.\d+\.\d+$/.test(host)) return true
  const name = host.replace(/\.$/, '')
  return !name.includes('.') || /\.(localhost|local|internal|lan|home|arpa)$/.test(name)
}

/**
 * Whether a detected URL is safe to show to other people. Any query string or fragment is refused,
 * not just known token names: signing parameters vary by CDN, and a missed one would leak the
 * host's access. Long opaque path segments are refused too, since some CDNs sign in the path.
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
  if (isPrivateHost(u.hostname)) return { ok: false, reason: 'private_host' }
  const segments = u.pathname.split('/')
  const signedPath = segments.some((s) => /[=~;]/.test(s) || /^[A-Za-z0-9_-]{40,}$/.test(s))
  if (u.username || u.password || u.search || u.hash || signedPath)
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

/** `probe` must load the URL without the host's cookies, headers or referrer. */
export async function planTier(
  d: Detection,
  probe: (url: string, format: DirectFormat) => Promise<boolean>,
): Promise<TierPlan> {
  if (d.encrypted) return { tier: 'cobrowse', reason: 'drm', direct: null, directBlocked: null }
  const check = checkDirectUrl(d.mediaUrl)
  if (!check.ok)
    return { tier: 'capture', reason: 'default', direct: null, directBlocked: check.reason }
  // A probe that throws (network, CORS) means guests could not play it either.
  const playable = await probe(check.url, check.format).catch(() => false)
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
