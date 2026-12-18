import { describe, expect, it } from 'vitest'
import { parseClientFrame, parseServerFrame } from '../src/index.js'

const error = (code: string) =>
  JSON.stringify({ t: 'error', code, msg: 'Hello timeout.', ref: 'hello' })

describe('parseServerFrame', () => {
  it('parses a hello timeout error with its own code (issue #23)', () => {
    expect(parseServerFrame(error('hello_timeout'))).toEqual({
      t: 'error',
      code: 'hello_timeout',
      msg: 'Hello timeout.',
      ref: 'hello',
    })
  })

  // A client older than the server drops the whole frame and changes nothing; the close code that
  // follows is what it acts on. A new error code is safe to add only because of this.
  it('drops an error with a code this version does not know, instead of throwing', () => {
    expect(parseServerFrame(error('a_code_from_a_newer_server'))).toBeNull()
  })
})

describe('parseClientFrame ctl rate', () => {
  const ctl = (r: unknown) => JSON.stringify({ t: 'ctl', id: 'c1', a: 'rate', r, br: 0 })

  it('accepts r at the boundaries and in between', () => {
    for (const r of [0.25, 1.5, 2]) {
      const parsed = parseClientFrame(ctl(r))
      expect(parsed).not.toBeNull()
      expect(parsed?.t).toBe('ctl')
      expect((parsed as { r?: number } | null)?.r).toBe(r)
    }
  })

  it('rejects r outside the range and non numbers', () => {
    for (const r of [0.2, 2.1, NaN, 'fast']) {
      expect(parseClientFrame(ctl(r))).toBeNull()
    }
  })
})
