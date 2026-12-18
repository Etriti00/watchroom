/**
 * A pure simulation of one player under a DriftController (drift settle redesign, issues #37,
 * #41, #46). It models what the real position reading is: the adapter re-anchors on every painted
 * frame, so the reading carries a hidden, piecewise constant offset of up to a frame, plus noise.
 * No timers and no I/O: every case is deterministic for its seed.
 */
import type { DriftAction } from '../src/index.js'

/** The part of DriftController the simulation drives, so other versions can be compared. */
export interface Controller {
  step(actualMs: number, expectedMs: number, now: number): DriftAction
  readonly isCorrecting: boolean
  readonly rateStartLoss: number
}

/**
 * How the player's reported position relates to its true position.
 * - `floored`: the true position floored to the frame grid, the pessimistic bound (debugger, #46).
 * - `stepped`: continuous, with a hidden lag redrawn when a new frame anchors the reading, as in
 *   the real Chromium logs (a level step of up to one frame).
 * - `noisy`: continuous with uniform jitter, like Firefox's frame clock (6 to 16 ms).
 */
export type PlayerModel = 'floored' | 'stepped' | 'noisy'

export interface SimCase {
  model: PlayerModel
  fps: number
  /** Frame grid offset in ms, 0 up to one frame. */
  phase: number
  seed: number
  /** True drift at the first tick, in ms; positive is ahead. */
  start: number
  /** What leaving rate 1 costs, in ms (Chromium about 25). */
  loss: number
  /** Jitter for `noisy`, in ms either way. Default 10. */
  jitter?: number
  /** A buffering stall: the player falls `ms` behind at `atMs`, with no ticks while it lasts. */
  stall?: { atMs: number; ms: number }
  /** A clock offset step: the expected position moves by `ms` at `atMs`. */
  clockStep?: { atMs: number; ms: number }
  /** Every n-th tick is skipped (the gap becomes two ticks). */
  skipEvery?: number
  /**
   * `stepped` only: chance per tick that the lag is redrawn. The adapter re-anchors on every
   * painted frame, so the real value lies between 0 (lag fixed by phase) and 1 (fresh each tick)
   * and is not measured yet; the gate checks several. Default 0.6.
   */
  redraw?: number
  /** A player that ignores playbackRate: it never moves off rate 1, so it pays no start loss. */
  ignoresRate?: boolean
  /** Simulated length in ms. Default 20 000. */
  durationMs?: number
}

export interface SimResult {
  /** Starts from rate 1 (each costs the loss). */
  starts: number
  /** Starts after the controller first came back to rate 1. */
  startsAfterSettle: number
  /**
   * When the rate had been within 0.0005 of 1 for 1500 ms in a row, as waitUntilSettled in
   * tests/fixtures/room.ts measures it, counted from the end of a stall (after its skipped ticks) or from a clock step, if any; null if never.
   */
  calmAtMs: number | null
  /** True drift at the end, against the expected position after any clock step. */
  finalDrift: number
  seeks: number
  learnedLoss: number
}

export const TICK_MS = 333
const QUIET_MS = 1500

/** Seeded PRNG (the same generator as simulator.test.ts). */
export function rng(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 2 ** 32
  }
}

const atRateOne = (rate: number) => Math.abs(rate - 1) <= 0.001

export function simulate(make: () => Controller, c: SimCase): SimResult {
  const random = rng(c.seed * 7919 + 17)
  const frame = 1000 / c.fps
  const jitter = c.jitter ?? 10
  const duration = c.durationMs ?? 20_000
  const d = make()

  let drift = c.start
  let clockShift = 0
  let rate = 1
  let lag = random() * frame // the `stepped` model's hidden offset, redrawn per new frame
  let starts = 0
  let startsAfterSettle = 0
  let settled = false
  let seeks = 0
  let calmSince = 0
  let eventAt = 0
  let calmAtMs: number | null = null
  let stallDone = false
  let clockDone = false
  let tick = 0

  /** A stall or clock step restarts the settle clock, as a test waits after the event. */
  const restartSettleClock = (now: number) => {
    eventAt = now
    calmSince = now
    calmAtMs = null
  }

  const reading = (now: number): number => {
    const truePos = 100_000 + now + drift
    let shown: number
    if (c.model === 'floored') {
      shown = Math.floor((truePos - c.phase) / frame) * frame + c.phase + (random() - 0.5) * 2
    } else if (c.model === 'stepped') {
      // A new frame anchors the reading; whether the lag at the next tick is new depends on
      // where ticks fall against frames (see `redraw`).
      if (random() < (c.redraw ?? 0.6)) lag = random() * frame
      shown = truePos - lag + (random() - 0.5) * 2
    } else {
      shown = truePos + (random() - 0.5) * 2 * jitter
    }
    return shown - clockShift
  }

  for (let now = 0; now <= duration; now += TICK_MS) {
    tick++
    if (c.stall && !stallDone && now >= c.stall.atMs) {
      stallDone = true
      drift -= c.stall.ms
      // The session skips ticks while the player buffers; the paused player does not move.
      now += Math.floor(c.stall.ms / TICK_MS) * TICK_MS
      restartSettleClock(now)
    }
    if (c.clockStep && !clockDone && now >= c.clockStep.atMs) {
      clockDone = true
      clockShift += c.clockStep.ms
      restartSettleClock(now)
    }
    // waitUntilSettled resolves 1500 ms after the rate last left 1, between ticks.
    if (calmAtMs === null && now >= calmSince + QUIET_MS) calmAtMs = calmSince + QUIET_MS - eventAt
    const skip = c.skipEvery !== undefined && tick % c.skipEvery === 0
    if (!skip) {
      const expected = 100_000 + now
      const a = d.step(reading(now), expected, now)
      if (a.kind === 'seek') {
        seeks++
        drift = 0
        rate = 1
      } else if (a.kind === 'rate') {
        if (atRateOne(rate) && !atRateOne(a.rate)) {
          starts++
          if (settled) startsAfterSettle++
          if (!c.ignoresRate) drift -= c.loss
        }
        rate = a.rate
      }
    }
    // The player holds the rate until the next tick, so calm can start only then.
    if (Math.abs(rate - 1) > 0.0005) calmSince = now + TICK_MS
    if (starts > 0 && !d.isCorrecting && atRateOne(rate)) settled = true
    // The player moves for one tick at the chosen rate.
    if (!c.ignoresRate) drift += (rate - 1) * TICK_MS
  }
  return {
    starts,
    startsAfterSettle,
    calmAtMs,
    finalDrift: drift - clockShift,
    seeks,
    learnedLoss: d.rateStartLoss,
  }
}

/** Every combination of the given values, for a matrix of cases. */
export function grid<T extends Record<string, readonly unknown[]>>(
  axes: T,
): Array<{ [K in keyof T]: T[K][number] }> {
  let out: Array<Record<string, unknown>> = [{}]
  for (const [key, values] of Object.entries(axes))
    out = out.flatMap((o) => values.map((v) => ({ ...o, [key]: v })))
  return out as Array<{ [K in keyof T]: T[K][number] }>
}
