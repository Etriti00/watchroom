import { z } from 'zod'
import { MediaEnd, MediaSignal, RoomId, Token } from '@watchroom/protocol'
import { MediaReport } from './media-message'

export { APP_ORIGINS } from './origins'
import { APP_ORIGINS } from './origins'

export const Binding = z.object({
  roomId: RoomId,
  token: Token,
  name: z.string().min(1).max(32),
  wsUrl: z.string().url(),
})
export type Binding = z.infer<typeof Binding>

/** A WebSocket URL is acceptable only for one of our app hosts and the room socket path. */
export function wsUrlAllowed(raw: string): boolean {
  try {
    const u = new URL(raw)
    const httpOrigin = `${u.protocol === 'wss:' ? 'https:' : 'http:'}//${u.host}`
    return (
      (u.protocol === 'ws:' || u.protocol === 'wss:') &&
      APP_ORIGINS.includes(httpOrigin) &&
      /^\/v1\/rooms\/[A-Za-z0-9_-]{22}\/ws$/.test(u.pathname)
    )
  } catch {
    return false
  }
}

/** Messages from content scripts to the background. */
export const RuntimeRequest = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('bridge'), payload: z.unknown() }),
  z.object({ kind: z.literal('getBinding') }),
  z.object({ kind: z.literal('openTitle'), mediaId: z.string().max(200) }),
  // Whether a party tab is open: a plain boolean, never the binding or its token.
  z.object({ kind: z.literal('inParty') }),
  MediaReport,
  // The sender's document was closed or left.
  z.object({ kind: z.literal('frameGone') }),
  // From the page that plays the video the host picked.
  z.object({ kind: z.literal('mediaSignal'), session: z.string().uuid(), signal: MediaSignal }),
  z.object({ kind: z.literal('mediaEnded'), session: z.string().uuid(), reason: MediaEnd }),
])
export type RuntimeRequest = z.infer<typeof RuntimeRequest>

/** Frames on the `ws` port between a content script and the background relay. */
export const PortFrame = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('open'),
    roomId: RoomId.optional(),
    // Subprotocol tokens (RFC 6455): the protocol name and the member pass, nothing else.
    protocols: z
      .array(z.string().regex(/^[A-Za-z0-9._-]{1,64}$/))
      .max(2)
      .optional(),
  }),
  z.object({ type: z.literal('message'), data: z.string().max(65_536) }),
  z.object({ type: z.literal('close'), code: z.number().int() }),
])
export type PortFrame = z.infer<typeof PortFrame>
