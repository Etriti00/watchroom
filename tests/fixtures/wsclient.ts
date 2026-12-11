import type { ClientMessageInput, ServerMessage } from '@watchroom/protocol'

/** The test server (see playwright.config.ts); a separate port from the dev server's 8787. */
export const API = process.env.API_URL ?? 'http://127.0.0.1:8788'
export const ORIGIN = 'http://localhost:5173'

export async function createRoom(body: Record<string, unknown> = {}) {
  const res = await fetch(`${API}/v1/rooms`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { res, json: (await res.json()) as { roomId: string; claimToken: string } }
}

/** Minimal scripted protocol client for API E2E tests. */
export class TestClient {
  ws: WebSocket
  inbox: ServerMessage[] = []
  closed: { code: number } | null = null
  /** Keep messages for `next()`. Long running load clients turn this off and use `onMessage`. */
  record = true
  onMessage: ((m: ServerMessage, at: number) => void) | null = null
  private waiters: Array<() => void> = []

  constructor(
    roomId: string,
    origin = ORIGIN,
    headers: Record<string, string> = {},
    /** Base URL of the server, for example a ChaosProxy's `url`. */
    base = API,
    /** WebSocket subprotocols to offer, for example `wsProtocols(pass)`. */
    protocols: string[] = [],
  ) {
    const url = `${base.replace('http', 'ws')}/v1/rooms/${roomId}/ws`
    // Node's WebSocket (undici) accepts headers as a non standard option.
    this.ws = new WebSocket(url, {
      headers: { ...headers, origin },
      protocols,
    } as unknown as string[])
    this.ws.addEventListener('message', (e) => {
      const msg = JSON.parse(String(e.data)) as ServerMessage
      this.onMessage?.(msg, performance.now())
      if (this.record) this.inbox.push(msg)
      this.waiters.forEach((w) => w())
    })
    this.ws.addEventListener('close', (e) => {
      this.closed = { code: e.code }
      this.waiters.forEach((w) => w())
    })
  }

  async open(): Promise<void> {
    if (this.ws.readyState === WebSocket.OPEN) return
    await new Promise<void>((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve(), { once: true })
      this.ws.addEventListener('error', () => reject(new Error('ws error')), { once: true })
    })
  }

  send(msg: ClientMessageInput | Record<string, unknown>): void {
    this.ws.send(JSON.stringify(msg))
  }

  async hello(name: string, extra: Record<string, unknown> = {}) {
    await this.open()
    this.send({
      t: 'hello',
      pv: [1, 1],
      client: { kind: 'web', ver: 'test', role: 'player' },
      name,
      ...extra,
    })
    return this.next('welcome')
  }

  /** Wait for the next message of type `t` (consumed from the inbox). */
  async next<T extends ServerMessage['t']>(
    t: T,
    pred: (m: Extract<ServerMessage, { t: T }>) => boolean = () => true,
    timeoutMs = 5000,
  ): Promise<Extract<ServerMessage, { t: T }>> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const i = this.inbox.findIndex(
        (m) => m.t === t && pred(m as Extract<ServerMessage, { t: T }>),
      )
      if (i >= 0) return this.inbox.splice(i, 1)[0] as Extract<ServerMessage, { t: T }>
      if (this.closed) throw new Error(`closed with ${this.closed.code} while waiting for ${t}`)
      const left = deadline - Date.now()
      if (left <= 0) throw new Error(`timeout waiting for ${t}`)
      await new Promise<void>((r) => {
        const timer = setTimeout(r, left)
        this.waiters.push(() => {
          clearTimeout(timer)
          r()
        })
      })
    }
  }

  async waitClose(timeoutMs = 7000): Promise<number> {
    const deadline = Date.now() + timeoutMs
    while (!this.closed) {
      if (Date.now() > deadline) throw new Error('socket did not close')
      await new Promise((r) => setTimeout(r, 20))
    }
    return this.closed.code
  }

  close(): void {
    this.ws.close()
  }
}
