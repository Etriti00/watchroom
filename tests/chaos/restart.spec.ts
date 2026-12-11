import { randomBytes } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { LOG_SALT, workerLogLines } from '../fixtures/logs'
import { ManagedWorker } from '../fixtures/worker'
import { API, ORIGIN, TestClient } from '../fixtures/wsclient'

// Journeys J3, J4 and J11 (hardening 10.1), plus alarm survival across a restart.

const LOCAL = {
  ENVIRONMENT: 'local',
  LOG_SALT,
  APP_ORIGINS: ORIGIN,
  HOST_GRACE_MS: '2000',
  RATE_LIMIT_SCALE: '100',
}

/** Silence long enough for an idle room to hibernate locally, with margin over 6 to 12 s. */
const HIBERNATION_IDLE_MS = 20_000

const media = {
  mediaId: 'url:0123456789abcdef',
  title: 'Restart clip',
  source: { kind: 'url', url: 'https://media.example.test/restart.mp4' },
}

const workers: ManagedWorker[] = []
const clients: TestClient[] = []
test.afterEach(async () => {
  for (const c of clients.splice(0)) c.close()
  // Dispose every worker even if one fails, then report the first failure.
  const errors: unknown[] = []
  for (const w of workers.splice(0)) await w.dispose().catch((err: unknown) => errors.push(err))
  if (errors.length) throw errors[0]
})

async function managed(vars: Record<string, string>) {
  const w = await ManagedWorker.start(vars)
  workers.push(w)
  return w
}

function client(roomId: string, base: string) {
  const c = new TestClient(roomId, ORIGIN, {}, base)
  clients.push(c)
  return c
}

async function createRoom(base: string, requestId?: string) {
  const res = await fetch(`${base}/v1/rooms`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(requestId ? { 'x-request-id': requestId } : {}),
    },
    body: '{}',
  })
  expect(res.status).toBe(201)
  return (await res.json()) as { roomId: string; claimToken: string }
}

test('J3: after the whole worker is killed and restarted, every client resumes with the room intact', async () => {
  test.setTimeout(180_000)
  const w = await managed(LOCAL)
  const { roomId, claimToken } = await createRoom(w.url)
  const host = client(roomId, w.url)
  const hw = await host.hello('Host', { claim: claimToken })
  const guest = client(roomId, w.url)
  const gw = await guest.hello('Guest')
  host.send({ t: 'ctl', id: 'l', a: 'load', m: media, br: 0 })
  await host.next('state', (s) => s.ack === 'l')
  host.send({ t: 'ctl', id: 'p', a: 'play', br: 1 })
  const playing = await host.next('state', (s) => s.ack === 'p')
  guest.send({ t: 'chat', cid: 'c1', text: 'before the crash' })
  await host.next('chat', (c) => c.msg.text === 'before the crash')

  // Kill the whole process tree without warning; both sockets drop.
  const wakesBefore = w.lines().filter((l) => l.event === 'do.wake').length
  await w.stop()
  await host.waitClose(15_000)
  await guest.waitClose(15_000)
  await w.restart()

  const host2 = client(roomId, w.url)
  const h2 = await host2.hello('Host', { token: hw.token })
  const guest2 = client(roomId, w.url)
  const g2 = await guest2.hello('Guest', { token: gw.token })
  expect(h2.memberId).toBe(hw.memberId)
  expect(g2.memberId).toBe(gw.memberId)
  expect(g2.host).toBe(hw.memberId)
  expect(g2.state).toMatchObject({
    mediaId: media.mediaId,
    playing: true,
    revision: playing.state.revision,
  })
  expect(g2.chat.map((m) => m.text)).toContain('before the crash')
  expect(g2.members.map((m) => m.id)).toEqual(expect.arrayContaining([hw.memberId, gw.memberId]))
  // The room object really started again, from storage, after the restart.
  expect(w.lines().filter((l) => l.event === 'do.wake').length).toBeGreaterThan(wakesBefore)
})

test('an idle expiry alarm still fires after a restart', async () => {
  test.setTimeout(180_000)
  const w = await managed({ ...LOCAL, IDLE_EXPIRY_MS: '8000' })
  const { roomId, claimToken } = await createRoom(w.url)
  const host = client(roomId, w.url)
  await host.hello('Host', { claim: claimToken })
  // The last member leaves and the room arms its idle expiry alarm. Wait until the disconnect
  // was handled and the room shows nobody online, so the alarm was stored before the crash.
  host.close()
  await host.waitClose()
  await expect.poll(() => w.lines().some((l) => l.event === 'ws.close')).toBe(true)
  const info = await fetch(`${w.url}/v1/rooms/${roomId}`)
  expect(info.status).toBe(200)
  expect(await info.json()).toMatchObject({ memberCount: 0 })
  // memberCount comes from memory, so this round trip makes it very likely, not certain, that the
  // alarm was stored before the crash. A lost alarm fails below instead of passing wrongly.
  await w.restart()
  // Well before the 60 s sweep alarm, which would also end the room: this must be the idle alarm.
  await expect
    .poll(async () => (await fetch(`${w.url}/v1/rooms/${roomId}`)).status, { timeout: 30_000 })
    .toBe(404)
  expect(w.lines().some((l) => l.event === 'room.expired')).toBe(true)
})

test('J11: a production worker without its secrets refuses to create rooms and is not ready', async () => {
  test.setTimeout(120_000)
  // No CREATE_CODE, no LOG_SALT, and a test only override that must not take effect.
  const w = await managed({ ENVIRONMENT: 'production', APP_ORIGINS: ORIGIN, HOST_GRACE_MS: '1' })
  const created = await fetch(`${w.url}/v1/rooms`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  expect(created.status).toBe(503)
  expect((await fetch(`${w.url}/health/ready`)).status).toBe(503)
  // Readiness names what is wrong (never values), including the override set outside local.
  await expect
    .poll(() => w.lines().find((l) => l.event === 'ready.unavailable')?.settings)
    .toEqual(expect.arrayContaining(['CREATE_CODE', 'LOG_SALT', 'HOST_GRACE_MS']))
})

test('J11: a test only override has no effect outside local', async () => {
  test.setTimeout(120_000)
  // Valid secrets, plus RATE_LIMIT_SCALE 100, which would allow 2,000 lookups in a burst.
  const w = await managed({
    ENVIRONMENT: 'production',
    CREATE_CODE: 'a-creation-code-of-32-characters',
    LOG_SALT: LOG_SALT,
    APP_ORIGINS: ORIGIN,
    RATE_LIMIT_SCALE: '100',
  })
  // The party lookup allows a burst of 20 per address by default, refilling one a second. With
  // the override ignored, 30 lookups in a row are rate limited; at scale 100 none would be.
  const statuses: number[] = []
  for (let i = 0; i < 30; i++) {
    statuses.push((await fetch(`${w.url}/v1/rooms/${'x'.repeat(22)}`)).status)
  }
  expect(statuses).toContain(429)
})

test('J4: an idle room hibernates and wakes on the next message with its state intact', async () => {
  test.setTimeout(90_000)
  const createId = `j4_${randomBytes(6).toString('hex')}`
  const { roomId, claimToken } = await createRoom(API, createId)
  await expect
    .poll(() => workerLogLines().find((l) => l.requestId === createId)?.roomHash)
    .toMatch(/^[0-9a-f]{16}$/)
  const roomHash = workerLogLines().find((l) => l.requestId === createId)!.roomHash
  const wakes = () =>
    workerLogLines().filter((l) => l.event === 'do.wake' && l.roomHash === roomHash).length

  const host = client(roomId, API)
  await host.hello('Host', { claim: claimToken })
  host.send({ t: 'ctl', id: 'l', a: 'load', m: media, br: 0 })
  const loaded = await host.next('state', (s) => s.ack === 'l')
  host.send({ t: 'chat', cid: 'c1', text: 'before the nap' })
  await host.next('chat', () => true)
  const before = wakes()

  // Stay silent past the local hibernation idle time (6 to 12 s, measured in 17j1). The idle
  // period is the subject of this journey, not a wait for something to happen.
  await new Promise((resolve) => setTimeout(resolve, HIBERNATION_IDLE_MS))
  host.send({ t: 'ping', i: 1, c: Date.now() })
  await host.next('pong', () => true)
  await expect.poll(wakes).toBeGreaterThan(before)

  const late = client(roomId, API)
  const lw = await late.hello('Late')
  expect(lw.state).toMatchObject({ mediaId: media.mediaId, revision: loaded.state.revision })
  expect(lw.chat.map((m) => m.text)).toContain('before the nap')
})
