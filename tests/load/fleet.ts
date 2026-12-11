import type { ServerMessage } from '@watchroom/protocol'
import { ORIGIN, TestClient } from '../fixtures/wsclient'

// Virtual members for the load project (hardening 17i), built on TestClient. Every receiver checks
// what it is sent as it arrives; nothing is kept per message beyond the revision arrival times.

/** Connection attempts per join before a member counts as failed to connect. */
const MAX_CONNECT_ATTEMPTS = 8

const MEDIA = {
  mediaId: 'url:10ad10ad10ad10ad',
  title: 'Load clip',
  source: { kind: 'url', url: 'https://media.example.test/load.mp4' },
}

export interface FleetOptions {
  base: string
  rooms: number
  /** Members per room, host included. */
  members: number
  /** How often each host sends a control (play and pause alternate). */
  ctlEveryMs?: number
  /** How often each guest reports its player status, as the real client does. */
  statusEveryMs?: number
}

class VirtualMember {
  memberId = ''
  token = ''
  /** Highest revision seen; every state must be above it. */
  lastRevision = -1
  /** Revisions this member must receive: acked while it was connected. */
  spans: Array<{ from: number; until: number }> = []
  arrivals = new Map<number, number>()
  regressions = 0
  errors = new Map<string, number>()
  closeCodes = new Map<number, number>()
  client: TestClient
  readonly room: FleetRoom
  readonly name: string

  constructor(room: FleetRoom, name: string) {
    this.room = room
    this.name = name
    this.client = this.connect()
  }

  connect(): TestClient {
    // Each member is its own source network, as real guests are, so the pending socket limits
    // per source (hardening F2) do not treat a whole fleet as one address.
    const source = { 'x-test-source': `${this.room.roomId}:${this.name}` }
    const c = new TestClient(this.room.roomId, ORIGIN, source, this.room.base)
    let opened = false
    c.ws.addEventListener('open', () => (opened = true))
    c.onMessage = (m, at) => this.receive(m, at)
    c.ws.addEventListener('close', (e) => {
      // A connection refused before it opened is retried by `connectAndJoin`, not a close.
      if (!this.leaving && opened) bump(this.closeCodes, e.code)
    })
    this.client = c
    return c
  }

  /** Connection attempts that were refused before opening and then retried. */
  refusals = 0

  /**
   * Connects and says hello. A connection refused before it opens is retried after the same
   * jittered backoff as the real client (RoomClient): random up to 250 ms doubling, at most 10 s.
   */
  async connectAndJoin(extra: Record<string, unknown>): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      if (attempt > 0) this.connect()
      try {
        await this.client.open()
      } catch (err) {
        if (attempt >= MAX_CONNECT_ATTEMPTS - 1) throw err
        this.refusals++
        await sleep(Math.random() * Math.min(10_000, 250 * 2 ** attempt))
        continue
      }
      await this.join(extra)
      return
    }
  }

  leaving = false
  /** Welcomed on the current connection; traffic is only sent then, as the real client does. */
  joined = false

  get active(): boolean {
    return this.joined && !this.leaving && this.client.ws.readyState === WebSocket.OPEN
  }

  async join(extra: Record<string, unknown>): Promise<void> {
    const welcome = await this.client.hello(this.name, extra)
    this.client.record = false
    this.client.inbox.length = 0
    this.joined = true
    this.memberId = welcome.memberId
    if (welcome.token) this.token = welcome.token
    this.lastRevision = Math.max(this.lastRevision, welcome.state.revision)
    this.spans.push({ from: welcome.state.revision, until: Infinity })
  }

  private receive(m: ServerMessage, at: number): void {
    if (m.t === 'state') {
      const r = m.state.revision
      if (r <= this.lastRevision) this.regressions++
      this.lastRevision = Math.max(this.lastRevision, r)
      this.arrivals.set(r, at)
      if (m.ack && this === this.room.host) this.room.acked(m.ack, r)
    } else if (m.t === 'error') {
      bump(this.errors, m.code)
    }
  }

  /** Closes the connection; the member stays in the room and can resume with its token. */
  drop(): void {
    const span = this.spans.at(-1)
    // States already acknowledged to the host but still in flight to this member are not
    // counted as lost; any earlier missing revision is below this bound and still is.
    if (span) span.until = this.lastRevision
    this.leaving = true
    this.joined = false
    this.client.close()
  }

  async rejoin(): Promise<string> {
    await this.client.waitClose(10_000)
    this.leaving = false
    this.connect()
    await this.connectAndJoin({ token: this.token })
    return this.memberId
  }
}

class FleetRoom {
  roomId = ''
  host!: VirtualMember
  guests: VirtualMember[] = []
  /** Send time of each control, by its id, then by the revision its state carried. */
  sentAt = new Map<string, number>()
  revisionSentAt = new Map<number, number>()
  lastAcked = -1
  private seq = 0

  readonly base: string

  constructor(base: string) {
    this.base = base
  }

  acked(id: string, revision: number): void {
    const at = this.sentAt.get(id)
    if (at === undefined) return
    this.sentAt.delete(id)
    // A no op control is acknowledged at the current revision: keep the first send time.
    if (!this.revisionSentAt.has(revision)) this.revisionSentAt.set(revision, at)
    this.lastAcked = Math.max(this.lastAcked, revision)
  }

  sendControl(): void {
    const id = `c${++this.seq}`
    const a = this.seq % 2 ? 'play' : 'pause'
    this.sentAt.set(id, performance.now())
    this.host.client.send({ t: 'ctl', id, a, br: this.host.lastRevision })
  }

  async load(): Promise<void> {
    this.sentAt.set('load', performance.now())
    this.host.client.send({ t: 'ctl', id: 'load', a: 'load', m: MEDIA, br: this.host.lastRevision })
    const deadline = Date.now() + 10_000
    while (!this.revisionSentAt.size) {
      if (Date.now() > deadline) throw new Error(`room ${this.roomId}: load was never acknowledged`)
      await sleep(20)
    }
  }
}

export interface FleetStats {
  rooms: number
  members: number
  /** Fan out latency of acknowledged controls, sender to each other member, in ms. */
  latency: { samples: number; p50: number; p95: number; p99: number; max: number }
  /** States a connected member should have received and did not. */
  lost: number
  /** States that did not raise a member's revision. */
  regressions: number
  closeCodes: Record<string, number>
  errors: Record<string, number>
  rateLimitHits: number
  connectFailures: number
  /** Controls the host never saw acknowledged: lost before any fan out could be checked. */
  unacked: number
  /** Connections refused before opening and retried with backoff (an overloaded listener). */
  connectRetries: number
}

export class Fleet {
  readonly rooms: FleetRoom[] = []
  connectFailures = 0
  private timers: Array<ReturnType<typeof setInterval>> = []

  readonly opts: FleetOptions

  private constructor(opts: FleetOptions) {
    this.opts = opts
  }

  /** Creates the rooms with their hosts and media, then connects every guest room by room. */
  static async start(opts: FleetOptions): Promise<Fleet> {
    const fleet = await Fleet.rooms(opts)
    await fleet.joinGuests(false)
    return fleet
  }

  /** Creates the rooms with their hosts and media, without guests. */
  static async rooms(opts: FleetOptions): Promise<Fleet> {
    const fleet = new Fleet(opts)
    for (let i = 0; i < opts.rooms; i++) {
      const room = new FleetRoom(opts.base)
      const res = await fetch(`${opts.base}/v1/rooms`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
      if (res.status !== 201) throw new Error(`room creation answered ${res.status}`)
      const { roomId, claimToken } = (await res.json()) as { roomId: string; claimToken: string }
      room.roomId = roomId
      room.host = new VirtualMember(room, 'Host')
      await room.host.join({ claim: claimToken })
      await room.load()
      fleet.rooms.push(room)
    }
    return fleet
  }

  /** Connects every guest: all of every room at once in a storm, otherwise one by one. */
  async joinGuests(storm: boolean): Promise<void> {
    const joins = this.rooms.flatMap((room) =>
      Array.from({ length: this.opts.members - 1 }, (_, g) => () => this.addGuest(room, g)),
    )
    if (storm) await Promise.all(joins.map((join) => join()))
    else for (const join of joins) await join()
  }

  private async addGuest(room: FleetRoom, g: number): Promise<void> {
    const guest = new VirtualMember(room, `Guest ${g + 1}`)
    try {
      await guest.connectAndJoin({})
      room.guests.push(guest)
    } catch {
      this.connectFailures++
    }
  }

  /** Runs traffic for a while, then waits for every control to be delivered. */
  async drive(ms: number): Promise<void> {
    this.startTraffic()
    await sleep(ms)
    await this.finish()
  }

  /** Starts controls from each host, status and pings from each guest, until `finish()`. */
  startTraffic(): void {
    const { ctlEveryMs = 1000, statusEveryMs = 2000 } = this.opts
    this.timers.push(setInterval(() => this.rooms.forEach((r) => r.sendControl()), ctlEveryMs))
    this.timers.push(
      setInterval(() => {
        for (const g of this.guests()) {
          if (!g.active) continue
          g.client.send({ t: 'status', s: 'ready', sync: 'in_sync', d: 0, rtt: 5 })
        }
      }, statusEveryMs),
    )
    this.timers.push(
      setInterval(() => {
        for (const m of this.all()) {
          if (m.active) m.client.send({ t: 'ping', i: 1, c: Date.now() })
        }
      }, 10_000),
    )
  }

  /** Stops the traffic and waits until what was sent has arrived. */
  async finish(): Promise<void> {
    this.stopTraffic()
    await this.drain()
  }

  /** Every guest drops at once, then all reconnect at once with their tokens. */
  async reconnectStorm(): Promise<{ resumed: number; changed: number; failed: number }> {
    const guests = this.guests()
    const before = new Map(guests.map((g) => [g, g.memberId]))
    for (const g of guests) g.drop()
    const results = await Promise.allSettled(guests.map((g) => g.rejoin()))
    let resumed = 0
    let changed = 0
    let failed = 0
    results.forEach((r, i) => {
      if (r.status === 'rejected') failed++
      else if (r.value === before.get(guests[i]!)) resumed++
      else changed++
    })
    return { resumed, changed, failed }
  }

  stats(): FleetStats {
    const latencies: number[] = []
    let lost = 0
    let regressions = 0
    const closeCodes = new Map<number, number>()
    const errors = new Map<string, number>()
    for (const room of this.rooms) {
      for (const m of [room.host, ...room.guests]) {
        regressions += m.regressions
        m.closeCodes.forEach((n, code) => bump(closeCodes, code, n))
        m.errors.forEach((n, code) => bump(errors, code, n))
        if (m === room.host) continue
        for (const [revision, sentAt] of room.revisionSentAt) {
          if (!m.spans.some((s) => revision > s.from && revision <= s.until)) continue
          const at = m.arrivals.get(revision)
          if (at === undefined) lost++
          else latencies.push(at - sentAt)
        }
      }
    }
    latencies.sort((a, b) => a - b)
    const pct = (p: number) =>
      latencies.length
        ? round(latencies[Math.min(latencies.length - 1, Math.floor(p * latencies.length))]!)
        : 0
    return {
      rooms: this.rooms.length,
      members: this.all().length,
      latency: {
        samples: latencies.length,
        p50: pct(0.5),
        p95: pct(0.95),
        p99: pct(0.99),
        max: round(latencies.at(-1) ?? 0),
      },
      lost,
      regressions,
      closeCodes: Object.fromEntries(closeCodes),
      errors: Object.fromEntries(errors),
      rateLimitHits: errors.get('rate_limited') ?? 0,
      connectFailures: this.connectFailures,
      unacked: this.rooms.reduce((n, r) => n + r.sentAt.size, 0),
      connectRetries: this.all().reduce((n, m) => n + m.refusals, 0),
    }
  }

  close(): void {
    this.stopTraffic()
    for (const m of this.all()) {
      m.leaving = true
      m.client.close()
    }
  }

  private all(): VirtualMember[] {
    return this.rooms.flatMap((r) => [r.host, ...r.guests])
  }

  private guests(): VirtualMember[] {
    return this.rooms.flatMap((r) => r.guests)
  }

  private stopTraffic(): void {
    this.timers.splice(0).forEach(clearInterval)
  }

  /**
   * Waits (at most 5 s) until every control is acknowledged and every connected guest has its
   * room's last acknowledged state. What is still missing then is reported as unacked or lost.
   */
  private async drain(): Promise<void> {
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      const pending = this.rooms.some(
        (r) =>
          r.sentAt.size > 0 || r.guests.some((g) => !g.leaving && g.lastRevision < r.lastAcked),
      )
      if (!pending) return
      await sleep(50)
    }
  }
}

function bump<K>(map: Map<K, number>, key: K, n = 1): void {
  map.set(key, (map.get(key) ?? 0) + n)
}

const round = (n: number) => Math.round(n * 10) / 10
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
