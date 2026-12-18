import { describe, expect, it, vi } from 'vitest'
import { captureIssues, checkDirectUrl, planTier } from '../src/tier-strategy'

const OPEN = 'https://cdn.example.com/films/demo.mp4'

describe('checkDirectUrl', () => {
  it.each([
    [OPEN, 'mp4'],
    ['https://cdn.example.com/a/clip.webm', 'webm'],
    ['https://cdn.example.com/a/master.M3U8', 'hls'],
    ['https://cdn.example.com/a/manifest.mpd', 'dash'],
    ['https://cdn.example.com/movies/2024/Big%20Buck%20Bunny.1080p.mp4', 'mp4'],
    ['https://cdn.example.com/shows/season-01/S01E02.mp4', 'mp4'],
    ['https://cdn.example.com/hls/bbb_1080p_60fps/index.m3u8', 'hls'],
    ['https://cdn.example.com/1080p60fps/episode12.mp4', 'mp4'],
    ['https://cdn.example.com/Season1/Episode2.mp4', 'mp4'],
    ['https://cdn.example.com/video/Trailer1080p.mp4', 'mp4'],
    ['https://cdn.example.com/tears-of-steel.ism/manifest.mpd', 'dash'],
  ])('accepts the public link %s', (url, format) => {
    expect(checkDirectUrl(url)).toEqual({ ok: true, url, format })
  })

  it.each([
    [null, 'no_url'],
    ['', 'no_url'],
    ['not a url', 'no_url'],
    ['blob:https://site.example/1b4e28ba', 'no_url'],
    ['data:video/mp4;base64,AAAA', 'no_url'],
    ['http://cdn.example.com/a.mp4', 'not_https'],
    ['https://localhost/a.mp4', 'private_host'],
    ['https://nas.local/a.mp4', 'private_host'],
    ['https://192.168.1.4/a.mp4', 'private_host'],
    ['https://0x7f000001/a.mp4', 'private_host'],
    ['https://[::1]/a.mp4', 'private_host'],
    ['https://cdn.example.com:8443/a.mp4', 'private_host'],
    ['https://192-168-1-10.0123456789abcdef.plex.direct/a.mp4', 'private_host'],
    ['https://127.0.0.1.nip.io/a.mp4', 'private_host'],
    ['https://c0a80101.nip.io/a.mp4', 'private_host'],
    ['https://192-168-1-1.example.com/a.mp4', 'private_host'],
    ['https://localtest.me/a.mp4', 'private_host'],
    ['https://nas.corp/a.mp4', 'private_host'],
    ['https://nas.test/a.mp4', 'private_host'],
    ['https://router.asus.com/a.mp4', 'private_host'],
    ['https://fritz.box/a.mp4', 'private_host'],
    ['https://nas.tail1234.ts.net./a.mp4', 'private_host'],
    ['https://cdn.example.com/watch', 'unknown_format'],
    ['https://cdn.example.com/a.mp4.html', 'unknown_format'],
  ])('refuses %s as %s', (url, reason) => {
    expect(checkDirectUrl(url)).toEqual({ ok: false, reason })
  })

  it.each([
    'https://user:pass@cdn.example.com/a.mp4',
    'https://cdn.example.com/a.mp4?token=secret',
    'https://cdn.example.com/a.mp4?X-Amz-Signature=secret',
    'https://cdn.example.com/a.mp4?zz=unfamiliar',
    'https://cdn.example.com/a.mp4#access_token=secret',
    'https://cdn.example.com/hdnts=exp=1~hmac=secret/master.m3u8',
    `https://cdn.example.com/${'aB3_'.repeat(10)}/master.m3u8`,
    'https://cdn.example.com/5f4dcc3b5aa765d61d8327deb882cf99/1766100000/a.mp4',
    'https://cdn.example.com/5f4dcc3b5aa765d6/a.mp4',
    'https://cdn.example.com/s/X1TMPO2hLJ8kQz7tYbR3vw/a.mp4',
    'https://cdn.example.com/1766100000/a.mp4',
    'https://cdn.example.com/d/7XQ2K9LMNPR4A/Movie.2024.1080p.mp4',
    'https://cdn.example.com/dl/2k9x7qm4vz1/a.mp4',
    'https://cdn.example.com/a1b2c3d4e5f6/a.mp4',
    'https://cdn.example.com/qkzvbnmwlrtpas1234/a.mp4',
    'https://cdn.example.com/QKZVBNMWLRTPAS12.mp4',
    'https://cdn.example.com/v/7XQ2K9LMNPR4A.mp4',
    'https://5f4dcc3b5aa765d61d8327deb882cf99.cdn.example.com/a.mp4',
    'https://3f2504e0-4f89-41d3-9a0c-0305e82c3301.example.com/a.mp4',
    'https://cdn.example.com/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl/a.m3u8',
    'https://cdn.example.com/exp%3D1%7Ehmac%3Dsecret/a.mp4',
    'https://cdn.example.com/st,secret,1/a.mp4',
    'https://cdn.example.com/3f2504e0-4f89-41d3-9a0c-0305e82c3301/a.m3u8',
    'https://cdn.example.com/%E0%A4/a.mp4',
    'https://cdn.example.com/a%2Fb/a.mp4',
    `https://cdn.example.com/${'a1B2'.repeat(12)}.mp4`,
  ])('never returns a link that may carry the access of the host: %s', (url) => {
    const r = checkDirectUrl(url)
    expect(r).toEqual({ ok: false, reason: 'credentials_in_url' })
    expect(JSON.stringify(r)).not.toContain('secret')
  })
})

describe('planTier', () => {
  it('keeps capture as the default and only offers a link that passed the check', async () => {
    const plan = await planTier({ mediaUrl: OPEN, encrypted: false }, () => Promise.resolve(true))
    expect(plan).toEqual({
      tier: 'capture',
      reason: 'default',
      direct: { url: OPEN, format: 'mp4' },
      directBlocked: null,
    })
  })

  it.each([
    ['fails', () => Promise.resolve(false)],
    ['rejects', () => Promise.reject(new Error('CORS'))],
    [
      'throws at once',
      () => {
        throw new Error('bad url')
      },
    ],
  ])('offers no link when the probe %s', async (_name, probe) => {
    const plan = await planTier({ mediaUrl: OPEN, encrypted: false }, probe)
    expect(plan).toMatchObject({ tier: 'capture', direct: null, directBlocked: 'probe_failed' })
  })

  it('never probes a link that may carry credentials', async () => {
    const probe = vi.fn(() => Promise.resolve(true))
    const plan = await planTier({ mediaUrl: `${OPEN}?sig=secret`, encrypted: false }, probe)
    expect(probe).not.toHaveBeenCalled()
    expect(plan).toMatchObject({ tier: 'capture', directBlocked: 'credentials_in_url' })
  })

  it('sends encrypted media to co-browsing without probing it', async () => {
    const probe = vi.fn(() => Promise.resolve(true))
    const plan = await planTier({ mediaUrl: OPEN, encrypted: true }, probe)
    expect(probe).not.toHaveBeenCalled()
    expect(plan).toMatchObject({ tier: 'cobrowse', reason: 'drm', direct: null })
  })
})

describe('captureIssues', () => {
  it.each([
    [{ surface: 'browser', hasAudio: true, black: false }, []],
    [{ surface: 'browser', hasAudio: true, black: null }, []],
    [{ surface: 'browser', hasAudio: false, black: false }, ['no_tab_audio']],
    [{ surface: 'window', hasAudio: false, black: false }, ['no_audio_for_surface']],
    [{ surface: 'monitor', hasAudio: true, black: false }, []],
    [
      { surface: 'unknown', hasAudio: false, black: true },
      ['black_picture', 'no_audio_for_surface'],
    ],
  ] as const)('%o reports %o', (facts, issues) => {
    expect(captureIssues(facts)).toEqual(issues)
  })
})
