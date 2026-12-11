/**
 * Web CSP for the built app (hardening 6.6, F11). The socket origins are written into
 * `connect-src` exactly, so every value is validated as a bare origin before it reaches a header:
 * a stray space, semicolon or newline would otherwise add directives or headers.
 */
export type CspTarget = 'production' | 'e2e'

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]'])
/**
 * Scheme, a DNS name or bracketed IPv6 address, optional port. The URL standard allows `;`, `,`,
 * `$` and quotes in a host, which would end or extend a CSP directive, so the parse alone is not
 * enough (security review of #25).
 */
const ORIGIN_SHAPE = /^https?:\/\/([a-z0-9-]+(\.[a-z0-9-]+)*|\[[0-9a-f:.]+\])(:[0-9]{1,5})?$/

export function exactOrigin(name: string, value: string | undefined, target: CspTarget): string {
  let url: URL
  try {
    url = new URL(value ?? '')
  } catch {
    throw new Error(`${name} must be an origin such as https://watch.example`)
  }
  if (url.origin !== value || !ORIGIN_SHAPE.test(value)) {
    throw new Error(`${name} must be an exact origin, without a path`)
  }
  const local = target === 'e2e' && url.protocol === 'http:' && LOOPBACK.has(url.hostname)
  if (url.protocol !== 'https:' && !local) {
    throw new Error(`${name} must use https (http only for the e2e build on loopback)`)
  }
  return value
}

/** `connect-src` sources: the app and LiveKit as socket origins, plus https: for pasted media. */
export function connectSrc(app: string, livekit: string): string {
  const ws = (origin: string) => origin.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:')
  // LiveKit's client also calls its server over plain HTTP; https: already covers secure ones.
  const lkHttp = livekit.startsWith('http:') ? [livekit] : []
  return ["'self'", ws(app), ws(livekit), ...lkHttp, 'https:'].join(' ')
}

/** Fills `__CONNECT_SRC__` in the headers template, or fails naming the bad setting. */
export function renderHeaders(
  template: string,
  env: { APP_ORIGIN?: string; LIVEKIT_ORIGIN?: string; WEB_BUILD_TARGET?: string },
): string {
  const target: CspTarget = env.WEB_BUILD_TARGET === 'e2e' ? 'e2e' : 'production'
  const app = exactOrigin('APP_ORIGIN', env.APP_ORIGIN, target)
  const livekit = exactOrigin('LIVEKIT_ORIGIN', env.LIVEKIT_ORIGIN, target)
  if (!template.includes('__CONNECT_SRC__'))
    throw new Error('headers template lacks __CONNECT_SRC__')
  // A replacer function, so `$` sequences in a value are never read as replacement patterns.
  const src = connectSrc(app, livekit)
  return template.replace('__CONNECT_SRC__', () => src)
}
