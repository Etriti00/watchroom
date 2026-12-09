export interface ClockSample {
  rtt: number
  offset: number
}

/**
 * NTP style offset estimator: serverTime = localTime + offset.
 * Keeps a window of samples, rejects high RTT outliers, and filters small changes
 * while requiring confirmation for large steps.
 */
export class ClockEstimator {
  private samples: ClockSample[] = []
  private current: number | null = null
  private pendingStep: number | null = null
  private readonly windowSize = 16

  /** `c0` local send time, `s` server time at handling, `c1` local receive time. */
  addSample(c0: number, s: number, c1: number): void {
    const rtt = Math.max(0, c1 - c0)
    this.samples.push({ rtt, offset: s + rtt / 2 - c1 })
    if (this.samples.length > this.windowSize) this.samples.shift()
  }

  /** Recompute from the burst or window. Call after a burst or each steady state sample. */
  update(): void {
    const est = this.estimate()
    if (est === null) return
    if (this.current === null) {
      this.current = est
      return
    }
    const diff = est - this.current
    if (Math.abs(diff) < 20) {
      this.current += 0.3 * diff
      this.pendingStep = null
    } else if (this.pendingStep !== null && Math.abs(est - this.pendingStep) < 20) {
      this.current = est
      this.pendingStep = null
    } else {
      this.pendingStep = est
    }
  }

  /** Forget history, for example after sleep or reconnect. */
  reset(): void {
    this.samples = []
    this.current = null
    this.pendingStep = null
  }

  get ready(): boolean {
    return this.current !== null
  }

  get offset(): number {
    return this.current ?? 0
  }

  get rtt(): number {
    if (this.samples.length === 0) return 0
    return Math.min(...this.samples.map((s) => s.rtt))
  }

  private estimate(): number | null {
    if (this.samples.length === 0) return null
    const minRtt = Math.min(...this.samples.map((s) => s.rtt))
    const good = this.samples
      .filter((s) => s.rtt <= Math.max(3 * minRtt, minRtt + 10))
      .sort((a, b) => a.rtt - b.rtt)
    const best = good.slice(0, Math.max(1, Math.min(3, Math.ceil(good.length / 2))))
    const offsets = best.map((s) => s.offset).sort((a, b) => a - b)
    return offsets[Math.floor(offsets.length / 2)] ?? null
  }
}
