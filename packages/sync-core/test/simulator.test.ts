import { describe, expect, it } from 'vitest'
import type { PlaybackState } from '@watchroom/protocol'
import {
  ClockEstimator,
  SyncSession,
  applyControl,
  computeLead,
  initialState,
  p95,
  type Control,
  type PlayerAdapter,
  type PlayerEvent,
} from '../src/index.js'

/** Seeded PRNG so the simulation is deterministic. */
function rng(seed: number) {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 2 ** 32
  }
}

class World {
  t = 0
  private q: Array<{ at: number; id: number; fn: () => void }> = []
  private nextId = 0
  schedule(delay: number, fn: () => void): number {
    const id = this.nextId++
    this.q.push({ at: this.t + Math.max(0, delay), id, fn })
    return id
  }
  cancel(id: number): void {
    this.q = this.q.filter((e) => e.id !== id)
  }
  runUntil(end: number): void {
    for (;;) {
      this.q.sort((a, b) => a.at - b.at || a.id - b.id)
      const e = this.q[0]
      if (!e || e.at > end) break
      this.q.shift()
      this.t = e.at
      e.fn()
    }
    this.t = end
  }
}

/**
 * Simulated HTML5 like player with start latency and seek latency. `rateStartLossMs` models
 * Chromium (issue #2): changing playbackRate away from 1 puts the player that far behind, about
 * 100 ms later, once. Rates within 0.001 of 1 count as 1; changes between other rates cost nothing.
 */
class SimPlayer implements PlayerAdapter {
  readonly id = 'sim'
  readonly rate = 'continuous' as const
  private pos = 0
  private anchor = 0
  private paused = true
  private r = 1
  private startAt: number | null = null
  private handlers = new Map<PlayerEvent, Set<() => void>>()
  rateStarts = 0
  constructor(
    private world: World,
    private startLatency: () => number,
    private rateStartLossMs = 0,
  ) {}
  private advance(): void {
    const now = this.world.t
    if (!this.paused && this.startAt !== null && now > this.startAt) {
      this.pos += (now - Math.max(this.anchor, this.startAt)) * this.r
    }
    this.anchor = now
  }
  getPosition(): number {
    this.advance()
    return this.pos
  }
  isPaused(): boolean {
    return this.paused
  }
  isBuffering(): boolean {
    return false
  }
  play(): Promise<void> {
    this.advance()
    this.paused = false
    this.startAt = this.world.t + this.startLatency()
    return Promise.resolve()
  }
  pause(): void {
    this.advance()
    this.paused = true
  }
  seek(ms: number): void {
    this.advance()
    this.pos = ms
  }
  setRate(r: number): void {
    this.advance()
    if (Math.abs(this.r - 1) <= 0.001 && Math.abs(r - 1) > 0.001) {
      this.rateStarts++
      const loss = this.rateStartLossMs
      if (loss) this.world.schedule(100, () => (this.advance(), (this.pos -= loss)))
    }
    this.r = r
  }
  on(ev: PlayerEvent, cb: () => void): () => void {
    const set = this.handlers.get(ev) ?? new Set()
    set.add(cb)
    this.handlers.set(ev, set)
    return () => set.delete(cb)
  }
}

interface SimClient {
  skew: number
  oneWay: () => number
  clock: ClockEstimator
  player: SimPlayer
  session: SyncSession
}

function runScenario(opts: {
  seed: number
  baseRtt: number
  jitter: number
  clients: number
  rateStartLossMs?: number
}) {
  const rand = rng(opts.seed)
  const world = new World()
  let state: PlaybackState = {
    ...initialState(),
    mediaId: 'url:0123456789abcdef',
    source: { kind: 'url', url: 'https://example.com/a.mp4' },
  }
  const clients: SimClient[] = []

  const broadcast = (s: PlaybackState) => {
    for (const c of clients) world.schedule(c.oneWay(), () => c.session.apply(s))
  }
  const serverControl = (ctl: Control) => {
    const lead = computeLead(clients.map(() => opts.baseRtt / 2 + opts.jitter))
    const next = applyControl(state, ctl, world.t + lead)
    if (next) {
      state = next
      broadcast(state)
    }
  }

  for (let i = 0; i < opts.clients; i++) {
    const skew = (rand() - 0.5) * 10_000
    const oneWay = () => opts.baseRtt / 2 + rand() * opts.jitter
    const clock = new ClockEstimator()
    const player = new SimPlayer(world, () => 20 + rand() * 60, opts.rateStartLossMs)
    const now = () => world.t + skew
    const session = new SyncSession(player, {
      now,
      clock: () => ({ offset: clock.offset, ready: clock.ready, rtt: clock.rtt }),
      canControl: () => true,
      sendControl: (a, p) => world.schedule(oneWay(), () => serverControl({ a, p })),
      sendStatus: () => {},
      onBlocked: () => {},
      onAutoplayBlocked: () => {},
      setTimeout: (cb, ms) => world.schedule(ms, cb),
      clearTimeout: (h) => world.cancel(h as number),
    })
    clients.push({ skew, oneWay, clock, player, session })
    // Join burst of 8 pings then a ping every 10 s.
    const ping = () => {
      const c0 = now()
      world.schedule(oneWay(), () => {
        const s = world.t
        world.schedule(oneWay(), () => {
          clock.addSample(c0, s, now())
          clock.update()
        })
      })
    }
    for (let k = 0; k < 8; k++) world.schedule(k * 60, ping)
    for (let k = 1; k < 30; k++) world.schedule(k * 10_000, ping)
  }

  world.runUntil(1000)
  broadcast(state)
  world.runUntil(1500)
  serverControl({ a: 'play' })

  const offsets: number[] = []
  const sample = () => {
    const pos = clients.map((c) => c.player.getPosition())
    offsets.push(Math.max(...pos) - Math.min(...pos))
  }
  // Ignore the first 5 s of convergence, then sample steady state for 60 s.
  world.runUntil(6500)
  for (let k = 0; k < 600; k++) {
    world.runUntil(world.t + 100)
    sample()
  }
  // A seek mid stream must converge again.
  serverControl({ a: 'seek', p: 120_000 })
  world.runUntil(world.t + 4000)
  const afterSeek: number[] = []
  for (let k = 0; k < 100; k++) {
    world.runUntil(world.t + 100)
    const pos = clients.map((c) => c.player.getPosition())
    afterSeek.push(Math.max(...pos) - Math.min(...pos))
  }
  return {
    steady: p95(offsets),
    afterSeek: p95(afterSeek),
    worst: Math.max(...offsets, ...afterSeek),
    rateStarts: clients.reduce((n, c) => n + c.player.rateStarts, 0),
  }
}

describe('multi client sync simulation', () => {
  it('keeps 4 viewers on one continent within 50 ms at p95', () => {
    const r = runScenario({ seed: 1, baseRtt: 40, jitter: 15, clients: 4 })
    expect(r.steady).toBeLessThan(50)
    expect(r.afterSeek).toBeLessThan(50)
  })
  it('keeps viewers within 15 ms when leaving rate 1 costs 25 ms, without hunting (issue #2)', () => {
    for (let seed = 1; seed <= 8; seed++) {
      const clients = 4
      const r = runScenario({ seed, baseRtt: 40, jitter: 15, clients, rateStartLossMs: 25 })
      expect({ seed, p95: r.steady < 15, worst: r.worst < 20 }).toEqual({
        seed,
        p95: true,
        worst: true,
      })
      // One correction per viewer to converge after joining; a hunting controller starts more.
      expect(r.rateStarts).toBeLessThanOrEqual(clients)
    }
  })
  it('keeps transatlantic viewers within 50 ms at p95', () => {
    const r = runScenario({ seed: 7, baseRtt: 150, jitter: 30, clients: 3 })
    expect(r.steady).toBeLessThan(50)
    expect(r.afterSeek).toBeLessThan(50)
  })
})
