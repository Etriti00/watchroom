/**
 * Structured JSON logs with a field allowlist (hardening design 6.1). The type limits what call
 * sites can pass, and the runtime strips anything else, so tokens, chat text, names, URLs, room
 * ids and exception messages never reach a log line.
 */

export type Service = 'room-worker' | 'room-do' | 'room-metrics'
export type Level = 'info' | 'warn' | 'error'

/** Fixed codes naming the handler that failed. */
export type Where =
  | 'worker.route'
  | 'do.message'
  | 'do.alarm'
  | 'do.detached'
  | 'lk.remove'
  | 'lk.close'
  | 'lk.update'
  | 'metrics.write'

export type Reason =
  // hello.fail
  | 'not_found'
  | 'duplicate'
  | 'version'
  | 'invalid_token'
  | 'banned'
  | 'locked'
  | 'full'
  | 'hello_required'
  | 'hello_timeout'
  | 'too_many'
  // ws.evicted
  | 'pending_evicted'
  | 'silent_replaced'
  // host.changed, wait.end
  | 'transfer'
  | 'left'
  | 'auto'
  | 'user'
  | 'timeout'
  // readiness
  | 'config'

export interface LogFields {
  requestId?: string
  connId?: string
  roomHash?: string
  memberId?: string
  code?: number
  role?: string
  kind?: string
  reason?: Reason
  action?: string
  status?: number
  sync?: string
  keys?: string[]
  count?: number
  /** A count including items that `count` leaves out, for example sockets already closed. */
  total?: number
  revision?: number
  lead?: number
  durationMs?: number
  resumed?: boolean
  limit?: number
  /** Setting names only (never values), for configuration warnings. */
  settings?: string[]
  where?: Where
  errName?: string
  stack?: string
}

const ALLOWED = new Set<string>([
  'requestId',
  'connId',
  'roomHash',
  'memberId',
  'code',
  'total',
  'role',
  'kind',
  'reason',
  'action',
  'status',
  'sync',
  'keys',
  'count',
  'revision',
  'lead',
  'durationMs',
  'resumed',
  'limit',
  'settings',
  'where',
  'errName',
  'stack',
])

/** Keeps only allowlisted keys with scalar values or arrays of strings. */
export function sanitize(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(fields)) {
    if (!ALLOWED.has(k) || v === undefined) continue
    const scalar = typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'
    const strings = Array.isArray(v) && v.every((x) => typeof x === 'string')
    if (scalar || strings) out[k] = v
  }
  return out
}

/**
 * Safe fields for an exception: its name and stack frames, never its message. The `String(err)`
 * header (which holds the message, including every line of a multi line one) is removed first,
 * so a message line that looks like a frame cannot survive. A stack that does not start with that
 * header is dropped whole rather than guessed at.
 */
export function errorFields(err: unknown): Pick<LogFields, 'errName' | 'stack'> {
  if (!(err instanceof Error)) return { errName: typeof err }
  const errName = /^[A-Za-z0-9_$.]{1,64}$/.test(err.name) ? err.name : 'Error'
  const stack = typeof err.stack === 'string' ? err.stack : ''
  const header = String(err)
  if (!stack.startsWith(header)) return { errName }
  const frames = stack
    .slice(header.length)
    .split('\n')
    .filter((l) => /^\s+at /.test(l))
    .map((l) => l.trim())
  return frames.length ? { errName, stack: frames.join('\n') } : { errName }
}

export interface Logger {
  info(event: string, fields?: LogFields): void
  warn(event: string, fields?: LogFields): void
  error(where: Where, err: unknown, fields?: LogFields): void
  with(fields: LogFields): Logger
}

export function createLogger(service: Service, bound: LogFields = {}): Logger {
  const write = (level: Level, event: string, fields: LogFields = {}) => {
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      level,
      service,
      event,
      ...sanitize({ ...bound, ...fields }),
    })
    if (level === 'error') console.error(line)
    else console.log(line)
  }
  return {
    info: (event, fields) => write('info', event, fields),
    warn: (event, fields) => write('warn', event, fields),
    error: (where, err, fields) =>
      write('error', 'error', { ...fields, where, ...errorFields(err) }),
    with: (fields) => createLogger(service, { ...bound, ...fields }),
  }
}

/**
 * Correlates a room's lines without revealing its invite id: the first 16 hex characters of
 * HMAC-SHA256(salt, Durable Object id). The Worker and the Durable Object derive the same id
 * string, so both sides agree. Returns undefined without a valid salt (never an unsalted hash).
 */
export async function roomHash(salt: string | null, doId: string): Promise<string | undefined> {
  if (salt === null) return undefined
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(salt),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(doId)))
  return [...mac.slice(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('')
}
