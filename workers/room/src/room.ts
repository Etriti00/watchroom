import { DurableObject } from 'cloudflare:workers'
import {
  CLOSE,
  LIMITS,
  PROTOCOL_VERSION,
  utf8Over,
  WS_SUBPROTOCOL,
  parseClientFrame,
  readWsProtocols,
  type ChatMessage,
  type ClientMessage,
  type Member,
  type PlaybackState,
  type PlayerStatus,
  type RoomInfo,
  type ServerMessage,
  type Settings,
  type SyncStatus,
} from '@watchroom/protocol'
import {
  WAIT_TIMEOUT_MS,
  applyControl,
  computeLead,
  initialState,
  isStalled,
  p95,
  waitDecision,
} from '@watchroom/sync-core'
import {
  liveKitConfigured,
  mintLiveKitToken,
  closeCall,
  removeFromCall,
  setCallRole,
  type LiveKitEnv,
} from './livekit.js'
import { injectFault, logSalt, testOverride, type ConfigEnv } from './config.js'
import { runDetached } from './detached.js'
import { createLogger, roomHash, type Logger, type Reason } from './logger.js'
import { DEAD_PEER_MS, isSilent, seenNeedsWrite, SWEEP_INTERVAL_MS, sweepDue } from './sweep.js'
import {
  PENDING_PER_MEMBER,
  pendingEvictions,
  SILENT_SOCKET_MS,
  SOCKETS_PER_MEMBER,
} from './limits.js'
import {
  closeCodeLabel,
  createMetrics,
  driftValue,
  syncTransition,
  type Metrics,
  type MetricsEnv,
} from './metrics.js'
import { Bucket, randomId, safeEqual, sha256 } from './util.js'

/** Timing overrides in ConfigEnv apply only in local (see config.ts); production uses defaults. */
export interface Env extends LiveKitEnv, ConfigEnv, MetricsEnv {
  ROOM: DurableObjectNamespace<Room>
}

interface Meta {
  schemaVersion: 1
  createdAt: number
  lastActivityAt: number
  claimHash: string | null
  claimDeadline: number | null
  hostMemberId: string | null
  /** When the host's last connection closed; host passes on only after the grace period. */
  hostAwaySince?: number | null
  /** Members ever created in this room, capped so token-less joins cannot churn forever. */
  membersCreated?: number
  /** Increases on every kick, which moves the call to a new LiveKit room (see onKick). */
  callEpoch?: number
  /** Old call rooms whose close failed; the alarm retries them, since a removed member could rejoin one. */
  staleCallRooms?: string[]
  settings: Settings
}

interface StoredMember {
  id: string
  name: string
  tokenHash: string
  joinedAt: number
  banned: boolean
}

interface PlaybackRecord extends PlaybackState {
  autoPaused: boolean
  waitSince: number | null
  /** Players the room stopped waiting for until they report ready again. */
  excused: string[]
}

/** Per socket state, serialized so it survives hibernation (kept under 2 KB). */
interface Attachment {
  connId: string
  memberId: string | null
  role: 'ui' | 'player'
  status: PlayerStatus
  statusSince: number
  sync: SyncStatus
  drift: number | null
  rtt: number
  /** This socket has asked for a call token, so it is in (or joining) the call. */
  inCall?: boolean
  away: boolean
  /** Microphone and camera flags, kept here so they survive hibernation. */
  voice: { mic: boolean; cam: boolean }
  openedAt: number
  /** Set at hello, for metrics: client kind, when hello was handled, the current sync class. */
  kind?: 'web' | 'ext'
  helloAt?: number
  syncSince?: number
  /** The first ready and in sync status after hello was already measured. */
  joinedInSync?: boolean
  /** Last inbound message, rewritten at most every 15 s (dead peer sweep, F1). */
  lastSeenAt?: number
  /** Disconnect already handled (by the sweep or a close event); the socket no longer counts. */
  gone?: boolean
  /** Hashed source network from the Worker (F2), for pending socket limits; never logged. */
  source?: string
  /** Its hello arrived (set before any await), so it is no longer a pending socket. */
  helloSeen?: boolean
  /** A member is assigned but `welcome` not yet sent; a failure in between closes the socket. */
  welcoming?: boolean
  /** Opening order in this room, for "oldest pending" (Date.now() repeats within a request). */
  seq?: number
  /** Member whose pass this socket presented when it opened (F2); counted per member, not as anonymous. */
  passMember?: string
}

const UNCLAIMED_TTL_MS = 60_000
const HELLO_TIMEOUT_MS = 5000
/** Distinct members a room may ever create; joining with an existing token is always allowed. */
const MAX_MEMBERS_EVER = 256
const MEMBER_KEY = 'member:'
const STALE_CALL_RETRY_MS = 30_000

/** Rate limits per connection: [per second, burst]. */
const RATES: Record<ClientMessage['t'] | 'all', [number, number]> = {
  all: [40, 80],
  hello: [1, 2],
  ping: [2, 12],
  ctl: [5, 10],
  status: [5, 10],
  voice: [2, 5],
  presence: [2, 5],
  chat: [1, 5],
  react: [3, 8],
  settings: [1, 3],
  kick: [1, 3],
  host: [1, 3],
  lk: [0.1, 3],
  skip: [1, 3],
}

export class Room extends DurableObject<Env> {
  private meta: Meta | null = null
  private playback: PlaybackRecord = {
    ...initialState(),
    autoPaused: false,
    waitSince: null,
    excused: [],
  }
  private members = new Map<string, StoredMember>()
  private chat: ChatMessage[] = []
  private buckets = new Map<string, Map<string, Bucket>>()
  /** Recent RTTs per member, only for sizing the lead; after an eviction it refills from status. */
  private rtts = new Map<string, number[]>()
  private violations = new Map<string, number[]>()
  private waitTimer: ReturnType<typeof setTimeout> | null = null

  /** Bound to this room's roomHash once the constructor's async setup runs. */
  private log: Logger = createLogger('room-do')
  /** When this instance woke (in memory). */
  private readonly wokeAt = Date.now()
  /**
   * When this instance last swept for silent sockets. Unknown after a wake, so the first message or
   * alarm after waking sweeps: a room that hibernates between messages would otherwise never sweep.
   */
  private lastSweepAt = 0
  private metrics: Metrics = createMetrics({})

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    void ctx.blockConcurrencyWhile(async () => {
      const hash = await roomHash(logSalt(env), ctx.id.toString())
      this.log = createLogger('room-do', { roomHash: hash })
      this.metrics = createMetrics(env, hash)
      this.meta = (await ctx.storage.get<Meta>('meta')) ?? null
      const pb = await ctx.storage.get<PlaybackRecord>('playback')
      if (pb) this.playback = { ...pb, excused: pb.excused ?? [] }
      const ms = (await ctx.storage.list<StoredMember>({ prefix: MEMBER_KEY })).values()
      for (const m of ms) this.members.set(m.id, m)
      this.chat = (await ctx.storage.get<ChatMessage[]>('chat')) ?? []
      this.log.info('do.wake', { count: this.members.size })
    })
  }

  // ------------------------------------------------------------------ RPC from the Worker

  async init(claimHash: string, mode: Settings['mode']): Promise<void> {
    if (this.meta) throw new Error('room already exists')
    const now = Date.now()
    this.meta = {
      schemaVersion: 1,
      createdAt: now,
      lastActivityAt: now,
      claimHash,
      claimDeadline: now + testOverride(this.env, 'UNCLAIMED_TTL_MS', UNCLAIMED_TTL_MS),
      hostMemberId: null,
      settings: { controlMode: 'everyone', locked: false, waitForBuffering: true, mode },
    }
    await this.ctx.storage.put('meta', this.meta)
    this.metrics.emit({ event: 'room', blob2: 'created' })
    await this.ctx.storage.setAlarm(
      now + testOverride(this.env, 'UNCLAIMED_TTL_MS', UNCLAIMED_TTL_MS),
    )
  }

  info(): RoomInfo | null {
    if (!this.meta) return null
    const host = this.meta.hostMemberId ? this.members.get(this.meta.hostMemberId) : undefined
    return {
      roomId: '',
      mode: this.meta.settings.mode,
      memberCount: this.onlineMemberIds().size,
      locked: this.meta.settings.locked,
      hostName: host?.name ?? null,
    }
  }

  // ------------------------------------------------------------------ WebSocket

  override async fetch(request: Request): Promise<Response> {
    if (!this.meta) return new Response('not found', { status: 404 })
    if (request.headers.get('Upgrade') !== 'websocket')
      return new Response('upgrade required', { status: 426 })
    const source = request.headers.get('x-source-key') ?? 'unknown'
    const offered = readWsProtocols(request.headers.get('Sec-WebSocket-Protocol'))
    const passMember = offered.pass ? this.memberForPass(offered.pass) : null
    await this.evictPending(source, passMember)
    const pair = new WebSocketPair()
    const [client, server] = [pair[0], pair[1]]
    this.ctx.acceptWebSocket(server)
    const att: Attachment = {
      connId: randomId(6),
      memberId: null,
      role: 'ui',
      status: 'no_player',
      statusSince: Date.now(),
      sync: 'in_sync',
      drift: null,
      rtt: 0,
      away: false,
      voice: { mic: false, cam: false },
      openedAt: Date.now(),
      lastSeenAt: Date.now(),
      source,
      seq: this.nextSocketSeq(),
      ...(passMember ? { passMember } : {}),
    }
    server.serializeAttachment(att)
    this.log.info('ws.open', {
      requestId: request.headers.get('x-request-id') ?? undefined,
      connId: att.connId,
    })
    // The alarm enforces the hello deadline even if the object hibernates.
    await this.armAlarm()
    // A client that offers the subprotocol must get it back, or the browser drops the socket.
    const headers: HeadersInit = offered.offered ? { 'Sec-WebSocket-Protocol': WS_SUBPROTOCOL } : {}
    return new Response(null, { status: 101, webSocket: client, headers })
  }

  override async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    try {
      await this.handleMessage(ws, raw)
    } catch (err) {
      // Answer and keep the socket: one failed message must not drop the member (F4).
      const a = this.att(ws)
      this.log.error('do.message', err, { connId: a?.connId })
      if (a?.welcoming && !a.gone) {
        // The hello failed after a member was assigned but before welcome: a socket that never
        // got its welcome must not stay online. Close with a retryable code so the client
        // reconnects cleanly.
        //
        // In memory changes made by the hello (the new member, membersCreated, a used creation
        // claim) are not undone. Only the storage writes can fail here, and a storage failure
        // resets the Durable Object, discarding memory anyway; only FAULT_INJECT reaches this
        // with memory intact, so restoring a snapshot would be code that never runs in service.
        //
        // onDisconnect broadcasts a leave for a member whose join was never sent. Clients filter
        // the member list by id, so a leave for an id they do not have changes nothing.
        const claimed = this.markGone(ws)
        this.closeWs(ws, 1011, 'try again')
        if (claimed) await this.onDisconnect(ws, 1011, claimed)
      } else if (ws.readyState === WebSocket.OPEN) {
        this.send(ws, { t: 'error', code: 'internal', msg: 'Something went wrong. Try again.' })
      }
    }
  }

  private async handleMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const a = this.att(ws)
    if (!a || a.gone) return
    const now = Date.now()
    if (seenNeedsWrite(a.lastSeenAt, now, this.deadPeerMs())) {
      a.lastSeenAt = now
      ws.serializeAttachment(a)
    }
    // Busy rooms sweep from here so they never wait for the alarm.
    if (sweepDue(this.lastSweepAt, now, this.sweepIntervalMs(), true)) await this.sweep(now)
    if (typeof raw !== 'string' || utf8Over(raw, LIMITS.frameBytes)) {
      this.closeWs(ws, CLOSE.tooLarge, 'frame too large')
      return
    }
    const msg = parseClientFrame(raw)
    if (!msg) {
      this.violation(ws, a)
      this.send(ws, { t: 'error', code: 'bad_message', msg: 'Message not understood.' })
      return
    }
    if (!this.allow(a.connId, 'all') || !this.allow(a.connId, msg.t)) {
      this.metrics.emit({ event: 'rate_limited', blob2: msg.t, double1: 1 })
      this.violation(ws, a)
      if (msg.t !== 'ping' && msg.t !== 'react' && msg.t !== 'status') {
        this.send(ws, {
          t: 'error',
          code: 'rate_limited',
          msg: 'You are sending messages too fast.',
          retryAfterMs: 1000,
        })
      }
      return
    }
    if (msg.t === 'hello') return this.onHello(ws, a, msg)
    if (a.memberId === null) {
      this.helloFail(ws, a, CLOSE.badHello, 'hello required', 'hello_required')
      return
    }
    switch (msg.t) {
      case 'ping':
        this.send(ws, { t: 'pong', i: msg.i, c: msg.c, s: Date.now() })
        return
      case 'ctl':
        return this.onControl(ws, a, msg)
      case 'status':
        return this.onStatus(ws, a, msg)
      case 'voice':
        a.voice = { mic: msg.mic, cam: msg.cam }
        ws.serializeAttachment(a)
        return this.broadcastMember(a.memberId, 'update')
      case 'presence':
        a.away = msg.a === 'away'
        ws.serializeAttachment(a)
        return this.broadcastMember(a.memberId, 'update')
      case 'chat':
        injectFault(this.env, 'message')
        return this.onChat(a, msg.text)
      case 'react':
        return this.broadcast({ t: 'react', from: a.memberId, e: msg.e, at: Date.now() })
      case 'settings':
        return this.onSettings(ws, a, msg.patch)
      case 'kick':
        return this.onKick(ws, a, msg.member)
      case 'host':
        return this.onHostTransfer(ws, a, msg.to)
      case 'lk':
        return this.onLiveKit(ws, a)
      case 'skip':
        if (!this.isHost(a)) return this.forbidden(ws)
        return this.resumeFromWait('user', this.stalledPlayerIds())
    }
  }

  override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    // Answer the client's close frame, or its socket waits in CLOSING and never reconnects.
    try {
      ws.close(1000, 'closed')
    } catch {
      // Already closed by the runtime: nothing left to answer.
    }
    await this.onDisconnect(ws, code)
  }

  /** The runtime calls this instead of webSocketClose when a socket fails; 1006 marks it abnormal. */
  override async webSocketError(ws: WebSocket): Promise<void> {
    await this.onDisconnect(ws, 1006)
  }

  /**
   * Claims a socket's disconnect: marks its attachment gone so it stops counting as online, and
   * returns it, or null if the disconnect was already handled. Call before closing the socket, so
   * the mark is stored while the socket can still take it.
   */
  private markGone(ws: WebSocket): Attachment | null {
    const a = this.att(ws)
    if (!a || a.gone) return null
    a.gone = true
    try {
      ws.serializeAttachment(a)
    } catch {
      // Closed by the runtime already: it no longer lists the socket, so nothing counts it.
    }
    return a
  }

  /** The member a pass belongs to, unless that member was removed. */
  private memberForPass(pass: string): string | null {
    for (const m of this.members.values())
      if (!m.banned && safeEqual(m.tokenHash, pass)) return m.id
    return null
  }

  /** The next socket opening number, continuing after hibernation from the highest held. */
  private nextSocketSeq(): number {
    if (this.socketSeq === null) {
      this.socketSeq = Math.max(0, ...this.ctx.getWebSockets().map((s) => this.att(s)?.seq ?? 0))
    }
    return ++this.socketSeq
  }

  private socketSeq: number | null = null

  /**
   * Makes room for a new pending socket from `source` (F2): closes the oldest pending socket of
   * that source, then the oldest in the room, at their limits. The newcomer is always accepted.
   */
  private async evictPending(source: string, passMember: string | null): Promise<void> {
    const pending = this.liveSockets().flatMap((s) => {
      const p = this.att(s)
      return p && p.memberId === null && !p.helloSeen
        ? [
            {
              id: p.connId,
              source: p.source ?? 'unknown',
              order: p.seq ?? 0,
              ws: s,
              member: p.passMember,
            },
          ]
        : []
    })
    // A returning member's sockets count only against that member; anonymous ones share the
    // per source and per room limits and can never push a member's socket out.
    const evictions = passMember
      ? pendingEvictions(
          pending.filter((p) => p.member === passMember).map((p) => ({ ...p, source: 'member' })),
          'member',
          PENDING_PER_MEMBER,
          Infinity,
        ).map((e) => ({ id: e.id, scope: 'member' as const }))
      : pendingEvictions(
          pending.filter((p) => p.member === undefined),
          source,
        )
    for (const { id, scope } of evictions) {
      const victim = pending.find((p) => p.id === id)!.ws
      const claimed = this.markGone(victim)
      this.log.info('ws.evicted', {
        connId: id,
        code: CLOSE.helloTimeout,
        reason: 'pending_evicted',
      })
      this.metrics.emit({ event: 'pending_evicted', blob2: scope, double1: 1 })
      this.closeWs(victim, CLOSE.helloTimeout, 'too many pending connections')
      if (claimed) await this.onDisconnect(victim, CLOSE.helloTimeout, claimed)
    }
  }

  /**
   * Whether a member may add a socket (F2). At the limit, the member's least recently seen socket
   * gives way if it has been silent for SILENT_SOCKET_MS (a ghost of a dropped network);
   * otherwise the newcomer is refused and the existing sockets are left alone, so there is no
   * eviction loop.
   */
  private async makeRoomForSocket(ws: WebSocket, memberId: string): Promise<boolean> {
    const mine = this.liveSockets().filter((s) => s !== ws && this.att(s)?.memberId === memberId)
    if (mine.length < SOCKETS_PER_MEMBER) return true
    const now = Date.now()
    const silent = mine
      .map((s) => ({ s, seen: this.att(s)?.lastSeenAt ?? this.att(s)?.openedAt ?? 0 }))
      .filter((x) => now - x.seen > SILENT_SOCKET_MS)
      .sort((x, y) => x.seen - y.seen)[0]
    if (!silent) return false
    const claimed = this.markGone(silent.s)
    if (!claimed) return true
    this.log.info('ws.evicted', { connId: claimed.connId, code: 1001, reason: 'silent_replaced' })
    this.closeWs(silent.s, 1001, 'replaced by a new connection')
    await this.onDisconnect(silent.s, 1001, claimed)
    return true
  }

  /** Handles a disconnect once; `claimed` is the attachment when the caller already claimed it. */
  private async onDisconnect(ws: WebSocket, code: number, claimed?: Attachment): Promise<void> {
    const a = claimed ?? this.markGone(ws)
    if (!a) return
    const now = Date.now()
    this.log.info('ws.close', { connId: a.connId, code, durationMs: now - a.openedAt })
    this.metrics.emit({
      event: 'ws_close',
      blob2: closeCodeLabel(code),
      blob3: a.kind ?? 'none',
      double1: now - a.openedAt,
    })
    if (a.role === 'player' && a.memberId && a.syncSince !== undefined) {
      const t = syncTransition({ sync: a.sync, since: a.syncSince }, null, now)
      if (t.finished)
        this.metrics.emit({
          event: 'sync_interval',
          blob2: t.finished.sync,
          blob3: a.kind ?? 'none',
          double1: t.finished.ms,
          double2: driftValue(a.drift),
        })
    }
    // Per connection rate state goes with the connection, including sockets that never said hello.
    this.buckets.delete(a.connId)
    this.violations.delete(a.connId)
    if (!a.memberId) return
    const memberId = a.memberId
    // The closing socket may still be listed; ignore it when counting.
    const stillOnline = this.socketsOf(memberId).some((s) => s !== ws)
    if (!stillOnline) {
      if (this.meta && this.meta.hostMemberId === memberId) {
        this.meta.hostAwaySince = Date.now()
        await this.ctx.storage.put('meta', this.meta)
      }
      this.broadcastMember(memberId, 'leave', ws)
      this.evaluateWait()
    } else {
      this.broadcastMember(memberId, 'update', ws)
    }
    await this.armAlarm(ws)
  }

  // ------------------------------------------------------------------ handlers

  private async onHello(ws: WebSocket, a: Attachment, msg: Extract<ClientMessage, { t: 'hello' }>) {
    const meta = this.meta
    if (!meta) return this.helloFail(ws, a, CLOSE.notFound, 'room not found', 'not_found')
    if (a.memberId !== null)
      return this.helloFail(ws, a, CLOSE.badHello, 'duplicate hello', 'duplicate')
    // No longer pending from here on, before any await, so a hello in flight is never evicted.
    if (!a.helloSeen) {
      a.helloSeen = true
      ws.serializeAttachment(a)
    }
    if (msg.pv[0] > PROTOCOL_VERSION || msg.pv[1] < PROTOCOL_VERSION) {
      this.send(ws, {
        t: 'error',
        code: 'unsupported_version',
        msg: 'Please update the app or extension.',
      })
      return this.helloFail(ws, a, CLOSE.badHello, 'unsupported version', 'version')
    }
    let member: StoredMember | undefined
    let newToken: string | undefined
    if (msg.token) {
      const h = await sha256(msg.token)
      member = [...this.members.values()].find((m) => safeEqual(m.tokenHash, h))
      if (!member)
        return this.helloFail(ws, a, CLOSE.invalidToken, 'invalid token', 'invalid_token')
      if (member.banned) return this.helloFail(ws, a, CLOSE.kicked, 'removed', 'banned')
      if (!(await this.makeRoomForSocket(ws, member.id))) {
        this.metrics.emit({ event: 'member_too_many', double1: 1 })
        return this.helloFail(ws, a, CLOSE.tooManyConnections, 'too many connections', 'too_many')
      }
    } else {
      if (meta.settings.locked) return this.helloFail(ws, a, CLOSE.locked, 'locked', 'locked')
      if (
        this.onlineMemberIds().size >= LIMITS.maxMembers ||
        (meta.membersCreated ?? 0) >= this.maxMembersEver()
      )
        return this.helloFail(ws, a, CLOSE.full, 'full', 'full')
      meta.membersCreated = (meta.membersCreated ?? 0) + 1
      newToken = randomId(16)
      member = {
        id: randomId(8),
        name: msg.name,
        tokenHash: await sha256(newToken),
        joinedAt: Date.now(),
        banned: false,
      }
      this.members.set(member.id, member)
    }
    if (member.name !== msg.name) member.name = msg.name
    // The first member presenting the creation claim becomes host.
    if (msg.claim && meta.claimHash && safeEqual(meta.claimHash, await sha256(msg.claim))) {
      meta.hostMemberId = member.id
      meta.claimHash = null
      meta.claimDeadline = null
    }
    if (meta.hostMemberId === null && meta.claimHash === null) meta.hostMemberId = member.id
    if (meta.hostMemberId === member.id) meta.hostAwaySince = null
    meta.lastActivityAt = Date.now()
    a.memberId = member.id
    a.role = msg.client.role
    a.status = a.role === 'player' ? 'ready' : 'no_player'
    a.kind = msg.client.kind
    // The sync clock starts with the first status report, not here: until then the default class
    // says nothing about the player (media may still be loading).
    a.helloAt = Date.now()
    a.welcoming = true
    ws.serializeAttachment(a)
    injectFault(this.env, 'hello')
    await this.persistMember(member)
    await this.ctx.storage.put('meta', meta)

    this.send(ws, {
      t: 'welcome',
      pv: PROTOCOL_VERSION,
      memberId: member.id,
      ...(newToken ? { token: newToken } : {}),
      serverNow: Date.now(),
      host: meta.hostMemberId,
      settings: meta.settings,
      state: this.publicState(),
      members: this.memberViews(),
      chat: this.chat,
      lkAvailable: liveKitConfigured(this.env),
    })
    delete a.welcoming
    ws.serializeAttachment(a)
    this.broadcastMember(member.id, 'join', ws)
    this.log.info('hello.ok', { role: a.role, kind: msg.client.kind, resumed: !newToken })
    this.metrics.emit({
      event: 'hello',
      blob2: 'ok',
      blob3: msg.client.kind,
      double1: a.helloAt - a.openedAt,
      double2: this.onlineMemberIds().size,
    })
  }

  private async onControl(ws: WebSocket, a: Attachment, msg: Extract<ClientMessage, { t: 'ctl' }>) {
    const meta = this.meta!
    const hostOnly = meta.settings.controlMode === 'host'
    if (hostOnly && !this.isHost(a)) return this.forbidden(ws, msg.id)
    if (msg.a === 'load' && !msg.m) {
      this.send(ws, { t: 'error', code: 'bad_message', msg: 'Missing media.', ref: msg.id })
      return
    }
    // Only our own players follow a shared speed: a shared tab is live, and Netflix ignores it.
    const kind = this.playback.source?.kind
    if (msg.a === 'rate' && (msg.r === undefined || kind === 'tab' || kind === 'site')) {
      this.send(ws, { t: 'error', code: 'bad_message', msg: 'Invalid control.', ref: msg.id })
      return
    }
    const lead = this.currentLead()
    const effectiveAt = Date.now() + lead
    const next =
      msg.a === 'load'
        ? applyControl(
            this.playback,
            {
              a: 'load',
              mediaId: msg.m!.mediaId,
              title: msg.m!.title ?? null,
              source: msg.m!.source,
              ...(msg.p !== undefined ? { p: msg.p } : {}),
            },
            effectiveAt,
          )
        : msg.a === 'seek'
          ? applyControl(this.playback, { a: 'seek', p: msg.p ?? 0 }, effectiveAt)
          : msg.a === 'rate'
            ? applyControl(this.playback, { a: 'rate', r: msg.r! }, effectiveAt)
            : applyControl(
                this.playback,
                { a: msg.a, ...(msg.p !== undefined ? { p: msg.p } : {}) },
                effectiveAt,
              )
    if (!next) {
      // Idempotent no op: acknowledge with the current state to the sender only.
      this.send(ws, {
        t: 'state',
        state: this.publicState(),
        by: a.memberId,
        cause: 'user',
        ack: msg.id,
      })
      return
    }
    // Someone chose to play: stop waiting for whoever is stuck right now. A new title starts fresh.
    const excused =
      msg.a === 'load' ? [] : msg.a === 'play' ? this.stalledPlayerIds() : this.playback.excused
    // A control from a member ends an automatic wait by hand. A new speed does not: nobody asked
    // to stop waiting, and the room must still resume by itself.
    const keepWait = msg.a === 'rate' && this.playback.autoPaused
    if (this.playback.autoPaused && !keepWait) this.emitWaitEnd('user')
    const waitSince = keepWait ? this.playback.waitSince : null
    this.playback = { ...next, autoPaused: keepWait, waitSince, excused }
    meta.lastActivityAt = Date.now()
    await this.ctx.storage.put('playback', this.playback)
    this.broadcast({
      t: 'state',
      state: this.publicState(),
      by: a.memberId,
      cause: msg.a === 'load' ? 'load' : 'user',
      ack: msg.id,
    })
    this.log.info('control.applied', { action: msg.a, lead, revision: next.revision })
    this.metrics.emit({
      event: 'control',
      blob2: msg.a,
      double1: lead,
      double2: this.onlineMemberIds().size,
    })
  }

  private onStatus(ws: WebSocket, a: Attachment, msg: Extract<ClientMessage, { t: 'status' }>) {
    if (a.role !== 'player') return
    const now = Date.now()
    if (msg.s !== a.status) a.statusSince = now
    if (a.syncSince === undefined) {
      a.syncSince = now
    } else {
      const t = syncTransition({ sync: a.sync, since: a.syncSince }, msg.sync, now)
      if (t.finished) {
        this.metrics.emit({
          event: 'sync_interval',
          blob2: t.finished.sync,
          blob3: a.kind ?? 'none',
          double1: t.finished.ms,
          // Drift at the end of the finished interval, the last one reported in that class.
          double2: driftValue(a.drift),
        })
      }
      a.syncSince = t.clock.since
    }
    if (!a.joinedInSync && a.helloAt && msg.s === 'ready' && msg.sync === 'in_sync') {
      a.joinedInSync = true
      this.metrics.emit({
        event: 'join_to_in_sync',
        blob2: a.kind ?? 'none',
        double1: now - a.helloAt,
      })
    }
    a.status = msg.s
    if (!isStalled(msg.s) && this.playback.excused.includes(a.memberId!)) {
      this.playback = {
        ...this.playback,
        excused: this.playback.excused.filter((x) => x !== a.memberId),
      }
      runDetached(this.ctx.storage.put('playback', this.playback), this.log, 'do.detached')
    }
    a.sync = msg.sync
    a.drift = msg.d ?? null
    if (msg.rtt !== undefined) {
      a.rtt = msg.rtt
      const w = this.rtts.get(a.memberId!) ?? []
      w.push(msg.rtt)
      if (w.length > 30) w.shift()
      this.rtts.set(a.memberId!, w)
    }
    ws.serializeAttachment(a)
    this.broadcastMember(a.memberId!, 'update')
    this.evaluateWait()
  }

  private async onChat(a: Attachment, text: string) {
    const member = this.members.get(a.memberId!)
    if (!member) return
    const msg: ChatMessage = {
      seq: (this.chat.at(-1)?.seq ?? 0) + 1,
      from: member.id,
      name: member.name,
      text,
      at: Date.now(),
    }
    this.chat.push(msg)
    if (this.chat.length > LIMITS.chatHistory) this.chat.shift()
    await this.ctx.storage.put('chat', this.chat)
    this.broadcast({ t: 'chat', msg })
  }

  private async onSettings(ws: WebSocket, a: Attachment, patch: Partial<Settings>) {
    if (!this.isHost(a)) return this.forbidden(ws)
    const meta = this.meta!
    meta.settings = { ...meta.settings, ...patch }
    await this.ctx.storage.put('meta', meta)
    this.broadcast({ t: 'settings', settings: meta.settings, by: a.memberId! })
    if (patch.waitForBuffering === false) this.evaluateWait()
    this.log.info('settings.changed', { keys: Object.keys(patch) })
  }

  private async onKick(ws: WebSocket, a: Attachment, target: string) {
    if (!this.isHost(a) || target === a.memberId) return this.forbidden(ws)
    const m = this.members.get(target)
    // Already removed: moving the call again would only interrupt everyone else.
    if (!m || m.banned) return
    m.banned = true
    await this.persistMember(m)
    for (const s of this.socketsOf(target)) this.closeWs(s, CLOSE.kicked, 'removed')
    this.log.info('kick')
    if (liveKitConfigured(this.env)) await this.moveCall(target)
  }

  /**
   * Removing someone from a LiveKit room does not revoke their token: they could reconnect and
   * LiveKit would even refresh it. So everyone else moves to a new call room with fresh tokens,
   * and the old room is closed. The removed member's token only names the old room.
   */
  private async moveCall(removed: string): Promise<void> {
    const old = await this.lkRoomName()
    this.meta!.callEpoch = (this.meta!.callEpoch ?? 0) + 1
    await this.ctx.storage.put('meta', this.meta)
    // Failures are logged inside; the ban and the new room already hold.
    await removeFromCall(this.env, old, removed).catch(() => undefined)
    for (const ws of this.liveSockets()) {
      const a = this.att(ws)
      if (a?.inCall && a.memberId && a.memberId !== removed) await this.sendCallToken(ws, a)
    }
    await this.closeOldCall(old)
    this.log.info('call.moved')
  }

  private async onHostTransfer(ws: WebSocket, a: Attachment, to: string) {
    if (!this.isHost(a)) return this.forbidden(ws)
    if (!this.members.has(to) || !this.onlineMemberIds().has(to)) return
    await this.setHost(to, 'transfer')
  }

  private async onLiveKit(ws: WebSocket, a: Attachment) {
    if (!liveKitConfigured(this.env)) {
      this.send(ws, { t: 'error', code: 'unavailable', msg: 'Voice and video are unavailable.' })
      return
    }
    const member = this.members.get(a.memberId!)
    if (!member) return this.closeWs(ws, CLOSE.invalidToken, 'membership expired')
    a.inCall = true
    ws.serializeAttachment(a)
    await this.sendCallToken(ws, a)
  }

  private async sendCallToken(ws: WebSocket, a: Attachment): Promise<void> {
    const member = this.members.get(a.memberId!)
    if (!member || member.banned) return
    const epoch = this.meta?.callEpoch ?? 0
    const room = await this.lkRoomName()
    const token = await mintLiveKitToken(this.env, room, member.id, member.name, this.isHost(a))
    // The call moved while signing: this token names the old room, and the move sends a new one.
    if ((this.meta?.callEpoch ?? 0) !== epoch) return
    this.send(ws, { t: 'lk', url: this.env.LIVEKIT_URL!, token, room })
    this.log.info('lk.token')
  }

  // ------------------------------------------------------------------ buffering policy

  private evaluateWait(): void {
    const meta = this.meta
    if (!meta || this.playback.mediaId === null) return
    const now = Date.now()
    const players = this.liveSockets()
      .map((s) => this.att(s))
      .filter((x): x is Attachment => !!x && x.role === 'player' && x.memberId !== null)
    const d = waitDecision({
      playing: this.playback.playing,
      autoPaused: this.playback.autoPaused,
      waitForBuffering: meta.settings.waitForBuffering,
      now,
      waitSince: this.playback.waitSince,
      excused: this.playback.excused,
      waitTimeoutMs: testOverride(this.env, 'WAIT_TIMEOUT_MS', WAIT_TIMEOUT_MS),
      members: players.map((p) => ({ id: p.memberId!, status: p.status, since: p.statusSince })),
    })
    if (d.kind === 'pause') runDetached(this.autoPause(d.waitingFor), this.log, 'do.detached')
    else if (d.kind === 'resume')
      runDetached(this.resumeFromWait('auto', d.excuse), this.log, 'do.detached')
    else if (d.kind === 'update' && d.waitingFor.join() !== this.playback.waitingFor.join()) {
      this.playback.waitingFor = d.waitingFor
      this.broadcast({ t: 'state', state: this.publicState(), by: null, cause: 'auto_wait' })
    }
    // Re evaluate soon while someone is buffering so the grace period elapses.
    const buffering = players.some((p) => p.status === 'buffering' || p.status === 'ad')
    if (this.waitTimer) clearTimeout(this.waitTimer)
    this.waitTimer =
      buffering || this.playback.autoPaused ? setTimeout(() => this.evaluateWait(), 1000) : null
  }

  private async autoPause(waitingFor: string[]) {
    const next = applyControl(this.playback, { a: 'pause' }, Date.now() + this.currentLead())
    if (!next) return
    this.playback = {
      ...next,
      waitingFor,
      autoPaused: true,
      waitSince: Date.now(),
      excused: this.playback.excused,
    }
    await this.ctx.storage.put('playback', this.playback)
    this.broadcast({ t: 'state', state: this.publicState(), by: null, cause: 'auto_wait' })
    this.log.info('wait.start', { count: waitingFor.length })
    await this.armAlarm()
  }

  /** Records how an automatic wait ended; call before the playback state is replaced. */
  private emitWaitEnd(how: 'auto' | 'user' | 'timeout') {
    this.metrics.emit({
      event: 'wait',
      blob2: how,
      double1: this.playback.waitSince ? Date.now() - this.playback.waitSince : 0,
      double2: this.playback.waitingFor.length,
    })
  }

  private async resumeFromWait(by: 'auto' | 'user', excuse: string[]) {
    if (!this.playback.autoPaused) return
    // An automatic resume that excuses stalled players is the wait timing out.
    this.emitWaitEnd(by === 'auto' && excuse.length > 0 ? 'timeout' : by)
    const next = applyControl(this.playback, { a: 'play' }, Date.now() + this.currentLead() + 300)
    const excused = [...new Set([...this.playback.excused, ...excuse])]
    this.playback = next
      ? { ...next, autoPaused: false, waitSince: null, waitingFor: [], excused }
      : { ...this.playback, autoPaused: false, waitSince: null, waitingFor: [], excused }
    await this.ctx.storage.put('playback', this.playback)
    this.broadcast({ t: 'state', state: this.publicState(), by: null, cause: 'auto_resume' })
    this.log.info('wait.end', { reason: by })
  }

  // ------------------------------------------------------------------ alarms and lifecycle

  private async closeOldCall(room: string): Promise<void> {
    try {
      await closeCall(this.env, room)
    } catch {
      // Logged inside. Keep it and retry from the alarm.
      const stale = this.meta!.staleCallRooms ?? []
      if (!stale.includes(room)) this.meta!.staleCallRooms = [...stale, room].slice(-16)
      await this.ctx.storage.put('meta', this.meta)
      await this.armAlarm()
    }
  }

  private async retryStaleCalls(): Promise<void> {
    const stale = this.meta?.staleCallRooms ?? []
    if (stale.length === 0) return
    const left: string[] = []
    for (const room of stale) await closeCall(this.env, room).catch(() => left.push(room))
    this.meta!.staleCallRooms = left
    await this.ctx.storage.put('meta', this.meta)
  }

  /** Arm the single alarm for the earliest deadline. `closing` is a socket being closed. */
  private async armAlarm(closing?: WebSocket): Promise<void> {
    const now = Date.now()
    const due: number[] = []
    if (this.meta?.staleCallRooms?.length) due.push(now + STALE_CALL_RETRY_MS)
    const sockets = this.liveSockets().filter((s) => s !== closing)
    if (this.meta?.claimDeadline) due.push(this.meta.claimDeadline)
    const host = this.meta?.hostMemberId
    const othersOnline = sockets.some((s) => {
      const id = this.att(s)?.memberId
      return id !== null && id !== undefined && id !== host
    })
    if (host && othersOnline && !sockets.some((s) => this.att(s)?.memberId === host)) {
      // Measured from when the host left, not from now: reconnects by others must not reset it.
      due.push((this.meta?.hostAwaySince ?? now) + this.hostGraceMs())
    }
    for (const s of sockets) {
      const a = this.att(s)
      if (a && a.memberId === null) due.push(a.openedAt + HELLO_TIMEOUT_MS)
    }
    // The buffering wait timer lives in memory; the alarm backs up its deadline across evictions.
    if (this.playback.autoPaused && this.playback.waitSince !== null) {
      due.push(this.playback.waitSince + testOverride(this.env, 'WAIT_TIMEOUT_MS', WAIT_TIMEOUT_MS))
    }
    // While members are connected, sweep for silent sockets at a steady cadence.
    if (sockets.some((s) => this.att(s)?.memberId))
      due.push(this.lastSweepAt + this.sweepIntervalMs())
    if (sockets.length === 0) due.push(now + testOverride(this.env, 'IDLE_EXPIRY_MS', 86_400_000))
    if (due.length) await this.ctx.storage.setAlarm(Math.max(now + 10, Math.min(...due)))
  }

  override async alarm(): Promise<void> {
    try {
      await this.runAlarm()
    } catch (err) {
      this.log.error('do.alarm', err)
      throw err
    }
  }

  private async runAlarm(): Promise<void> {
    const meta = this.meta
    if (!meta) return
    await this.retryStaleCalls()
    const now = Date.now()
    // count: live sockets; total: also closed ones the runtime still lists (ghosts).
    this.log.info('alarm.run', {
      count: this.liveSockets().length,
      total: this.ctx.getWebSockets().length,
    })
    if (sweepDue(this.lastSweepAt, now, this.sweepIntervalMs(), false)) await this.sweep(now)
    const sockets = this.liveSockets()
    for (const s of sockets) {
      const a = this.att(s)
      if (a && a.memberId === null && now - a.openedAt >= HELLO_TIMEOUT_MS) {
        this.send(s, { t: 'error', code: 'hello_timeout', msg: 'Hello timeout.', ref: 'hello' })
        this.helloFail(s, a, CLOSE.helloTimeout, 'hello timeout', 'hello_timeout')
      }
    }
    if (meta.claimDeadline && now >= meta.claimDeadline && meta.hostMemberId === null) {
      this.log.info('room.unclaimed')
      this.metrics.emit({ event: 'room', blob2: 'unclaimed', double1: now - meta.createdAt })
      return this.destroy()
    }
    const idleMs = testOverride(this.env, 'IDLE_EXPIRY_MS', 86_400_000)
    if (sockets.length === 0 && now - meta.lastActivityAt >= idleMs) {
      this.log.info('room.expired')
      this.metrics.emit({ event: 'room', blob2: 'expired', double1: now - meta.createdAt })
      return this.destroy()
    }
    if (this.playback.autoPaused) this.evaluateWait()
    if (meta.hostMemberId && this.socketsOf(meta.hostMemberId).length === 0) {
      // Other deadlines (such as a hello timeout) also fire this alarm: only pass the host on
      // once the host has really been away for the whole grace period.
      if (meta.hostAwaySince == null) {
        meta.hostAwaySince = now
        await this.ctx.storage.put('meta', meta)
      } else if (now >= meta.hostAwaySince + this.hostGraceMs()) {
        const next = [...this.onlineMemberIds()][0]
        if (next) {
          meta.hostAwaySince = null
          await this.setHost(next, 'left')
        }
      }
    }
    await this.armAlarm()
  }

  private async destroy(): Promise<void> {
    for (const s of this.ctx.getWebSockets()) this.closeWs(s, CLOSE.notFound, 'room ended')
    await this.ctx.storage.deleteAlarm()
    await this.ctx.storage.deleteAll()
    this.meta = null
    this.members.clear()
    this.chat = []
  }

  private async setHost(memberId: string, reason: 'transfer' | 'left') {
    const previous = this.meta!.hostMemberId
    this.meta!.hostMemberId = memberId
    await this.ctx.storage.put('meta', this.meta)
    this.broadcast({ t: 'host', member: memberId, reason })
    this.log.info('host.changed', { reason })
    // Screen share permission follows the host role in the call. Failures are logged inside.
    if (liveKitConfigured(this.env)) {
      const room = await this.lkRoomName()
      if (previous && previous !== memberId)
        await setCallRole(this.env, room, previous, false).catch(() => undefined)
      await setCallRole(this.env, room, memberId, true).catch(() => undefined)
    }
  }

  private hostGraceMs(): number {
    return testOverride(this.env, 'HOST_GRACE_MS', 30_000)
  }

  /** LiveKit room name, from the Durable Object id and call epoch; it never reveals the room id. */
  private async lkRoomName(): Promise<string> {
    const epoch = this.meta?.callEpoch ?? 0
    return `wr-${(await sha256(`${this.ctx.id.toString()}:${epoch}`)).slice(0, 16)}`
  }

  // ------------------------------------------------------------------ helpers

  /**
   * Closes member sockets that have been silent past the deadline (F1). The close handshake never
   * completes with a vanished peer, so the disconnect is handled here rather than awaited.
   */
  private async sweep(now: number): Promise<void> {
    this.lastSweepAt = now
    const deadline = this.deadPeerMs()
    for (const ws of this.liveSockets()) {
      const a = this.att(ws)
      if (!a?.memberId) continue
      if (a.lastSeenAt === undefined) {
        // Stored before this rule existed: start its clock now, so it converges across wakes.
        a.lastSeenAt = this.wokeAt
        try {
          ws.serializeAttachment(a)
        } catch {
          // Closed by the runtime meanwhile: its close event handles it.
        }
      }
      if (!isSilent(a.lastSeenAt, this.wokeAt, now, deadline)) continue
      const claimed = this.markGone(ws)
      if (!claimed) continue
      const silentMs = now - (a.lastSeenAt ?? this.wokeAt)
      this.log.info('peer.silent_close', { connId: a.connId, durationMs: silentMs })
      this.metrics.emit({ event: 'peer_silent_close', double1: silentMs })
      this.closeWs(ws, 1001, 'silent')
      await this.onDisconnect(ws, 1001, claimed)
    }
  }

  private deadPeerMs(): number {
    return testOverride(this.env, 'DEAD_PEER_MS', DEAD_PEER_MS)
  }

  private sweepIntervalMs(): number {
    return testOverride(this.env, 'SWEEP_INTERVAL_MS', SWEEP_INTERVAL_MS)
  }

  /** Sockets that still count: closed ones the runtime has not dropped yet are left out. */
  private liveSockets(): WebSocket[] {
    return this.ctx.getWebSockets().filter((s) => !this.att(s)?.gone)
  }

  private att(ws: WebSocket): Attachment | null {
    return (ws.deserializeAttachment() as Attachment | null) ?? null
  }

  private isHost(a: Attachment): boolean {
    return a.memberId !== null && this.meta?.hostMemberId === a.memberId
  }

  private socketsOf(memberId: string): WebSocket[] {
    return this.liveSockets().filter((s) => this.att(s)?.memberId === memberId)
  }

  private onlineMemberIds(): Set<string> {
    const ids = new Set<string>()
    for (const s of this.liveSockets()) {
      const id = this.att(s)?.memberId
      if (id) ids.add(id)
    }
    return ids
  }

  private currentLead(): number {
    const oneWay = [...this.onlineMemberIds()].map((id) => p95(this.rtts.get(id) ?? []) / 2)
    return computeLead(oneWay)
  }

  private stalledPlayerIds(): string[] {
    const ids = this.liveSockets()
      .map((s) => this.att(s))
      .filter(
        (x): x is Attachment =>
          !!x && x.role === 'player' && x.memberId !== null && isStalled(x.status),
      )
      .map((x) => x.memberId!)
    return [...new Set(ids)]
  }

  private publicState(): PlaybackState {
    const { autoPaused: _a, waitSince: _w, excused: _e, ...state } = this.playback
    return state
  }

  private memberView(id: string, exclude?: WebSocket): Member | null {
    const m = this.members.get(id)
    if (!m) return null
    const sockets = this.socketsOf(id).filter((s) => s !== exclude)
    const atts = sockets.map((s) => this.att(s)).filter((x): x is Attachment => x !== null)
    // A member may have a web player idle (no_player) and an extension player active.
    const player =
      atts.find((x) => x.role === 'player' && x.status !== 'no_player') ??
      atts.find((x) => x.role === 'player')
    return {
      id: m.id,
      name: m.name,
      online: atts.length > 0,
      away: atts.length > 0 && atts.every((x) => x.away),
      status: player?.status ?? 'no_player',
      sync: player?.sync ?? 'in_sync',
      drift: player?.drift ?? null,
      voice: {
        mic: atts.some((x) => x.voice?.mic === true),
        cam: atts.some((x) => x.voice?.cam === true),
      },
    }
  }

  private memberViews(): Member[] {
    return [...this.onlineMemberIds()]
      .map((id) => this.memberView(id))
      .filter((m): m is Member => m !== null)
  }

  private broadcastMember(id: string, op: 'join' | 'leave' | 'update', exclude?: WebSocket) {
    const member = this.memberView(id, exclude)
    if (member) this.broadcast({ t: 'member', op, member }, exclude)
  }

  /**
   * One key per member, so a join is one small write. Records are never pruned: dropping one
   * would lock that person (possibly the host) out. A room creates at most maxMembersEver().
   */
  private async persistMember(member: StoredMember): Promise<void> {
    await this.ctx.storage.put(MEMBER_KEY + member.id, member)
  }

  private maxMembersEver(): number {
    return testOverride(this.env, 'MAX_MEMBERS_EVER', MAX_MEMBERS_EVER)
  }

  private allow(connId: string, kind: keyof typeof RATES): boolean {
    let per = this.buckets.get(connId)
    if (!per) {
      per = new Map()
      this.buckets.set(connId, per)
    }
    let b = per.get(kind)
    if (!b) {
      const [rate, burst] = RATES[kind]
      b = new Bucket(rate, burst)
      per.set(kind, b)
    }
    return b.take()
  }

  private violation(ws: WebSocket, a: Attachment) {
    const now = Date.now()
    const list = (this.violations.get(a.connId) ?? []).filter((t) => now - t < 30_000)
    list.push(now)
    this.violations.set(a.connId, list)
    if (list.length >= 10) {
      this.log.warn('rate_limited', { connId: a.connId })
      this.closeWs(ws, CLOSE.abuse, 'too many messages')
    }
  }

  private forbidden(ws: WebSocket, ref?: string) {
    this.send(ws, {
      t: 'error',
      code: 'forbidden',
      msg: 'Only the host can do that.',
      ...(ref ? { ref } : {}),
    })
  }

  private send(ws: WebSocket, msg: ServerMessage) {
    try {
      ws.send(JSON.stringify(msg))
    } catch {
      // Socket already closing; the close handler cleans up.
    }
  }

  private broadcast(msg: ServerMessage, exclude?: WebSocket) {
    const frame = JSON.stringify(msg)
    for (const s of this.liveSockets()) {
      if (s === exclude) continue
      if (this.att(s)?.memberId === null) continue
      try {
        s.send(frame)
      } catch {
        // Ignore sockets that are closing.
      }
    }
  }

  private helloFail(ws: WebSocket, a: Attachment, code: number, text: string, reason: Reason) {
    this.log.info('hello.fail', { connId: a.connId, code, reason })
    this.metrics.emit({ event: 'hello', blob2: `fail:${reason}`, blob3: 'none' })
    this.closeWs(ws, code, text)
  }

  private closeWs(ws: WebSocket, code: number, reason: string) {
    try {
      ws.close(code, reason)
    } catch {
      // Already closed.
    }
  }
}
