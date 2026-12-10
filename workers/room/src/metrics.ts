/**
 * Workers Analytics Engine metrics derived from server signals (hardening 6.3, ADR 0014).
 * One data point: index1 = roomHash (or `none`), blob1 = event, blob2 and blob3 = dimensions from
 * enums or validated protocol fields only, double1 and double2 = values. Never a name, token,
 * URL or room id. Emission never throws: a missing binding is a no op, and a failed write is
 * logged once per isolate without its message.
 */
import { CLOSE } from '@watchroom/protocol'
import { isLocal, type ConfigEnv } from './config.js'
import { createLogger } from './logger.js'

export type MetricEvent =
  | 'http'
  | 'ws_close'
  | 'hello'
  | 'control'
  | 'wait'
  | 'rate_limited'
  | 'room'
  | 'sync_interval'
  | 'join_to_in_sync'
  | 'room_info_miss'
  | 'peer_silent_close'
  | 'pending_evicted'
  | 'member_too_many'

export interface MetricPoint {
  event: MetricEvent
  blob2?: string
  blob3?: string
  double1?: number
  double2?: number
}

export interface MetricsEnv extends ConfigEnv {
  METRICS?: AnalyticsEngineDataset
}

export interface Metrics {
  emit(point: MetricPoint): void
}

const log = createLogger('room-metrics')
let warnedWriteFailure = false

export function createMetrics(env: MetricsEnv, roomHash?: string): Metrics {
  // Tests read points from the log; only local honours the echo switch (a test only override).
  const echo = isLocal(env) && env.METRICS_ECHO === '1'
  const index = roomHash ?? 'none'
  return {
    emit(p) {
      const blobs = [p.event, p.blob2 ?? 'none', p.blob3 ?? 'none']
      const doubles = [p.double1 ?? 0, p.double2 ?? 0]
      if (echo) console.log(JSON.stringify({ metric: { index, blobs, doubles } }))
      if (!env.METRICS) return
      try {
        env.METRICS.writeDataPoint({ indexes: [index], blobs, doubles })
      } catch (err) {
        if (!warnedWriteFailure) {
          warnedWriteFailure = true
          log.error('metrics.write', err)
        }
      }
    },
  }
}

const KNOWN_CLOSE_CODES: ReadonlySet<number> = new Set([
  1000,
  1001,
  1005,
  1006,
  1011,
  ...Object.values(CLOSE),
])

/** A close code as a dimension; clients choose codes, so unknown ones collapse to `other`. */
export function closeCodeLabel(code: number): string {
  return KNOWN_CLOSE_CODES.has(code) ? String(code) : 'other'
}

/** Drift reported by a client, bounded so one player cannot skew a room's percentiles. */
export function driftValue(drift: number | null | undefined): number {
  return Math.min(Math.abs(drift ?? 0), 3_600_000)
}

/** Status class of an HTTP response, for example `2xx`. */
export function statusClass(status: number): string {
  return `${Math.floor(status / 100)}xx`
}

export interface SyncClock {
  sync: string
  since: number
}

/**
 * Accounts time per sync class for one socket. Returns the finished interval when the class
 * changes (or when the socket closes, with `next` null), and the new clock.
 */
export function syncTransition(
  clock: SyncClock,
  next: string | null,
  now: number,
): { finished: { sync: string; ms: number } | null; clock: SyncClock } {
  if (next === clock.sync) return { finished: null, clock }
  const finished = { sync: clock.sync, ms: Math.max(0, now - clock.since) }
  return { finished, clock: { sync: next ?? clock.sync, since: now } }
}

/**
 * A bounded route label for an API path; raw paths carry room ids and must never be a dimension.
 * Static asset paths return null (not measured).
 */
export function routeTemplate(pathname: string): string | null {
  if (pathname === '/v1/rooms') return '/v1/rooms'
  if (/^\/v1\/rooms\/[^/]+\/ws$/.test(pathname)) return 'ws'
  if (/^\/v1\/rooms\/[^/]+$/.test(pathname)) return '/v1/rooms/:id'
  if (pathname.startsWith('/health/')) return 'health'
  if (pathname.startsWith('/v1/')) return '/v1/other'
  return null
}
