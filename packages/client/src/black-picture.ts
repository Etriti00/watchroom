/**
 * Tells whether a shared tab shows only a black picture, as protected video does.
 * Pure logic on pixel data: no DOM, no I/O, no console output.
 */

/** A pixel brighter than this counts as bright (video black is 16). */
export const BLACK_LEVEL = 16

/** A frame is black when bright pixels are at most this share of all pixels. */
export const MAX_BRIGHT_SHARE = 0.005

/**
 * How far back, in ms, samples are kept. The party tab is usually in the background during a
 * share, where timers run about once a second, so this leaves room for MIN_SAMPLES late ones.
 */
export const WINDOW_MS = 6000

/** A verdict needs samples at least this far apart, in ms. */
export const MIN_SPAN_MS = 2000

/** A verdict needs at least this many samples. */
export const MIN_SAMPLES = 5

/** One stored sample, oldest first when listed. */
export interface BlackSample {
  at: number
  black: boolean
}

/** A pixel is bright when its largest of r, g, b is greater than BLACK_LEVEL. */
export function isBlackFrame(rgba: Uint8ClampedArray): boolean | null {
  if (rgba.length === 0 || rgba.length % 4 !== 0) return null
  const pixelCount = rgba.length / 4
  let bright = 0
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i] ?? 0
    const g = rgba[i + 1] ?? 0
    const b = rgba[i + 2] ?? 0
    if (r > BLACK_LEVEL || g > BLACK_LEVEL || b > BLACK_LEVEL) bright++
  }
  return bright / pixelCount <= MAX_BRIGHT_SHARE
}

/** Keeps recent black-frame samples and gives a verdict once enough are known. */
export class BlackPictureDetector {
  #samples: BlackSample[] = []

  /** Stores one sample, ignoring invalid, out-of-order, or replaced-by-newer ones. */
  add(at: number, rgba: Uint8ClampedArray): void {
    const black = isBlackFrame(rgba)
    if (black === null) return
    if (!Number.isFinite(at)) return
    const last = this.#samples[this.#samples.length - 1]
    if (last !== undefined && at < last.at) return
    if (last !== undefined && at === last.at) {
      this.#samples[this.#samples.length - 1] = { at, black }
    } else {
      this.#samples.push({ at, black })
    }
    this.#dropOld()
  }

  /** false as soon as any stored sample is not black; true once enough samples span MIN_SPAN_MS; otherwise null. */
  verdict(): boolean | null {
    if (this.#samples.some((s) => !s.black)) return false
    if (this.#samples.length < MIN_SAMPLES) return null
    const newest = this.#samples[this.#samples.length - 1]!.at
    const oldest = this.#samples[0]!.at
    return newest - oldest >= MIN_SPAN_MS ? true : null
  }

  /** The stored samples, oldest first, as fresh copies. */
  samples(): BlackSample[] {
    return this.#samples.map((s) => ({ ...s }))
  }

  /** Forgets everything, so an earlier time can be added again. */
  reset(): void {
    this.#samples = []
  }

  #dropOld(): void {
    const newest = this.#samples[this.#samples.length - 1]!.at
    const cutoff = newest - WINDOW_MS
    let start = 0
    while (start < this.#samples.length && this.#samples[start]!.at < cutoff) start++
    this.#samples = this.#samples.slice(start)
  }
}
