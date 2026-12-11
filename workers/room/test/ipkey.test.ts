import { describe, expect, it } from 'vitest'
import { hashSourceKey, ipKey } from '../src/ipkey'

describe('ipKey (hardening 3.4 F2 and F7)', () => {
  it('keeps an IPv4 address as is', () => {
    expect(ipKey('203.0.113.7')).toBe('203.0.113.7')
  })

  it('gives two IPv6 addresses in one /64 the same key', () => {
    expect(ipKey('2001:db8:1:2:aaaa::1')).toBe(ipKey('2001:db8:1:2:ffff:eeee:dddd:cccc'))
  })

  it('gives different /64 prefixes different keys', () => {
    expect(ipKey('2001:db8:1:2::1')).not.toBe(ipKey('2001:db8:1:3::1'))
  })

  it('agrees on compressed and expanded forms, and on case', () => {
    expect(ipKey('2001:db8::1')).toBe(ipKey('2001:0DB8:0000:0000:0000:0000:0000:0001'))
    expect(ipKey('::1')).toBe(ipKey('0:0:0:0:0:0:0:1'))
  })

  it('treats an IPv4 mapped IPv6 address as the IPv4 address', () => {
    expect(ipKey('::ffff:203.0.113.7')).toBe(ipKey('203.0.113.7'))
    expect(ipKey('::FFFF:203.0.113.7')).toBe('203.0.113.7')
  })

  it('passes anything else through unchanged, so it still limits as one source', () => {
    expect(ipKey('local')).toBe('local')
  })
})

describe('hashSourceKey', () => {
  it('is 12 hex characters, stable, keyed by the salt, and differs between keys', async () => {
    const a = await hashSourceKey(ipKey('203.0.113.7'), 'salt-one')
    expect(a).toMatch(/^[0-9a-f]{12}$/)
    expect(await hashSourceKey('203.0.113.7', 'salt-one')).toBe(a)
    expect(await hashSourceKey('203.0.113.8', 'salt-one')).not.toBe(a)
    expect(await hashSourceKey('203.0.113.7', 'salt-two')).not.toBe(a)
  })
})

describe('requestSource', () => {
  it('honors x-test-source only in local mode', async () => {
    const { requestSource } = await import('../src/ipkey')
    expect(requestSource(undefined, 'a', true)).toBe('test:a')
    expect(requestSource('203.0.113.7', 'a', false)).toBe('203.0.113.7')
    expect(requestSource(undefined, 'a', false)).toBe('local')
    expect(requestSource('2001:db8:1:2::9', undefined, false)).toBe('2001:db8:1:2::/64')
  })
})

describe('member pass (security review of #24)', () => {
  it('equals the token hash the room stores, so the room can recognize it', async () => {
    const { memberPass } = await import('@watchroom/protocol')
    const { sha256 } = await import('../src/util')
    expect(await memberPass('a-member-token')).toBe(await sha256('a-member-token'))
  })

  it('is offered and read back as a subprotocol, and malformed passes are dropped', async () => {
    const { readWsProtocols, wsProtocols, memberPass } = await import('@watchroom/protocol')
    const pass = await memberPass('t')
    expect(readWsProtocols(wsProtocols(pass).join(', '))).toEqual({ offered: true, pass })
    expect(readWsProtocols('watchroom')).toEqual({ offered: true, pass: null })
    expect(readWsProtocols(null)).toEqual({ offered: false, pass: null })
    expect(readWsProtocols('watchroom, wr.pass.short')).toEqual({ offered: true, pass: null })
    expect(wsProtocols('not a pass')).toEqual(['watchroom'])
  })
})
