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
  setRate = () => {}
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
    setTimeout: () => null,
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
  return { player, session, sent, statuses, state, advance: (ms: number) => (now += ms) }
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
