import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { initialState } from '@watchroom/sync-core'
import { RoomClient, type SocketLike } from '../src/room-client'

const TRUE_OFFSET = 5000
/** Long enough for every burst ping to be sent, not long enough for the steady ping. */
const PING_BURST_SPAN = 500

/** A socket whose frames the test reads and answers by hand. */
class ScriptedSocket implements SocketLike {
  readyState = 1
  onopen: SocketLike['onopen'] = null
  onmessage: SocketLike['onmessage'] = null
  onclose: SocketLike['onclose'] = null
  onerror: SocketLike['onerror'] = null
  readonly sent: { t: string; i?: number; c?: number }[] = []
  send(data: string): void {
    this.sent.push(JSON.parse(data) as { t: string; i?: number; c?: number })
  }
  close(): void {
    this.readyState = 3
  }
  deliver(msg: object): void {
    this.onmessage?.({ data: JSON.stringify(msg) })
  }
  pings(): { i: number; c: number }[] {
    return this.sent.filter((m) => m.t === 'ping') as { i: number; c: number }[]
  }
}

/**
 * A client whose local clock the test moves by hand. Fake timers decide when callbacks run,
 * so the two can disagree, as they do when a busy page runs its timers late.
 */
function setup() {
  let local = 0
  const socket = new ScriptedSocket()
  const client = new RoomClient({
    url: 'ws://test/v1/rooms/r/ws',
    name: 'Kim',
    kind: 'web',
    role: 'ui',
    version: 'test',
    createSocket: () => socket,
  })
  vi.spyOn(client, 'now').mockImplementation(() => local)
  client.connect()
  socket.onopen?.({})
  socket.deliver({
    t: 'welcome',
    pv: 1,
    memberId: 'm1',
    serverNow: local + TRUE_OFFSET,
    host: 'm1',
    settings: { controlMode: 'everyone', locked: false, waitForBuffering: true, mode: 'sync' },
    state: initialState(),
    members: [],
    chat: [],
    lkAvailable: false,
  })
  /** The server answers a ping `serverDelay` ms after it was sent, read at local time `at`. */
  const answer = (ping: { i: number; c: number }, serverDelay: number, at: number) => {
    local = at
    socket.deliver({ t: 'pong', i: ping.i, c: ping.c, s: ping.c + serverDelay + TRUE_OFFSET })
  }
  return {
    client,
    socket,
    answer,
    setLocal: (t: number) => (local = t),
  }
}

describe('RoomClient clock burst', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('estimates from the fast round trips when a stalled page runs the burst late', () => {
    const { client, socket, answer, setLocal } = setup()
    vi.advanceTimersByTime(0)
    const [first] = socket.pings()
    // The page stalls: the first answer is read 731 ms after its ping went out.
    answer(first!, 10, 731)
    // The overdue burst timers now all run at once, at local time 731.
    vi.advanceTimersByTime(700)
    const rest = socket.pings().slice(1)
    expect(rest).toHaveLength(7)
    for (const p of rest) answer(p, 13, p.c + 26)
    // The last answer ends the burst at once, well before the 3 s deadline.
    expect(client.getSnapshot().phase).toBe('live')
    setLocal(3000)
    vi.advanceTimersByTime(2300)
    expect(client.getSnapshot().phase).toBe('live')
    expect(Math.abs(client.clock.offset - TRUE_OFFSET)).toBeLessThan(2)
    client.close()
  })

  it('goes live from the answers it has when a burst ping is never answered', () => {
    const { client, socket, answer, setLocal } = setup()
    vi.advanceTimersByTime(PING_BURST_SPAN)
    const pings = socket.pings()
    expect(pings).toHaveLength(8)
    for (const p of pings.slice(0, 7)) answer(p, 15, p.c + 30)
    expect(client.getSnapshot().phase).toBe('syncing')
    setLocal(5000)
    vi.advanceTimersByTime(5000)
    expect(client.getSnapshot().phase).toBe('live')
    expect(Math.abs(client.clock.offset - TRUE_OFFSET)).toBeLessThan(2)
    client.close()
  })
})
