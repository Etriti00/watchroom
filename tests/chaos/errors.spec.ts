import { expect, test } from '@playwright/test'
import { LOG_SALT } from '../fixtures/logs'
import { ManagedWorker } from '../fixtures/worker'
import { joinParty, newPerson } from '../fixtures/room'
import { ORIGIN, TestClient } from '../fixtures/wsclient'

// F4 (hardening 8.1): unexpected errors become a generic answer with a request id and one
// structured error line, never the error's message. FAULT_INJECT is honoured only in local.

const SECRET = 'fault-message-must-not-be-logged-7f3a'

let worker: ManagedWorker | undefined
test.afterEach(async () => {
  await worker?.dispose()
  worker = undefined
})

test('a failing route answers a 500 problem with a request id and logs no message', async () => {
  test.setTimeout(120_000)
  worker = await ManagedWorker.start({
    ENVIRONMENT: 'local',
    LOG_SALT,
    APP_ORIGINS: ORIGIN,
    FAULT_INJECT: `route:${SECRET}`,
  })
  const res = await fetch(`${worker.url}/v1/rooms/AAAAAAAAAAAAAAAAAAAAAA`)
  expect(res.status).toBe(500)
  expect(res.headers.get('content-type')).toContain('application/problem+json')
  const body = (await res.json()) as { requestId?: string; detail?: string }
  expect(body.requestId).toMatch(/^[A-Za-z0-9_-]{8,64}$/)
  expect(JSON.stringify(body)).not.toContain(SECRET)
  await expect
    .poll(() => worker!.lines().filter((l) => l.event === 'error' && l.where === 'worker.route'))
    .toHaveLength(1)
  expect(JSON.stringify(worker.lines())).not.toContain(SECRET)
})

test('a failing message handler answers unavailable and keeps the socket', async () => {
  test.setTimeout(120_000)
  worker = await ManagedWorker.start({
    ENVIRONMENT: 'local',
    LOG_SALT,
    APP_ORIGINS: ORIGIN,
    FAULT_INJECT: `message:${SECRET}`,
  })
  const res = await fetch(`${worker.url}/v1/rooms`, { method: 'POST', body: '{}' })
  const { roomId, claimToken } = (await res.json()) as { roomId: string; claimToken: string }
  const c = new TestClient(roomId, ORIGIN, {}, worker.url)
  try {
    await c.hello('Kim', { claim: claimToken })
    c.send({ t: 'chat', cid: 'c1', text: 'hello' })
    const err = await c.next('error')
    expect(err.code).toBe('internal')
    // The socket still works after the failure.
    c.send({ t: 'react', e: 'up' })
    await c.next('react')
    await expect
      .poll(() => worker!.lines().filter((l) => l.event === 'error' && l.where === 'do.message'))
      .toHaveLength(1)
    expect(JSON.stringify(worker.lines())).not.toContain(SECRET)
  } finally {
    c.close()
  }
})

test('the fault switch has no effect outside local', async () => {
  test.setTimeout(120_000)
  worker = await ManagedWorker.start({
    ENVIRONMENT: 'production',
    CREATE_CODE: 'a-creation-code-of-32-characters',
    LOG_SALT,
    APP_ORIGINS: ORIGIN,
    FAULT_INJECT: `route:${SECRET}`,
  })
  expect((await fetch(`${worker.url}/v1/rooms/AAAAAAAAAAAAAAAAAAAAAA`)).status).toBe(404)
  // Set outside local, the switch is reported as a misconfiguration.
  expect((await fetch(`${worker.url}/health/ready`)).status).toBe(503)
})

test('the room screen shows a generic message when a chat message fails, not the call message', async ({
  browser,
}) => {
  test.setTimeout(120_000)
  worker = await ManagedWorker.start({
    ENVIRONMENT: 'local',
    LOG_SALT,
    APP_ORIGINS: ORIGIN,
    FAULT_INJECT: `message:${SECRET}`,
  })
  const res = await fetch(`${worker.url}/v1/rooms`, { method: 'POST', body: '{}' })
  const { roomId } = (await res.json()) as { roomId: string }
  const sam = await newPerson(browser, 'Sam')
  try {
    await joinParty(sam.page, `${worker.url}/r/${roomId}`, 'Sam')
    await sam.page.getByLabel('Say something nice').fill('hello')
    await sam.page.getByRole('button', { name: 'Send' }).click()
    // The toast region, not the page: without LiveKit the tab share card mentions voice and video.
    // Exactly this toast and no other, so the voice and video toast fails it whether it shows
    // instead or as well.
    const toasts = sam.page
      .getByRole('status')
      .filter({ hasText: 'Something went wrong. Try again.' })
    await expect(toasts).toHaveText('Something went wrong. Try again.')
    await expect(sam.page.getByTestId('connection')).toContainText('Live')
  } finally {
    await sam.ctx.close()
  }
})

test('a hello that fails before welcome closes the socket instead of leaving a ghost member', async () => {
  test.setTimeout(120_000)
  worker = await ManagedWorker.start({
    ENVIRONMENT: 'local',
    LOG_SALT,
    APP_ORIGINS: ORIGIN,
    FAULT_INJECT: `hello:${SECRET}`,
  })
  const res = await fetch(`${worker.url}/v1/rooms`, { method: 'POST', body: '{}' })
  const { roomId, claimToken } = (await res.json()) as { roomId: string; claimToken: string }
  const c = new TestClient(roomId, ORIGIN, {}, worker.url)
  try {
    await expect(c.hello('Kim', { claim: claimToken })).rejects.toThrow()
    // Locally a server initiated close may stop at CLOSING; either way the socket is done.
    await expect.poll(() => c.ws.readyState).toBeGreaterThanOrEqual(WebSocket.CLOSING)
    const info = (await (await fetch(`${worker.url}/v1/rooms/${roomId}`)).json()) as {
      memberCount: number
    }
    expect(info.memberCount).toBe(0)
    expect(JSON.stringify(worker.lines())).not.toContain(SECRET)
  } finally {
    c.close()
  }
})
