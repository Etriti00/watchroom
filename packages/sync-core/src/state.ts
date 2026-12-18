import type { MediaSource, PlaybackState } from '@watchroom/protocol'

/** Media position (ms) the room expects at server time `tServer`. */
export function expectedPosition(state: PlaybackState, tServer: number): number {
  if (!state.playing) return state.position
  return state.position + Math.max(0, tServer - state.serverTimeAtPosition) * state.rate
}

export type Control =
  | { a: 'play'; p?: number }
  | { a: 'pause'; p?: number }
  | { a: 'seek'; p: number }
  | { a: 'rate'; r: number }
  | { a: 'load'; mediaId: string; title: string | null; source: MediaSource; p?: number }

export function initialState(): PlaybackState {
  return {
    mediaId: null,
    mediaTitle: null,
    source: null,
    playing: false,
    position: 0,
    rate: 1,
    serverTimeAtPosition: 0,
    revision: 0,
    waitingFor: [],
  }
}

/**
 * Apply a control at `effectiveAt` (server ms). Returns null when the command
 * would not change the state (idempotent no op, acknowledged without a revision bump).
 */
export function applyControl(
  state: PlaybackState,
  c: Control,
  effectiveAt: number,
): PlaybackState | null {
  const at = Math.round(expectedPosition(state, effectiveAt))
  const base = { ...state, serverTimeAtPosition: effectiveAt, revision: state.revision + 1 }
  switch (c.a) {
    case 'play':
      if (state.playing && c.p === undefined) return null
      if (state.mediaId === null) return null
      return { ...base, playing: true, position: c.p ?? at, waitingFor: [] }
    case 'pause':
      if (!state.playing && c.p === undefined) return null
      return { ...base, playing: false, position: c.p ?? at, waitingFor: [] }
    case 'seek':
      if (state.mediaId === null) return null
      return { ...base, position: Math.max(0, c.p) }
    case 'rate':
      if (state.mediaId === null) return null
      if (c.r === state.rate) return null
      // While paused, keep when the pause takes effect: moving it later on every speed change
      // would postpone the pause itself.
      if (!state.playing) return { ...state, rate: c.r, revision: base.revision }
      return { ...base, position: at, rate: c.r }
    case 'load':
      return {
        ...base,
        mediaId: c.mediaId,
        mediaTitle: c.title,
        source: c.source,
        playing: false,
        position: Math.max(0, c.p ?? 0),
        rate: 1,
        waitingFor: [],
      }
  }
}

/** Scheduling lead: long enough that every member receives the command before it takes effect. */
export function computeLead(oneWayP95ByMember: readonly number[]): number {
  const worst = oneWayP95ByMember.length === 0 ? 0 : Math.max(...oneWayP95ByMember)
  return Math.round(Math.min(500, Math.max(120, worst + 40)))
}

/** p95 of a sample window (nearest rank). */
export function p95(values: readonly number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((x, y) => x - y)
  const idx = Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1)
  return sorted[idx] ?? 0
}
