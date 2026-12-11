import { describe, expect, it } from 'vitest'
import { versionFromTag, versionMatching } from '../release-version'

describe('versionFromTag (hardening 17m)', () => {
  it('reads the version from a release tag', () => {
    expect(versionFromTag('ext-v1.2.3')).toBe('1.2.3')
    expect(versionFromTag('ext-v10.0.42')).toBe('10.0.42')
  })
  it.each([
    'v1.2.3',
    'ext-v1.2',
    'ext-v1.2.3-beta',
    'ext-v1.2.3 ',
    ' ext-v1.2.3',
    'ext-v1.2.3\n',
    'ext-v1.2.3;rm -rf /',
    'ext-v$(id).2.3',
    'ext-v1.2.x',
    '',
  ])('rejects %j', (tag) => {
    expect(() => versionFromTag(tag)).toThrow(/ext-v1\.2\.3/)
  })
})

describe('versionMatching', () => {
  it('passes when the tag equals the package version', () => {
    expect(versionMatching('ext-v0.1.0', '0.1.0')).toBe('0.1.0')
  })
  it('fails naming both versions when they differ', () => {
    expect(() => versionMatching('ext-v0.2.0', '0.1.0')).toThrow(/0\.2\.0.*0\.1\.0/)
  })
})
