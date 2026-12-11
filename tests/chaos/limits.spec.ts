import { randomBytes } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { ChaosProxy } from '../fixtures/chaos'
import { LOG_SALT, workerLogLines } from '../fixtures/logs'
import { ManagedWorker } from '../fixtures/worker'
import { API, ORIGIN, TestClient } from '../fixtures/wsclient'

// Journey J12 (hardening 3.4 F2): connection limits under attack, with real sockets.

const clients: TestClient[] = []
const cleanups: Array<() => Promise<void> | void> = []
test.afterEach(async () => {
  for (const c of clients.splice(0)) c.close()
  for (const f of cleanups.splice(0)) await f()
})

function socket(roomId: string, source: string, base = API) {
  const c = new TestClient(roomId, ORIGIN, { 'x-test-source': source }, base)
  clients.push(c)
  return c
}

const HELLO = { t: 'hello', pv: [1, 1], client: { kind: 'web', ver: 'test', role: 'ui' } } as const

test('J12: the host reconnects ten times while four sources keep the pending slots full', async () => {
  test.setTimeout(120_000)
  const requestId = `j12_${randomBytes(6).toString('hex')}`
  const res = await fetch(`${API}/v1/rooms`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-request-id': requestId },
    body: '{}',
  })
  const { roomId, claimToken } = (await res.json()) as { roomId: string; claimToken: string }

  const proxy = await ChaosProxy.start()
  cleanups.push(() => proxy.close())
  const host = socket(roomId, 'host', proxy.url)
  const hw = await host.hello('Host', { claim: claimToken })

  // Four attacker sources, two pending sockets each, refilled as soon as the server closes one.
  // Locally a server initiated close leaves the client in CLOSING without a close event (see
  // limits.spec.ts in the API project), so the refill watches readyState.
  const attackers = new Map<TestClient, string>()
  const refill = (source: string) => attackers.set(socket(roomId, source), source)
  for (const source of ['x1', 'x2', 'x3', 'x4']) for (let i = 0; i < 2; i++) refill(source)
  let attacking = true
  let refills = 0
  const loop = (async () => {
    while (attacking) {
      for (const [c, source] of attackers) {
        if (c.ws.readyState === WebSocket.CLOSING || c.ws.readyState === WebSocket.CLOSED) {
          attackers.delete(c)
          refill(source)
          refills++
        }
      }
      await new Promise((r) => setTimeout(r, 5))
    }
  })()

  try {
    let token = hw.token!
    for (let i = 0; i < 10; i++) {
      proxy.severAll('rst')
      const again = socket(roomId, 'host', proxy.url)
      const w = await again.hello('Host', { token })
      expect(w.memberId).toBe(hw.memberId)
      expect(w.host).toBe(hw.memberId)
      token = w.token ?? token
    }
  } finally {
    attacking = false
    await loop
  }
  // The attack was real: pending sockets were evicted and refilled throughout.
  const roomHash = workerLogLines().find((l) => l.requestId === requestId)?.roomHash
  const evicted = workerLogLines().filter(
    (l) => l.event === 'ws.evicted' && l.roomHash === roomHash,
  )
  test.info().annotations.push({
    type: 'attack',
    description: `${evicted.length} evictions, ${refills} refills`,
  })
  expect(evicted.length).toBeGreaterThanOrEqual(10)
})

/** Silence long enough for a socket to count as a ghost (limits.ts SILENT_SOCKET_MS is 30 s). */
const GHOST_MS = 33_000

test('J12: at six sockets, a seventh replaces one silent for over 30 s', async () => {
  test.setTimeout(120_000)
  // Default dead peer timing (90 s), so the sweep cannot remove the silent socket first.
  const w = await ManagedWorker.start({ ENVIRONMENT: 'local', LOG_SALT, APP_ORIGINS: ORIGIN })
  cleanups.push(() => w.dispose())
  const proxy = await ChaosProxy.start({ target: w.url })
  cleanups.push(() => proxy.close())
  const created = await fetch(`${w.url}/v1/rooms`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  const { roomId, claimToken } = (await created.json()) as { roomId: string; claimToken: string }

  // The first socket goes through the proxy and will go silent; five more connect directly.
  const ghost = socket(roomId, 'home', proxy.url)
  const hw = await ghost.hello('Host', { claim: claimToken })
  const live: TestClient[] = []
  for (let i = 0; i < 5; i++) {
    const c = socket(roomId, 'home', w.url)
    await c.hello('Host', { token: hw.token })
    live.push(c)
  }
  proxy.blackhole(true)
  // The live five keep talking, as real clients ping every 10 s; the ghost cannot.
  const pinger = setInterval(
    () => live.forEach((c) => c.send({ t: 'ping', i: 1, c: Date.now() })),
    5000,
  )
  try {
    await new Promise((r) => setTimeout(r, GHOST_MS))
  } finally {
    clearInterval(pinger)
  }

  const seventh = socket(roomId, 'home', w.url)
  await seventh.open()
  seventh.send({ ...HELLO, name: 'Host', token: hw.token })
  expect((await seventh.next('welcome')).memberId).toBe(hw.memberId)
  await expect
    .poll(
      () =>
        w.lines().filter((l) => l.event === 'ws.evicted' && l.reason === 'silent_replaced').length,
    )
    .toBe(1)
  // The five live sockets were left alone and still receive the room.
  seventh.send({ t: 'chat', cid: 'c', text: 'replaced the ghost' })
  for (const c of live) await c.next('chat', (m) => m.msg.text === 'replaced the ghost')
})
