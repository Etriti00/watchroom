import { describe, expect, it } from 'vitest'
import { parseServerFrame } from '../src/index.js'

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
