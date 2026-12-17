import type { SyncStatus } from '@watchroom/protocol'

export type RateCapability = 'continuous' | 'discrete' | 'none'

export interface DriftConfig {
  /** Most a correction waits for: no start threshold is above this. */
  ignoreBelowMs: number
  /**
   * Start threshold floor, and the fallback settle band. A correction normally runs until the
   * drift crosses zero inside this band (issue #37), or after `settleFallbackMs` anywhere inside
   * it, so a player that ignores playbackRate and sits within the band is not corrected forever.
   * One stuck farther off is still corrected, as before.
   */
  settleBelowMs: number
  settleFallbackMs: number
  /**
   * Readings this close to zero also end a correction. A player shows whole frames (about 17 ms
   * at 60 fps), so its reading can stay on one side until a frame past the real crossing and
   * then land at the band edge, right under the next start threshold (J1 on #40).
   */
  settleNearMs: number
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
  settleFallbackMs: 6000,
  settleNearMs: 4,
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
  /**
   * Sign of the start adjustment: 1 while the correction slows the player down, -1 while it speeds
   * it up. It can disagree with the drift's sign: a viewer ahead by less than the learned rate
   * start loss is aimed back up (issue #2).
   */
  private towards = 0
  private correctingSince = 0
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

  /** Learned position loss, in ms, when the rate leaves 1. Kept across resets: it is the player's. */
  get rateStartLoss(): number {
    return Math.max(0, this.lossEstimate)
  }

  /** The rate last asked of the player; 1 after a reset or a hard seek. */
  get lastRate(): number {
    return this.rate
  }

  /** Measured time a seek takes to land, to aim slightly ahead. */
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
    if (!this.correcting) {
      if (abs < this.startThreshold(drift)) return { kind: 'none' }
      return this.start(drift, now)
    }
    // Stop once the drift has crossed zero, not at the edge of the 15 ms band, where a viewer
    // coming from one side used to rest for good (issue #37). The raw sample says when it crossed:
    // the median lags about a tick and overshot by 3 ms. The median must also be inside the band,
    // so one outlier reading cannot stop a correction that is still far off (review of #40).
    const near = Math.abs(raw) < this.cfg.settleNearMs && abs < this.cfg.settleNearMs
    // A median already past zero by more than the band also ends it: the rate below keeps pushing
    // the way the correction started, so a stall or a clock step that throws the drift across
    // would otherwise be driven out to a hard seek (review round 3 of #40).
    // Needs a full window: right after a reset the median of two samples is the larger one, so one
    // outlier would count as past (review round 4 of #40).
    const past = this.window.length >= 3 && Math.sign(drift) === -this.towards
    const crossed =
      (raw === 0 || Math.sign(raw) !== this.towards || near) &&
      (abs < this.cfg.settleBelowMs || past)
    // Wall time since the start, ticks the session skipped (buffering, ads) included.
    const stuck = now - this.correctingSince >= this.cfg.settleFallbackMs
    if (crossed || (stuck && abs < this.cfg.settleBelowMs)) return this.setRate(1, false)
    // Proportional, but never so gentle that the drift creeps toward zero without reaching it.
    const adj = this.adjustment(drift)
    return this.setRate(1 - this.towards * Math.max(Math.abs(adj), this.cfg.minRateDeviation), true)
  }

  /** Drift at which starting a correction cannot leave the player worse off than waiting. */
  private startThreshold(drift: number): number {
    const { settleBelowMs: settle, ignoreBelowMs: cap } = this.cfg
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
      adj = (Math.sign(left || drift) || 1) * this.cfg.minRateDeviation
    const action = this.setRate(1 - adj, true)
    this.towards = Math.sign(adj)
    this.correctingSince = now
    // The median, not the last raw sample, is the baseline: it is what the start was based on,
    // and one noisy sample would bias the measurement.
    this.pendingStart = { drift, rate: this.rate, at: now }
    return action
  }

  /** Learn the loss from the first tick after a start: what the rate alone does not explain. */
  private measureStart(raw: number, now: number): void {
    const p = this.pendingStart
    this.pendingStart = null
    if (!p || now - p.at > this.cfg.rateStartMeasureWithinMs) return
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
    return { kind: 'seek', toMs: Math.max(0, expectedMs + this.seekLatency) }
  }
}

export function classifySync(driftMs: number, correcting: boolean): SyncStatus {
  if (Math.abs(driftMs) < 100) return 'in_sync'
  if (correcting) return 'resyncing'
  return driftMs < 0 ? 'behind' : 'ahead'
}
