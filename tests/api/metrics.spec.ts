import { randomBytes } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { API, TestClient } from '../fixtures/wsclient'
import { metricLines, workerLogLines, type MetricLine } from '../fixtures/logs'

// J9: a scripted session produces the documented data points (hardening 6.3) with bounded
// dimensions, and no point carries a name, token, URL or room id.

const media = {
  mediaId: 'url:0123456789abcdef',
  title: 'Metrics clip',
  source: { kind: 'url', url: 'https://media.example.test/metrics-clip.mp4' },
}

test('a scripted session emits the documented metrics', async () => {
  const createId = `metrics_${randomBytes(6).toString('hex')}`
  const created = await fetch(`${API}/v1/rooms`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-request-id': createId },
    body: '{}',
  })
  expect(created.status).toBe(201)
  const { roomId, claimToken } = (await created.json()) as { roomId: string; claimToken: string }
  await expect
    .poll(() => workerLogLines().find((l) => l.requestId === createId)?.roomHash)
    .toMatch(/^[0-9a-f]{16}$/)
  const roomHash = workerLogLines().find((l) => l.requestId === createId)!.roomHash as string

  const host = new TestClient(roomId)
  const hostWelcome = await host.hello('Metrics Host', { claim: claimToken })
  const guest = new TestClient(roomId)
  const guestWelcome = await guest.hello('Metrics Guest')

  host.send({ t: 'ctl', id: 'l', a: 'load', m: media, br: 0 })
  await guest.next('state', (s) => s.cause === 'load')
  host.send({ t: 'ctl', id: 'p', a: 'play', br: 1 })
  await guest.next('state', (s) => s.state.playing)
  await host.next('state', (s) => s.ack === 'p')

  // The guest reports in sync, then stalls long enough to pause the room, then recovers.
  guest.send({ t: 'status', s: 'ready', sync: 'in_sync', d: 5, rtt: 20 })
  guest.send({ t: 'status', s: 'buffering', sync: 'behind', d: 900 })
  await host.next('state', (s) => s.cause === 'auto_wait', 8000)
  guest.send({ t: 'status', s: 'ready', sync: 'in_sync', d: 10 })
  await host.next('state', (s) => s.cause === 'auto_resume', 5000)
  // A second stall, this time ended by the host pressing play.
  guest.send({ t: 'status', s: 'buffering', sync: 'behind', d: 800 })
  await host.next('state', (s) => s.cause === 'auto_wait', 8000)
  host.send({ t: 'ctl', id: 'p2', a: 'play', br: 2 })
  await host.next('state', (s) => s.ack === 'p2' && s.state.playing, 5000)
  guest.send({ t: 'status', s: 'ready', sync: 'in_sync', d: 10 })

  // A chat flood trips the per connection limit.
  for (let i = 0; i < 12; i++) guest.send({ t: 'chat', cid: `f${i}`, text: 'flood' })
  await guest.next('error', (e) => e.code === 'rate_limited')
  guest.close()
  await guest.waitClose()
  host.close()
  await host.waitClose()

  // A lookup of a party that does not exist. Its point has no room index, so count from here.
  const infoMisses = () =>
    metricLines().filter((m) => m.blobs[0] === 'room_info_miss' && m.blobs[1] === 'info').length
  const missesBefore = infoMisses()
  const missing = await fetch(
    `${API}/v1/rooms/${randomBytes(16).toString('base64url').slice(0, 22)}`,
  )
  expect(missing.status).toBe(404)

  const mine = (event: string) => (m: MetricLine) => m.index === roomHash && m.blobs[0] === event
  const expectPoint = async (event: string, pred: (m: MetricLine) => boolean = () => true) => {
    await expect
      .poll(() => metricLines().filter(mine(event)).some(pred), { message: `${event} point` })
      .toBe(true)
  }

  await expectPoint('room', (m) => m.blobs[1] === 'created')
  await expectPoint(
    'hello',
    (m) => m.blobs[1] === 'ok' && m.blobs[2] === 'web' && m.doubles[1] === 2,
  )
  for (const action of ['load', 'play'])
    await expectPoint('control', (m) => m.blobs[1] === action && m.doubles[0] > 0)
  await expectPoint('wait', (m) => m.blobs[1] === 'auto' && m.doubles[0] > 0 && m.doubles[1] === 1)
  await expectPoint('wait', (m) => m.blobs[1] === 'user' && m.doubles[0] > 0 && m.doubles[1] === 1)
  await expectPoint('rate_limited', (m) => m.blobs[1] === 'chat')
  await expectPoint('sync_interval', (m) => m.blobs[1] === 'in_sync' && m.blobs[2] === 'web')
  await expectPoint('join_to_in_sync', (m) => m.blobs[1] === 'web' && m.doubles[0] >= 0)
  await expectPoint('ws_close', (m) => /^\d{4}$/.test(m.blobs[1]) && m.blobs[2] === 'web')

  await expect.poll(infoMisses).toBeGreaterThan(missesBefore)

  // HTTP points carry only route templates and status classes.
  const http = metricLines().filter((m) => m.blobs[0] === 'http')
  expect(http.some((m) => m.blobs[1] === '/v1/rooms' && m.blobs[2] === '2xx')).toBe(true)
  for (const m of http) {
    expect(m.index).toBe('none')
    expect(['/v1/rooms', '/v1/rooms/:id', 'ws', 'health', '/v1/other']).toContain(m.blobs[1])
  }

  // Nothing identifying in any point.
  const text = JSON.stringify(metricLines())
  for (const secret of [
    roomId,
    claimToken,
    hostWelcome.token,
    guestWelcome.token,
    'Metrics Host',
    'Metrics Guest',
    media.source.url,
  ])
    expect(text).not.toContain(secret)
})
