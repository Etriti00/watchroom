import { randomBytes } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { ChaosProxy } from '../fixtures/chaos'
import { workerLogLines } from '../fixtures/logs'
import { API, ORIGIN, TestClient } from '../fixtures/wsclient'

// J6 and J6b (hardening 10.1, F1): a host whose network vanishes without a FIN must be closed by
// the dead peer sweep, so the host role passes on. The test server runs with DEAD_PEER_MS 25 s and
// SWEEP_INTERVAL_MS 30 s (playwright.config.ts). Local hibernation starts after 6 to 12 s idle.
const DEAD_PEER_MS = 25_000
const SWEEP_INTERVAL_MS = 30_000
const HOST_GRACE_MS = 2_000
const BUDGET_MS = DEAD_PEER_MS + 2 * SWEEP_INTERVAL_MS + HOST_GRACE_MS + 5_000

let proxy: ChaosProxy
const cleanup: Array<() => void> = []
test.beforeEach(async () => {
  proxy = await ChaosProxy.start()
})
test.afterEach(async () => {
  for (const f of cleanup.splice(0)) f()
  await proxy.close()
})

async function roomWithSilentHost(pingEveryMs: number) {
  const createId = `dead_${randomBytes(6).toString('hex')}`
  const res = await fetch(`${API}/v1/rooms`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-request-id': createId },
    body: '{}',
  })
  const { roomId, claimToken } = (await res.json()) as { roomId: string; claimToken: string }
  await expect
    .poll(() => workerLogLines().find((l) => l.requestId === createId)?.roomHash)
    .toMatch(/^[0-9a-f]{16}$/)
  const roomHash = workerLogLines().find((l) => l.requestId === createId)!.roomHash as string

  const host = new TestClient(roomId, ORIGIN, {}, proxy.url)
  const hw = await host.hello('Host', { claim: claimToken })
  const b = new TestClient(roomId)
  const bw = await b.hello('B')
  expect(bw.host).toBe(hw.memberId)
  // B stays alive the way a real client does, with periodic pings.
  const keepAlive = setInterval(() => b.send({ t: 'ping', i: 1, c: Date.now() }), pingEveryMs)
  cleanup.push(
    () => clearInterval(keepAlive),
    () => host.close(),
    () => b.close(),
  )

  // The host's network vanishes: its connection stays open but nothing gets through.
  proxy.blackhole(true)
  const silentAt = Date.now()
  return { roomHash, hw, b, bw, silentAt }
}

const lines = (roomHash: string, event: string) =>
  workerLogLines().filter((l) => l.roomHash === roomHash && l.event === event)

test('J6: a silent host is closed by the sweep and the host role passes on', async () => {
  test.setTimeout(BUDGET_MS + 30_000)
  const { roomHash, b, bw, silentAt } = await roomWithSilentHost(5_000)

  const h = await b.next('host', () => true, BUDGET_MS)
  expect(h).toMatchObject({ member: bw.memberId, reason: 'left' })
  const elapsed = Date.now() - silentAt
  expect(elapsed).toBeGreaterThanOrEqual(DEAD_PEER_MS)

  // Only the silent socket was swept; B, which kept pinging, was not.
  const swept = lines(roomHash, 'peer.silent_close')
  expect(swept).toHaveLength(1)
  expect(b.closed).toBeNull()

  // Alarm cost: about one sweep alarm per interval while sockets are open, plus the handful of
  // other deadlines (hello, host grace), never a busy loop.
  const alarms = lines(roomHash, 'alarm.run').length
  test.info().annotations.push({ type: 'alarms over the run', description: String(alarms) })
  expect(alarms).toBeLessThanOrEqual(Math.ceil(elapsed / SWEEP_INTERVAL_MS) + 4)
})

test('J6b: the ghost host is still removed when the room hibernates meanwhile', async () => {
  test.setTimeout(BUDGET_MS + 30_000)
  // B pings every 15 s. Each ping runs the inline sweep (due at half the 30 s interval), so the
  // sweep alarm lands on a later ping instead of between pings, and every idle gap is 15 s: longer
  // than the local hibernation idle time, so the room hibernates between pings.
  const { roomHash, b, bw } = await roomWithSilentHost(15_000)
  const wakesBefore = lines(roomHash, 'do.wake').length

  const h = await b.next('host', () => true, BUDGET_MS)
  expect(h).toMatchObject({ member: bw.memberId, reason: 'left' })
  expect(lines(roomHash, 'do.wake').length).toBeGreaterThan(wakesBefore)
  expect(lines(roomHash, 'peer.silent_close')).toHaveLength(1)
})
