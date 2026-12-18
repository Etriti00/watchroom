import { expect, test } from '@playwright/test'
import { CLOSE } from '@watchroom/protocol'
import { API, TestClient, createRoom } from '../fixtures/wsclient'
import { callIdentities, joinSignal } from '../fixtures/livekit'

const media = {
  mediaId: 'url:0123456789abcdef',
  title: 'Test clip',
  source: { kind: 'url', url: 'https://example.com/clip.mp4' },
}

async function hostedRoom() {
  const { json } = await createRoom()
  const host = new TestClient(json.roomId)
  const welcome = await host.hello('Host', { claim: json.claimToken })
  return { roomId: json.roomId, host, welcome }
}

test.describe('HTTP', () => {
  test('creating a room returns 201 with a location and claim token', async () => {
    const { res, json } = await createRoom({ mode: 'broadcast' })
    expect(res.status).toBe(201)
    expect(res.headers.get('location')).toBe(`/v1/rooms/${json.roomId}`)
    expect(json.roomId).toMatch(/^[A-Za-z0-9_-]{22}$/)
    expect(res.headers.get('x-request-id')).toBeTruthy()
  })

  test('room info is available and unknown rooms are 404 problem details', async () => {
    const { json } = await createRoom()
    const ok = await fetch(`${API}/v1/rooms/${json.roomId}`)
    expect(ok.status).toBe(200)
    expect(await ok.json()).toMatchObject({ roomId: json.roomId, mode: 'broadcast', locked: false })
    for (const id of ['AAAAAAAAAAAAAAAAAAAAAA', 'bad id', '../../etc']) {
      const res = await fetch(`${API}/v1/rooms/${encodeURIComponent(id)}`)
      expect(res.status).toBe(404)
      expect(res.headers.get('content-type')).toContain('application/problem+json')
    }
  })

  test('invalid creation bodies are rejected', async () => {
    const res = await fetch(`${API}/v1/rooms`, { method: 'POST', body: '{"mode":"nope"}' })
    expect(res.status).toBe(422)
    const bad = await fetch(`${API}/v1/rooms`, { method: 'POST', body: '{not json' })
    expect(bad.status).toBe(400)
  })

  test('health endpoints respond', async () => {
    expect((await fetch(`${API}/health/live`)).status).toBe(200)
    expect((await fetch(`${API}/health/ready`)).status).toBe(200)
  })
})

test.describe('WebSocket', () => {
  test('claiming host, joining, and receiving tokens', async () => {
    const { roomId, host, welcome } = await hostedRoom()
    expect(welcome.host).toBe(welcome.memberId)
    expect(welcome.token).toMatch(/^[A-Za-z0-9_-]{22}$/)
    const guest = new TestClient(roomId)
    const gw = await guest.hello('Guest')
    expect(gw.host).toBe(welcome.memberId)
    const joined = await host.next('member', (m) => m.op === 'join')
    expect(joined.member.name).toBe('Guest')
    host.close()
    guest.close()
  })

  test('rejects foreign origins', async () => {
    const { json } = await createRoom()
    const evil = new TestClient(json.roomId, 'https://evil.example')
    await expect(evil.open()).rejects.toThrow()
  })

  test('closes sockets that never say hello', async () => {
    const { json } = await createRoom()
    const c = new TestClient(json.roomId)
    await c.open()
    // The server reports the timeout and starts the close handshake (4408). Local workerd does
    // not finish the TCP teardown for closes started from an alarm, so assert the handshake began.
    const err = await c.next('error', (e) => e.ref === 'hello', 8000)
    // Its own code, not bad_message, which means a frame that failed to parse (issue #23).
    expect(err.code).toBe('hello_timeout')
    await expect
      .poll(() => c.closed?.code ?? c.ws.readyState, { timeout: 3000 })
      .not.toBe(WebSocket.OPEN)
  })

  test('unsupported protocol versions are refused', async () => {
    const { json } = await createRoom()
    const c = new TestClient(json.roomId)
    await c.open()
    c.send({ t: 'hello', pv: [9, 9], client: { kind: 'web', ver: 'x', role: 'ui' }, name: 'Old' })
    expect(await c.waitClose()).toBe(4400)
  })

  test('invalid tokens are refused', async () => {
    const { json } = await createRoom()
    const c = new TestClient(json.roomId)
    await c.open()
    c.send({
      t: 'hello',
      pv: [1, 1],
      client: { kind: 'web', ver: 'x', role: 'ui' },
      name: 'X',
      token: 'A'.repeat(22),
    })
    expect(await c.waitClose()).toBe(4401)
  })

  test('ping returns server time within the round trip', async () => {
    const { host } = await hostedRoom()
    const c = Date.now()
    host.send({ t: 'ping', i: 1, c })
    const pong = await host.next('pong')
    expect(pong.c).toBe(c)
    expect(pong.s).toBeGreaterThanOrEqual(c - 5)
    expect(pong.s).toBeLessThanOrEqual(Date.now() + 5)
    host.close()
  })

  test('controls are scheduled in the future and reach everyone with increasing revisions', async () => {
    const { roomId, host } = await hostedRoom()
    const guest = new TestClient(roomId)
    await guest.hello('Guest')
    host.send({ t: 'ctl', id: 'c1', a: 'load', m: media, br: 0 })
    const loaded = await guest.next('state', (s) => s.cause === 'load')
    expect(loaded.state.mediaId).toBe(media.mediaId)
    const before = Date.now()
    guest.send({ t: 'ctl', id: 'c2', a: 'play', br: loaded.state.revision })
    const played = await host.next('state', (s) => s.state.playing)
    expect(played.state.revision).toBe(loaded.state.revision + 1)
    expect(played.state.serverTimeAtPosition).toBeGreaterThanOrEqual(before + 100)
    expect(played.state.serverTimeAtPosition).toBeLessThan(before + 700)
    const ack = await guest.next('state', (s) => s.ack === 'c2')
    expect(ack.state.revision).toBe(played.state.revision)
    host.close()
    guest.close()
  })

  test('a rate change from the host reaches the second member with the new rate', async () => {
    const { roomId, host } = await hostedRoom()
    const guest = new TestClient(roomId)
    await guest.hello('Guest')
    host.send({ t: 'ctl', id: 'l', a: 'load', m: media, br: 0 })
    await guest.next('state', (s) => s.cause === 'load')
    host.send({ t: 'ctl', id: 'p', a: 'play', br: 1 })
    await guest.next('state', (s) => s.state.playing)
    const before = await host.next('state', (s) => s.ack === 'p')
    host.send({ t: 'ctl', id: 'r', a: 'rate', r: 1.5, br: before.state.revision })
    const updated = await guest.next('state', (s) => s.ack === 'r')
    expect(updated.state.rate).toBe(1.5)
    expect(updated.state.revision).toBe(before.state.revision + 1)
    expect(updated.state.serverTimeAtPosition).toBeGreaterThanOrEqual(
      before.state.serverTimeAtPosition,
    )
    // Position is continuous: it matches the previous position advanced at the old rate to the
    // new server time, within 2 ms.
    const expected =
      before.state.position +
      (updated.state.serverTimeAtPosition - before.state.serverTimeAtPosition) * before.state.rate
    expect(Math.abs(updated.state.position - expected)).toBeLessThanOrEqual(2)
    host.close()
    guest.close()
  })

  test('a rate change while waiting for a bufferer keeps the wait and resumes at the new rate', async () => {
    const { roomId, host } = await hostedRoom()
    const guest = new TestClient(roomId)
    const gw = await guest.hello('Guest')
    host.send({ t: 'ctl', id: 'l', a: 'load', m: media, br: 0 })
    await guest.next('state', (s) => s.cause === 'load')
    host.send({ t: 'ctl', id: 'p', a: 'play', br: 1 })
    await guest.next('state', (s) => s.state.playing)
    guest.send({ t: 'status', s: 'buffering', sync: 'behind' })
    const wait = await host.next('state', (s) => s.cause === 'auto_wait', 8000)
    expect(wait.state.playing).toBe(false)
    expect(wait.state.waitingFor).toEqual([gw.memberId])
    // Changing the rate while waiting must not end the wait.
    host.send({ t: 'ctl', id: 'r', a: 'rate', r: 1.5, br: wait.state.revision })
    await host.next('state', (s) => s.ack === 'r')
    // Still waiting for the guest: no resume yet.
    await expect(host.next('state', (s) => s.cause === 'auto_resume', 2500)).rejects.toThrow(
      /timeout/,
    )
    // Once the player reports ready, the room resumes by itself at the new rate.
    guest.send({ t: 'status', s: 'ready', sync: 'in_sync' })
    const resume = await host.next('state', (s) => s.cause === 'auto_resume', 5000)
    expect(resume.state.playing).toBe(true)
    expect(resume.state.rate).toBe(1.5)
    host.close()
    guest.close()
  })

  for (const source of [
    { kind: 'tab' },
    { kind: 'site', site: 'netflix', url: 'https://www.netflix.com/watch/1' },
  ]) {
    test(`a rate change is refused for a ${source.kind} source`, async () => {
      const { host } = await hostedRoom()
      const mediaId = source.kind === 'tab' ? 'livekit:tab' : 'netflix:1'
      host.send({ t: 'ctl', id: 'l', a: 'load', m: { mediaId, source }, br: 0 })
      await host.next('state', (s) => s.cause === 'load')
      host.send({ t: 'ctl', id: 'r', a: 'rate', r: 1.5, br: 1 })
      expect(await host.next('error')).toMatchObject({ code: 'bad_message', ref: 'r' })
      host.close()
    })
  }

  test('a member who may not control playback is refused a rate change', async () => {
    const { roomId, host } = await hostedRoom()
    const guest = new TestClient(roomId)
    await guest.hello('Guest')
    host.send({ t: 'settings', patch: { controlMode: 'host' } })
    await guest.next('settings', (s) => s.settings.controlMode === 'host')
    host.send({ t: 'ctl', id: 'l', a: 'load', m: media, br: 0 })
    await guest.next('state', (s) => s.cause === 'load')
    guest.send({ t: 'ctl', id: 'r', a: 'rate', r: 1.5, br: 0 })
    const err = await guest.next('error')
    expect(err).toMatchObject({ code: 'forbidden', ref: 'r' })
    host.close()
    guest.close()
  })

  test('pausing while paused is an acknowledged no op', async () => {
    const { host } = await hostedRoom()
    host.send({ t: 'ctl', id: 'p', a: 'pause', br: 0 })
    const ack = await host.next('state', (s) => s.ack === 'p')
    expect(ack.state.revision).toBe(0)
    host.close()
  })

  test('host only mode blocks guest controls and settings', async () => {
    const { roomId, host } = await hostedRoom()
    const guest = new TestClient(roomId)
    await guest.hello('Guest')
    guest.send({ t: 'settings', patch: { controlMode: 'host' } })
    expect((await guest.next('error')).code).toBe('forbidden')
    host.send({ t: 'settings', patch: { controlMode: 'host' } })
    await guest.next('settings', (s) => s.settings.controlMode === 'host')
    guest.send({ t: 'ctl', id: 'g', a: 'load', m: media, br: 0 })
    const err = await guest.next('error')
    expect(err).toMatchObject({ code: 'forbidden', ref: 'g' })
    host.close()
    guest.close()
  })

  test('chat is delivered verbatim as text and limited in rate', async () => {
    const { roomId, host } = await hostedRoom()
    const guest = new TestClient(roomId)
    await guest.hello('Guest')
    const payload = '<img src=x onerror=alert(1)>'
    guest.send({ t: 'chat', cid: '1', text: payload })
    expect((await host.next('chat')).msg.text).toBe(payload)
    for (let i = 0; i < 8; i++) guest.send({ t: 'chat', cid: `f${i}`, text: 'spam' })
    expect(
      (await guest.next('error', (e) => e.code === 'rate_limited')).retryAfterMs,
    ).toBeGreaterThan(0)
    host.close()
    guest.close()
  })

  test('unknown message types and reactions outside the allowlist are rejected', async () => {
    const { host } = await hostedRoom()
    host.send({ t: 'react', e: '💩' })
    expect((await host.next('error')).code).toBe('bad_message')
    host.send({ t: 'nope' })
    expect((await host.next('error')).code).toBe('bad_message')
    host.close()
  })

  test('the server only accepts https media links', async () => {
    const { roomId, host } = await hostedRoom()
    const guest = new TestClient(roomId)
    await guest.hello('Guest')
    for (const url of [
      'javascript:alert(1)',
      'http://example.com/clip.mp4',
      'data:video/mp4;base64,AAAA',
    ]) {
      host.send({
        t: 'ctl',
        id: 'l',
        a: 'load',
        m: { ...media, source: { kind: 'url', url } },
        br: 0,
      })
      expect((await host.next('error')).code).toBe('bad_message')
    }
    // Nothing reached the other viewer.
    await expect(guest.next('state', (s) => s.cause === 'load', 1000)).rejects.toThrow(/timeout/)
    host.close()
    guest.close()
  })

  test('kicked members are disconnected and cannot rejoin with their token', async () => {
    const { roomId, host } = await hostedRoom()
    const guest = new TestClient(roomId)
    const gw = await guest.hello('Guest')
    host.send({ t: 'kick', member: gw.memberId })
    expect(await guest.waitClose()).toBe(4403)
    const again = new TestClient(roomId)
    await again.open()
    again.send({
      t: 'hello',
      pv: [1, 1],
      client: { kind: 'web', ver: 'x', role: 'ui' },
      name: 'G',
      token: gw.token,
    })
    expect(await again.waitClose()).toBe(4403)
    host.close()
  })

  test('locked rooms refuse new members but admit returning ones', async () => {
    const { roomId, host } = await hostedRoom()
    const guest = new TestClient(roomId)
    const gw = await guest.hello('Guest')
    host.send({ t: 'settings', patch: { locked: true } })
    await guest.next('settings')
    guest.close()
    const stranger = new TestClient(roomId)
    await stranger.open()
    stranger.send({
      t: 'hello',
      pv: [1, 1],
      client: { kind: 'web', ver: 'x', role: 'ui' },
      name: 'S',
    })
    expect(await stranger.waitClose()).toBe(4423)
    const back = new TestClient(roomId)
    const bw = await back.hello('Guest', { token: gw.token })
    expect(bw.memberId).toBe(gw.memberId)
    host.close()
    back.close()
  })

  test('reconnecting with a token restores membership and state', async () => {
    const { roomId, host, welcome } = await hostedRoom()
    host.send({ t: 'ctl', id: 'l', a: 'load', m: media, br: 0 })
    await host.next('state')
    host.close()
    const again = new TestClient(roomId)
    const w = await again.hello('Host', { token: welcome.token })
    expect(w.memberId).toBe(welcome.memberId)
    expect(w.host).toBe(welcome.memberId)
    expect(w.state.mediaId).toBe(media.mediaId)
    again.close()
  })

  test('host transfers to another member when the host leaves', async () => {
    const { roomId, host } = await hostedRoom()
    const guest = new TestClient(roomId)
    const gw = await guest.hello('Guest')
    host.close()
    // HOST_GRACE_MS is 2 s in the local test environment.
    const h = await guest.next('host', () => true, 10_000)
    expect(h).toMatchObject({ member: gw.memberId, reason: 'left' })
    guest.close()
  })

  test('a long stall pauses the room and resumes when the member recovers', async () => {
    const { roomId, host } = await hostedRoom()
    const guest = new TestClient(roomId)
    const gw = await guest.hello('Guest')
    host.send({ t: 'ctl', id: 'l', a: 'load', m: media, br: 0 })
    await guest.next('state', (s) => s.cause === 'load')
    host.send({ t: 'ctl', id: 'p', a: 'play', br: 1 })
    await guest.next('state', (s) => s.state.playing)
    guest.send({ t: 'status', s: 'buffering', sync: 'behind' })
    const wait = await host.next('state', (s) => s.cause === 'auto_wait', 8000)
    expect(wait.state.playing).toBe(false)
    expect(wait.state.waitingFor).toEqual([gw.memberId])
    guest.send({ t: 'status', s: 'ready', sync: 'in_sync' })
    const resume = await host.next('state', (s) => s.cause === 'auto_resume', 5000)
    expect(resume.state.playing).toBe(true)
    host.close()
    guest.close()
  })
})

test.describe('review round 1 regressions', () => {
  test('host handover is not postponed by other members reconnecting', async () => {
    const { roomId, host } = await hostedRoom()
    const guest = new TestClient(roomId)
    const gw = await guest.hello('Guest')
    host.close()
    // Someone else keeps reconnecting; the 2 s grace must still run from when the host left.
    const churn = (async () => {
      for (let i = 0; i < 6; i++) {
        const c = new TestClient(roomId)
        await c.hello(`Churn ${i}`)
        c.close()
        await new Promise((r) => setTimeout(r, 500))
      }
    })()
    const started = Date.now()
    const h = await guest.next('host', () => true, 6000)
    expect(h).toMatchObject({ member: gw.memberId, reason: 'left' })
    expect(Date.now() - started).toBeLessThan(4500)
    await churn
    guest.close()
  })

  test('a host who returns within the grace period stays host', async () => {
    const { roomId, host, welcome } = await hostedRoom()
    const guest = new TestClient(roomId)
    await guest.hello('Guest')
    host.close()
    await new Promise((r) => setTimeout(r, 800))
    const back = new TestClient(roomId)
    const w = await back.hello('Host', { token: welcome.token })
    expect(w.host).toBe(welcome.memberId)
    await expect(guest.next('host', () => true, 3500)).rejects.toThrow(/timeout/)
    back.close()
    guest.close()
  })

  test('after skip waiting the room does not pause again for the same viewer', async () => {
    const { roomId, host } = await hostedRoom()
    const guest = new TestClient(roomId)
    await guest.hello('Guest')
    host.send({ t: 'ctl', id: 'l', a: 'load', m: media, br: 0 })
    await guest.next('state', (s) => s.cause === 'load')
    host.send({ t: 'ctl', id: 'p', a: 'play', br: 1 })
    await guest.next('state', (s) => s.state.playing)
    guest.send({ t: 'status', s: 'ad', sync: 'behind' })
    await host.next('state', (s) => s.cause === 'auto_wait', 5000)
    host.send({ t: 'skip' })
    const resumed = await host.next('state', (s) => s.cause === 'auto_resume', 5000)
    expect(resumed.state.playing).toBe(true)
    // Still in the ad: the 1 s re-check used to pause everyone again.
    await expect(host.next('state', (s) => s.cause === 'auto_wait', 3000)).rejects.toThrow(
      /timeout/,
    )
    // Once the viewer recovers and stalls again later, the room waits for them again.
    guest.send({ t: 'status', s: 'ready', sync: 'in_sync' })
    guest.send({ t: 'status', s: 'ad', sync: 'behind' })
    await host.next('state', (s) => s.cause === 'auto_wait', 5000)
    host.close()
    guest.close()
  })
})

test.describe('voice and video permissions', () => {
  const grants = (token: string) =>
    (
      JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as {
        video: { canPublishSources?: string[] }
      }
    ).video

  test('only the host may publish a screen share', async () => {
    const { roomId, host } = await hostedRoom()
    const guest = new TestClient(roomId)
    await guest.hello('Guest')
    host.send({ t: 'lk' })
    guest.send({ t: 'lk' })
    const h = await host.next('lk')
    const g = await guest.next('lk')
    expect(grants(h.token).canPublishSources).toEqual([
      'camera',
      'microphone',
      'screen_share',
      'screen_share_audio',
    ])
    expect(grants(g.token).canPublishSources).toEqual(['camera', 'microphone'])
    host.close()
    guest.close()
  })

  test('a removed member is disconnected from the call', async () => {
    const { roomId, host } = await hostedRoom()
    const guest = new TestClient(roomId)
    const gw = await guest.hello('Guest')
    guest.send({ t: 'lk' })
    const { url, token } = await guest.next('lk')
    // Join the call's signal channel the way a browser does; media is not needed to be a participant.
    const signal = new WebSocket(
      `${url}/rtc?access_token=${token}&protocol=15&sdk=js&version=2.26.2&auto_subscribe=1`,
    )
    const closed = new Promise<void>((r) =>
      signal.addEventListener('close', () => r(), { once: true }),
    )
    await new Promise<void>((resolve, reject) => {
      signal.addEventListener('message', () => resolve(), { once: true })
      signal.addEventListener('error', () => reject(new Error('signal connection failed')), {
        once: true,
      })
    })
    host.send({ t: 'kick', member: gw.memberId })
    await Promise.race([
      closed,
      new Promise((_, reject) => setTimeout(() => reject(new Error('still in the call')), 5000)),
    ])
    host.close()
  })

  test('a removed member cannot rejoin the call with the token they kept', async () => {
    const { roomId, host } = await hostedRoom()
    const guest = new TestClient(roomId)
    const gw = await guest.hello('Guest')
    guest.send({ t: 'lk' })
    const kept = await guest.next('lk')
    host.send({ t: 'lk' })
    await host.next('lk')

    host.send({ t: 'kick', member: gw.memberId })
    // Everyone still in the call is moved to a new call room.
    const moved = await host.next('lk')
    expect(moved.room).not.toBe(kept.room)

    // The removed member reconnects with the token they saved before the kick.
    const signal = await joinSignal(kept.url, kept.token)
    const inCall = await callIdentities(moved.url, moved.room)
    expect(inCall).not.toContain(gw.memberId)
    signal?.close()
    host.close()
  })
})

test('a room stops creating members after its lifetime cap, but members can still return', async () => {
  const { roomId, host, welcome } = await hostedRoom()
  host.close()
  // MAX_MEMBERS_EVER is 40 here (256 in production): 39 more joins reach the cap.
  for (let i = 0; i < 39; i++) {
    const c = new TestClient(roomId)
    await c.hello(`Throwaway ${i}`)
    c.close()
  }
  const late = new TestClient(roomId)
  await late.open()
  late.send({
    t: 'hello',
    pv: [1, 1],
    client: { kind: 'web', ver: 'test', role: 'ui' },
    name: 'Late',
  })
  expect(await late.waitClose()).toBe(CLOSE.full)
  // The host's record was never pruned, so their token still works.
  const back = new TestClient(roomId)
  const w = await back.hello('Host', { token: welcome.token })
  expect(w.memberId).toBe(welcome.memberId)
  back.close()
})

test.describe('room lifecycle timers (shortened in the test environment)', () => {
  test('a room nobody claims is removed after the claim deadline', async () => {
    test.setTimeout(45_000)
    const { json } = await createRoom()
    // UNCLAIMED_TTL_MS is 20 s here (60 s in production).
    await expect
      .poll(async () => (await fetch(`${API}/v1/rooms/${json.roomId}`)).status, {
        timeout: 35_000,
        intervals: [1000],
      })
      .toBe(404)
  })

  test('an empty room expires after the idle period', async () => {
    test.setTimeout(45_000)
    const { roomId, host } = await hostedRoom()
    host.close()
    // IDLE_EXPIRY_MS is 15 s here (24 h in production).
    await expect
      .poll(async () => (await fetch(`${API}/v1/rooms/${roomId}`)).status, {
        timeout: 35_000,
        intervals: [1000],
      })
      .toBe(404)
  })

  test('the room stops waiting for a stuck viewer after the wait timeout', async () => {
    const { roomId, host } = await hostedRoom()
    const guest = new TestClient(roomId)
    await guest.hello('Guest')
    host.send({ t: 'ctl', id: 'l', a: 'load', m: media, br: 0 })
    await guest.next('state', (s) => s.cause === 'load')
    host.send({ t: 'ctl', id: 'p', a: 'play', br: 1 })
    await guest.next('state', (s) => s.state.playing)
    guest.send({ t: 'status', s: 'ad', sync: 'behind' })
    await host.next('state', (s) => s.cause === 'auto_wait', 5000)
    // WAIT_TIMEOUT_MS is 4 s here (60 s in production); the viewer never recovers.
    const resumed = await host.next('state', (s) => s.cause === 'auto_resume', 8000)
    expect(resumed.state.playing).toBe(true)
    await expect(host.next('state', (s) => s.cause === 'auto_wait', 2500)).rejects.toThrow(
      /timeout/,
    )
    host.close()
    guest.close()
  })
})
