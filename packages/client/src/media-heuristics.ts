/**
 * Picks the main video on a page from plain measurements. No DOM access, no I/O: purely logic.
 */
export interface MediaCandidate {
  id: string
  kind: 'video' | 'audio'
  width: number
  height: number
  visibleArea: number
  muted: boolean
  volume: number
  paused: boolean
  duration: number
  adActive: boolean
}

export type RejectReason = 'ad' | 'not_ready' | 'too_short' | 'muted' | 'too_small' | 'not_visible'

/** Below this size a video is not worth picking as the main video. */
export const MIN_WIDTH = 300

export const MIN_HEIGHT = 180

/** Shorter than this is treated as a clip or bumper, not main content. */
export const MIN_DURATION_S = 15

/**
 * Why a candidate cannot be the main video, checked in order and returning the first match.
 * Null means the candidate passes every check.
 */
export function rejectReason(c: MediaCandidate): RejectReason | null {
  if (c.adActive) return 'ad'
  if (Number.isNaN(c.duration) || c.duration <= 0) return 'not_ready'
  if (c.duration < MIN_DURATION_S) return 'too_short'
  // The size checks below are negated minimums so that a NaN measurement is refused too.
  if (c.muted || c.volume === 0) return 'muted'
  if (c.kind === 'video' && !(c.width >= MIN_WIDTH && c.height >= MIN_HEIGHT)) return 'too_small'
  if (c.kind === 'video' && !(c.visibleArea > 0)) return 'not_visible'
  return null
}

/**
 * Picks the main video among the candidates. Ignores rejected ones, then prefers playing over
 * paused, video over audio, larger visible area, and earlier input order. Never mutates input.
 */
export function pickMain(candidates: readonly MediaCandidate[]): MediaCandidate | null {
  let best: MediaCandidate | null = null
  for (const c of candidates) {
    if (rejectReason(c) !== null) continue
    if (best === null) {
      best = c
      continue
    }
    const better =
      (c.paused === false && best.paused === true) ||
      (c.paused === best.paused && c.kind === 'video' && best.kind === 'audio') ||
      (c.paused === best.paused && c.kind === best.kind && c.visibleArea > best.visibleArea)
    if (better) best = c
  }
  return best
}
