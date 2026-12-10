import { createHmac } from 'node:crypto'
import { expect, type Page } from '@playwright/test'

/** Joins a LiveKit room's signal channel the way a browser does. Null if the server refuses. */
export async function joinSignal(url: string, token: string): Promise<WebSocket | null> {
  const ws = new WebSocket(
    `${url}/rtc?access_token=${token}&protocol=15&sdk=js&version=2.26.2&auto_subscribe=1`,
  )
  return new Promise((resolve) => {
    ws.addEventListener('message', () => resolve(ws), { once: true })
    ws.addEventListener('close', () => resolve(null), { once: true })
  })
}

/** Identities in a LiveKit room, asked with an admin token signed by the local dev key. */
export async function callIdentities(url: string, room: string): Promise<string[]> {
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')
  const now = Math.floor(Date.now() / 1000)
  const head = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ iss: 'devkey', nbf: now - 5, exp: now + 60, video: { room, roomAdmin: true } })}`
  const jwt = `${head}.${createHmac('sha256', 'secret').update(head).digest('base64url')}`
  const res = await fetch(
    `${url.replace(/^ws/, 'http')}/twirp/livekit.RoomService/ListParticipants`,
    {
      method: 'POST',
      headers: { authorization: `Bearer ${jwt}`, 'content-type': 'application/json' },
      body: JSON.stringify({ room }),
    },
  )
  if (res.status === 404) return []
  expect(res.ok).toBe(true)
  const body = (await res.json()) as { participants?: { identity: string }[] }
  return (body.participants ?? []).map((p) => p.identity)
}

/** Records the page's WebSockets and the last call grant it received, for call tests. */
export async function recordSockets(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as {
      __sockets: WebSocket[]
      __lk: { room: string; token: string } | null
    }
    w.__sockets = []
    w.__lk = null
    const Native = window.WebSocket
    window.WebSocket = class extends Native {
      constructor(...args: ConstructorParameters<typeof WebSocket>) {
        super(...args)
        w.__sockets.push(this)
        this.addEventListener('message', (ev: MessageEvent) => {
          if (typeof ev.data !== 'string') return
          try {
            const msg = JSON.parse(ev.data) as { t?: string; room?: string; token?: string }
            if (msg.t === 'lk' && msg.room && msg.token)
              w.__lk = { room: msg.room, token: msg.token }
          } catch {
            // Not a JSON frame: not ours.
          }
        })
      }
    }
  })
}

export async function lastCallGrant(
  page: Page,
): Promise<{ room: string; identity: string } | null> {
  const lk = await page.evaluate(
    () => (window as unknown as { __lk: { room: string; token: string } | null }).__lk,
  )
  if (!lk) return null
  const claims = JSON.parse(Buffer.from(lk.token.split('.')[1]!, 'base64url').toString()) as {
    sub: string
  }
  return { room: lk.room, identity: claims.sub }
}

/** Drops the page's party connection, as a network blip would. */
export async function dropPartySocket(page: Page): Promise<void> {
  await page.evaluate(() => {
    for (const ws of (window as unknown as { __sockets: WebSocket[] }).__sockets)
      if (ws.url.includes('/v1/rooms/')) ws.close()
  })
}
