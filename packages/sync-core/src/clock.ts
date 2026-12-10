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
  /** True while the offset is only the welcome seed, which ignores network delay. */
  private provisional = false
  /** Round trip behind `current`. An offset from one round trip is wrong by at most half of it. */
  private currentRtt = Infinity
  private readonly windowSize = 16

  /** `c0` local send time, `s` server time at handling, `c1` local receive time. */
  addSample(c0: number, s: number, c1: number): void {
    const rtt = Math.max(0, c1 - c0)
    this.samples.push({ rtt, offset: s + rtt / 2 - c1 })
    if (this.samples.length > this.windowSize) this.samples.shift()
  }

  /**
   * Provisional offset from a single server timestamp (the welcome), so the room renders
   * sensibly before the first burst. It is never a sample: the first real estimate replaces it.
   */
  seed(serverNow: number, localNow: number): void {
    if (this.current !== null) return
    this.current = serverNow - localNow
    this.provisional = true
  }

  /** Recompute from the burst or window. Call after a burst or each steady state sample. */
  update(): void {
    const found = this.estimate()
    if (found === null) return
    const { offset: est, rtt } = found
    // Confirmation guards against one noisy estimate. An estimate from a round trip less than
    // half as long as the one behind `current` has a far tighter error bound, so it wins at once.
    if (this.current === null || this.provisional || rtt < this.currentRtt / 2) {
      this.current = est
      this.currentRtt = rtt
      this.provisional = false
      this.pendingStep = null
      return
    }
    const diff = est - this.current
    if (Math.abs(diff) < 20) {
      this.current += 0.3 * diff
      this.currentRtt = Math.min(this.currentRtt, rtt)
      this.pendingStep = null
    } else if (this.pendingStep !== null && Math.abs(est - this.pendingStep) < 20) {
      this.current = est
      this.currentRtt = rtt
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
    this.provisional = false
    this.currentRtt = Infinity
  }

  get ready(): boolean {
    return this.current !== null
  }

  get offset(): number {
    return this.current ?? 0
  }

  /** 95th percentile round trip over the window: what scheduling lead has to cover. */
  get rtt(): number {
    if (this.samples.length === 0) return 0
    const sorted = this.samples.map((s) => s.rtt).sort((a, b) => a - b)
    return sorted[Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1)] ?? 0
  }

  /** Median offset of the fastest samples, with the slowest round trip among them. */
  private estimate(): { offset: number; rtt: number } | null {
    if (this.samples.length === 0) return null
    const minRtt = Math.min(...this.samples.map((s) => s.rtt))
    const good = this.samples
      .filter((s) => s.rtt <= Math.max(3 * minRtt, minRtt + 10))
      .sort((a, b) => a.rtt - b.rtt)
    const best = good.slice(0, Math.max(1, Math.min(3, Math.ceil(good.length / 2))))
    const offsets = best.map((s) => s.offset).sort((a, b) => a - b)
    const offset = offsets[Math.floor(offsets.length / 2)]
    const rtt = best[best.length - 1]?.rtt
    return offset === undefined || rtt === undefined ? null : { offset, rtt }
  }
}
