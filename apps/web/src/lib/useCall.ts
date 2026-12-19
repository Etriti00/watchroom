import { useCallback, useEffect, useRef, useState } from 'react'
import {
  AudioPresets,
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
  /** This browser's own share, to check what guests get. */
  shared: { picture: MediaStreamTrack | null; hasAudio: boolean }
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
  shared: { picture: null, hasAudio: false },
  tiles: [],
  screen: null,
  someoneSpeaking: false,
  error: null,
}

// Screen shares ignore videoEncoding.
const SHARE_VIDEO = {
  videoCodec: 'vp9',
  screenShareEncoding: { maxBitrate: 8_000_000, maxFramerate: 30 },
} as const

const CAMERA_CAPTURE = { resolution: { width: 640, height: 360 } }

/**
 * LiveKit voice, camera and tab share. Connects as a listener on join (no devices),
 * and only publishes the microphone or camera after an explicit click.
 */
export function useCall(client: RoomClient, enabled: boolean) {
  const [state, setState] = useState<CallState>(INITIAL)
  const roomRef = useRef<Room | null>(null)
  // What the user turned on, kept apart from the room: when the call moves, the old room may
  // already have stopped its tracks before the new token arrives.
  const wantRef = useRef({ mic: false, cam: false })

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
      shared: {
        picture: lp.getTrackPublication(Track.Source.ScreenShare)?.track?.mediaStreamTrack ?? null,
        hasAudio: Boolean(lp.getTrackPublication(Track.Source.ScreenShareAudio)?.track),
      },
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
    let callRoom: string | null = null
    const connect = async (grant: { url: string; token: string; room: string }) => {
      if (cancelled || grant.room === callRoom) return
      // A new call room means someone was removed and the call moved. Rejoin with the same mic
      // and camera; a tab share needs a fresh click, so it stops.
      const previous = roomRef.current
      const keep = { ...wantRef.current }
      callRoom = grant.room
      const room = new Room({ adaptiveStream: true, dynacast: true })
      roomRef.current = room
      if (previous) {
        for (const p of previous.remoteParticipants.values())
          for (const pub of p.audioTrackPublications.values())
            pub.track?.detach().forEach((el) => el.remove())
        await previous.disconnect()
      }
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
      room.on(RoomEvent.Disconnected, () => {
        if (roomRef.current === room) setState((s) => ({ ...s, status: 'off' }))
      })
      try {
        await room.connect(grant.url, grant.token)
      } catch {
        // Never leave a half open room behind: it could keep media flowing with no controls.
        await room.disconnect().catch(() => {})
        if (roomRef.current !== room) return
        roomRef.current = null
        callRoom = null
        setState((s) => ({ ...s, status: 'error' }))
        return
      }
      if (cancelled || roomRef.current !== room) {
        await room.disconnect()
        return
      }
      setState((s) => ({ ...s, status: 'connected', error: null }))
      // Audio playback may need a user gesture; unlock now if allowed, else on the next click.
      void room.startAudio().catch(() => {})
      const unlock = () => void room.startAudio().catch(() => {})
      window.addEventListener('pointerdown', unlock, { once: true })
      // Devices come back one by one; a failure (camera busy, permission revoked) is reported
      // like any device error, and the call and its controls stay usable.
      const lp = room.localParticipant
      try {
        if (keep.mic) await lp.setMicrophoneEnabled(true)
        if (keep.cam) await lp.setCameraEnabled(true, CAMERA_CAPTURE)
      } catch {
        if (!cancelled && roomRef.current === room) setState((s) => ({ ...s, error: 'denied' }))
      }
      // The call may have been left or moved while the devices were coming back.
      if (cancelled || roomRef.current !== room) return
      wantRef.current = { mic: lp.isMicrophoneEnabled, cam: lp.isCameraEnabled }
      if (keep.mic || keep.cam) client.voice(lp.isMicrophoneEnabled, lp.isCameraEnabled)
      refresh()
    }
    // connect() handles its own failures by moving the call to the error state.
    const off = client.onLiveKit((grant) => void connect(grant))
    client.requestLiveKit()
    return () => {
      cancelled = true
      off()
      client.leaveCall()
      // Turning the call back on later starts with devices off, as on first join.
      wantRef.current = { mic: false, cam: false }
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
        else await room.localParticipant.setCameraEnabled(on, CAMERA_CAPTURE)
        refresh()
        const lp = room.localParticipant
        wantRef.current = { mic: lp.isMicrophoneEnabled, cam: lp.isCameraEnabled }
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
          SHARE_VIDEO,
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

  /** Sends another tab's video the way a tab share is sent, so guests need nothing new. */
  const shareVideo = useCallback(
    async (media: { video: MediaStreamTrack; audio: MediaStreamTrack }): Promise<boolean> => {
      const lp = roomRef.current?.localParticipant
      if (!lp) return false
      try {
        await lp.setScreenShareEnabled(false)
        await lp.publishTrack(media.video, {
          ...SHARE_VIDEO,
          source: Track.Source.ScreenShare,
          degradationPreference: 'maintain-resolution',
        })
        await lp.publishTrack(media.audio, {
          source: Track.Source.ScreenShareAudio,
          audioPreset: AudioPresets.musicHighQualityStereo,
          dtx: false,
          forceStereo: true,
        })
        // The call may have moved to another room meanwhile, without this video.
        return roomRef.current?.localParticipant === lp
      } catch {
        await lp.setScreenShareEnabled(false).catch(() => {})
        return false
      } finally {
        refresh()
      }
    },
    [refresh],
  )

  const identity = roomRef.current?.localParticipant.identity ?? null
  return { state, setDevice, shareTab, shareVideo, identity }
}
