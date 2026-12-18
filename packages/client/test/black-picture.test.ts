import { describe, expect, it } from 'vitest'
import {
  BLACK_LEVEL,
  MAX_BRIGHT_SHARE,
  MIN_SAMPLES,
  MIN_SPAN_MS,
  WINDOW_MS,
  BlackPictureDetector,
  isBlackFrame,
} from '../src/black-picture'

/** A small frame: one row of `width` pixels, all the same rgb. */
function frame(width: number, r: number, g = r, b = r, a = 255): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(width * 4)
  for (let i = 0; i < width; i++) {
    rgba[i * 4] = r
    rgba[i * 4 + 1] = g
    rgba[i * 4 + 2] = b
    rgba[i * 4 + 3] = a
  }
  return rgba
}

function black(width = 4): Uint8ClampedArray {
  return frame(width, 0)
}

describe('constants', () => {
  it('exports the expected limits', () => {
    expect(BLACK_LEVEL).toBe(16)
    expect(MAX_BRIGHT_SHARE).toBe(0.005)
    expect(WINDOW_MS).toBe(6000)
    expect(MIN_SPAN_MS).toBe(2000)
    expect(MIN_SAMPLES).toBe(5)
  })
})

describe('isBlackFrame', () => {
  it('returns null for an empty frame', () => {
    expect(isBlackFrame(new Uint8ClampedArray(0))).toBeNull()
  })

  it('returns null when the length is not a multiple of 4', () => {
    expect(isBlackFrame(new Uint8ClampedArray([1, 2, 3]))).toBeNull()
    expect(isBlackFrame(new Uint8ClampedArray([1, 2, 3, 4, 5]))).toBeNull()
  })

  it('is black when all pixels are below the level', () => {
    expect(isBlackFrame(frame(4, 16, 16, 16))).toBe(true)
    expect(isBlackFrame(frame(4, 0, 0, 0))).toBe(true)
    expect(isBlackFrame(frame(4, 15, 15, 15))).toBe(true)
  })

  it('is black at exactly MAX_BRIGHT_SHARE bright pixels', () => {
    // 200 pixels -> 1 bright pixel is exactly 0.005
    const rgba = frame(200, 0)
    rgba[0] = BLACK_LEVEL + 1
    expect(isBlackFrame(rgba)).toBe(true)
  })

  it('is not black just over MAX_BRIGHT_SHARE', () => {
    // 200 pixels -> 2 bright pixels is 0.01, over 0.005
    const rgba = frame(200, 0)
    rgba[0] = BLACK_LEVEL + 1
    rgba[4] = BLACK_LEVEL + 1
    expect(isBlackFrame(rgba)).toBe(false)
  })

  it('is not black when one pixel exceeds BLACK_LEVEL in a tiny frame', () => {
    expect(isBlackFrame(frame(4, 17))).toBe(false)
  })

  it('counts a pixel bright when any channel exceeds BLACK_LEVEL', () => {
    expect(isBlackFrame(frame(4, 0, 17, 0))).toBe(false)
    expect(isBlackFrame(frame(4, 0, 0, 17))).toBe(false)
  })

  it('ignores alpha', () => {
    const rgba = frame(4, 0, 0, 0, 0)
    expect(isBlackFrame(rgba)).toBe(true)
  })

  it('uses only the largest of r, g, b', () => {
    expect(isBlackFrame(frame(4, 16, 17, 16))).toBe(false)
    expect(isBlackFrame(frame(4, 17, 16, 16))).toBe(false)
    expect(isBlackFrame(frame(4, 16, 16, 17))).toBe(false)
  })
})

describe('BlackPictureDetector.add', () => {
  it('ignores an unreadable frame (null from isBlackFrame)', () => {
    const d = new BlackPictureDetector()
    d.add(100, new Uint8ClampedArray(0))
    d.add(100, new Uint8ClampedArray([1, 2, 3]))
    expect(d.samples()).toEqual([])
    expect(d.verdict()).toBeNull()
  })

  it('ignores a non-finite at', () => {
    const d = new BlackPictureDetector()
    d.add(NaN, black())
    d.add(Infinity, black())
    d.add(-Infinity, black())
    expect(d.samples()).toEqual([])
  })

  it('ignores a sample earlier than the last stored one', () => {
    const d = new BlackPictureDetector()
    d.add(100, black())
    d.add(50, black())
    expect(d.samples()).toEqual([{ at: 100, black: true }])
  })

  it('replaces a sample at the same time as the last one', () => {
    const d = new BlackPictureDetector()
    d.add(100, black())
    d.add(100, frame(4, 100))
    expect(d.samples()).toEqual([{ at: 100, black: false }])
    expect(d.samples()).toHaveLength(1)
  })

  it('keeps samples in time order', () => {
    const d = new BlackPictureDetector()
    d.add(100, black())
    d.add(200, black())
    d.add(300, black())
    expect(d.samples().map((s) => s.at)).toEqual([100, 200, 300])
  })

  it('drops samples older than WINDOW_MS before the newest one', () => {
    const d = new BlackPictureDetector()
    d.add(0, black())
    d.add(2000, black())
    d.add(7000, black()) // window starts at 1000, so 0 is dropped, 2000 stays
    expect(d.samples().map((s) => s.at)).toEqual([2000, 7000])
  })

  it('keeps a sample exactly WINDOW_MS old', () => {
    const d = new BlackPictureDetector()
    d.add(1000, black())
    d.add(7000, black()) // cutoff = 1000, sample at 1000 stays
    expect(d.samples().map((s) => s.at)).toEqual([1000, 7000])
  })

  it('drops a sample one ms over WINDOW_MS old', () => {
    const d = new BlackPictureDetector()
    d.add(999, black())
    d.add(7000, black()) // cutoff = 1000, sample at 999 is dropped
    expect(d.samples().map((s) => s.at)).toEqual([7000])
  })
})

describe('BlackPictureDetector.verdict', () => {
  it('is false as soon as any stored sample is not black', () => {
    const d = new BlackPictureDetector()
    d.add(0, black())
    d.add(1000, black())
    d.add(2000, black())
    d.add(3000, black())
    expect(d.verdict()).toBeNull() // one sample too few
    d.add(4000, frame(4, 100))
    expect(d.verdict()).toBe(false)
  })

  it('is null with fewer than MIN_SAMPLES samples', () => {
    const d = new BlackPictureDetector()
    for (let i = 0; i < MIN_SAMPLES - 1; i++) d.add(i * 1000, black())
    expect(d.verdict()).toBeNull()
  })

  it('is null with MIN_SAMPLES samples but a span under MIN_SPAN_MS', () => {
    const d = new BlackPictureDetector()
    for (let i = 0; i < MIN_SAMPLES; i++) d.add(i * 400, black())
    expect(d.verdict()).toBeNull()
  })

  it('is true with MIN_SAMPLES samples spanning exactly MIN_SPAN_MS', () => {
    const d = new BlackPictureDetector()
    for (let i = 0; i < MIN_SAMPLES; i++) d.add(i * (MIN_SPAN_MS / (MIN_SAMPLES - 1)), black())
    expect(d.verdict()).toBe(true)
  })

  it('is true with MIN_SAMPLES samples spanning more than MIN_SPAN_MS', () => {
    const d = new BlackPictureDetector()
    d.add(0, black())
    d.add(1000, black())
    d.add(2000, black())
    d.add(3000, black())
    d.add(4000, black())
    expect(d.verdict()).toBe(true)
  })

  it('stays true with the late, uneven timers of a background tab', () => {
    const d = new BlackPictureDetector()
    const verdicts = Array.from({ length: 60 }, (_, i) => {
      d.add(i * 1000 + ((i * 37) % 200), black())
      return d.verdict()
    })
    expect(verdicts.slice(MIN_SAMPLES - 1)).not.toContain(null)
    expect(verdicts.at(-1)).toBe(true)
  })

  it('is true only when every sample is black', () => {
    const d = new BlackPictureDetector()
    d.add(0, black())
    d.add(1000, black())
    d.add(2000, black())
    d.add(3000, black())
    d.add(4000, black())
    expect(d.verdict()).toBe(true)
    d.add(5000, frame(4, 100))
    expect(d.verdict()).toBe(false)
  })

  it('returns null for an empty detector', () => {
    expect(new BlackPictureDetector().verdict()).toBeNull()
  })
})

describe('BlackPictureDetector.samples', () => {
  it('returns the stored samples oldest first', () => {
    const d = new BlackPictureDetector()
    d.add(100, black())
    d.add(200, black())
    d.add(300, black())
    const got = d.samples()
    expect(got).toEqual([
      { at: 100, black: true },
      { at: 200, black: true },
      { at: 300, black: true },
    ])
  })

  it('returns copies so the caller cannot mutate the detector', () => {
    const d = new BlackPictureDetector()
    d.add(100, black())
    const got = d.samples()
    got[0]!.at = 999
    got.push({ at: 999, black: false })
    expect(d.samples()).toEqual([{ at: 100, black: true }])
    expect(d.samples()).toHaveLength(1)
  })

  it('returns an empty array for an empty detector', () => {
    expect(new BlackPictureDetector().samples()).toEqual([])
  })
})

describe('BlackPictureDetector.reset', () => {
  it('forgets everything so an earlier time can be added again', () => {
    const d = new BlackPictureDetector()
    d.add(100, black())
    d.add(200, black())
    d.reset()
    d.add(50, black())
    expect(d.samples().map((s) => s.at)).toEqual([50])
  })

  it('starts over after a verdict', () => {
    const d = new BlackPictureDetector()
    for (let i = 0; i < MIN_SAMPLES; i++) d.add(i * 1000, black())
    expect(d.verdict()).toBe(true)
    d.reset()
    expect(d.verdict()).toBeNull()
    d.add(0, black())
    expect(d.verdict()).toBeNull()
  })
})
