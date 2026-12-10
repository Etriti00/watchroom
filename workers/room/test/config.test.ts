import { describe, expect, it } from 'vitest'
import { positiveNumberVar } from '../src/config'

describe('positiveNumberVar', () => {
  it('uses the default when unset or empty', () => {
    expect(positiveNumberVar(undefined, 30_000, 'HOST_GRACE_MS')).toBe(30_000)
    expect(positiveNumberVar('', 30_000, 'HOST_GRACE_MS')).toBe(30_000)
  })
  it('accepts positive numbers', () => {
    expect(positiveNumberVar('2000', 30_000, 'HOST_GRACE_MS')).toBe(2000)
    expect(positiveNumberVar('0.5', 1, 'RATE_LIMIT_SCALE')).toBe(0.5)
  })
  it('refuses values that would disable a limit or timer', () => {
    for (const bad of ['abc', '0', '-1', 'Infinity', '30s'])
      expect(() => positiveNumberVar(bad, 1, 'MAX_MEMBERS_EVER')).toThrow(/MAX_MEMBERS_EVER/)
  })
})
