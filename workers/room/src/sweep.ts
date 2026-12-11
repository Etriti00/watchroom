/**
 * Dead peer sweep (hardening F1): pure timing rules. A socket whose client vanished without a FIN
 * (laptop lid, Wi Fi gone) never gets a close event, so the room closes it after a silence deadline.
 */

/** Silence after which a member socket is closed. Healthy clients ping every 10 s. */
export const DEAD_PEER_MS = 90_000
/** Sweep alarm cadence while member sockets are open; the inline sweep runs at half of it. */
export const SWEEP_INTERVAL_MS = 60_000
const SEEN_WRITE_MAX_MS = 15_000

/**
 * Whether the stored last seen time should be rewritten now. Writes are rate limited, so the stored
 * value lags by up to this interval; a quarter of the deadline keeps that lag well inside it.
 */
export function seenNeedsWrite(
  stored: number | undefined,
  now: number,
  deadlineMs: number,
): boolean {
  const every = Math.min(SEEN_WRITE_MAX_MS, deadlineMs / 4)
  return stored === undefined || now - stored >= every
}

/**
 * Whether a socket has been silent past the deadline. A socket stored before this rule existed has
 * no last seen time and counts as seen when the room woke, never as stale.
 */
export function isSilent(
  lastSeenAt: number | undefined,
  wokeAt: number,
  now: number,
  deadlineMs: number,
): boolean {
  return now - (lastSeenAt ?? wokeAt) >= deadlineMs
}

/** Whether a sweep is due: from the alarm at the full interval, inline from messages at half. */
export function sweepDue(
  lastSweepAt: number,
  now: number,
  intervalMs: number,
  inline: boolean,
): boolean {
  return now - lastSweepAt >= (inline ? intervalMs / 2 : intervalMs)
}
