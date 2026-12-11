import { expect, test } from '@playwright/test'
import { ChaosProxy } from '../fixtures/chaos'
import { createRoom, ORIGIN, TestClient } from '../fixtures/wsclient'

// Abrupt connection loss at the TCP level (hardening 17e): the client never sends a close frame,
// so the room only learns of it from the socket closing underneath it.

const media = {
  mediaId: 'url:0123456789abcdef',
  title: 'Chaos clip',
  source: { kind: 'url', url: 'https://media.example.test/chaos.mp4' },
}

let proxy: ChaosProxy
const clients: TestClient[] = []
test.beforeEach(async () => {
  proxy = await ChaosProxy.start()
})
test.afterEach(async () => {
  for (const c of clients.splice(0)) c.close()
  await proxy.close()
})

/** A TestClient that is closed after the test, whatever its outcome. */
function client(roomId: string, base?: string): TestClient {
  const c = new TestClient(roomId, ORIGIN, {}, base)
  clients.push(c)
  return c
}

async function hostedRoom(hostVia: 'direct' | 'proxy') {
  const { json } = await createRoom()
  const host = client(json.roomId, hostVia === 'proxy' ? proxy.url : undefined)
  const welcome = await host.hello('Host', { claim: json.claimToken })
  host.send({ t: 'ctl', id: 'l', a: 'load', m: media, br: 0 })
  await host.next('state', (s) => s.ack === 'l')
  host.send({ t: 'ctl', id: 'p', a: 'play', br: 1 })
  const playing = await host.next('state', (s) => s.ack === 'p')
  return { roomId: json.roomId, host, welcome, revision: playing.state.revision }
}

for (const kind of ['fin', 'rst'] as const) {
  test(`a severed guest resumes as the same member with the room intact (${kind})`, async () => {
    const { roomId, host, revision } = await hostedRoom('direct')
    const guest = client(roomId, proxy.url)
    const gw = await guest.hello('Guest')
    await host.next('member', (m) => m.op === 'join' && m.member.id === gw.memberId)

    proxy.severAll(kind)
    await guest.waitClose()
    await host.next('member', (m) => m.op === 'leave' && m.member.id === gw.memberId, 10_000)

    const again = client(roomId, proxy.url)
    const w = await again.hello('Guest', { token: gw.token })
    expect(w.memberId).toBe(gw.memberId)
    expect(w.state).toMatchObject({ mediaId: media.mediaId, playing: true, revision })
    await host.next('member', (m) => m.op === 'join' && m.member.id === gw.memberId)
    expect(proxy.stats.accepted).toBe(2)
  })

  test(`a host severed past the grace period hands over to a member (${kind})`, async () => {
    const { roomId, host, welcome } = await hostedRoom('proxy')
    const guest = client(roomId)
    const gw = await guest.hello('Guest')
    expect(gw.host).toBe(welcome.memberId)

    proxy.severAll(kind)
    await host.waitClose()
    // HOST_GRACE_MS is 2 s in the local test environment.
    const h = await guest.next('host', () => true, 10_000)
    expect(h).toMatchObject({ member: gw.memberId, reason: 'left' })
  })
}
