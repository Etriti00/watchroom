#!/usr/bin/env node
// Synthetic probe (hardening 7.5). No dependencies: Node 22 or newer, global fetch and WebSocket.
// Inputs by environment only. Prints step names, durations and the measured lead; never the
// code, room id or tokens. On failure prints only `FAILED <step>` and exits non zero.

/**
 * The few server message fields the probe reads. Frames are parsed once, at the socket.
 * @typedef {{ mediaId?: string | null, revision: number, playing: boolean, serverTimeAtPosition: number }} State
 * @typedef {{ t: string, host?: string | null, memberId?: string, op?: string, member?: { id: string }, state?: State, c?: number, s?: number }} Msg
 * @typedef {{ msg: Msg, at: number }} Received
 * @typedef {{ ws: WebSocket, opened: Promise<unknown>, send: (msg: object) => void, next: (pred: (m: Msg) => boolean, timeoutMs?: number) => Promise<Received> }} Client
 */

const env = process.env
const BASE = env.PROBE_URL ?? ''
const CODE = env.PROBE_CODE ?? ''
const RETRIES = whole(env.PROBE_RETRIES, 1)
const RETRY_DELAY_MS = whole(env.PROBE_RETRY_DELAY_MS, 60_000)
const STEP_TIMEOUT_MS = 5_000
// The same shape the web app sends for a pasted https link.
const MEDIA = {
  mediaId: 'url:70726f6265000001',
  title: 'Probe clip',
  source: { kind: 'url', url: 'https://example.com/probe.mp4' },
}

/**
 * @param {string | undefined} value
 * @param {number} fallback
 * @returns {number}
 */
function whole(value, fallback) {
  const n = Number(value)
  return value !== undefined && value !== '' && Number.isInteger(n) && n >= 0 ? n : fallback
}

class StepFailed extends Error {
  /** @param {string} step */
  constructor(step) {
    super(step)
    this.step = step
  }
}

/**
 * Runs one named step; any failure becomes that step's name and nothing else.
 * @param {string} name
 * @param {() => Promise<string | void>} fn
 */
async function step(name, fn) {
  const started = Date.now()
  /** @type {string | void} */
  let note
  try {
    note = await fn()
  } catch {
    throw new StepFailed(name)
  }
  console.log(`ok ${name} ${Date.now() - started}ms${note ? ` ${note}` : ''}`)
}

/**
 * @param {string} roomId
 * @returns {Client}
 */
function connect(roomId) {
  const url = new URL(`/v1/rooms/${roomId}/ws`, BASE)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  // Node's WebSocket (undici) takes headers in its init object.
  const ws = new WebSocket(
    url,
    /** @type {string[]} */ (/** @type {unknown} */ ({ headers: { origin: ORIGIN } })),
  )
  /** @type {Received[]} */
  const inbox = []
  /** @type {Set<() => void>} */
  const waiters = new Set()
  ws.onmessage = (ev) => {
    const at = Date.now()
    /** @type {Msg} */
    let msg
    try {
      /** @type {unknown} */
      const parsed = JSON.parse(String(ev.data))
      msg = /** @type {Msg} */ (parsed)
    } catch {
      return
    }
    inbox.push({ msg, at })
    for (const w of waiters) w()
  }
  ws.onclose = () => {
    for (const w of waiters) w()
  }
  const opened = new Promise((resolve, reject) => {
    ws.onopen = resolve
    ws.onerror = reject
  })
  return {
    ws,
    opened,
    send: (msg) => ws.send(JSON.stringify(msg)),
    /** The next message matching `pred`, with its local receipt time. */
    next(pred, timeoutMs = STEP_TIMEOUT_MS) {
      return new Promise((resolve, reject) => {
        /** @type {() => void} */
        let done = () => {}
        const check = () => {
          const i = inbox.findIndex((e) => pred(e.msg))
          if (i >= 0) {
            done()
            resolve(/** @type {Received} */ (inbox.splice(i, 1)[0]))
          } else if (ws.readyState >= WebSocket.CLOSING) {
            done()
            reject(new Error('closed'))
          }
        }
        const timer = setTimeout(() => {
          done()
          reject(new Error('timeout'))
        }, timeoutMs)
        done = () => {
          clearTimeout(timer)
          waiters.delete(check)
        }
        waiters.add(check)
        check()
      })
    },
  }
}

/**
 * @param {Client} client
 * @param {string} name
 * @param {object} extra
 * @returns {Promise<Msg>}
 */
async function hello(client, name, extra) {
  // Node's WebSocket waits up to 300 s for an unanswered upgrade; the step's own bound applies.
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer
  try {
    await Promise.race([
      client.opened,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('open')), STEP_TIMEOUT_MS)
      }),
    ])
  } finally {
    // A pending timer would keep the process alive for the rest of the bound.
    clearTimeout(timer)
  }
  client.send({
    t: 'hello',
    pv: [1, 1],
    client: { kind: 'web', ver: 'probe', role: 'ui' },
    name,
    ...extra,
  })
  return (await client.next((m) => m.t === 'welcome')).msg
}

/**
 * Eight pings at once; returns the median RTT, the lowest RTT and that pong's clock offset.
 * @param {Client} client
 */
async function clockBurst(client) {
  /** @type {Received[]} */
  const pongs = []
  for (let i = 0; i < 8; i++) client.send({ t: 'ping', i, c: Date.now() })
  for (let i = 0; i < 8; i++) pongs.push(await client.next((m) => m.t === 'pong'))
  const samples = pongs
    .map(({ msg, at }) => {
      const c = msg.c ?? 0
      return { rtt: at - c, offset: (msg.s ?? 0) - (c + (at - c) / 2) }
    })
    .sort((a, b) => a.rtt - b.rtt)
  const [fastest, median] = [samples[0], samples[4]]
  if (!fastest || !median) throw new Error('pongs')
  return { median: median.rtt, minRtt: fastest.rtt, offset: fastest.offset }
}

async function attempt() {
  /** @type {Client[]} */
  const clients = []
  try {
    /** @type {{ roomId: string, claimToken: string }} */
    let room = { roomId: '', claimToken: '' }
    await step('create', async () => {
      const res = await fetch(new URL('/v1/rooms', BASE), {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify(CODE ? { code: CODE } : {}),
        signal: AbortSignal.timeout(3_000),
      })
      if (res.status !== 201) throw new Error('status')
      /** @type {unknown} */
      const body = await res.json()
      const r = /** @type {{ roomId?: unknown, claimToken?: unknown }} */ (body)
      if (typeof r.roomId !== 'string' || typeof r.claimToken !== 'string') throw new Error('body')
      room = { roomId: r.roomId, claimToken: r.claimToken }
    })
    /** @type {Client} */
    let a = /** @type {Client} */ (/** @type {unknown} */ (null))
    await step('hello_a', async () => {
      a = connect(room.roomId)
      clients.push(a)
      const welcomeA = await hello(a, 'probe-a', { claim: room.claimToken })
      if (welcomeA.host !== welcomeA.memberId) throw new Error('not host')
    })
    /** @type {Client} */
    let b = /** @type {Client} */ (/** @type {unknown} */ (null))
    await step('hello_b', async () => {
      b = connect(room.roomId)
      clients.push(b)
      const welcomeB = await hello(b, 'probe-b', {})
      await a.next((m) => m.t === 'member' && m.op === 'join' && m.member?.id === welcomeB.memberId)
    })
    let clockB = { median: 0, minRtt: 0, offset: 0 }
    await step('clock', async () => {
      const [ca, cb] = await Promise.all([clockBurst(a), clockBurst(b)])
      if (ca.median >= 1_500 || cb.median >= 1_500) throw new Error('slow')
      clockB = cb
      return `rtt=${cb.median}ms`
    })
    let revision = 0
    await step('load', async () => {
      a.send({ t: 'ctl', id: 'probe-load', a: 'load', m: MEDIA, br: 0 })
      /** @param {Msg} m */
      const isLoad = (m) => m.t === 'state' && m.state?.mediaId === MEDIA.mediaId
      const [sa] = await Promise.all([a.next(isLoad), b.next(isLoad)])
      revision = sa.msg.state?.revision ?? 0
    })
    await step('play', async () => {
      a.send({ t: 'ctl', id: 'probe-play', a: 'play', br: revision })
      const { msg, at } = await b.next((m) => m.t === 'state' && m.state?.playing === true, 2_000)
      if (!msg.state) throw new Error('state')
      // How far ahead of B's receipt the play takes effect, on B's estimate of server time.
      const lead = msg.state.serverTimeAtPosition - (at + clockB.offset)
      if (!(lead > 0 && lead <= 500 + Math.max(50, clockB.minRtt / 2))) throw new Error('lead')
      return `lead=${Math.round(lead)}ms`
    })
  } finally {
    for (const c of clients) c.ws.close(1000)
  }
}

/** @type {string} */
let ORIGIN = ''

async function main() {
  try {
    ORIGIN = env.PROBE_ORIGIN || new URL(BASE).origin
  } catch {
    console.log('FAILED config')
    process.exit(2)
  }
  for (let left = RETRIES; ; left--) {
    try {
      await attempt()
      console.log('ok probe')
      return
    } catch (err) {
      const name = err instanceof StepFailed ? err.step : 'probe'
      if (left <= 0) {
        console.log(`FAILED ${name}`)
        process.exit(1)
      }
      console.log(`retry after ${name} failed`)
      await new Promise((r) => setTimeout(r, RETRY_DELAY_MS))
    }
  }
}

await main()
