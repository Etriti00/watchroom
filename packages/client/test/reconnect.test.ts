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

  it('a returning member offers its pass when the socket opens', async () => {
    vi.useRealTimers()
    const offered: string[][] = []
    const client = new RoomClient({
      url: 'ws://test/v1/rooms/r/ws',
      name: 'Kim',
      kind: 'web',
      role: 'ui',
      version: 'test',
      token: 'member-token',
      createSocket: (_url, protocols) => {
        offered.push(protocols)
        return new DeadNetworkSocket()
      },
    })
    client.connect()
    await vi.waitFor(() => expect(offered).toHaveLength(1))
    const { memberPass } = await import('@watchroom/protocol')
    expect(offered[0]).toEqual(['watchroom', `wr.pass.${await memberPass('member-token')}`])
    client.close()
  })

  it('after a socket with a pass fails before opening, the next attempt goes without it', async () => {
    vi.useRealTimers()
    const offered: string[][] = []
    const sockets: DeadNetworkSocket[] = []
    const client = new RoomClient({
      url: 'ws://test/v1/rooms/r/ws',
      name: 'Kim',
      kind: 'web',
      role: 'ui',
      version: 'test',
      token: 'member-token',
      createSocket: (_url, protocols) => {
        offered.push(protocols)
        const s = new DeadNetworkSocket()
        sockets.push(s)
        return s
      },
    })
    client.connect()
    await vi.waitFor(() => expect(offered).toHaveLength(1))
    // A server older than the pass refuses the handshake: the socket closes without opening.
    sockets[0]!.onclose?.({ code: 1006 })
    await vi.waitFor(() => expect(offered).toHaveLength(2), { timeout: 2000 })
    expect(offered[1]).toEqual([])
    sockets[1]!.onclose?.({ code: 1006 })
    await vi.waitFor(() => expect(offered).toHaveLength(3), { timeout: 2000 })
    expect(offered[2]).toHaveLength(2)
    client.close()
  })

  it('a new member offers no subprotocol, as before the pass', () => {
    const offered: string[][] = []
    const client = new RoomClient({
      url: 'ws://test/v1/rooms/r/ws',
      name: 'Kim',
      kind: 'web',
      role: 'ui',
      version: 'test',
      createSocket: (_url, protocols) => {
        offered.push(protocols)
        return new DeadNetworkSocket()
      },
    })
    client.connect()
    expect(offered).toEqual([[]])
    client.close()
  })
})
