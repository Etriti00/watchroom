import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Room,
  RoomEvent,
  Track,
  type Participant,
  type RemoteTrack,
  type VideoTrack,
} from 'livekit-client'
import type { RoomClient } from '@watchroom/client'

export interface CallTile {
  identity: string
  isLocal: boolean
  camera: VideoTrack | null
  micOn: boolean
  speaking: boolean
}

export interface CallState {
  status: 'off' | 'connecting' | 'connected' | 'unavailable' | 'error'
  mic: boolean
  cam: boolean
  sharing: boolean
  tiles: CallTile[]
  /** Screen share video and audio published by `identity`. */
  screen: { identity: string; video: VideoTrack; audio: RemoteTrack | null } | null
  someoneSpeaking: boolean
  error: string | null
}

const INITIAL: CallState = {
  status: 'off',
  mic: false,
  cam: false,
  sharing: false,
  tiles: [],
  screen: null,
  someoneSpeaking: false,
  error: null,
}

/**
 * LiveKit voice, camera and tab share. Connects as a listener on join (no devices),
 * and only publishes the microphone or camera after an explicit click.
 */
export function useCall(client: RoomClient, enabled: boolean) {
  const [state, setState] = useState<CallState>(INITIAL)
  const roomRef = useRef<Room | null>(null)

  const refresh = useCallback(() => {
    const room = roomRef.current
    if (!room) return
    // Only people who are in the party right now appear; a removed member's media is ignored
    // even if the call server has not dropped them yet. Only the host's screen share is shown.
    const snap = client.getSnapshot()
    const present = new Set(snap.members.map((x) => x.id))
    const remotes = [...room.remoteParticipants.values()].filter((p) => present.has(p.identity))
    const all: Participant[] = [room.localParticipant, ...remotes]
    let screen: CallState['screen'] = null
    const tiles: CallTile[] = all.map((p) => {
      const camPub = p.getTrackPublication(Track.Source.Camera)
      const micPub = p.getTrackPublication(Track.Source.Microphone)
      const ss = p.getTrackPublication(Track.Source.ScreenShare)
      if (ss?.track && !ss.isMuted && !p.isLocal && p.identity === snap.host) {
        const ssAudio = p.getTrackPublication(Track.Source.ScreenShareAudio)
        screen = {
          identity: p.identity,
          video: ss.track as VideoTrack,
          audio: (ssAudio?.track as RemoteTrack | undefined) ?? null,
        }
      }
      return {
        identity: p.identity,
        isLocal: p.isLocal,
        camera: camPub?.track && !camPub.isMuted ? (camPub.track as VideoTrack) : null,
        micOn: Boolean(micPub && !micPub.isMuted),
        speaking: p.isSpeaking,
      }
    })
    const lp = room.localParticipant
    setState((s) => ({
      ...s,
      tiles,
      screen,
      mic: lp.isMicrophoneEnabled,
      cam: lp.isCameraEnabled,
      sharing: lp.isScreenShareEnabled,
      someoneSpeaking: remotes.some((p) => p.isSpeaking),
    }))
  }, [client])

  // Membership and host changes decide which call media is shown.
  useEffect(() => client.subscribe(refresh), [client, refresh])

  useEffect(() => {
    if (!enabled) {
      setState((s) => ({ ...s, status: 'unavailable' }))
      return
    }
    let cancelled = false
    setState((s) => ({ ...s, status: 'connecting' }))
    const connect = async ({ url, token }: { url: string; token: string }) => {
      if (cancelled || roomRef.current) return
      const room = new Room({ adaptiveStream: true, dynacast: true })
      roomRef.current = room
      const events = [
        RoomEvent.ParticipantConnected,
        RoomEvent.ParticipantDisconnected,
        RoomEvent.TrackSubscribed,
        RoomEvent.TrackUnsubscribed,
        RoomEvent.TrackMuted,
        RoomEvent.TrackUnmuted,
        RoomEvent.LocalTrackPublished,
        RoomEvent.LocalTrackUnpublished,
        RoomEvent.ActiveSpeakersChanged,
      ] as const
      for (const ev of events) room.on(ev, refresh)
      // Voices play through hidden audio elements; screen share audio is attached by the stage.
      room.on(RoomEvent.TrackSubscribed, (track, _pub, participant) => {
        const present = client.getSnapshot().members.some((x) => x.id === participant.identity)
        if (
          present &&
          track.kind === Track.Kind.Audio &&
          track.source === Track.Source.Microphone
        ) {
          const el = track.attach()
          el.hidden = true
          document.body.appendChild(el)
        }
      })
      room.on(RoomEvent.TrackUnsubscribed, (track) => {
        if (track.kind === Track.Kind.Audio) track.detach().forEach((el) => el.remove())
      })
      room.on(RoomEvent.Disconnected, () => setState((s) => ({ ...s, status: 'off' })))
      try {
        await room.connect(url, token)
        if (cancelled) {
          await room.disconnect()
          return
        }
        setState((s) => ({ ...s, status: 'connected', error: null }))
        refresh()
        // Audio playback may need a user gesture; unlock now if allowed, else on the next click.
        void room.startAudio().catch(() => {})
        const unlock = () => void room.startAudio().catch(() => {})
        window.addEventListener('pointerdown', unlock, { once: true })
      } catch {
        roomRef.current = null
        setState((s) => ({ ...s, status: 'error' }))
      }
    }
    // connect() handles its own failures by moving the call to the error state.
    const off = client.onLiveKit((grant) => void connect(grant))
    client.requestLiveKit()
    return () => {
      cancelled = true
      off()
      void roomRef.current?.disconnect()
      roomRef.current = null
    }
  }, [client, enabled, refresh])

  const setDevice = useCallback(
    async (kind: 'mic' | 'cam', on: boolean) => {
      const room = roomRef.current
      if (!room) return
      try {
        if (kind === 'mic') await room.localParticipant.setMicrophoneEnabled(on)
        else
          await room.localParticipant.setCameraEnabled(on, {
            resolution: { width: 640, height: 360 },
          })
        refresh()
        const lp = room.localParticipant
        client.voice(lp.isMicrophoneEnabled, lp.isCameraEnabled)
      } catch {
        setState((s) => ({ ...s, error: 'denied' }))
      }
    },
    [client, refresh],
  )

  const shareTab = useCallback(
    async (on: boolean): Promise<boolean> => {
      const room = roomRef.current
      if (!room) return false
      try {
        await room.localParticipant.setScreenShareEnabled(
          on,
          {
            audio: true,
            video: { displaySurface: 'browser' },
            contentHint: 'motion',
            selfBrowserSurface: 'exclude',
          },
          { videoEncoding: { maxBitrate: 4_000_000, maxFramerate: 30 } },
        )
        refresh()
        return true
      } catch {
        refresh()
        return false
      }
    },
    [refresh],
  )

  const identity = roomRef.current?.localParticipant.identity ?? null
  return { state, setDevice, shareTab, identity }
}
