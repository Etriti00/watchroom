import type { PlaybackState, PlayerStatus, SyncStatus } from '@watchroom/protocol'
import { DriftController, classifySync, type RateCapability } from './drift.js'
import { expectedPosition } from './state.js'

export type PlayerEvent = 'play' | 'pause' | 'seeked' | 'waiting' | 'playing'

/** Contract every player integration implements (web player, YouTube, Netflix, generic HTML5). */
export interface PlayerAdapter {
  readonly id: string
  readonly rate: RateCapability
  /** Current media position in ms. */
  getPosition(): number
  isPaused(): boolean
  isBuffering(): boolean
  isAdActive?(): boolean
  play(): Promise<void>
  pause(): void
  seek(ms: number): void | Promise<void>
  setRate(rate: number): void
  on(event: PlayerEvent, cb: () => void): () => void
}

export interface SessionPorts {
  /** Local monotonic wall clock in ms. */
  now(): number
  /** Server clock offset (server = local + offset), and whether it is trustworthy yet. */
  clock(): { offset: number; ready: boolean; rtt: number }
  canControl(): boolean
  sendControl(a: 'play' | 'pause' | 'seek', p: number): void
  sendStatus(s: PlayerStatus, sync: SyncStatus, drift: number, rtt: number): void
  onBlocked(): void
  onAutoplayBlocked(): void
  setTimeout(cb: () => void, ms: number): unknown
  clearTimeout(h: unknown): void
}

const TICK_MS = 333
const SETTLE_AFTER_COMMAND_MS = 600

/**
 * Drives one local player to follow the authoritative room state.
 * Executes scheduled commands at their effective time, corrects drift, detects user intent.
 */
export class SyncSession {
  private state: PlaybackState | null = null
  private drift: DriftController
  private timer: unknown = null
  private scheduled: unknown = null
  private ownActionUntil = 0
  /** The play or pause we issued most recently: only that event is ours inside the window. */
  private ownAction: 'play' | 'pause' | null = null
  /** Seek targets we issued ourselves, so their `seeked` events are not mistaken for user intent. */
  private ownSeeks: Array<{ ms: number; until: number }> = []
  private settleUntil = 0
  private lastReported = ''
  private unsubs: Array<() => void> = []
  private disposed = false

  constructor(
    private readonly player: PlayerAdapter,
    private readonly ports: SessionPorts,
  ) {
    this.drift = new DriftController(player.rate)
    this.unsubs.push(
      player.on('pause', () => this.onLocal('pause')),
      player.on('play', () => this.onLocal('play')),
      player.on('seeked', () => this.onLocal('seeked')),
      player.on('waiting', () => this.report(true)),
      player.on('playing', () => this.report(true)),
    )
    this.loop()
  }

  private serverNow(): number {
    return this.ports.now() + this.ports.clock().offset
  }

  /** Expected media position now, in ms. */
  expectedNow(): number {
    return this.state ? expectedPosition(this.state, this.serverNow()) : 0
  }

  /** Feed a new authoritative state. Schedules execution at its effective time. */
  apply(state: PlaybackState): void {
    if (this.state && state.revision < this.state.revision) return
    this.state = state
    if (this.scheduled !== null) this.ports.clearTimeout(this.scheduled)
    const delay = state.serverTimeAtPosition - this.serverNow()
    const run = () => {
      this.scheduled = null
      void this.execute()
    }
    if (delay > 2) this.scheduled = this.ports.setTimeout(run, delay)
    else run()
  }

  private async execute(): Promise<void> {
    const st = this.state
    if (!st || this.disposed) return
    this.drift.setBase(st.rate)
    this.player.setRate(st.rate)
    this.settleUntil = this.ports.now() + SETTLE_AFTER_COMMAND_MS
    const target = this.expectedNow()
    const off = Math.abs(this.player.getPosition() - target)
    this.markOwn(null)
    if (off > 40 && (st.playing ? off > this.seekTolerance() : true)) {
      await this.seekTo(target)
    }
    if (st.playing && this.player.isPaused()) {
      this.markOwn('play')
      try {
        await this.player.play()
      } catch {
        this.ports.onAutoplayBlocked()
      }
    } else if (!st.playing && !this.player.isPaused()) {
      this.markOwn('pause')
      this.player.pause()
      // Land exactly on the paused position after the pause takes effect.
      await this.seekTo(st.position)
    }
  }

  private seekTolerance(): number {
    return this.player.rate === 'continuous' ? 40 : 300
  }

  private seekTo(ms: number): void | Promise<void> {
    const now = this.ports.now()
    this.ownSeeks = this.ownSeeks.filter((x) => x.until > now)
    this.ownSeeks.push({ ms, until: now + 3000 })
    return this.player.seek(ms)
  }

  private isOwnSeek(pos: number): boolean {
    const now = this.ports.now()
    const i = this.ownSeeks.findIndex((x) => x.until > now && Math.abs(x.ms - pos) < 300)
    if (i < 0) return false
    this.ownSeeks.splice(i, 1)
    return true
  }

  private markOwn(action: 'play' | 'pause' | null): void {
    this.ownActionUntil = this.ports.now() + 700
    this.ownAction = action
  }

  private onLocal(kind: 'pause' | 'play' | 'seeked'): void {
    const st = this.state
    if (!st || this.disposed) return
    if (this.player.isAdActive?.()) return
    const pos = this.player.getPosition()
    if (kind === 'seeked') {
      // Seeks are matched against our own targets, not a time window, so a user seek
      // right after an automatic correction still counts.
      if (!this.isOwnSeek(pos) && Math.abs(pos - this.expectedNow()) > 250) this.intent('seek', pos)
      this.report(true)
      return
    }
    // Only the play or pause we issued ourselves is ours; anything else in the window is the user.
    if (this.ports.now() < this.ownActionUntil && kind === this.ownAction) return
    if (kind === 'pause' && st.playing) this.intent('pause', pos)
    else if (kind === 'play' && !st.playing) this.intent('play', pos)
    this.report(true)
  }

  private intent(a: 'play' | 'pause' | 'seek', pos: number): void {
    if (this.ports.canControl()) {
      this.ports.sendControl(a, Math.round(pos))
      return
    }
    this.ports.onBlocked()
    void this.execute()
  }

  /** Resume after the user unlocks autoplay with a click. */
  async unlock(): Promise<void> {
    await this.execute()
  }

  private loop(): void {
    this.timer = this.ports.setTimeout(() => {
      this.tick()
      if (!this.disposed) this.loop()
    }, TICK_MS)
  }

  private tick(): void {
    const st = this.state
    if (!st || st.mediaId === null) return
    const now = this.ports.now()
    const clock = this.ports.clock()
    if (
      !st.playing ||
      !clock.ready ||
      // A command is waiting for its effective time; correcting now would apply it early.
      this.scheduled !== null ||
      now < this.settleUntil ||
      this.player.isPaused() ||
      this.player.isBuffering() ||
      this.player.isAdActive?.() === true
    ) {
      this.report(false)
      return
    }
    const action = this.drift.step(this.player.getPosition(), this.expectedNow(), now)
    // Added, not multiplied: drift is in media time, so scaling the nudge with the room speed
    // would make it overshoot and hunt at 1.5x and above.
    if (action.kind === 'rate') this.player.setRate(st.rate + action.rate - 1)
    else if (action.kind === 'seek') {
      // Leave any correction behind: the controller now expects the room's plain speed.
      this.player.setRate(st.rate)
      this.markOwn(null)
      this.settleUntil = now + SETTLE_AFTER_COMMAND_MS
      const t0 = this.ports.now()
      void Promise.resolve(this.seekTo(action.toMs)).then(() =>
        this.drift.noteSeekLatency(this.ports.now() - t0),
      )
    }
    this.report(false)
  }

  /** Current drift in ms (positive = ahead). */
  get driftMs(): number {
    return this.drift.smoothed
  }

  private report(force: boolean): void {
    const st = this.state
    const status: PlayerStatus = this.player.isAdActive?.()
      ? 'ad'
      : st?.mediaId && this.player.isBuffering()
        ? 'buffering'
        : 'ready'
    const drift = Math.round(this.drift.smoothed)
    const sync = classifySync(drift, this.drift.isCorrecting)
    const rtt = Math.round(this.ports.clock().rtt)
    // Round trip changes of 25 ms or more are reported too: the server sizes the lead from them.
    const key = `${status}|${sync}|${Math.round(drift / 100)}|${Math.round(rtt / 25)}`
    if (!force && key === this.lastReported) return
    this.lastReported = key
    this.ports.sendStatus(status, sync, drift, rtt)
  }

  /**
   * Report status even if it has not changed. A new connection starts with a default status on
   * the server that other members never see, so status must be re-announced after a reconnect.
   */
  resendStatus(): void {
    this.report(true)
  }

  dispose(): void {
    this.disposed = true
    if (this.timer !== null) this.ports.clearTimeout(this.timer)
    if (this.scheduled !== null) this.ports.clearTimeout(this.scheduled)
    this.unsubs.forEach((u) => u())
  }
}
