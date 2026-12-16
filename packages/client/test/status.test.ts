import { describe, expect, it } from 'vitest'
import { RoomClient, type SocketLike } from '../src/room-client'

class RecordingSocket implements SocketLike {
  readyState = 1
  sent: unknown[] = []
  onopen: SocketLike['onopen'] = null
  onmessage: SocketLike['onmessage'] = null
  onclose: SocketLike['onclose'] = null
  onerror: SocketLike['onerror'] = null
  send(data: string): void {
    this.sent.push(JSON.parse(data))
  }
  close(): void {
    this.readyState = 3
  }
}

describe('RoomClient status', () => {
  it('never reports which title the local player shows (issue #30)', () => {
    const socket = new RecordingSocket()
    const client = new RoomClient({
      url: 'ws://test/v1/rooms/r/ws',
      name: 'Kim',
      kind: 'ext',
      role: 'player',
      version: 'test',
      createSocket: () => socket,
    })
    client.connect()
    // Older callers passed the tab's media id as a fifth argument; it must not reach the wire.
    const status = client.status.bind(client) as (...args: unknown[]) => void
    status('wrong_title', 'in_sync', 0, 12, 'youtube:aaaaaaaaaaa')
    const frames = socket.sent.filter((f) => (f as { t: string }).t === 'status')
    expect(frames).toEqual([{ t: 'status', s: 'wrong_title', sync: 'in_sync', d: 0, rtt: 12 }])
    client.close()
  })
})
