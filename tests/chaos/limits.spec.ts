import { randomBytes } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { memberPass, wsProtocols } from '@watchroom/protocol'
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

function socket(roomId: string, source: string, base = API, protocols: string[] = []) {
  const c = new TestClient(roomId, ORIGIN, { 'x-test-source': source }, base, protocols)
  clients.push(c)
  return c
}

const HELLO = { t: 'hello', pv: [1, 1], client: { kind: 'web', ver: 'test', role: 'ui' } } as const

/**
 * How long the reconnecting host waits before hello: a slow mobile round trip. Locally a round trip
 * is about 1 ms, too short for any flood to matter; this is the window the attack targets.
 */
const SLOW_HELLO_MS = 300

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

  // The flood from the security review of #24: fresh upgrades from rotating networks, faster
  // than one round trip, so each one evicts the oldest anonymous pending socket. Closed attacker
  // sockets are dropped from the list (locally a server initiated close only reaches CLOSING).
  const attackers = new Set<TestClient>()
  let attacking = true
  let opened = 0
  const loop = (async () => {
    while (attacking) {
      for (const c of attackers)
        if (c.ws.readyState !== WebSocket.OPEN && c.ws.readyState !== WebSocket.CONNECTING)
          attackers.delete(c)
      attackers.add(socket(roomId, `x${opened++ % 16}`))
      await new Promise((r) => setTimeout(r, 5))
    }
  })()

  // Control: a brand new joiner without a pass, as slow as the host below, is pushed out. This
  // shows the flood is strong enough to lock people out, and that the pass is what protects.
  const newcomer = socket(roomId, 'newcomer')
  await newcomer.open()
  await new Promise((r) => setTimeout(r, SLOW_HELLO_MS))
  expect(newcomer.ws.readyState).not.toBe(WebSocket.OPEN)

  try {
    let token = hw.token!
    for (let i = 0; i < 10; i++) {
      proxy.severAll('rst')
      // A returning member presents its pass when the socket opens, so the flood cannot push it
      // out however long its hello takes.
      const again = socket(roomId, 'host', proxy.url, wsProtocols(await memberPass(token)))
      await again.open()
      const openedBefore = opened
      await new Promise((r) => setTimeout(r, SLOW_HELLO_MS))
      // The flood really ran during this socket's pending window: more than the room limit.
      expect(opened - openedBefore).toBeGreaterThan(8)
      const w = await again.hello('Host', { token })
      expect(w.memberId).toBe(hw.memberId)
      expect(w.host).toBe(hw.memberId)
      token = w.token ?? token
    }
  } finally {
    attacking = false
    await loop
  }
  // The attack was real: attacker sockets were evicted throughout.
  const roomHash = workerLogLines().find((l) => l.requestId === requestId)?.roomHash
  const evicted = workerLogLines().filter(
    (l) => l.event === 'ws.evicted' && l.roomHash === roomHash,
  )
  test.info().annotations.push({
    type: 'attack',
    description: `${evicted.length} evictions, ${opened} attacker sockets`,
  })
  // Nearly every attacker socket evicted another; the last few upgrades were still in flight.
  expect(evicted.length).toBeGreaterThan(opened / 2)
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
