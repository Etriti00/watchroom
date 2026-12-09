import type { SyncStatus } from '@watchroom/protocol'

export type RateCapability = 'continuous' | 'discrete' | 'none'

export interface DriftConfig {
  ignoreBelowMs: number
  settleBelowMs: number
  hardSeekMs: number
  rateSpan: number
  rateGainMs: number
  seekOnlyToleranceMs: number
  seekCooldownMs: number
  seekOnlyIntervalMs: number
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
}

export type DriftAction =
  { kind: 'none' } | { kind: 'rate'; rate: number } | { kind: 'seek'; toMs: number }

/**
 * Per client drift controller. Positive drift means the local player is ahead.
 * Small drift is corrected by nudging playbackRate; large drift by a hard seek.
 */
export class DriftController {
  private window: number[] = []
  private correcting = false
  private lastSeekAt = -Infinity
  private seekLatency = 0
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
    if (!this.correcting && abs < this.cfg.ignoreBelowMs) return { kind: 'none' }
    if (this.correcting && abs < this.cfg.settleBelowMs) {
      this.correcting = false
      return { kind: 'rate', rate: 1 }
    }
    this.correcting = true
    const adj = Math.max(
      -this.cfg.rateSpan,
      Math.min(this.cfg.rateSpan, drift / this.cfg.rateGainMs),
    )
    return { kind: 'rate', rate: 1 - adj }
  }

  private seek(expectedMs: number, now: number): DriftAction {
    this.lastSeekAt = now
    this.correcting = false
    this.window = []
    return { kind: 'seek', toMs: Math.max(0, expectedMs + this.seekLatency) }
  }
}

export function classifySync(driftMs: number, correcting: boolean): SyncStatus {
  if (Math.abs(driftMs) < 100) return 'in_sync'
  if (correcting) return 'resyncing'
  return driftMs < 0 ? 'behind' : 'ahead'
}
