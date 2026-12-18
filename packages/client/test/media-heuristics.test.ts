import { describe, expect, it } from 'vitest'
import type { MediaCandidate } from '../src/media-heuristics'
import {
  MIN_DURATION_S,
  MIN_HEIGHT,
  MIN_WIDTH,
  pickMain,
  rejectReason,
} from '../src/media-heuristics'

function candidate(overrides: Partial<MediaCandidate> = {}): MediaCandidate {
  return {
    id: 'a',
    kind: 'video',
    width: 1280,
    height: 720,
    visibleArea: 1280 * 720,
    muted: false,
    volume: 1,
    paused: false,
    duration: 120,
    adActive: false,
    ...overrides,
  }
}

describe('rejectReason', () => {
  it.each([
    ['ad', { adActive: true }, 'ad'],
    ['not ready: NaN duration', { duration: NaN }, 'not_ready'],
    ['not ready: zero duration', { duration: 0 }, 'not_ready'],
    ['not ready: negative duration', { duration: -1 }, 'not_ready'],
    ['too short: 14.999 s', { duration: 14.999 }, 'too_short'],
    ['muted: true', { muted: true }, 'muted'],
    ['muted: volume 0', { volume: 0 }, 'muted'],
    ['too small: width', { width: 299 }, 'too_small'],
    ['too small: height', { height: 179 }, 'too_small'],
    ['too small: NaN width', { width: NaN }, 'too_small'],
    ['too small: NaN height', { height: NaN }, 'too_small'],
    ['not visible: NaN area', { visibleArea: NaN }, 'not_visible'],
    ['not visible: zero area', { visibleArea: 0 }, 'not_visible'],
    ['not visible: negative area', { visibleArea: -5 }, 'not_visible'],
  ])('%s rejects as %s', (_name, overrides, reason) => {
    expect(rejectReason(candidate(overrides))).toBe(reason)
  })

  it('accepts exactly 300x180', () => {
    expect(rejectReason(candidate({ width: MIN_WIDTH, height: MIN_HEIGHT }))).toBeNull()
  })

  it('accepts exactly 15 s', () => {
    expect(rejectReason(candidate({ duration: MIN_DURATION_S }))).toBeNull()
  })

  it('accepts Infinity duration (live)', () => {
    expect(rejectReason(candidate({ duration: Infinity }))).toBeNull()
  })

  it('accepts an unmuted, visible, full-size video', () => {
    expect(rejectReason(candidate())).toBeNull()
  })

  it('returns the first matching reason in check order', () => {
    // adActive wins over everything, even an unready duration.
    expect(rejectReason(candidate({ adActive: true, duration: NaN }))).toBe('ad')
    // not_ready wins over too_short.
    expect(rejectReason(candidate({ duration: NaN }))).toBe('not_ready')
    // too_short wins over muted.
    expect(rejectReason(candidate({ duration: 10, muted: true }))).toBe('too_short')
    // muted wins over too_small.
    expect(rejectReason(candidate({ muted: true, width: 100 }))).toBe('muted')
    // too_small wins over not_visible.
    expect(rejectReason(candidate({ width: 100, visibleArea: 0 }))).toBe('too_small')
  })

  it('only applies size and visibility checks to video', () => {
    expect(rejectReason(candidate({ kind: 'audio', width: 10, height: 10 }))).toBeNull()
    expect(rejectReason(candidate({ kind: 'audio', visibleArea: 0 }))).toBeNull()
  })
})

describe('pickMain', () => {
  it('returns null for empty input', () => {
    expect(pickMain([])).toBeNull()
  })

  it('returns null when all candidates are rejected', () => {
    expect(
      pickMain([
        candidate({ adActive: true }),
        candidate({ duration: 5 }),
        candidate({ muted: true }),
      ]),
    ).toBeNull()
  })

  it('picks the only acceptable candidate', () => {
    expect(pickMain([candidate()])?.id).toBe('a')
  })

  it('prefers playing over paused', () => {
    const playing = candidate({ id: 'playing', paused: false })
    const paused = candidate({ id: 'paused', paused: true })
    expect(pickMain([paused, playing])?.id).toBe('playing')
    expect(pickMain([playing, paused])?.id).toBe('playing')
  })

  it('prefers video over audio when both are playing', () => {
    const video = candidate({ id: 'video', kind: 'video', paused: false })
    const audio = candidate({ id: 'audio', kind: 'audio', paused: false })
    expect(pickMain([audio, video])?.id).toBe('video')
    expect(pickMain([video, audio])?.id).toBe('video')
  })

  it('prefers larger visibleArea', () => {
    const small = candidate({ id: 'small', visibleArea: 300 * 180, paused: false })
    const big = candidate({ id: 'big', visibleArea: 1280 * 720, paused: false })
    expect(pickMain([small, big])?.id).toBe('big')
    expect(pickMain([big, small])?.id).toBe('big')
  })

  it('breaks ties by earlier input order', () => {
    const first = candidate({ id: 'first', visibleArea: 1280 * 720, paused: false })
    const second = candidate({ id: 'second', visibleArea: 1280 * 720, paused: false })
    expect(pickMain([first, second])?.id).toBe('first')
    expect(pickMain([second, first])?.id).toBe('second')
  })

  it('applies all ranking rules together', () => {
    const pausedBig = candidate({ id: 'pausedBig', paused: true, visibleArea: 1920 * 1080 })
    const playingSmall = candidate({ id: 'playingSmall', paused: false, visibleArea: 300 * 180 })
    expect(pickMain([pausedBig, playingSmall])?.id).toBe('playingSmall')

    const pausedVideo = candidate({ id: 'pausedVideo', kind: 'video', paused: true })
    const playingAudio = candidate({ id: 'playingAudio', kind: 'audio', paused: false })
    expect(pickMain([pausedVideo, playingAudio])?.id).toBe('playingAudio')

    const pausedVideoSmall = candidate({ id: 'pausedVideoSmall', kind: 'video', paused: true })
    const playingVideoSmaller = candidate({
      id: 'playingVideoSmaller',
      kind: 'video',
      paused: false,
      visibleArea: 300 * 180,
    })
    expect(pickMain([pausedVideoSmall, playingVideoSmaller])?.id).toBe('playingVideoSmaller')
  })

  it('does not mutate the input', () => {
    const a = candidate({ id: 'a', paused: false })
    const b = candidate({ id: 'b', paused: true })
    const input = [a, b]
    pickMain(input)
    expect(input).toEqual([a, b])
    expect(a.paused).toBe(false)
    expect(b.paused).toBe(true)
  })
})
