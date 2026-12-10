import { SignJWT } from 'jose'
import { log } from './util.js'

export interface LiveKitEnv {
  LIVEKIT_URL?: string
  LIVEKIT_API_KEY?: string
  LIVEKIT_API_SECRET?: string
}

export function liveKitConfigured(env: LiveKitEnv): boolean {
  return Boolean(env.LIVEKIT_URL && env.LIVEKIT_API_KEY && env.LIVEKIT_API_SECRET)
}

/** Guests talk and show their camera; only the host can share a screen or tab. */
export function publishSources(isHost: boolean): string[] {
  return isHost
    ? ['camera', 'microphone', 'screen_share', 'screen_share_audio']
    : ['camera', 'microphone']
}

async function sign(
  env: LiveKitEnv,
  claims: Record<string, unknown>,
  subject: string | null,
  ttl: string,
): Promise<string> {
  if (!env.LIVEKIT_API_KEY || !env.LIVEKIT_API_SECRET) throw new Error('LiveKit is not configured')
  const jwt = new SignJWT(claims)
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuer(env.LIVEKIT_API_KEY)
    .setNotBefore(Math.floor(Date.now() / 1000) - 5)
    .setExpirationTime(ttl)
  if (subject) jwt.setSubject(subject)
  return jwt.sign(new TextEncoder().encode(env.LIVEKIT_API_SECRET))
}

/** Mint a short lived LiveKit access token scoped to one room, identity and role. */
export function mintLiveKitToken(
  env: LiveKitEnv,
  room: string,
  identity: string,
  name: string,
  isHost: boolean,
): Promise<string> {
  return sign(
    env,
    {
      name,
      video: {
        room,
        roomJoin: true,
        canPublish: true,
        canSubscribe: true,
        canPublishData: false,
        canPublishSources: publishSources(isHost),
      },
    },
    identity,
    '10m',
  )
}

/** Calls the LiveKit RoomService (Twirp, JSON) with a one minute admin token for this room. */
async function roomService(
  env: LiveKitEnv,
  room: string,
  method: string,
  body: Record<string, unknown>,
): Promise<void> {
  if (!liveKitConfigured(env)) return
  const base = env.LIVEKIT_URL!.replace(/^ws(s?):\/\//, 'http$1://').replace(/\/$/, '')
  // roomAdmin covers participants in this room only. Deleting a room needs roomCreate, which is
  // not room scoped, so only DeleteRoom gets it. The token stays server side and lives 1 minute.
  const grant = method === 'DeleteRoom' ? { room, roomCreate: true } : { room, roomAdmin: true }
  const token = await sign(env, { video: grant }, null, '1m')
  const res = await fetch(`${base}/twirp/livekit.RoomService/${method}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ room, ...body }),
    signal: AbortSignal.timeout(5000),
  })
  // Not found means the person is not in the call, which is the state we want.
  if (!res.ok && res.status !== 404) {
    throw new Error(`LiveKit ${method} failed with HTTP ${res.status}`)
  }
}

/** Disconnect someone from the call. This does not revoke their token; see Room.moveCall. */
export async function removeFromCall(
  env: LiveKitEnv,
  room: string,
  identity: string,
): Promise<void> {
  try {
    await roomService(env, room, 'RemoveParticipant', { identity })
  } catch (err) {
    log('error', 'lk.remove_failed', { error: String(err) })
    throw err
  }
}

/** Close a call room, disconnecting everyone in it. */
export async function closeCall(env: LiveKitEnv, room: string): Promise<void> {
  try {
    await roomService(env, room, 'DeleteRoom', {})
  } catch (err) {
    log('error', 'lk.close_failed', { error: String(err) })
    throw err
  }
}

/** Apply role permissions to someone already in the call (host changes). */
export async function setCallRole(
  env: LiveKitEnv,
  room: string,
  identity: string,
  isHost: boolean,
): Promise<void> {
  try {
    await roomService(env, room, 'UpdateParticipant', {
      identity,
      permission: {
        canSubscribe: true,
        canPublish: true,
        canPublishData: false,
        canPublishSources: publishSources(isHost).map((s) => s.toUpperCase()),
      },
    })
  } catch (err) {
    log('error', 'lk.update_failed', { error: String(err) })
    throw err
  }
}
