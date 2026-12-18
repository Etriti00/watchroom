import { describe, expect, it } from 'vitest'
import { SyncSession, type PlayerAdapter, type PlayerEvent } from '../src/session.js'
import type { PlaybackState } from '@watchroom/protocol'

/** A player that fires its events synchronously, like a media element after the call. */
class FakePlayer implements PlayerAdapter {
  readonly id = 'fake'
  readonly rate = 'continuous' as const
  paused = true
  position = 0
  private listeners = new Map<PlayerEvent, Array<() => void>>()
  getPosition = () => this.position
  isPaused = () => this.paused
  isBuffering = () => false
  play = () => {
    this.paused = false
    this.emit('play')
    return Promise.resolve()
  }
  pause = () => {
    this.paused = true
    this.emit('pause')
  }
  seek = (ms: number) => {
    this.position = ms
    this.emit('seeked')
  }
  rates: number[] = []
  setRate = (rate: number) => {
    this.rates.push(rate)
  }
  on(event: PlayerEvent, cb: () => void) {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), cb])
    return () => {}
  }
  emit(event: PlayerEvent) {
    for (const cb of this.listeners.get(event) ?? []) cb()
  }
}

function setup() {
  let now = 1_000
  // The session's tick loop: run with tick(), which fires the timers due so far.
  const timers: Array<() => void> = []
  const sent: Array<{ a: string; p: number }> = []
  const statuses: string[] = []
  const player = new FakePlayer()
  const session = new SyncSession(player, {
    now: () => now,
    clock: () => ({ offset: 0, ready: true, rtt: 20 }),
    canControl: () => true,
    sendControl: (a, p) => sent.push({ a, p }),
    sendStatus: (s, sync) => statuses.push(`${s}|${sync}`),
    onBlocked: () => {},
    onAutoplayBlocked: () => {},
    setTimeout: (cb) => timers.push(cb),
    clearTimeout: () => {},
  })
  const state = (over: Partial<PlaybackState>): PlaybackState => ({
    mediaId: 'url:0123456789abcdef',
    mediaTitle: null,
    source: { kind: 'url', url: 'https://example.com/a.mp4' },
    playing: false,
    position: 0,
    rate: 1,
    serverTimeAtPosition: now,
    revision: 1,
    waitingFor: [],
    ...over,
  })
  const takeTimers = () => timers.splice(0)
  const tick = () => takeTimers().forEach((cb) => cb())
  return {
    takeTimers,
    player,
    session,
    sent,
    statuses,
    state,
    tick,
    advance: (ms: number) => (now += ms),
  }
}

const flush = () => new Promise((r) => setTimeout(r, 0))

describe('SyncSession intent detection', () => {
  it('does not echo its own play back to the room', async () => {
    const { session, sent, state } = setup()
    session.apply(state({ playing: true, revision: 2 }))
    await flush()
    expect(sent).toEqual([])
    session.dispose()
  })

  it('sends a user pause that lands right after its own play', async () => {
    // Regression: any pause within 700 ms of our own action used to be ignored, leaving the
    // room playing while this player stayed paused.
    const { player, session, sent, state, advance } = setup()
    session.apply(state({ playing: true, revision: 2 }))
    await flush()
    advance(200)
    player.position = 200
    player.pause()
    expect(sent).toEqual([{ a: 'pause', p: 200 }])
    session.dispose()
  })

  it('sends a user play that lands right after its own pause', async () => {
    const { player, session, sent, state, advance } = setup()
    player.paused = false
    session.apply(state({ playing: false, position: 500, revision: 2 }))
    await flush()
    sent.length = 0
    advance(100)
    await player.play()
    expect(sent.map((x) => x.a)).toEqual(['play'])
    session.dispose()
  })
})

describe('SyncSession status reports', () => {
  it('re-announces an unchanged status on request, for a new connection', () => {
    const { session, statuses } = setup()
    session.resendStatus()
    session.resendStatus()
    // The same status twice: an unchanged report is not suppressed when explicitly requested.
    expect(statuses).toEqual(['ready|in_sync', 'ready|in_sync'])
  })
})

describe('SyncSession drift correction', () => {
  it('returns the player to rate 1 when the drift controller seeks', async () => {
    // Otherwise a correction rate of up to 5 percent survives the seek, while the controller
    // believes the player is at 1 and expects the next start to cost the rate start loss.
    const { player, session, state, tick, advance } = setup()
    player.paused = false
    session.apply(state({ playing: true, revision: 2 }))
    await flush()
    advance(1000)
    player.position = 1100 // 100 ms ahead: a rate correction starts
    tick()
    expect(player.rates.at(-1)).toBeLessThan(1)
    advance(400)
    player.position = 1400 + 3000 // a stall or jump: the controller seeks
    tick()
    await flush()
    expect(player.position).toBe(1400)
    expect(player.rates.at(-1)).toBe(1)
    session.dispose()
  })

  it('corrects around the room speed, not around 1', async () => {
    const { player, session, state, tick, advance } = setup()
    player.paused = false
    session.apply(state({ playing: true, rate: 1.5, revision: 2 }))
    await flush()
    expect(player.rates.at(-1)).toBe(1.5)
    advance(1000)
    player.position = 1500 + 100 // 100 ms ahead of 1.5x playback
    tick()
    expect(player.rates.at(-1)).toBeCloseTo(1.5 - 0.05, 5)
    advance(400)
    player.position = 2100 + 3000 // a jump: the controller seeks
    tick()
    await flush()
    expect(player.position).toBe(2100)
    expect(player.rates.at(-1)).toBe(1.5)
    session.dispose()
  })

  it.each([
    [1, 1030, true],
    [1.5, 1530, false],
    [1.5, 1545, true],
  ])(
    'at speed %d, position %d after a second starts a correction: %s',
    async (rate, pos, nudged) => {
      const { player, session, state, tick, advance } = setup()
      player.paused = false
      session.apply(state({ playing: true, rate, revision: 2 }))
      await flush()
      advance(1000)
      player.position = pos
      tick()
      expect(player.rates.at(-1) !== rate).toBe(nudged)
      session.dispose()
    },
  )

  it('leaves the player alone until a speed change takes effect', async () => {
    const { player, session, state, takeTimers, advance } = setup()
    player.paused = false
    session.apply(state({ playing: true, revision: 2 }))
    await flush()
    advance(1000)
    player.position = 1000
    const before = player.rates.length
    session.apply(
      state({ playing: true, rate: 2, position: 1200, serverTimeAtPosition: 2200, revision: 3 }),
    )
    player.position = 1100
    advance(100)
    const [loop, run] = takeTimers()
    loop?.()
    expect(player.rates.length).toBe(before)
    advance(100)
    player.position = 1200
    run?.()
    expect(player.rates.at(-1)).toBe(2)
    session.dispose()
  })
})
