import { describe, expect, it } from 'vitest'
import { connectSrc, exactOrigin, renderHeaders } from '../lib/csp'

describe('exactOrigin (F11)', () => {
  const ok = (v: string, t: 'production' | 'e2e' = 'production') => exactOrigin('APP_ORIGIN', v, t)
  it('accepts exact https origins', () => {
    expect(ok('https://watch.example')).toBe('https://watch.example')
    expect(ok('https://watch.example:8443')).toBe('https://watch.example:8443')
  })
  it.each([
    ['empty', ''],
    ['stray space', 'https://watch.example '],
    ['semicolon', 'https://watch.example;worker-src'],
    ['comma', 'https://a,b'],
    ['dollar and quote', "https://a$'b"],
    ['newline', 'https://watch.example\nX-Evil: 1'],
    ['path', 'https://watch.example/app'],
    ['trailing slash', 'https://watch.example/'],
    ['http outside e2e', 'http://127.0.0.1:8788'],
    ['not a URL', 'watch.example'],
  ])('rejects %s', (_label, value) => {
    expect(() => ok(value)).toThrow(/APP_ORIGIN/)
  })
  it('lets only the e2e build use http, and only on loopback', () => {
    expect(ok('http://127.0.0.1:8788', 'e2e')).toBe('http://127.0.0.1:8788')
    expect(ok('http://localhost:5173', 'e2e')).toBe('http://localhost:5173')
    expect(() => ok('http://watch.example', 'e2e')).toThrow(/APP_ORIGIN/)
  })
})

describe('connectSrc and renderHeaders (F11)', () => {
  it('names the socket origins exactly and keeps https: for pasted media', () => {
    expect(connectSrc('https://watch.example', 'https://lk.example')).toBe(
      "'self' wss://watch.example wss://lk.example https:",
    )
    expect(connectSrc('http://127.0.0.1:8788', 'http://127.0.0.1:7880')).toBe(
      "'self' ws://127.0.0.1:8788 ws://127.0.0.1:7880 http://127.0.0.1:7880 https:",
    )
  })
  it('fails the build without both settings, naming the missing one', () => {
    expect(() => renderHeaders('x __CONNECT_SRC__', { APP_ORIGIN: 'https://a.example' })).toThrow(
      /LIVEKIT_ORIGIN/,
    )
    expect(() =>
      renderHeaders('x __CONNECT_SRC__', { LIVEKIT_ORIGIN: 'https://a.example' }),
    ).toThrow(/APP_ORIGIN/)
  })
  it('substitutes the placeholder', () => {
    expect(
      renderHeaders('connect-src __CONNECT_SRC__;', {
        APP_ORIGIN: 'https://watch.example',
        LIVEKIT_ORIGIN: 'https://lk.example',
      }),
    ).toBe("connect-src 'self' wss://watch.example wss://lk.example https:;")
  })
})
