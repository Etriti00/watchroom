// Connection limits (hardening 3.4 F2). Pure, so the selection is unit tested.

/** Pending sockets (no hello yet) one source may hold in a room. */
export const PENDING_PER_SOURCE = 2
/** Pending sockets a room may hold. */
export const PENDING_PER_ROOM = 8
/** Established sockets one member may hold (each tab or extension relay holds one). */
export const SOCKETS_PER_MEMBER = 6
/** A member's socket silent this long gives way to a new one when the member is at the limit. */
export const SILENT_SOCKET_MS = 30_000

export interface PendingSocket {
  id: string
  source: string
  /** Opening order in the room. Not a clock: Date.now() can repeat for sockets opened together. */
  order: number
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
): string[] {
  const byAge = [...pending].sort((a, b) => a.order - b.order)
  const evict: string[] = []
  const own = byAge.filter((p) => p.source === source)
  if (own.length >= perSource)
    evict.push(...own.slice(0, own.length - perSource + 1).map((p) => p.id))
  const left = byAge.filter((p) => !evict.includes(p.id))
  if (left.length >= perRoom)
    evict.push(...left.slice(0, left.length - perRoom + 1).map((p) => p.id))
  return evict
}
