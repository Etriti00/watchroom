import type { PlayerStatus } from '@watchroom/protocol'

export interface WaitInput {
  playing: boolean
  autoPaused: boolean
  waitForBuffering: boolean
  now: number
  waitSince: number | null
  /** Per member player status and since when it has been in that status. */
  members: ReadonlyArray<{ id: string; status: PlayerStatus; since: number }>
}

export const BUFFER_GRACE_MS = 3000
export const WAIT_TIMEOUT_MS = 60_000
export const AD_TIMEOUT_MS = 5 * 60_000

export type WaitDecision =
  | { kind: 'none' }
  | { kind: 'pause'; waitingFor: string[] }
  | { kind: 'resume' }
  | { kind: 'update'; waitingFor: string[] }

/**
 * Room wide buffering policy. Short stalls are absorbed by the drift controller;
 * longer stalls (or ads) pause everyone until the stalled members are ready.
 */
export function waitDecision(i: WaitInput): WaitDecision {
  const stalled = i.members.filter(
    (m) =>
      (m.status === 'buffering' && i.now - m.since >= BUFFER_GRACE_MS) ||
      (m.status === 'ad' && i.now - m.since < AD_TIMEOUT_MS),
  )
  const ids = stalled.map((m) => m.id)
  if (!i.waitForBuffering) return i.autoPaused ? { kind: 'resume' } : { kind: 'none' }
  if (i.playing && ids.length > 0) return { kind: 'pause', waitingFor: ids }
  if (i.autoPaused) {
    const stillWaiting = i.members
      .filter((m) => m.status === 'buffering' || m.status === 'ad')
      .map((m) => m.id)
    const timedOut = i.waitSince !== null && i.now - i.waitSince >= WAIT_TIMEOUT_MS
    if (stillWaiting.length === 0 || timedOut) return { kind: 'resume' }
    return { kind: 'update', waitingFor: stillWaiting }
  }
  return { kind: 'none' }
}
