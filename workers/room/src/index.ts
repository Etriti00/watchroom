import { Hono } from 'hono'
import { CreateRoomRequest, RoomId, type CreateRoomResponse } from '@watchroom/protocol'
import { readBoundedText } from './body.js'
import {
  creationGate,
  injectFault,
  isLocal,
  logSalt,
  readinessProblems,
  testOverride,
} from './config.js'
import { hashSourceKey, requestSource } from './ipkey.js'
import { createLogger, roomHash } from './logger.js'
import { createMetrics, routeTemplate, statusClass } from './metrics.js'
import { Room, type Env } from './room.js'
import { Bucket, randomId, sha256 } from './util.js'

export { Room }

interface WorkerEnv extends Env {
  ASSETS?: Fetcher
  APP_ORIGINS?: string
}

const log = createLogger('room-worker')

/** Multiplier for per IP limits; raised only by local end to end tests. */
function rateScale(env: WorkerEnv): number {
  return testOverride(env, 'RATE_LIMIT_SCALE', 1)
}

const app = new Hono<{ Bindings: WorkerEnv; Variables: { requestId: string } }>()

// Approximate per isolate IP limiter. The creation code is the real gate while private.
const ipBuckets = new Map<string, Bucket>()
/**
 * The source every per address limit counts by: the client address with IPv6 reduced to its /64
 * (hardening F7). Locally tests may name a source with x-test-source; elsewhere it is ignored.
 */
function sourceOf(c: { req: { header(name: string): string | undefined }; env: Env }): string {
  return requestSource(
    c.req.header('cf-connecting-ip'),
    c.req.header('x-test-source'),
    isLocal(c.env),
  )
}

function ipAllowed(
  ip: string,
  key: string,
  perMinute: number,
  burst: number,
  scale = 1,
): Bucket | null {
  const k = `${key}:${ip}`
  let b = ipBuckets.get(k)
  if (!b) {
    if (ipBuckets.size > 10_000) ipBuckets.clear()
    b = new Bucket((perMinute * scale) / 60, burst * scale)
    ipBuckets.set(k, b)
  }
  return b.take() ? null : b
}

function problem(status: number, title: string, requestId: string, detail?: string) {
  return new Response(
    JSON.stringify({
      type: `https://watchroom.example/errors/${status}`,
      title,
      status,
      ...(detail ? { detail } : {}),
      requestId,
    }),
    { status, headers: { 'content-type': 'application/problem+json' } },
  )
}

app.use('*', async (c, next) => {
  const incoming = c.req.header('x-request-id')
  const requestId = incoming && /^[A-Za-z0-9_-]{8,64}$/.test(incoming) ? incoming : randomId(9)
  c.set('requestId', requestId)
  const started = Date.now()
  await next()
  const route = routeTemplate(new URL(c.req.url).pathname)
  if (route) {
    createMetrics(c.env).emit({
      event: 'http',
      blob2: route,
      blob3: statusClass(c.res.status),
      double1: Date.now() - started,
    })
  }
  // Upgrade responses from the Durable Object carry immutable headers.
  if (c.res.status !== 101) c.res.headers.set('X-Request-Id', requestId)
})

app.onError((err, c) => {
  const rid = c.get('requestId') ?? randomId(9)
  log.error('worker.route', err, { requestId: rid })
  return problem(500, 'Something went wrong', rid)
})

app.get('/health/live', (c) => c.json({ status: 'ok' }))

// Readiness is cached per isolate so a loop against it cannot multiply Durable Object requests.
const READY_CACHE_MS = 10_000
const READY_WARN_MS = 60_000
const READY_RPC_TIMEOUT_MS = 2_000
let readyCache: { at: number; ok: boolean } | null = null
/** One check at a time per isolate: concurrent requests share it instead of each calling the DO. */
let readyCheck: Promise<boolean> | null = null
let lastReadyWarn = 0

async function checkReady(env: WorkerEnv, requestId: string): Promise<boolean> {
  const problems = readinessProblems(env)
  if (problems.length) {
    const now = Date.now()
    if (now - lastReadyWarn >= READY_WARN_MS) {
      lastReadyWarn = now
      log.warn('ready.unavailable', { reason: 'config', settings: problems })
    }
    return false
  }
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    // A trivial RPC on a fixed object proves the Durable Object namespace answers in time.
    const rpc = env.ROOM.get(env.ROOM.idFromName('health')).info()
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('readiness RPC timed out')), READY_RPC_TIMEOUT_MS)
    })
    await Promise.race([rpc, timeout])
    return true
  } catch (err) {
    log.error('worker.route', err, { requestId })
    return false
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

app.get('/health/ready', async (c) => {
  const ip = sourceOf(c)
  const limited = ipAllowed(ip, 'info', 60, 20, rateScale(c.env))
  if (limited) {
    const res = problem(429, 'Too many requests', c.get('requestId'))
    res.headers.set('Retry-After', String(Math.ceil(limited.retryAfterMs() / 1000)))
    return res
  }
  if (!readyCache || Date.now() - readyCache.at >= READY_CACHE_MS) {
    readyCheck ??= checkReady(c.env, c.get('requestId')).then((ok) => {
      readyCache = { at: Date.now(), ok }
      readyCheck = null
      return ok
    })
    await readyCheck
  }
  return readyCache?.ok ? c.json({ status: 'ok' }) : c.json({ status: 'unavailable' }, 503)
})

app.post('/v1/rooms', async (c) => {
  const rid = c.get('requestId')
  const ip = sourceOf(c)
  const limited = ipAllowed(ip, 'create', 10, 3, rateScale(c.env))
  if (limited) {
    const res = problem(429, 'Too many rooms', rid, 'Wait a moment before starting another party.')
    res.headers.set('Retry-After', String(Math.ceil(limited.retryAfterMs() / 1000)))
    return res
  }
  const read = await readBoundedText(c.req.raw, 2048)
  if (!read.ok && read.reason === 'aborted') return problem(400, 'Request body incomplete', rid)
  if (!read.ok) return problem(413, 'Request too large', rid)
  const body = read.text
  let parsed
  try {
    parsed = CreateRoomRequest.safeParse(body ? JSON.parse(body) : {})
  } catch {
    return problem(400, 'Malformed JSON', rid)
  }
  if (!parsed.success) return problem(422, 'Validation failed', rid)
  const gate = await creationGate(c.env, parsed.data.code ?? '')
  if (gate === 'misconfigured') {
    log.warn('create.misconfigured', { requestId: rid, reason: 'config' })
    return problem(503, 'Unavailable', rid)
  }
  if (gate === 'deny')
    return problem(403, 'Creation code required', rid, 'Ask the owner for the party code.')
  const roomId = randomId(16)
  const claimToken = randomId(16)
  const doId = c.env.ROOM.idFromName(roomId)
  await c.env.ROOM.get(doId).init(await sha256(claimToken), parsed.data.mode ?? 'broadcast')
  log.info('room.created', {
    requestId: rid,
    roomHash: await roomHash(logSalt(c.env), doId.toString()),
  })
  const res: CreateRoomResponse = {
    roomId,
    claimToken,
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  }
  return c.json(res, 201, { Location: `/v1/rooms/${roomId}` })
})

app.get('/v1/rooms/:id', async (c) => {
  const rid = c.get('requestId')
  const ip = sourceOf(c)
  if (ipAllowed(ip, 'info', 60, 20, rateScale(c.env))) return problem(429, 'Too many requests', rid)
  injectFault(c.env, 'route')
  const id = c.req.param('id')
  if (!RoomId.safeParse(id).success) return problem(404, 'Party not found', rid)
  const info = await c.env.ROOM.get(c.env.ROOM.idFromName(id)).info()
  if (!info) {
    createMetrics(c.env).emit({ event: 'room_info_miss', blob2: 'info', double1: 1 })
    return problem(404, 'Party not found', rid)
  }
  return c.json({ ...info, roomId: id })
})

app.get('/v1/rooms/:id/ws', async (c) => {
  const rid = c.get('requestId')
  if (c.req.header('upgrade') !== 'websocket')
    return problem(426, 'WebSocket upgrade required', rid)
  const origin = c.req.header('origin') ?? ''
  if (!originAllowed(origin, c.env.APP_ORIGINS, new URL(c.req.url).origin)) {
    log.warn('ws.origin_rejected', { requestId: rid })
    return problem(403, 'Origin not allowed', rid)
  }
  const ip = sourceOf(c)
  if (ipAllowed(ip, 'ws', 30, 15, rateScale(c.env)))
    return problem(429, 'Too many connections', rid)
  const id = c.req.param('id')
  if (!RoomId.safeParse(id).success) return problem(404, 'Party not found', rid)
  // The Durable Object logs ws.open with this id; any client supplied value was validated above.
  const forwarded = new Request(c.req.raw)
  forwarded.headers.set('x-request-id', rid)
  // The room counts pending sockets per source by this hash, which replaces any client value;
  // the test source header has done its job here and goes no further.
  forwarded.headers.set('x-source-key', await hashSourceKey(ip, logSalt(c.env) ?? 'local'))
  forwarded.headers.delete('x-test-source')
  const res = await c.env.ROOM.get(c.env.ROOM.idFromName(id)).fetch(forwarded)
  if (res.status === 404)
    createMetrics(c.env).emit({ event: 'room_info_miss', blob2: 'ws', double1: 1 })
  return res
})

app.all('/v1/*', (c) => problem(404, 'Not found', c.get('requestId')))

app.all('*', async (c) => {
  if (!c.env.ASSETS) return c.text('Not found', 404)
  return c.env.ASSETS.fetch(c.req.raw)
})

/** Same origin, configured app origins, and our browser extension origins. */
export function originAllowed(
  origin: string,
  configured: string | undefined,
  self: string,
): boolean {
  if (origin === self) return true
  if (/^(chrome|moz)-extension:\/\/[a-z0-9-]+$/i.test(origin)) return true
  const list = (configured ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  return list.includes(origin)
}

export default app
