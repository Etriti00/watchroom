import { describe, expect, it } from 'vitest'
import {
  creationGate,
  isLocal,
  logSalt,
  overridesSetOutsideLocal,
  positiveNumberVar,
  readinessProblems,
  testOverride,
} from '../src/config'

const CODE = 'c'.repeat(16)
const PROBE = 'p'.repeat(16)
const SALT = 's'.repeat(32)
const prod = { ENVIRONMENT: 'production', CREATE_CODE: CODE, LOG_SALT: SALT }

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

describe('isLocal', () => {
  it('is true only for the exact value local', () => {
    expect(isLocal({ ENVIRONMENT: 'local' })).toBe(true)
    for (const v of [undefined, '', 'Local', 'local ', 'staging', 'production'])
      expect(isLocal({ ENVIRONMENT: v })).toBe(false)
  })
})

describe('test overrides', () => {
  it('apply in local', () => {
    expect(
      testOverride({ ENVIRONMENT: 'local', HOST_GRACE_MS: '2000' }, 'HOST_GRACE_MS', 30_000),
    ).toBe(2000)
  })
  it('are ignored outside local, including when ENVIRONMENT is missing', () => {
    expect(testOverride({ HOST_GRACE_MS: '2000' }, 'HOST_GRACE_MS', 30_000)).toBe(30_000)
    expect(testOverride({ ...prod, RATE_LIMIT_SCALE: '100' }, 'RATE_LIMIT_SCALE', 1)).toBe(1)
    // A malformed value cannot crash production either: it is never parsed there.
    expect(testOverride({ ...prod, RATE_LIMIT_SCALE: 'oops' }, 'RATE_LIMIT_SCALE', 1)).toBe(1)
  })
  it('are named when set outside local', () => {
    expect(
      overridesSetOutsideLocal({ ...prod, RATE_LIMIT_SCALE: '100', DEAD_PEER_MS: '' }),
    ).toEqual(['RATE_LIMIT_SCALE'])
    expect(overridesSetOutsideLocal({ ENVIRONMENT: 'local', RATE_LIMIT_SCALE: '100' })).toEqual([])
  })
})

describe('logSalt', () => {
  it('needs at least 32 characters', () => {
    expect(logSalt({ LOG_SALT: SALT })).toBe(SALT)
    expect(logSalt({ LOG_SALT: 's'.repeat(31) })).toBeNull()
    expect(logSalt({})).toBeNull()
  })
})

describe('creationGate', () => {
  it('fails closed outside local when CREATE_CODE is missing or short', async () => {
    expect(await creationGate({}, '')).toBe('misconfigured')
    expect(await creationGate({ CREATE_CODE: CODE.slice(1) }, CODE.slice(1))).toBe('misconfigured')
    expect(await creationGate({ ENVIRONMENT: 'staging', CREATE_CODE: '' }, '')).toBe(
      'misconfigured',
    )
  })
  it('accepts the creation code and refuses anything else', async () => {
    expect(await creationGate(prod, CODE)).toBe('allow')
    expect(await creationGate(prod, '')).toBe('deny')
    expect(await creationGate(prod, CODE + 'x')).toBe('deny')
  })
  it('accepts a valid probe code next to the creation code', async () => {
    const env = { ...prod, PROBE_CODE: PROBE }
    expect(await creationGate(env, PROBE)).toBe('allow')
    expect(await creationGate(env, CODE)).toBe('allow')
    // Neither secret is accepted as the other with a different length.
    expect(await creationGate(env, PROBE.slice(1))).toBe('deny')
    expect(await creationGate(env, CODE + CODE)).toBe('deny')
  })
  it('never matches an absent, empty or short probe code', async () => {
    expect(await creationGate(prod, '')).toBe('deny')
    expect(await creationGate({ ...prod, PROBE_CODE: '' }, '')).toBe('deny')
    const short = 'p'.repeat(15)
    expect(await creationGate({ ...prod, PROBE_CODE: short }, short)).toBe('deny')
  })
  it('stays open in local with an empty CREATE_CODE', async () => {
    expect(await creationGate({ ENVIRONMENT: 'local' }, '')).toBe('allow')
    expect(await creationGate({ ENVIRONMENT: 'local', CREATE_CODE: '' }, 'anything')).toBe('allow')
  })
  it('enforces a configured code in local too', async () => {
    const env = { ENVIRONMENT: 'local', CREATE_CODE: 'abc' }
    expect(await creationGate(env, 'abc')).toBe('allow')
    expect(await creationGate(env, 'abd')).toBe('deny')
  })
})

describe('readinessProblems', () => {
  it('is empty for a complete production config and in local', () => {
    expect(readinessProblems(prod)).toEqual([])
    expect(readinessProblems({ ...prod, PROBE_CODE: PROBE })).toEqual([])
    expect(readinessProblems({ ENVIRONMENT: 'local' })).toEqual([])
  })
  it('names each missing or invalid setting, never its value', () => {
    expect(readinessProblems({})).toEqual(['LOG_SALT', 'CREATE_CODE'])
    expect(readinessProblems({ ...prod, PROBE_CODE: 'short', HOST_GRACE_MS: '1' })).toEqual([
      'PROBE_CODE',
      'HOST_GRACE_MS',
    ])
  })
})
