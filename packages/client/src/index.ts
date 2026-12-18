import { SyncSession, type PlayerAdapter } from '@watchroom/sync-core'
import type { RoomClient } from './room-client.js'

export * from './room-client.js'
export * from './html5-adapter.js'
export * from './media-heuristics.js'
export * from './media-requests.js'
export * from './frame-reports.js'
export * from './tier-strategy.js'

export interface BindOptions {
  onBlocked?: () => void
  onAutoplayBlocked?: () => void
}

/** Connect a player adapter to a room: apply every authoritative state, report status. */
export function bindPlayer(client: RoomClient, adapter: PlayerAdapter, opts: BindOptions = {}) {
  const session = new SyncSession(adapter, {
    now: () => client.now(),
    clock: () => ({
      offset: client.clock.offset,
      ready: client.clock.ready,
      rtt: client.clock.rtt,
    }),
    canControl: () => client.canControl,
    sendControl: (a, p) => client.control(a, p),
    sendStatus: (s, sync, d, rtt) => client.status(s, sync, d, rtt),
    onBlocked: () => opts.onBlocked?.(),
    onAutoplayBlocked: () => opts.onAutoplayBlocked?.(),
    setTimeout: (cb, ms) => setTimeout(cb, ms),
    clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  })
  session.apply(client.getSnapshot().playback)
  const off = client.onState((s) => session.apply(s))
  // Status is otherwise sent only when it changes, so a player that reconnects while steadily in
  // sync would stay invisible to the room ("Not watching"). Re-announce once the connection is live
  // again, after the clock burst, so the reported rtt is fresh (drift follows on the next tick).
  let phase = client.getSnapshot().phase
  const offPhase = client.subscribe(() => {
    const next = client.getSnapshot().phase
    if (next !== phase && next === 'live') session.resendStatus()
    phase = next
  })
  return {
    session,
    dispose() {
      off()
      offPhase()
      session.dispose()
    },
  }
}

/** Stable media id for a URL: `url:` plus the first 16 hex chars of its SHA 256. */
export async function mediaIdForUrl(url: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(url))
  const hex = [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('')
  return `url:${hex.slice(0, 16)}`
}
