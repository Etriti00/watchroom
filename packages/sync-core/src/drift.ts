import type { SyncStatus } from '@watchroom/protocol'

export type RateCapability = 'continuous' | 'discrete' | 'none'

export interface DriftConfig {
  /** Most a correction waits for: no start threshold is above this. */
  ignoreBelowMs: number
  settleBelowMs: number
  hardSeekMs: number
  rateSpan: number
  rateGainMs: number
  seekOnlyToleranceMs: number
  seekCooldownMs: number
  seekOnlyIntervalMs: number
  /** Smallest rate change a correction makes from 1; Chromium treats 0.999 to 1.001 as 1. */
  minRateDeviation: number
  /** Measurements above this are a stall or a jump, not the rate change, and are thrown away. */
  maxRateStartLossMs: number
  /** Measurements below minus this are thrown away too; smaller negatives are reading noise. */
  rateStartNoiseMs: number
  /**
   * A measurement is only taken on the tick right after the start. Ticks are 333 ms apart, so
   * after a tick the session skipped (buffering, an ad, a pause) the next is too late to count.
   */
  rateStartMeasureWithinMs: number
}

export const DEFAULT_DRIFT: DriftConfig = {
  ignoreBelowMs: 40,
  settleBelowMs: 15,
  hardSeekMs: 1500,
  rateSpan: 0.05,
  rateGainMs: 1000,
  seekOnlyToleranceMs: 300,
  seekCooldownMs: 1000,
  seekOnlyIntervalMs: 5000,
  minRateDeviation: 0.005,
  maxRateStartLossMs: 80,
  rateStartNoiseMs: 10,
  rateStartMeasureWithinMs: 500,
}

export type DriftAction =
  { kind: 'none' } | { kind: 'rate'; rate: number } | { kind: 'seek'; toMs: number }

/**
 * Per client drift controller. Positive drift means the local player is ahead.
 * Small drift is corrected by nudging playbackRate; large drift by a hard seek.
 *
 * Changing playbackRate away from 1 makes a Chromium player fall about 25 ms behind, once
 * (issue #2); changes between other rates, and back to 1, cost nothing. The controller learns
 * that loss per player from the tick after each start, expects it when starting (so a player
 * ahead is partly corrected by the loss itself), and starts a correction only when it cannot
 * make things worse than leaving the drift alone: ahead from max(settle, loss / 2), behind from
 * settle + loss, both capped at `ignoreBelowMs`.
 */
export class DriftController {
  private window: number[] = []
  private correcting = false
  private lastSeekAt = -Infinity
  private seekLatency = 0
  /** Average of signed measurements; noise around a true 0 averages out instead of piling up. */
  private lossEstimate = 0
  private lossLearned = false
  private rate = 1
  /** The room's speed. Corrections are relative to 1; the session adds the two. */
  private base = 1
  /** The drift, rate and time of a start from rate 1, until the next tick measures it. */
  private pendingStart: { drift: number; rate: number; at: number } | null = null
  smoothed = 0

  constructor(
    private readonly rateCap: RateCapability,
    private readonly cfg: DriftConfig = DEFAULT_DRIFT,
  ) {}

  /** Reset after a command, a seek, or a pause so stale samples do not leak in. */
  reset(): void {
    this.window = []
    this.correcting = false
    this.smoothed = 0
    this.rate = 1
    this.pendingStart = null
  }

  /** Follow a new room speed. The session resets the controller on every state anyway. */
  setBase(rate: number): void {
    this.base = rate
    this.reset()
  }

  /** Learned position loss, in ms, when the rate leaves 1. Kept across resets: it is the player's. */
  get rateStartLoss(): number {
    // Only leaving rate 1 costs anything; at another room speed the player has already left it.
    return this.base === 1 ? Math.max(0, this.lossEstimate) : 0
  }

  /** The rate last asked of the player; 1 after a reset or a hard seek. */
  get lastRate(): number {
    return this.rate
  }

  /** Measured wall clock time a seek takes to land, to aim slightly ahead. */
  noteSeekLatency(ms: number): void {
    this.seekLatency = this.seekLatency === 0 ? ms : 0.7 * this.seekLatency + 0.3 * ms
  }

  get isCorrecting(): boolean {
    return this.correcting
  }

  step(actualMs: number, expectedMs: number, now: number): DriftAction {
    const raw = actualMs - expectedMs
    this.measureStart(raw, now)
    this.window.push(raw)
    if (this.window.length > 3) this.window.shift()
    const sorted = [...this.window].sort((a, b) => a - b)
    const drift = sorted[Math.floor(sorted.length / 2)] ?? raw
    this.smoothed = drift
    const abs = Math.abs(drift)
    const sinceSeek = now - this.lastSeekAt

    if (this.rateCap !== 'continuous') {
      const tol = Math.max(this.cfg.seekOnlyToleranceMs, this.cfg.ignoreBelowMs)
      if (abs >= tol && sinceSeek >= this.cfg.seekOnlyIntervalMs) return this.seek(expectedMs, now)
      return { kind: 'none' }
    }

    if (abs >= this.cfg.hardSeekMs) {
      if (sinceSeek < this.cfg.seekCooldownMs) return { kind: 'none' }
      return this.seek(expectedMs, now)
    }
    if (this.correcting && abs < this.cfg.settleBelowMs) return this.setRate(1, false)
    if (!this.correcting) {
      if (abs < this.startThreshold(drift)) return { kind: 'none' }
      return this.start(drift, now)
    }
    return this.setRate(1 - this.adjustment(drift), true)
  }

  /** Drift at which starting a correction cannot leave the player worse off than waiting. */
  private startThreshold(drift: number): number {
    const { settleBelowMs: settle, ignoreBelowMs: cap } = this.cfg
    // The finer thresholds are measured at 1x only; readings are noisier in media time when faster.
    if (this.base !== 1) return cap
    const loss = this.rateStartLoss
    const t = drift > 0 ? Math.max(settle, loss / 2) : settle + loss
    return Math.min(cap, t)
  }

  /** Leave rate 1, aiming at the drift the expected loss leaves behind. */
  private start(drift: number, now: number): DriftAction {
    const loss = this.rateStartLoss
    // Samples taken before the loss would otherwise outvote the first ones after it.
    this.window = this.window.map((x) => x - loss)
    const left = drift - loss
    // Reported (and sent as status) one tick before the loss lands; within the 100 ms status
    // classes that is the same answer.
    this.smoothed = left
    let adj = this.adjustment(left)
    // Too small a change is treated as 1 by Chromium: no loss, and the correction would repeat.
    if (Math.abs(adj) < this.cfg.minRateDeviation)
      adj = Math.sign(left || drift) * this.cfg.minRateDeviation
    const action = this.setRate(1 - adj, true)
    // The median, not the last raw sample, is the baseline: it is what the start was based on,
    // and one noisy sample would bias the measurement.
    this.pendingStart = { drift, rate: this.rate, at: now }
    return action
  }

  /** Learn the loss from the first tick after a start: what the rate alone does not explain. */
  private measureStart(raw: number, now: number): void {
    const p = this.pendingStart
    this.pendingStart = null
    if (!p || this.base !== 1 || now - p.at > this.cfg.rateStartMeasureWithinMs) return
    // A jump big enough for a hard seek is a stall or a user seek, not the rate change.
    if (Math.abs(raw) >= this.cfg.hardSeekMs) return
    const observed = p.drift + (p.rate - 1) * (now - p.at) - raw
    // Throw away, do not clamp: a clamped stall would still be learned as the largest loss.
    if (observed > this.cfg.maxRateStartLossMs || observed < -this.cfg.rateStartNoiseMs) return
    this.lossEstimate = this.lossLearned ? 0.7 * this.lossEstimate + 0.3 * observed : observed
    this.lossLearned = true
  }

  private adjustment(drift: number): number {
    const span = this.cfg.rateSpan
    return Math.max(-span, Math.min(span, drift / this.cfg.rateGainMs))
  }

  private setRate(rate: number, correcting: boolean): DriftAction {
    this.correcting = correcting
    this.rate = rate
    return { kind: 'rate', rate }
  }

  /** The session also returns the player to rate 1 on a seek action. */
  private seek(expectedMs: number, now: number): DriftAction {
    this.lastSeekAt = now
    this.correcting = false
    this.rate = 1
    this.pendingStart = null
    this.window = []
    return { kind: 'seek', toMs: Math.max(0, expectedMs + this.seekLatency * this.base) }
  }
}

export function classifySync(driftMs: number, correcting: boolean): SyncStatus {
  if (Math.abs(driftMs) < 100) return 'in_sync'
  if (correcting) return 'resyncing'
  return driftMs < 0 ? 'behind' : 'ahead'
}
