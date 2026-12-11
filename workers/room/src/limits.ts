// Connection limits (hardening 3.4 F2). Pure, so the selection is unit tested.

/** Pending sockets (no hello yet) one source may hold in a room. */
export const PENDING_PER_SOURCE = 2
/** Pending sockets a room may hold, not counting members' (those carry a pass). */
export const PENDING_PER_ROOM = 8
/**
 * Pending sockets one returning member may hold. A socket that presents a member pass is counted
 * here only, so no anonymous flood can push a returning member out (F2, security review of #24).
 */
export const PENDING_PER_MEMBER = 2
/** Established sockets one member may hold (each tab or extension relay holds one). */
export const SOCKETS_PER_MEMBER = 6
/**
 * A member's socket silent this long gives way to a new one when the member is at the limit.
 * Measured on the stored lastSeenAt, which lags by up to 15 s (F1), so the real silence is 15 to
 * 30 s; a client pings every 10 s, so an active socket is never chosen.
 */
export const SILENT_SOCKET_MS = 30_000

export interface PendingSocket {
  id: string
  source: string
  /** Opening order in the room. Not a clock: Date.now() can repeat for sockets opened together. */
  order: number
}

export interface Eviction {
  id: string
  /** Which limit made room: the newcomer's own source, or the room as a whole. */
  scope: 'source' | 'room'
}

/**
 * Which pending sockets to close so a new one from `source` fits. The newest always wins: first
 * the oldest of the same source at the per source limit, then the oldest in the room at the room
 * limit. Never rejects the newcomer, so slots cannot be held against later arrivals.
 */
export function pendingEvictions(
  pending: readonly PendingSocket[],
  source: string,
  perSource = PENDING_PER_SOURCE,
  perRoom = PENDING_PER_ROOM,
): Eviction[] {
  const byAge = [...pending].sort((a, b) => a.order - b.order)
  const evict: Eviction[] = []
  const own = byAge.filter((p) => p.source === source)
  for (const p of own.slice(0, Math.max(0, own.length - perSource + 1)))
    evict.push({ id: p.id, scope: 'source' })
  const left = byAge.filter((p) => !evict.some((e) => e.id === p.id))
  for (const p of left.slice(0, Math.max(0, left.length - perRoom + 1)))
    evict.push({ id: p.id, scope: 'room' })
  return evict
}
