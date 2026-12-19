import { z } from 'zod'

/** Wire protocol version range spoken by this build. */
export const PROTOCOL_VERSION = 1

export const LIMITS = {
  frameBytes: 4096,
  chatText: 500,
  displayName: 32,
  mediaTitle: 120,
  url: 2048,
  maxMembers: 8,
  chatHistory: 50,
} as const

export const REACTIONS = ['heart', 'laugh', 'wow', 'clap', 'fire', 'sad', 'up', 'eyes'] as const
export type Reaction = (typeof REACTIONS)[number]

/** Strip control and bidirectional override characters, normalize, trim. */
export function cleanText(input: string): string {
  return (
    input
      .normalize('NFC')
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000B-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g, '')
      .trim()
  )
}

const text = (max: number, min = 1) =>
  z
    .string()
    .max(max * 4)
    .transform(cleanText)
    .pipe(z.string().min(min).max(max))

export const DisplayName = text(LIMITS.displayName)
export const RoomId = z.string().regex(/^[A-Za-z0-9_-]{22}$/)
export const MemberId = z.string().regex(/^[A-Za-z0-9_-]{11}$/)
export const Token = z.string().regex(/^[A-Za-z0-9_-]{22}$/)

/** Namespaced media identity, for example `youtube:dQw4w9WgXcQ` or `url:<16 hex>`. */
export const MediaId = z
  .string()
  .max(200)
  .regex(
    /^(netflix|disney|prime|hulu|max|crunchyroll|youtube|url|livekit|page):[A-Za-z0-9_.:-]{1,180}$/,
  )

/** Only https media links are ever shared: rejected on the server, not just in the app. */
const HttpsUrl = z
  .string()
  .max(LIMITS.url)
  .url()
  .refine((v) => v.startsWith('https://'), 'Only https links are allowed.')

export const MediaSource = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('url'), url: HttpsUrl }),
  z.object({ kind: z.literal('youtube'), videoId: z.string().regex(/^[A-Za-z0-9_-]{11}$/) }),
  z.object({
    kind: z.literal('site'),
    site: z.string().max(20),
    url: HttpsUrl,
  }),
  z.object({ kind: z.literal('tab') }),
])
export type MediaSource = z.infer<typeof MediaSource>

export const PlaybackState = z.object({
  mediaId: MediaId.nullable(),
  mediaTitle: z.string().max(LIMITS.mediaTitle).nullable(),
  source: MediaSource.nullable(),
  playing: z.boolean(),
  position: z.number().finite().min(0),
  rate: z.number().min(0.25).max(2),
  serverTimeAtPosition: z.number().finite(),
  revision: z.number().int().min(0),
  waitingFor: z.array(z.string()),
})
export type PlaybackState = z.infer<typeof PlaybackState>

export const ControlMode = z.enum(['everyone', 'host'])
export const RoomMode = z.enum(['broadcast', 'sync'])
export const Settings = z.object({
  controlMode: ControlMode,
  locked: z.boolean(),
  waitForBuffering: z.boolean(),
  mode: RoomMode,
})
export type Settings = z.infer<typeof Settings>

export const PlayerStatus = z.enum([
  'ready',
  'buffering',
  'seeking',
  'ad',
  'wrong_title',
  'no_player',
])
export const SyncStatus = z.enum(['in_sync', 'behind', 'ahead', 'resyncing'])
export type PlayerStatus = z.infer<typeof PlayerStatus>
export type SyncStatus = z.infer<typeof SyncStatus>

export const Member = z.object({
  id: z.string(),
  name: z.string(),
  online: z.boolean(),
  away: z.boolean(),
  status: PlayerStatus,
  sync: SyncStatus,
  drift: z.number().nullable(),
  voice: z.object({ mic: z.boolean(), cam: z.boolean() }),
})
export type Member = z.infer<typeof Member>

export const ChatMessage = z.object({
  seq: z.number().int(),
  from: z.string(),
  name: z.string(),
  text: z.string(),
  at: z.number(),
})
export type ChatMessage = z.infer<typeof ChatMessage>

/** Shared playback speeds: the steps that every embedded player offers, YouTube included. */
export const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2] as const
export type Speed = (typeof SPEEDS)[number]

const ControlAction = z.enum(['play', 'pause', 'seek', 'load', 'rate'])

// ---------------------------------------------------------------- client to server
export const ClientMessage = z.discriminatedUnion('t', [
  z.strictObject({
    t: z.literal('hello'),
    pv: z.tuple([z.number().int(), z.number().int()]),
    client: z.strictObject({
      kind: z.enum(['web', 'ext']),
      ver: z.string().max(20),
      role: z.enum(['ui', 'player']),
    }),
    name: DisplayName,
    token: Token.optional(),
    claim: Token.optional(),
  }),
  z.strictObject({ t: z.literal('ping'), i: z.number().int(), c: z.number().finite() }),
  z.strictObject({
    t: z.literal('ctl'),
    id: z.string().max(40),
    a: ControlAction,
    p: z.number().finite().min(0).optional(),
    r: z.literal(SPEEDS).optional(),
    m: z
      .strictObject({
        mediaId: MediaId,
        title: z
          .string()
          .max(LIMITS.mediaTitle * 4)
          .transform(cleanText)
          .optional(),
        source: MediaSource,
      })
      .optional(),
    br: z.number().int().min(0),
  }),
  z.strictObject({
    t: z.literal('status'),
    s: PlayerStatus,
    sync: SyncStatus,
    d: z.number().finite().optional(),
    rtt: z.number().finite().min(0).optional(),
    // No longer sent (issue #30); still accepted so older extension builds can connect.
    mid: MediaId.optional(),
  }),
  z.strictObject({ t: z.literal('voice'), mic: z.boolean(), cam: z.boolean() }),
  z.strictObject({ t: z.literal('presence'), a: z.enum(['active', 'away']) }),
  z.strictObject({ t: z.literal('chat'), cid: z.string().max(40), text: text(LIMITS.chatText) }),
  z.strictObject({ t: z.literal('react'), e: z.enum(REACTIONS) }),
  z.strictObject({ t: z.literal('settings'), patch: Settings.partial() }),
  z.strictObject({ t: z.literal('kick'), member: z.string().max(20) }),
  z.strictObject({ t: z.literal('host'), to: z.string().max(20) }),
  z.strictObject({ t: z.literal('lk') }),
  z.strictObject({ t: z.literal('skip') }),
])
export type ClientMessage = z.infer<typeof ClientMessage>
export type ClientMessageInput = z.input<typeof ClientMessage>

// ---------------------------------------------------------------- server to client
export const ErrorCode = z.enum([
  'bad_message',
  'rate_limited',
  'forbidden',
  'not_found',
  'locked',
  'full',
  'too_large',
  'unsupported_version',
  'unavailable',
  // An unexpected server failure while handling one message; the socket stays open (F4).
  'internal',
  // No hello within the timeout; the server closes with 4408 next (issue #23).
  'hello_timeout',
])

export const ServerMessage = z.discriminatedUnion('t', [
  z.object({
    t: z.literal('welcome'),
    pv: z.number(),
    memberId: z.string(),
    token: z.string().optional(),
    serverNow: z.number(),
    host: z.string().nullable(),
    settings: Settings,
    state: PlaybackState,
    members: z.array(Member),
    chat: z.array(ChatMessage),
    lkAvailable: z.boolean(),
  }),
  z.object({ t: z.literal('pong'), i: z.number(), c: z.number(), s: z.number() }),
  z.object({
    t: z.literal('state'),
    state: PlaybackState,
    by: z.string().nullable(),
    cause: z.enum(['user', 'auto_wait', 'auto_resume', 'load']),
    ack: z.string().optional(),
  }),
  z.object({ t: z.literal('member'), op: z.enum(['join', 'leave', 'update']), member: Member }),
  z.object({ t: z.literal('chat'), msg: ChatMessage }),
  z.object({ t: z.literal('react'), from: z.string(), e: z.enum(REACTIONS), at: z.number() }),
  z.object({ t: z.literal('settings'), settings: Settings, by: z.string() }),
  z.object({ t: z.literal('host'), member: z.string(), reason: z.enum(['transfer', 'left']) }),
  z.object({ t: z.literal('lk'), url: z.string(), token: z.string(), room: z.string() }),
  z.object({
    t: z.literal('error'),
    code: ErrorCode,
    msg: z.string(),
    ref: z.string().optional(),
    retryAfterMs: z.number().optional(),
  }),
])
export type ServerMessage = z.infer<typeof ServerMessage>

export const CLOSE = {
  badHello: 4400,
  invalidToken: 4401,
  kicked: 4403,
  notFound: 4404,
  helloTimeout: 4408,
  /** This member already holds the most connections allowed; terminal for this client only. */
  tooManyConnections: 4409,
  tooLarge: 4413,
  locked: 4423,
  abuse: 4429,
  full: 4503,
} as const

// ---------------------------------------------------------------- member pass (hardening F2)

/** WebSocket subprotocol a current client offers; the server echoes it. */
export const WS_SUBPROTOCOL = 'watchroom'
const PASS_PREFIX = 'wr.pass.'
const PASS_RE = /^[A-Za-z0-9_-]{43}$/

/**
 * A member's pass: the SHA 256 of its token (base64url), which is what the room stores for the
 * member. Offered as a subprotocol when the socket opens, it lets the room recognize a returning
 * member before hello, so an anonymous flood of new sockets cannot push the member out. It is not
 * a credential: joining still needs the token itself in hello.
 */
export async function memberPass(token: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))
  let bin = ''
  for (const b of new Uint8Array(d)) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/**
 * The subprotocols a client offers: the protocol name and its pass, or nothing without a pass, so
 * a new member's handshake is the same as before the pass existed and works with any server.
 */
export function wsProtocols(pass?: string): string[] {
  return pass && PASS_RE.test(pass) ? [WS_SUBPROTOCOL, PASS_PREFIX + pass] : []
}

/** Reads a `Sec-WebSocket-Protocol` request header: whether the client speaks it, and its pass. */
export function readWsProtocols(header: string | null): { offered: boolean; pass: string | null } {
  const items = (header ?? '').split(',').map((p) => p.trim())
  const raw = items.find((p) => p.startsWith(PASS_PREFIX))?.slice(PASS_PREFIX.length)
  return {
    offered: items.includes(WS_SUBPROTOCOL),
    pass: raw !== undefined && PASS_RE.test(raw) ? raw : null,
  }
}

/** Close codes after which a client must not reconnect automatically. */
export const TERMINAL_CLOSE_CODES: ReadonlySet<number> = new Set([
  CLOSE.kicked,
  CLOSE.notFound,
  CLOSE.locked,
  CLOSE.invalidToken,
  CLOSE.full,
  CLOSE.badHello,
  CLOSE.tooManyConnections,
])

// ---------------------------------------------------------------- HTTP
export const CreateRoomRequest = z.strictObject({
  mode: RoomMode.optional(),
  code: z.string().max(64).optional(),
})
export const CreateRoomResponse = z.object({
  roomId: RoomId,
  claimToken: Token,
  expiresAt: z.string(),
})
export type CreateRoomResponse = z.infer<typeof CreateRoomResponse>
export const RoomInfo = z.object({
  roomId: RoomId,
  mode: RoomMode,
  memberCount: z.number().int(),
  locked: z.boolean(),
  hostName: z.string().nullable(),
})
export type RoomInfo = z.infer<typeof RoomInfo>

// ---------------------------------------------------------------- extension bridge (web app <-> extension)
export { BRIDGE_SOURCE_APP, BRIDGE_SOURCE_EXT } from './constants.js'

const Sdp = z.string().max(65_536)

/** What the tab that plays a video sends to connect to the party tab (WebRTC, same browser). */
export const MediaSignal = z.union([
  z.strictObject({ offer: Sdp }),
  z.strictObject({
    candidate: z.strictObject({
      candidate: z.string().max(1000),
      sdpMid: z.string().max(16).nullable(),
      sdpMLineIndex: z.number().int().min(0).max(8).nullable(),
    }),
  }),
])
export type MediaSignal = z.infer<typeof MediaSignal>

const MediaSession = z.string().uuid()
/** Names one player in one document, so that nothing else can take its place. */
const FoundId = z.string().max(100)

/** A video the extension found in another tab. It never carries the page's address. */
export const FoundMedia = z.strictObject({
  id: FoundId,
  /** The tab's title, as its page chose it. */
  title: z.string().max(200),
  /** Host name of the tab, from the browser. */
  site: z.string().max(253),
  /** Host name of the embedded page the video is in, when that is another one. */
  player: z.string().max(253).nullable(),
  kind: z.enum(['video', 'audio']),
  encrypted: z.boolean(),
  /** The extension can keep everyone in step on this site, each on their own account. */
  ownAccounts: z.boolean(),
})
export type FoundMedia = z.infer<typeof FoundMedia>

/**
 * Why a video is not (or no longer) sent: its page left, the browser refuses to hand out its
 * picture, it is encrypted, or this browser cannot do it.
 */
export const MediaEnd = z.enum(['gone', 'blocked', 'encrypted', 'unsupported'])
export type MediaEnd = z.infer<typeof MediaEnd>

export const BridgeToExtension = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('ext.ping') }),
  z.strictObject({
    type: z.literal('ext.bindRoom'),
    roomId: RoomId,
    name: DisplayName,
    token: Token,
    wsUrl: z.string().url().max(300),
  }),
  z.strictObject({ type: z.literal('ext.unbind') }),
  z.strictObject({ type: z.literal('ext.media.list') }),
  z.strictObject({ type: z.literal('ext.media.open'), session: MediaSession, id: FoundId }),
  z.strictObject({ type: z.literal('ext.media.answer'), session: MediaSession, sdp: Sdp }),
  z.strictObject({ type: z.literal('ext.media.close'), session: MediaSession }),
])
export type BridgeToExtension = z.infer<typeof BridgeToExtension>
export const BridgeFromExtension = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ext.pong'), version: z.string() }),
  z.object({ type: z.literal('ext.bound'), roomId: z.string() }),
  z.object({ type: z.literal('ext.media.found'), media: z.array(FoundMedia).max(20) }),
  z.object({ type: z.literal('ext.media.signal'), session: MediaSession, signal: MediaSignal }),
  z.object({ type: z.literal('ext.media.ended'), session: MediaSession, reason: MediaEnd }),
])
export type BridgeFromExtension = z.infer<typeof BridgeFromExtension>

/** Whether `s` takes more than `max` bytes in UTF 8 (a UTF 16 unit is 1 to 3 bytes). */
export function utf8Over(s: string, max: number): boolean {
  if (s.length > max) return true
  if (s.length * 3 <= max) return false
  return new TextEncoder().encode(s).length > max
}

/** Parse a raw socket frame. Returns null for anything invalid. */
export function parseClientFrame(raw: string): ClientMessage | null {
  if (utf8Over(raw, LIMITS.frameBytes)) return null
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    return null
  }
  const r = ClientMessage.safeParse(json)
  return r.success ? r.data : null
}

export function parseServerFrame(raw: string): ServerMessage | null {
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    return null
  }
  const r = ServerMessage.safeParse(json)
  return r.success ? r.data : null
}

/** Classify a pasted URL into a media source and identity. Pure; hashing injected. */
export function classifyUrl(input: string): MediaSource | { error: string } {
  let u: URL
  try {
    u = new URL(input.trim())
  } catch {
    return { error: 'That does not look like a link.' }
  }
  if (u.protocol !== 'https:') return { error: 'Only https links can be played.' }
  if (input.length > LIMITS.url) return { error: 'That link is too long.' }
  const host = u.hostname.replace(/^www\.|^m\./, '')
  let yt: string | null = null
  if (host === 'youtu.be') yt = u.pathname.slice(1, 12)
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    if (u.pathname === '/watch') yt = u.searchParams.get('v')
    else {
      const m = u.pathname.match(/^\/(?:embed|shorts|live)\/([A-Za-z0-9_-]{11})/)
      yt = m?.[1] ?? null
    }
  }
  if (yt !== null) {
    return /^[A-Za-z0-9_-]{11}$/.test(yt)
      ? { kind: 'youtube', videoId: yt }
      : { error: 'That YouTube link is missing a video.' }
  }
  return { kind: 'url', url: u.toString() }
}
