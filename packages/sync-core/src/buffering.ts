import type { PlayerStatus } from '@watchroom/protocol'

export interface WaitInput {
  playing: boolean
  autoPaused: boolean
  waitForBuffering: boolean
  now: number
  waitSince: number | null
  /** Members the room stopped waiting for (timeout, skip, manual play) until they are ready. */
  excused: readonly string[]
  /** How long a room waits before giving up on stalled members. Defaults to WAIT_TIMEOUT_MS. */
  waitTimeoutMs?: number
  /** Per member player status and since when it has been in that status. */
  members: ReadonlyArray<{ id: string; status: PlayerStatus; since: number }>
}

export const BUFFER_GRACE_MS = 3000
export const WAIT_TIMEOUT_MS = 60_000
export const AD_TIMEOUT_MS = 5 * 60_000

export type WaitDecision =
  | { kind: 'none' }
  | { kind: 'pause'; waitingFor: string[] }
  | { kind: 'resume'; excuse: string[] }
  | { kind: 'update'; waitingFor: string[] }

/**
 * Room wide buffering policy. Short stalls are absorbed by the drift controller;
 * longer stalls (or ads) pause everyone until the stalled members are ready.
 */
export function waitDecision(i: WaitInput): WaitDecision {
  const counted = i.members.filter((m) => !i.excused.includes(m.id))
  const stalled = counted.filter(
    (m) =>
      (m.status === 'buffering' && i.now - m.since >= BUFFER_GRACE_MS) ||
      (m.status === 'ad' && i.now - m.since < AD_TIMEOUT_MS),
  )
  const ids = stalled.map((m) => m.id)
  if (!i.waitForBuffering) return i.autoPaused ? { kind: 'resume', excuse: [] } : { kind: 'none' }
  if (i.playing && ids.length > 0) return { kind: 'pause', waitingFor: ids }
  if (i.autoPaused) {
    const stillWaiting = counted.filter((m) => isStalled(m.status)).map((m) => m.id)
    if (stillWaiting.length === 0) return { kind: 'resume', excuse: [] }
    // Give up on whoever is still stuck, and do not pause for them again until they recover.
    const timedOut =
      i.waitSince !== null && i.now - i.waitSince >= (i.waitTimeoutMs ?? WAIT_TIMEOUT_MS)
    if (timedOut) return { kind: 'resume', excuse: stillWaiting }
    return { kind: 'update', waitingFor: stillWaiting }
  }
  return { kind: 'none' }
}

export function isStalled(status: PlayerStatus): boolean {
  return status === 'buffering' || status === 'ad'
}
