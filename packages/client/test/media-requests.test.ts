import { describe, expect, it } from 'vitest'
import type { MediaLink, MediaLinkKind } from '../src/media-requests'
import {
  MAX_LINKS_PER_TAB,
  MAX_URL_LENGTH,
  MediaRequestLog,
  mediaLinkKind,
} from '../src/media-requests'

function link(url: string, kind: MediaLinkKind, frameId = 0, at = 0): MediaLink {
  return { url, kind, frameId, at }
}

/** A valid .mp4 link with exactly `length` characters, so only its length can refuse it. */
function urlOfLength(length: number): string {
  const base = 'https://example.com/'
  const ext = '.mp4'
  return base + 'a'.repeat(length - base.length - ext.length) + ext
}

describe('mediaLinkKind', () => {
  it('treats .m3u8 and .mpd pathnames as manifests', () => {
    expect(mediaLinkKind('https://example.com/stream.m3u8')).toBe('manifest')
    expect(mediaLinkKind('https://example.com/stream.mpd')).toBe('manifest')
  })

  it('treats .mp4 and .webm pathnames as files', () => {
    expect(mediaLinkKind('https://example.com/video.mp4')).toBe('file')
    expect(mediaLinkKind('https://example.com/video.webm')).toBe('file')
  })

  it('matches upper case extensions', () => {
    expect(mediaLinkKind('https://example.com/stream.M3U8')).toBe('manifest')
    expect(mediaLinkKind('https://example.com/stream.MPD')).toBe('manifest')
    expect(mediaLinkKind('https://example.com/video.MP4')).toBe('file')
    expect(mediaLinkKind('https://example.com/video.WEBM')).toBe('file')
  })

  it('ignores extension-like names in the query string', () => {
    expect(mediaLinkKind('https://a.example/x?f=v.mp4')).toBeNull()
    expect(mediaLinkKind('https://a.example/page?f=stream.m3u8')).toBeNull()
  })

  it('ignores extension-like names in the host', () => {
    expect(mediaLinkKind('https://video.mp4.example.com/x')).toBeNull()
    expect(mediaLinkKind('https://stream.m3u8.example.com/x')).toBeNull()
  })

  it('refuses data: and blob: URLs', () => {
    expect(mediaLinkKind('data:application/vnd.apple.mpegurl,m3u8')).toBeNull()
    expect(mediaLinkKind('blob:https://example.com/x')).toBeNull()
  })

  it('refuses non-http protocols', () => {
    expect(mediaLinkKind('ftp://example.com/file.mp4')).toBeNull()
    expect(mediaLinkKind('file:///x.mp4')).toBeNull()
  })

  it('refuses unparseable text', () => {
    expect(mediaLinkKind('not a url')).toBeNull()
    expect(mediaLinkKind('')).toBeNull()
    expect(mediaLinkKind('://')).toBeNull()
  })

  it('accepts exactly MAX_URL_LENGTH characters', () => {
    const longest = urlOfLength(MAX_URL_LENGTH)
    expect(longest).toHaveLength(MAX_URL_LENGTH)
    expect(mediaLinkKind(longest)).toBe('file')
  })

  it('refuses one character over MAX_URL_LENGTH', () => {
    expect(mediaLinkKind(urlOfLength(MAX_URL_LENGTH + 1))).toBeNull()
  })

  it('returns null for anything else in the pathname', () => {
    expect(mediaLinkKind('https://example.com/video.avi')).toBeNull()
    expect(mediaLinkKind('https://example.com/stream')).toBeNull()
    expect(mediaLinkKind('https://example.com/')).toBeNull()
  })
})

describe('MediaRequestLog.record', () => {
  it('returns false for a negative tabId', () => {
    const log = new MediaRequestLog()
    expect(log.record(-1, 0, 'https://example.com/video.mp4', 1)).toBe(false)
    expect(log.links(-1)).toEqual([])
  })

  it('returns false and stores nothing for a non-media URL', () => {
    const log = new MediaRequestLog()
    expect(log.record(1, 0, 'https://example.com/page.html', 1)).toBe(false)
    expect(log.links(1)).toEqual([])
  })

  it('returns false for data: and blob: URLs', () => {
    const log = new MediaRequestLog()
    expect(log.record(1, 0, 'data:application/vnd.apple.mpegurl,m3u8', 1)).toBe(false)
    expect(log.record(1, 0, 'blob:https://example.com/x.mp4', 1)).toBe(false)
    expect(log.links(1)).toEqual([])
  })

  it('returns true and stores a media link', () => {
    const log = new MediaRequestLog()
    expect(log.record(1, 0, 'https://example.com/video.mp4', 100)).toBe(true)
    expect(log.links(1)).toEqual([link('https://example.com/video.mp4', 'file', 0, 100)])
  })

  it('stores the same URL in the same tab and frame once, updating at and moving to newest', () => {
    const log = new MediaRequestLog()
    log.record(1, 0, 'https://example.com/video.mp4', 100)
    log.record(1, 0, 'https://example.com/other.mp4', 200)
    log.record(1, 0, 'https://example.com/video.mp4', 300)
    const got = log.links(1)
    expect(got).toEqual([
      link('https://example.com/video.mp4', 'file', 0, 300),
      link('https://example.com/other.mp4', 'file', 0, 200),
    ])
    expect(got.length).toBe(2)
  })

  it('keeps the same URL in different frames separate', () => {
    const log = new MediaRequestLog()
    log.record(1, 1, 'https://example.com/video.mp4', 100)
    log.record(1, 2, 'https://example.com/video.mp4', 200)
    const got = log.links(1)
    expect(got.map((l) => l.frameId)).toEqual([2, 1])
  })

  it('keeps tabs separate', () => {
    const log = new MediaRequestLog()
    log.record(1, 0, 'https://example.com/a.mp4', 100)
    log.record(2, 0, 'https://example.com/b.mp4', 200)
    expect(log.links(1)).toEqual([link('https://example.com/a.mp4', 'file', 0, 100)])
    expect(log.links(2)).toEqual([link('https://example.com/b.mp4', 'file', 0, 200)])
  })

  it('drops the oldest file first when over the limit', () => {
    const log = new MediaRequestLog()
    const manifest = 'https://example.com/stream.m3u8'
    log.record(1, 0, manifest, 1)
    for (let i = 0; i < 25; i++) log.record(1, 0, `https://example.com/f${i}.mp4`, 10 + i)
    expect(log.links(1).length).toBe(MAX_LINKS_PER_TAB)
    const kinds = log.links(1).map((l) => l.kind)
    expect(kinds.filter((k) => k === 'file').length).toBe(MAX_LINKS_PER_TAB - 1)
    expect(kinds.filter((k) => k === 'manifest').length).toBe(1)
    const urls = log.links(1).map((l) => l.url)
    expect(urls).not.toContain('https://example.com/f0.mp4')
    expect(urls).toContain(manifest)
    expect(urls).toContain('https://example.com/f24.mp4')
  })

  it('drops the oldest manifest only when there is no file left', () => {
    const log = new MediaRequestLog()
    const manifests = Array.from({ length: 21 }, (_, i) => `https://example.com/m${i + 1}.mpd`)
    for (const [i, m] of manifests.entries()) log.record(1, 0, m, 10 + i)
    expect(log.links(1).length).toBe(MAX_LINKS_PER_TAB)
    const urls = log.links(1).map((l) => l.url)
    expect(urls).not.toContain('https://example.com/m1.mpd')
    expect(urls).toContain('https://example.com/m21.mpd')
    expect(urls.filter((u) => u.endsWith('.mp4')).length).toBe(0)
  })
})

describe('MediaRequestLog.links', () => {
  it('returns newest first with manifests before files', () => {
    const log = new MediaRequestLog()
    log.record(1, 0, 'https://example.com/f1.mp4', 100)
    log.record(1, 0, 'https://example.com/m1.m3u8', 200)
    log.record(1, 0, 'https://example.com/f2.mp4', 300)
    log.record(1, 0, 'https://example.com/m2.mpd', 400)
    const got = log.links(1)
    expect(got.map((l) => l.url)).toEqual([
      'https://example.com/m2.mpd',
      'https://example.com/m1.m3u8',
      'https://example.com/f2.mp4',
      'https://example.com/f1.mp4',
    ])
  })

  it('puts the later request first when two arrive in the same millisecond', () => {
    const log = new MediaRequestLog()
    log.record(1, 0, 'https://example.com/first.m3u8', 100)
    log.record(1, 0, 'https://example.com/second.m3u8', 100)
    expect(log.links(1).map((l) => l.url)).toEqual([
      'https://example.com/second.m3u8',
      'https://example.com/first.m3u8',
    ])
  })

  it('returns copies so the caller cannot mutate the log', () => {
    const log = new MediaRequestLog()
    log.record(1, 0, 'https://example.com/video.mp4', 100)
    const got = log.links(1)
    got[0]!.url = 'https://evil.com/leaked.mp4'
    got.push(link('https://evil.com/extra.mp4', 'file', 0, 999))
    expect(log.links(1)[0]!.url).toBe('https://example.com/video.mp4')
    expect(log.links(1)).toHaveLength(1)
  })

  it('returns an empty array for an unknown tab', () => {
    const log = new MediaRequestLog()
    expect(log.links(42)).toEqual([])
  })
})

describe('MediaRequestLog.clearTab', () => {
  it('removes every link of that tab', () => {
    const log = new MediaRequestLog()
    log.record(1, 0, 'https://example.com/a.mp4', 100)
    log.record(1, 1, 'https://example.com/b.mp4', 200)
    log.record(2, 0, 'https://example.com/c.mp4', 300)
    log.clearTab(1)
    expect(log.links(1)).toEqual([])
    expect(log.links(2)).toEqual([link('https://example.com/c.mp4', 'file', 0, 300)])
  })
})

describe('MediaRequestLog.clear', () => {
  it('removes the links of every tab', () => {
    const log = new MediaRequestLog()
    log.record(1, 0, 'https://example.com/a.mp4', 100)
    log.record(2, 0, 'https://example.com/b.mp4', 200)
    log.clear()
    expect([...log.links(1), ...log.links(2)]).toEqual([])
  })
})

describe('MediaRequestLog.clearFrame', () => {
  it('removes only the links of that frame', () => {
    const log = new MediaRequestLog()
    log.record(1, 0, 'https://example.com/page.mp4', 100)
    log.record(1, 1, 'https://example.com/frame1.mp4', 200)
    log.record(1, 2, 'https://example.com/frame2.mp4', 300)
    log.clearFrame(1, 1)
    const urls = log.links(1).map((l) => l.url)
    expect(urls).toEqual(['https://example.com/frame2.mp4', 'https://example.com/page.mp4'])
  })

  it('clears the whole tab when frameId is 0', () => {
    const log = new MediaRequestLog()
    log.record(1, 0, 'https://example.com/page.mp4', 100)
    log.record(1, 1, 'https://example.com/frame1.mp4', 200)
    log.clearFrame(1, 0)
    expect(log.links(1)).toEqual([])
  })
})

describe('MediaRequestLog JSON safety', () => {
  it('serializes to {} because the map is private', () => {
    const log = new MediaRequestLog()
    log.record(1, 0, 'https://example.com/secret.mp4', 100)
    expect(JSON.stringify(log)).toBe('{}')
  })
})
