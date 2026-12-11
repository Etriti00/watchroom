import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RoomClient, type SocketLike } from '../src/room-client'

/** A socket on a dead network: close() is accepted, but no close event ever arrives. */
class DeadNetworkSocket implements SocketLike {
  readyState = 1
  onopen: SocketLike['onopen'] = null
  onmessage: SocketLike['onmessage'] = null
  onclose: SocketLike['onclose'] = null
  onerror: SocketLike['onerror'] = null
  send(): void {}
  close(): void {
    this.readyState = 2
  }
}

describe('RoomClient reconnect', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('opens a new connection even when the old socket never reports closing', () => {
    const sockets: DeadNetworkSocket[] = []
    const client = new RoomClient({
      url: 'ws://test/v1/rooms/r/ws',
      name: 'Kim',
      kind: 'web',
      role: 'ui',
      version: 'test',
      createSocket: () => {
        const s = new DeadNetworkSocket()
        sockets.push(s)
        return s
      },
    })
    client.connect()
    expect(sockets).toHaveLength(1)
    client.reconnect()
    expect(client.getSnapshot().phase).toBe('reconnecting')
    vi.advanceTimersByTime(1000)
    expect(sockets).toHaveLength(2)
    client.close()
  })

  it('ends with too_many_connections on close code 4409 and does not reconnect', () => {
    const sockets: DeadNetworkSocket[] = []
    const client = new RoomClient({
      url: 'ws://test/v1/rooms/r/ws',
      name: 'Kim',
      kind: 'web',
      role: 'ui',
      version: 'test',
      createSocket: () => {
        const s = new DeadNetworkSocket()
        sockets.push(s)
        return s
      },
    })
    client.connect()
    sockets[0]!.onclose?.({ code: 4409 })
    expect(client.getSnapshot()).toMatchObject({
      phase: 'ended',
      endReason: 'too_many_connections',
    })
    vi.advanceTimersByTime(20_000)
    expect(sockets).toHaveLength(1)
    client.close()
  })
})
