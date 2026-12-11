import { randomBytes } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { memberPass, wsProtocols } from '@watchroom/protocol'
import { workerLogLines } from '../fixtures/logs'
import { API, createRoom, ORIGIN, TestClient } from '../fixtures/wsclient'

// Connection limits (hardening 3.4 F2, journey J12). Locally every client shares one address, so
// tests assign sources with x-test-source, which the Worker honors only in local mode.

const clients: TestClient[] = []
test.afterEach(() => {
  for (const c of clients.splice(0)) c.close()
})

function socket(roomId: string, source: string) {
  const c = new TestClient(roomId, undefined, { 'x-test-source': source })
  clients.push(c)
  return c
}

/** Creates a room and finds its roomHash, to read the room's own log lines. */
async function roomWithHash() {
  const requestId = `lim_${randomBytes(6).toString('hex')}`
  const res = await fetch(`${API}/v1/rooms`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-request-id': requestId },
    body: '{}',
  })
  const { roomId, claimToken } = (await res.json()) as { roomId: string; claimToken: string }
  await expect
    .poll(() => workerLogLines().find((l) => l.requestId === requestId)?.roomHash)
    .toBeTruthy()
  const roomHash = workerLogLines().find((l) => l.requestId === requestId)!.roomHash
  return {
    roomId,
    claimToken,
    evictions: () =>
      workerLogLines().filter((l) => l.event === 'ws.evicted' && l.roomHash === roomHash),
  }
}

/**
 * The server closed this socket. Local workerd starts the close handshake but does not finish the
 * TCP teardown for a close started outside the socket's own handler (see "closes sockets that
 * never say hello" in room.spec.ts), so the client sees CLOSING without a close event; the code
 * is asserted from the room's log instead.
 */
async function serverClosed(c: TestClient) {
  await expect.poll(() => c.ws.readyState, { timeout: 2000 }).not.toBe(WebSocket.OPEN)
}

/** Opens a socket that never says hello (a pending socket). */
async function pending(roomId: string, source: string) {
  const c = socket(roomId, source)
  await c.open()
  return c
}

test('a source with 2 pending sockets that opens a third loses its oldest, others unaffected', async () => {
  const { roomId, evictions } = await roomWithHash()
  const other1 = await pending(roomId, 'other')
  const other2 = await pending(roomId, 'other')
  const a1 = await pending(roomId, 'a')
  const a2 = await pending(roomId, 'a')
  const a3 = await pending(roomId, 'a')
  // Well before the 5 s hello timeout: this is the per source limit, not the deadline.
  await serverClosed(a1)
  expect(evictions().map((l) => [l.code, l.reason])).toEqual([[4408, 'pending_evicted']])
  // The newest always wins, and the other source keeps both of its sockets.
  for (const c of [a2, a3, other1, other2]) expect(c.ws.readyState).toBe(WebSocket.OPEN)
  const welcome = await a3.hello('Late but fine', {})
  expect(welcome.memberId).toBeTruthy()
})

test('a 9th pending socket in a room is accepted and the oldest parked socket gets 4408', async () => {
  const { roomId, evictions } = await roomWithHash()
  const parked: TestClient[] = []
  for (let i = 0; i < 8; i++) parked.push(await pending(roomId, `s${i}`))
  const ninth = await pending(roomId, 'ninth')
  await serverClosed(parked[0]!)
  expect(evictions().map((l) => [l.code, l.reason])).toEqual([[4408, 'pending_evicted']])
  for (const c of parked.slice(1)) expect(c.ws.readyState).toBe(WebSocket.OPEN)
  expect((await ninth.hello('Ninth')).memberId).toBeTruthy()
})

test('a member holds 6 sockets without a single close; the 7th gets 4409 before welcome', async () => {
  const { json } = await createRoom()
  const first = socket(json.roomId, 'home')
  const hw = await first.hello('Host', { claim: json.claimToken })
  const six = [first]
  for (let i = 1; i < 6; i++) {
    const c = socket(json.roomId, 'home')
    await c.hello('Host', { token: hw.token })
    six.push(c)
  }
  const seventh = socket(json.roomId, 'home')
  await seventh.open()
  seventh.send({
    t: 'hello',
    pv: [1, 1],
    client: { kind: 'web', ver: 'test', role: 'ui' },
    name: 'Host',
    token: hw.token,
  })
  expect(await seventh.waitClose(3000)).toBe(4409)
  expect(seventh.inbox.some((m) => m.t === 'welcome')).toBe(false)

  // The six are untouched and still receive the room: no eviction loop.
  six[0]!.send({ t: 'chat', cid: 'after', text: 'still here' })
  for (const c of six) {
    await c.next('chat', (m) => m.msg.text === 'still here')
    expect(c.closed).toBeNull()
  }
})

/** A returning member's socket, presenting its pass when it opens. */
async function memberSocket(roomId: string, source: string, token: string) {
  const c = new TestClient(
    roomId,
    ORIGIN,
    { 'x-test-source': source },
    API,
    wsProtocols(await memberPass(token)),
  )
  clients.push(c)
  await c.open()
  return c
}

test('a returning member with its pass is never pushed out by an anonymous flood', async () => {
  const { roomId, claimToken, evictions } = await roomWithHash()
  const first = socket(roomId, 'home')
  const hw = await first.hello('Sam', { claim: claimToken })
  // The member comes back (a second tab) while the room is flooded with anonymous pending sockets.
  for (let i = 0; i < 8; i++) await pending(roomId, `flood${i}`)
  const back = await memberSocket(roomId, 'home', hw.token!)
  for (let i = 8; i < 24; i++) await pending(roomId, `flood${i}`)
  // 24 anonymous sockets against a room limit of 8: exactly 16 evicted, none of them the member.
  await expect.poll(() => evictions().length).toBe(16)
  expect(back.ws.readyState).toBe(WebSocket.OPEN)
  const w = await back.hello('Sam', { token: hw.token })
  expect(w.memberId).toBe(hw.memberId)
})

test('a forged pass counts as an anonymous socket', async () => {
  const { roomId, evictions } = await roomWithHash()
  const forged = await memberSocket(roomId, 'forger', 'not-a-member-token')
  const parked: TestClient[] = []
  for (let i = 0; i < 8; i++) parked.push(await pending(roomId, `p${i}`))
  await serverClosed(forged)
  expect(evictions()).toHaveLength(1)
  for (const c of parked) expect(c.ws.readyState).toBe(WebSocket.OPEN)
})

test('a member holds at most 2 pending sockets with its pass', async () => {
  const { roomId, evictions } = await roomWithHash()
  const host = socket(roomId, 'home')
  const w = await host.hello('Kim')
  const a = await memberSocket(roomId, 'phone', w.token!)
  const b = await memberSocket(roomId, 'laptop', w.token!)
  const c = await memberSocket(roomId, 'tablet', w.token!)
  await serverClosed(a)
  expect(evictions().map((l) => l.reason)).toEqual(['pending_evicted'])
  for (const s of [b, c]) expect(s.ws.readyState).toBe(WebSocket.OPEN)
})
