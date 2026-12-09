import { positiveNumberVar } from './config.js'
import { Hono } from 'hono'
import { CreateRoomRequest, RoomId, type CreateRoomResponse } from '@watchroom/protocol'
import { Room, type Env } from './room.js'
import { Bucket, log, randomId, safeEqual, sha256 } from './util.js'

export { Room }

interface WorkerEnv extends Env {
  ASSETS?: Fetcher
  APP_ORIGINS?: string
  /** Multiplier for per IP limits; raised only for local end to end tests. */
  RATE_LIMIT_SCALE?: string
}

function rateScale(env: WorkerEnv): number {
  const n = positiveNumberVar(env.RATE_LIMIT_SCALE, 1, 'RATE_LIMIT_SCALE')
  return Number.isFinite(n) && n >= 1 ? n : 1
}

const app = new Hono<{ Bindings: WorkerEnv; Variables: { requestId: string } }>()

// Approximate per isolate IP limiter. The creation code is the real gate while private.
const ipBuckets = new Map<string, Bucket>()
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
  await next()
  // Upgrade responses from the Durable Object carry immutable headers.
  if (c.res.status !== 101) c.res.headers.set('X-Request-Id', requestId)
})

app.get('/health/live', (c) => c.json({ status: 'ok' }))
app.get('/health/ready', (c) =>
  c.env.ROOM ? c.json({ status: 'ok' }) : c.json({ status: 'unavailable' }, 503),
)

app.post('/v1/rooms', async (c) => {
  const rid = c.get('requestId')
  const ip = c.req.header('cf-connecting-ip') ?? 'local'
  const limited = ipAllowed(ip, 'create', 10, 3, rateScale(c.env))
  if (limited) {
    const res = problem(429, 'Too many rooms', rid, 'Wait a moment before starting another party.')
    res.headers.set('Retry-After', String(Math.ceil(limited.retryAfterMs() / 1000)))
    return res
  }
  const body = await c.req.text()
  if (body.length > 2048) return problem(413, 'Request too large', rid)
  let parsed
  try {
    parsed = CreateRoomRequest.safeParse(body ? JSON.parse(body) : {})
  } catch {
    return problem(400, 'Malformed JSON', rid)
  }
  if (!parsed.success) return problem(422, 'Validation failed', rid)
  const required = c.env.CREATE_CODE
  if (required && !safeEqual(await sha256(parsed.data.code ?? ''), await sha256(required))) {
    return problem(403, 'Creation code required', rid, 'Ask the owner for the party code.')
  }
  const roomId = randomId(16)
  const claimToken = randomId(16)
  const stub = c.env.ROOM.get(c.env.ROOM.idFromName(roomId))
  await stub.init(await sha256(claimToken), parsed.data.mode ?? 'broadcast')
  log('info', 'room.created', { requestId: rid })
  const res: CreateRoomResponse = {
    roomId,
    claimToken,
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  }
  return c.json(res, 201, { Location: `/v1/rooms/${roomId}` })
})

app.get('/v1/rooms/:id', async (c) => {
  const rid = c.get('requestId')
  const ip = c.req.header('cf-connecting-ip') ?? 'local'
  if (ipAllowed(ip, 'info', 60, 20, rateScale(c.env))) return problem(429, 'Too many requests', rid)
  const id = c.req.param('id')
  if (!RoomId.safeParse(id).success) return problem(404, 'Party not found', rid)
  const info = await c.env.ROOM.get(c.env.ROOM.idFromName(id)).info()
  if (!info) return problem(404, 'Party not found', rid)
  return c.json({ ...info, roomId: id })
})

app.get('/v1/rooms/:id/ws', async (c) => {
  const rid = c.get('requestId')
  if (c.req.header('upgrade') !== 'websocket')
    return problem(426, 'WebSocket upgrade required', rid)
  const origin = c.req.header('origin') ?? ''
  if (!originAllowed(origin, c.env.APP_ORIGINS, new URL(c.req.url).origin)) {
    log('warn', 'ws.origin_rejected', { requestId: rid })
    return problem(403, 'Origin not allowed', rid)
  }
  const ip = c.req.header('cf-connecting-ip') ?? 'local'
  if (ipAllowed(ip, 'ws', 30, 15, rateScale(c.env)))
    return problem(429, 'Too many connections', rid)
  const id = c.req.param('id')
  if (!RoomId.safeParse(id).success) return problem(404, 'Party not found', rid)
  return c.env.ROOM.get(c.env.ROOM.idFromName(id)).fetch(c.req.raw)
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
