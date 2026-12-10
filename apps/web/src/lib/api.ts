import { CreateRoomResponse, RoomInfo } from '@watchroom/protocol'

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

export async function createRoom(code?: string): Promise<CreateRoomResponse> {
  const res = await fetch('/v1/rooms', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(code ? { code } : {}),
  })
  if (!res.ok) throw new ApiError(res.status, `create failed: ${res.status}`)
  return CreateRoomResponse.parse(await res.json())
}

export async function getRoom(roomId: string): Promise<RoomInfo | null> {
  const res = await fetch(`/v1/rooms/${encodeURIComponent(roomId)}`)
  if (res.status === 404) return null
  if (!res.ok) throw new ApiError(res.status, `room info failed: ${res.status}`)
  return RoomInfo.parse(await res.json())
}

export function wsUrl(roomId: string): string {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${proto}//${location.host}/v1/rooms/${roomId}/ws`
}

export function inviteUrl(roomId: string): string {
  return `${location.origin}/r/${roomId}`
}
