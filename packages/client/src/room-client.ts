import {
  PROTOCOL_VERSION,
  TERMINAL_CLOSE_CODES,
  memberPass,
  parseServerFrame,
  wsProtocols,
  type ChatMessage,
  type ClientMessageInput,
  type Member,
  type PlaybackState,
  type Speed,
  type PlayerStatus,
  type Reaction,
  type ServerMessage,
  type Settings,
  type SyncStatus,
} from '@watchroom/protocol'
import { ClockEstimator, initialState } from '@watchroom/sync-core'

/** The subset of WebSocket used here, so the extension can pass a port backed socket. */
export interface SocketLike {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  onopen: ((ev: unknown) => void) | null
  onmessage: ((ev: { data: unknown }) => void) | null
  onclose: ((ev: { code: number }) => void) | null
  onerror: ((ev: unknown) => void) | null
}

export type Phase = 'connecting' | 'syncing' | 'live' | 'reconnecting' | 'ended'
export type EndReason =
  'kicked' | 'not_found' | 'locked' | 'full' | 'invalid_token' | 'outdated' | 'too_many_connections'

export interface RoomSnapshot {
  phase: Phase
  endReason: EndReason | null
  me: string | null
  host: string | null
  settings: Settings | null
  playback: PlaybackState
  members: Member[]
  chat: ChatMessage[]
  lkAvailable: boolean
  lastError: { code: string; msg: string; at: number } | null
}

export interface RoomClientOptions {
  url: string
  name: string
  kind: 'web' | 'ext'
  role: 'ui' | 'player'
  version: string
  token?: string | undefined
  claim?: string | undefined
  /** `protocols` are the WebSocket subprotocols to offer, including the member pass (F2). */
  createSocket?: (url: string, protocols: string[]) => SocketLike
  onToken?: (token: string) => void
}

type Listener = () => void

/** A clock burst in flight: pings still to send, and sent pings not yet answered. */
interface Burst {
  toSend: number
  unanswered: Set<number>
}

const PING_BURST = 8
const PING_BURST_GAP_MS = 60
/** A burst normally ends when its last pong arrives; this only covers pongs that never do. */
const PING_BURST_DEADLINE_MS = 3000
const PING_STEADY_MS = 10_000
const PONG_TIMEOUT_MS = 25_000

/** Owns one room connection: hello, clock sync, reconnects with resume, and a snapshot store. */
export class RoomClient {
  readonly clock = new ClockEstimator()
  private ws: SocketLike | null = null
  private inCall = false
  /** Last presence this client reported; the server starts every new socket as present. */
  private away = false
  private snap: RoomSnapshot = {
    phase: 'connecting',
    endReason: null,
    me: null,
    host: null,
    settings: null,
    playback: initialState(),
    members: [],
    chat: [],
    lkAvailable: false,
    lastError: null,
  }
  private listeners = new Set<Listener>()
  private stateListeners = new Set<(s: PlaybackState, cause: string) => void>()
  private reactionListeners = new Set<(r: { from: string; e: Reaction }) => void>()
  private lkListeners = new Set<(lk: { url: string; token: string; room: string }) => void>()
  private attempt = 0
  private timers = new Set<ReturnType<typeof setTimeout>>()
  private pingSeq = 0
  private pending = new Map<number, number>()
  private burst: Burst | null = null
  private lastPongAt = 0
  private stopped = false
  private token: string | undefined
  private claim: string | undefined
  /** The member pass for `passToken`, computed before a connection that presents a token. */
  private pass: string | undefined
  private passToken: string | undefined
  private opening = false
  /** Whether the current socket offered a pass, and whether it opened. */
  private offeredPass = false
  private opened = false
  /**
   * Set when a socket that offered a pass failed before opening: a server older than the pass
   * fails that handshake, so the next attempt goes without one (a rollback must not lock out).
   */
  private skipPass = false

  constructor(private readonly opts: RoomClientOptions) {
    this.token = opts.token
    this.claim = opts.claim
  }

  // ---------------------------------------------------------------- store

  subscribe = (l: Listener): (() => void) => {
    this.listeners.add(l)
    return () => this.listeners.delete(l)
  }

  getSnapshot = (): RoomSnapshot => this.snap

  private set(patch: Partial<RoomSnapshot>): void {
    this.snap = { ...this.snap, ...patch }
    this.listeners.forEach((l) => l())
  }

  onState(cb: (s: PlaybackState, cause: string) => void): () => void {
    this.stateListeners.add(cb)
    return () => this.stateListeners.delete(cb)
  }

  onReaction(cb: (r: { from: string; e: Reaction }) => void): () => void {
    this.reactionListeners.add(cb)
    return () => this.reactionListeners.delete(cb)
  }

  onLiveKit(cb: (lk: { url: string; token: string; room: string }) => void): () => void {
    this.lkListeners.add(cb)
    return () => this.lkListeners.delete(cb)
  }

  /** Local time base shared with SyncSession. */
  now(): number {
    return performance.timeOrigin + performance.now()
  }

  serverNow(): number {
    return this.now() + this.clock.offset
  }

  // ---------------------------------------------------------------- lifecycle

  connect(): void {
    this.stopped = false
    const token = this.token
    if (token === undefined || this.passToken === token) {
      this.open()
      return
    }
    // Hashing the token is asynchronous; a returning member connects as soon as it is ready. If
    // hashing fails, the member connects without a pass, as an older client would.
    if (this.opening) return
    this.opening = true
    const ready = (pass: string | undefined) => {
      this.opening = false
      this.pass = pass
      this.passToken = token
      if (!this.stopped && this.ws === null) this.open()
    }
    memberPass(token).then(ready, () => ready(undefined))
  }

  private open(): void {
    const create =
      this.opts.createSocket ??
      ((u: string, p: string[]) => new WebSocket(u, p) as unknown as SocketLike)
    const pass = this.passToken === this.token && !this.skipPass ? this.pass : undefined
    this.skipPass = false
    const protocols = wsProtocols(pass)
    this.offeredPass = protocols.length > 0
    this.opened = false
    const ws = create(this.opts.url, protocols)
    this.ws = ws
    ws.onopen = () => {
      this.opened = true
      this.send({
        t: 'hello',
        pv: [PROTOCOL_VERSION, PROTOCOL_VERSION],
        client: { kind: this.opts.kind, ver: this.opts.version, role: this.opts.role },
        name: this.opts.name,
        ...(this.token ? { token: this.token } : {}),
        ...(this.claim ? { claim: this.claim } : {}),
      })
    }
    ws.onmessage = (ev) => {
      if (typeof ev.data !== 'string') return
      const msg = parseServerFrame(ev.data)
      if (msg) this.handle(msg)
    }
    ws.onclose = (ev) => this.onClose(ws, ev.code)
    ws.onerror = () => {}
  }

  private onClose(ws: SocketLike, code: number): void {
    if (ws !== this.ws) return
    this.clearTimers()
    this.ws = null
    if (this.stopped) return
    if (TERMINAL_CLOSE_CODES.has(code)) {
      const reason: Record<number, EndReason> = {
        4403: 'kicked',
        4404: 'not_found',
        4423: 'locked',
        4503: 'full',
        4401: 'invalid_token',
        4400: 'outdated',
        4409: 'too_many_connections',
      }
      this.set({ phase: 'ended', endReason: reason[code] ?? 'not_found' })
      return
    }
    // Offer the pass again after one attempt without it, so a network failure costs it only once.
    this.skipPass = this.offeredPass && !this.opened
    this.set({ phase: 'reconnecting' })
    const delay = Math.random() * Math.min(10_000, 250 * 2 ** this.attempt)
    this.attempt++
    this.later(() => this.connect(), delay)
  }

  /** Force a reconnect, for example after the network comes back. */
  reconnect(): void {
    const ws = this.ws
    if (!ws) return
    ws.close(4000, 'reconnect')
    // Do not wait for the close event: on a dead network it may never come. The late event, if
    // any, is ignored because this socket is no longer current.
    this.onClose(ws, 4000)
  }

  close(): void {
    this.stopped = true
    this.clearTimers()
    this.ws?.close(1000, 'bye')
    this.ws = null
  }

  /** Re estimate the clock, for example when the tab becomes visible again. */
  resyncClock(): void {
    this.clock.reset()
    this.pingBurst()
  }

  // ---------------------------------------------------------------- messages

  private handle(msg: ServerMessage): void {
    switch (msg.t) {
      case 'welcome': {
        this.attempt = 0
        this.claim = undefined
        if (msg.token) {
          this.token = msg.token
          this.opts.onToken?.(msg.token)
        }
        // Seed the clock from the welcome so the room renders sensibly before the burst finishes.
        this.clock.seed(msg.serverNow, this.now())
        this.set({
          phase: 'syncing',
          me: msg.memberId,
          host: msg.host,
          settings: msg.settings,
          playback: msg.state,
          members: msg.members,
          chat: msg.chat,
          lkAvailable: msg.lkAvailable,
        })
        this.lastPongAt = this.now()
        // A new socket is not marked as in the call on the server. Ask again, so this client is
        // included when the call moves to a new room (see the server's moveCall).
        if (this.inCall) this.send({ t: 'lk' })
        // Presence too is per socket and sent only on change, so re-announce being away (issue #12).
        if (this.away) this.send({ t: 'presence', a: 'away' })
        this.pingBurst()
        this.steadyPings()
        return
      }
      case 'pong': {
        const sent = this.pending.get(msg.i)
        if (sent === undefined) return
        this.pending.delete(msg.i)
        this.lastPongAt = this.now()
        // Our own send time, not the echoed one: the round trip never depends on the server.
        this.clock.addSample(sent, msg.s, this.now())
        const burst = this.burst
        if (burst?.unanswered.delete(msg.i) && burst.toSend === 0 && burst.unanswered.size === 0) {
          this.finishBurst(burst)
        }
        return
      }
      case 'state':
        this.set({ playback: msg.state })
        this.stateListeners.forEach((l) => l(msg.state, msg.cause))
        return
      case 'member': {
        const others = this.snap.members.filter((m) => m.id !== msg.member.id)
        this.set({
          members:
            msg.op === 'leave' ? others : [...others, msg.member].sort(byJoin(this.snap.members)),
        })
        return
      }
      case 'chat':
        this.set({ chat: [...this.snap.chat, msg.msg].slice(-200) })
        return
      case 'react':
        this.reactionListeners.forEach((l) => l({ from: msg.from, e: msg.e }))
        return
      case 'settings':
        this.set({ settings: msg.settings })
        return
      case 'host':
        this.set({ host: msg.member })
        return
      case 'lk':
        this.lkListeners.forEach((l) => l({ url: msg.url, token: msg.token, room: msg.room }))
        return
      case 'error':
        this.set({ lastError: { code: msg.code, msg: msg.msg, at: Date.now() } })
        return
    }
  }

  /**
   * Estimate the clock once every burst ping is answered, not after a fixed delay: a busy page
   * runs its timers late, and a fixed delay then estimates from one stalled round trip.
   */
  private pingBurst(): void {
    const burst = { toSend: PING_BURST, unanswered: new Set<number>() }
    this.burst = burst
    for (let k = 0; k < PING_BURST; k++) {
      this.later(() => {
        if (this.burst !== burst) return
        burst.unanswered.add(this.ping())
        burst.toSend--
      }, k * PING_BURST_GAP_MS)
    }
    this.later(() => this.finishBurst(burst), PING_BURST_DEADLINE_MS)
  }

  private finishBurst(burst: Burst): void {
    if (this.burst !== burst) return
    this.burst = null
    this.clock.update()
    if (this.snap.phase === 'syncing') this.set({ phase: 'live' })
  }

  private steadyPings(): void {
    this.later(() => {
      if (this.now() - this.lastPongAt > PONG_TIMEOUT_MS) {
        this.reconnect()
        return
      }
      this.ping()
      this.later(() => this.clock.update(), 1000)
      this.steadyPings()
    }, PING_STEADY_MS)
  }

  private ping(): number {
    const i = ++this.pingSeq
    const c = this.now()
    this.pending.set(i, c)
    if (this.pending.size > 32) this.pending.delete(this.pending.keys().next().value as number)
    this.send({ t: 'ping', i, c })
    return i
  }

  send(msg: ClientMessageInput): void {
    if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(msg))
  }

  // ---------------------------------------------------------------- commands

  control(a: 'play' | 'pause' | 'seek', p?: number): void {
    this.send({
      t: 'ctl',
      id: cid(),
      a,
      ...(p !== undefined ? { p: Math.max(0, Math.round(p)) } : {}),
      br: this.snap.playback.revision,
    })
  }

  /** Change the shared playback speed. */
  setRate(r: Speed): void {
    this.send({ t: 'ctl', id: cid(), a: 'rate', r, br: this.snap.playback.revision })
  }

  load(
    m: { mediaId: string; title?: string; source: NonNullable<PlaybackState['source']> },
    p?: number,
  ): void {
    this.send({
      t: 'ctl',
      id: cid(),
      a: 'load',
      m,
      ...(p !== undefined ? { p } : {}),
      br: this.snap.playback.revision,
    })
  }

  // Never includes which title the local player shows: the room has no use for it (issue #30).
  status(s: PlayerStatus, sync: SyncStatus, d: number, rtt: number): void {
    this.send({ t: 'status', s, sync, d, rtt })
  }

  chat(text: string): void {
    this.send({ t: 'chat', cid: cid(), text })
  }

  react(e: Reaction): void {
    this.send({ t: 'react', e })
  }

  settings(patch: Partial<Settings>): void {
    this.send({ t: 'settings', patch })
  }

  kick(member: string): void {
    this.send({ t: 'kick', member })
  }

  makeHost(to: string): void {
    this.send({ t: 'host', to })
  }

  voice(mic: boolean, cam: boolean): void {
    this.send({ t: 'voice', mic, cam })
  }

  presence(away: boolean): void {
    this.away = away
    this.send({ t: 'presence', a: away ? 'away' : 'active' })
  }

  /** Ask for a call token now and after every reconnect, until leaveCall(). */
  requestLiveKit(): void {
    this.inCall = true
    this.send({ t: 'lk' })
  }

  leaveCall(): void {
    this.inCall = false
  }

  skipWaiting(): void {
    this.send({ t: 'skip' })
  }

  get canControl(): boolean {
    const s = this.snap
    return s.settings?.controlMode !== 'host' || s.host === s.me
  }

  get memberToken(): string | undefined {
    return this.token
  }

  // ---------------------------------------------------------------- timers

  private later(fn: () => void, ms: number): void {
    const h = setTimeout(() => {
      this.timers.delete(h)
      fn()
    }, ms)
    this.timers.add(h)
  }

  private clearTimers(): void {
    this.timers.forEach((h) => clearTimeout(h))
    this.timers.clear()
    this.pending.clear()
    this.burst = null
  }
}

function cid(): string {
  return Math.random().toString(36).slice(2, 12)
}

function byJoin(prev: Member[]) {
  const order = new Map(prev.map((m, i) => [m.id, i]))
  return (a: Member, b: Member) => (order.get(a.id) ?? 1e9) - (order.get(b.id) ?? 1e9)
}
