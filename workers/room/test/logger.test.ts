import { afterEach, describe, expect, it, vi } from 'vitest'
import { createLogger, errorFields, roomHash, sanitize } from '../src/logger'

const MARKERS = ['CHATMARKER_7f3a', 'https://media.example.test/secret.mp4', 'TOKENMARKER_9c2e']

afterEach(() => vi.restoreAllMocks())

describe('errorFields', () => {
  it('keeps the name and frames but never the message', () => {
    const err = new SyntaxError(`Unexpected token in JSON: "${MARKERS.join(' ')}"`)
    const out = JSON.stringify(errorFields(err))
    expect(errorFields(err).errName).toBe('SyntaxError')
    expect(errorFields(err).stack).toMatch(/^at /)
    for (const m of MARKERS) expect(out).not.toContain(m)
  })

  it('drops a multi line message whose later line looks like a frame', () => {
    const err = new Error(`first line\n    at ${MARKERS[0]} (evil.js:1:1)\nlast ${MARKERS[1]}`)
    const out = JSON.stringify(errorFields(err))
    for (const m of MARKERS.slice(0, 2)) expect(out).not.toContain(m)
    expect(errorFields(err).stack).toMatch(/^at /)
  })

  it('does not trust a name that carries data', () => {
    const err = new Error('x')
    err.name = `Bad ${MARKERS[2]}`
    expect(JSON.stringify(errorFields(err))).not.toContain(MARKERS[2])
    expect(errorFields(err).errName).toBe('Error')
  })

  it('drops a custom stack that does not start with the error header', () => {
    const err = new Error('boom')
    err.stack = `custom ${MARKERS[0]}\n    at somewhere (x.js:1:1)`
    expect(errorFields(err)).toEqual({ errName: 'Error' })
  })

  it('handles values that are not errors', () => {
    expect(errorFields(MARKERS[0])).toEqual({ errName: 'string' })
  })
})

describe('sanitize', () => {
  it('strips keys outside the allowlist and non scalar values', () => {
    const out = sanitize({
      requestId: 'r1',
      text: MARKERS[0],
      url: MARKERS[1],
      count: 2,
      keys: ['mode'],
      code: { nested: MARKERS[2] },
      reason: undefined,
    })
    expect(out).toEqual({ requestId: 'r1', count: 2, keys: ['mode'] })
  })
})

describe('createLogger', () => {
  it('writes one JSON line with service and bound fields', () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    createLogger('room-do', { roomHash: 'abcd' })
      .with({ connId: 'c1' })
      .info('ws.open', {
        requestId: 'r1',
        // Not allowlisted: must not appear even if a caller bypasses the type.
        ...({ name: MARKERS[0] } as object),
      })
    const line = JSON.parse(spy.mock.calls[0]![0] as string) as Record<string, unknown>
    expect(line).toMatchObject({
      level: 'info',
      service: 'room-do',
      event: 'ws.open',
      roomHash: 'abcd',
      connId: 'c1',
      requestId: 'r1',
    })
    expect(JSON.stringify(line)).not.toContain(MARKERS[0])
  })

  it('logs errors with where and safe fields on stderr', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    createLogger('room-worker').error('worker.route', new TypeError(MARKERS[1]))
    const line = JSON.parse(spy.mock.calls[0]![0] as string) as Record<string, unknown>
    expect(line).toMatchObject({
      level: 'error',
      event: 'error',
      where: 'worker.route',
      errName: 'TypeError',
    })
    expect(JSON.stringify(line)).not.toContain(MARKERS[1])
  })
})

describe('roomHash', () => {
  it('is the first 16 hex characters of HMAC-SHA256(salt, id)', async () => {
    const salt = 'x'.repeat(32)
    // Precomputed independently: hmac.new(b'x' * 32, b'do-id-1', sha256).hexdigest()[:16] in Python.
    const expected = '8ee2102e5e20105a'
    expect(await roomHash(salt, 'do-id-1')).toBe(expected)
    expect(await roomHash(salt, 'do-id-2')).not.toBe(expected)
  })

  it('is omitted without a valid salt', async () => {
    expect(await roomHash(null, 'do-id-1')).toBeUndefined()
  })
})
