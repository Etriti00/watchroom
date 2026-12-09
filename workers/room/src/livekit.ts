import { SignJWT } from 'jose'

export interface LiveKitEnv {
  LIVEKIT_URL?: string
  LIVEKIT_API_KEY?: string
  LIVEKIT_API_SECRET?: string
}

export function liveKitConfigured(env: LiveKitEnv): boolean {
  return Boolean(env.LIVEKIT_URL && env.LIVEKIT_API_KEY && env.LIVEKIT_API_SECRET)
}

/** Mint a short lived LiveKit access token scoped to one room and identity. */
export async function mintLiveKitToken(
  env: LiveKitEnv,
  room: string,
  identity: string,
  name: string,
): Promise<string> {
  if (!env.LIVEKIT_API_KEY || !env.LIVEKIT_API_SECRET) throw new Error('LiveKit is not configured')
  const secret = new TextEncoder().encode(env.LIVEKIT_API_SECRET)
  return new SignJWT({
    name,
    video: {
      room,
      roomJoin: true,
      canPublish: true,
      canSubscribe: true,
      canPublishData: false,
    },
  })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuer(env.LIVEKIT_API_KEY)
    .setSubject(identity)
    .setNotBefore(Math.floor(Date.now() / 1000) - 5)
    .setExpirationTime('10m')
    .sign(secret)
}
