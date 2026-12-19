import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
} from 'react'
import { Link, useParams } from 'react-router'
import { Check, Copy, Loader2, Settings as SettingsIcon, WifiOff, X } from 'lucide-react'
import { RoomClient } from '@watchroom/client'
import type { RoomInfo } from '@watchroom/protocol'
import { getRoom, inviteUrl, wsUrl } from '../lib/api'
import { bindExtension, detectExtension, unbindExtension } from '../lib/extension'
import { m } from '../lib/messages'
import { claims, prefs, tokens } from '../lib/storage'
import { useToast } from '../lib/toast'
import { useCall } from '../lib/useCall'
import type { FoundMedia } from '@watchroom/protocol'
import { useTabVideos } from '../lib/useTabVideos'
import { useShareIssues } from '../lib/useShareIssues'
import { Logo } from '../components/Logo'
import { Stage, type ActivePlayer } from '../components/Stage'
import { ControlBar } from '../components/ControlBar'
import { SidePanel } from '../components/SidePanel'
import { CallTiles } from '../components/CallTiles'

const APP_VERSION = '0.1.0'

export function RoomPage() {
  const { roomId = '' } = useParams()
  const [info, setInfo] = useState<RoomInfo | null | 'loading'>('loading')
  const [name, setName] = useState<string | null>(null)
  const claim = useMemo(() => claims.take(roomId), [roomId])
  const returning = useMemo(() => tokens.get(roomId) !== undefined, [roomId])

  useEffect(() => {
    let alive = true
    getRoom(roomId)
      .then((r) => alive && setInfo(r))
      .catch(() => alive && setInfo(null))
    return () => {
      alive = false
    }
  }, [roomId])

  // Creators and returning members with a remembered name skip the join card.
  useEffect(() => {
    const saved = prefs.name()
    if (saved && (claim || returning)) setName(saved)
  }, [claim, returning])

  if (info === 'loading')
    return (
      <Centered>
        <Loader2 className="size-8 animate-spin text-fg-muted" aria-label={m.connecting} />
      </Centered>
    )
  if (info === null) return <Ended reason="not_found" />
  if (name === null) return <JoinCard info={info} onJoin={setName} />
  return <LiveRoom roomId={roomId} name={name} claim={claim} />
}

function JoinCard({ info, onJoin }: { info: RoomInfo; onJoin: (name: string) => void }) {
  const [value, setValue] = useState(prefs.name())
  const [error, setError] = useState<string | null>(null)
  function submit(e: FormEvent) {
    e.preventDefault()
    const n = value.trim()
    if (n.length < 1 || n.length > 32) {
      setError('Enter a name between 1 and 32 characters.')
      return
    }
    prefs.setName(n)
    onJoin(n)
  }
  return (
    <Centered>
      <form
        onSubmit={submit}
        className="animate-pop w-full max-w-sm rounded-card border border-line bg-surface p-8 shadow-float"
      >
        <Logo />
        <h1 className="mt-6 text-2xl font-semibold">
          {info.hostName ? m.hostedBy(info.hostName) : 'Join the party'}
        </h1>
        <p className="mt-1 text-sm text-fg-muted">{m.joiningAs(info.memberCount)}</p>
        <label htmlFor="name" className="mt-6 mb-1.5 block text-sm font-medium">
          {m.yourName}
        </label>
        <input
          id="name"
          autoFocus
          value={value}
          maxLength={32}
          autoComplete="nickname"
          placeholder={m.namePlaceholder}
          onChange={(e) => setValue(e.target.value)}
          aria-describedby="name-help"
          aria-invalid={error !== null}
          className="h-12 w-full rounded-control border border-line bg-surface-2 px-4 focus:border-accent"
        />
        <p id="name-help" className={`mt-1.5 text-sm ${error ? 'text-danger' : 'text-fg-subtle'}`}>
          {error ?? m.nameHelp}
        </p>
        <button
          type="submit"
          className="mt-6 h-12 w-full rounded-full font-semibold text-accent-fg brand-gradient shadow-glow"
        >
          {m.joinParty}
        </button>
      </form>
    </Centered>
  )
}

function LiveRoom({
  roomId,
  name,
  claim,
}: {
  roomId: string
  name: string
  claim: string | undefined
}) {
  const toast = useToast()
  const client = useMemo(
    () =>
      new RoomClient({
        url: wsUrl(roomId),
        name,
        kind: 'web',
        role: 'player',
        version: APP_VERSION,
        token: tokens.get(roomId),
        claim,
        onToken: (t) => tokens.set(roomId, t),
      }),
    [roomId, name, claim],
  )
  const snap = useSyncExternalStore(client.subscribe, client.getSnapshot)
  const [player, setPlayer] = useState<ActivePlayer | null>(null)
  const [volume, setVolume] = useState(1)
  const [extension, setExtension] = useState<string | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const stageRef = useRef<HTMLDivElement>(null)
  const call = useCall(client, snap.lkAvailable && snap.phase !== 'connecting')

  useEffect(() => {
    client.connect()
    return () => client.close()
  }, [client])

  // Presence and clock re estimation when the tab comes back.
  useEffect(() => {
    const onVis = () => {
      client.presence(document.hidden)
      if (!document.hidden) client.resyncClock()
    }
    const onOnline = () => client.reconnect()
    document.addEventListener('visibilitychange', onVis)
    window.addEventListener('online', onOnline)
    return () => {
      document.removeEventListener('visibilitychange', onVis)
      window.removeEventListener('online', onOnline)
    }
  }, [client])

  useEffect(() => {
    void detectExtension().then(setExtension)
  }, [])

  // With the extension installed, bind it to this room automatically so streaming tabs
  // offer "Watch with your party" without any extra step.
  useEffect(() => {
    const token = client.memberToken
    if (!extension || snap.phase !== 'live' || !token) return
    void bindExtension({ roomId, name, token, wsUrl: wsUrl(roomId) })
  }, [extension, snap.phase, client, roomId, name])
  // Not for every end: after too many connections, say, the member's streaming tab keeps working.
  const lostParty =
    snap.phase === 'ended' &&
    ['kicked', 'not_found', 'invalid_token'].includes(snap.endReason ?? '')
  useEffect(() => {
    if (extension && lostParty) unbindExtension()
  }, [extension, lostParty])

  // The web app only drives playback for link and YouTube sources.
  const kind = snap.playback.source?.kind
  useEffect(() => {
    if (snap.phase !== 'live') return
    if (kind === undefined || kind === 'site')
      client.status('no_player', 'in_sync', 0, Math.round(client.clock.rtt))
  }, [client, kind, snap.phase])

  // Errors from the server, in plain language.
  useEffect(() => {
    const e = snap.lastError
    if (!e) return
    if (e.code === 'rate_limited') toast(m.tooFast, 'warning')
    else if (e.code === 'forbidden') toast(m.onlyHost, 'warning')
    else if (e.code === 'unavailable') toast(m.callUnavailable, 'warning')
    else if (e.code === 'internal') toast(m.somethingWrong, 'warning')
  }, [snap.lastError, toast])

  // Host change announcements.
  const prevHost = useRef<string | null>(null)
  useEffect(() => {
    if (prevHost.current && snap.host && prevHost.current !== snap.host) {
      const n = snap.members.find((x) => x.id === snap.host)?.name
      if (n) toast(m.newHost(snap.host === snap.me ? 'You' : n), 'info')
    }
    prevHost.current = snap.host
  }, [snap.host, snap.me, snap.members, toast])

  // Say so when the speed changes: the menu alone changes silently for everyone else.
  const { rate, mediaId } = snap.playback
  const lastSpeed = useRef({ rate, mediaId })
  useEffect(() => {
    const last = lastSpeed.current
    lastSpeed.current = { rate, mediaId }
    // A new title starts at 1x again, which needs no notice.
    if (last.mediaId === mediaId && last.rate !== rate) toast(m.speedChanged(rate), 'info')
  }, [rate, mediaId, toast])

  useEffect(() => {
    if (call.state.error === 'denied') toast(m.mediaDenied, 'warning')
  }, [call.state.error, toast])

  const canControl = snap.settings?.controlMode !== 'host' || snap.host === snap.me
  // Duck the movie while someone else is talking.
  const effectiveVolume = call.state.someoneSpeaking ? volume * 0.35 : volume

  const { shareTab: setTabShare, shareVideo } = call
  const isHost = snap.me !== null && snap.me === snap.host
  const videos = useTabVideos(extension !== null && snap.phase === 'live' && isHost, {
    start: shareVideo,
    stop: () => setTabShare(false),
    ended: (reason) => {
      void setTabShare(false)
      toast(m.videoEnded[reason], 'warning')
    },
  })
  const { open: openVideo, close: closeVideo, active: activeVideo } = videos
  const playFound = useCallback(
    async (media: FoundMedia) => {
      const failed = await openVideo(media)
      if (failed === 'cancelled') return
      if (failed) return toast(m.videoEnded[failed], 'warning')
      if (call.identity)
        client.load({
          mediaId: `livekit:${call.identity}`,
          title: `${name}'s video`,
          source: { kind: 'tab' },
        })
    },
    [call.identity, client, name, openVideo, toast],
  )

  // The call can end a share by itself: it dropped or moved, or someone else is the host now.
  const sending =
    activeVideo !== null && call.state.sharing && call.state.status === 'connected' && isHost
  const wasSending = useRef(false)
  useEffect(() => {
    if (wasSending.current && !sending && activeVideo) {
      closeVideo()
      void setTabShare(false)
      toast(m.shareInterrupted, 'warning')
    }
    wasSending.current = sending
  }, [activeVideo, closeVideo, sending, setTabShare, toast])

  // When the party plays something else, nothing may keep going out unseen.
  const ownShare = snap.playback.mediaId === `livekit:${snap.me}`
  const wasOwnShare = useRef(false)
  useEffect(() => {
    if (wasOwnShare.current && !ownShare && (call.state.sharing || activeVideo)) {
      closeVideo()
      void setTabShare(false)
      toast(m.partyMovedOn, 'info')
    }
    wasOwnShare.current = ownShare
  }, [activeVideo, call.state.sharing, closeVideo, ownShare, setTabShare, toast])

  // Only for whole tabs. A film may be dark or silent, and a protected one never gets here.
  const shareIssues = useShareIssues(
    activeVideo || videos.opening ? null : call.state.shared.picture,
    call.state.shared.hasAudio,
  )
  const shareTab = useCallback(async () => {
    closeVideo()
    if (call.state.sharing) {
      await call.shareTab(false)
      return
    }
    if (!canControl) return toast(m.onlyHost, 'warning')
    const ok = await call.shareTab(true)
    if (ok && call.identity) {
      client.load({
        mediaId: `livekit:${call.identity}`,
        title: `${name}'s tab`,
        source: { kind: 'tab' },
      })
    }
  }, [call, canControl, client, closeVideo, name, toast])

  const connectExtension = useCallback(async () => {
    const token = client.memberToken
    if (!token) return
    const ok = await bindExtension({ roomId, name, token, wsUrl: wsUrl(roomId) })
    // The extension takes over from a share, which would otherwise keep running unseen.
    if (ok && call.state.sharing) {
      closeVideo()
      await call.shareTab(false)
    }
    toast(ok ? m.extensionReady : m.extensionMissing, ok ? 'success' : 'warning')
  }, [call, client, closeVideo, name, roomId, toast])

  const fullscreen = useCallback(() => {
    const el = stageRef.current
    if (!el) return
    if (document.fullscreenElement) void document.exitFullscreen()
    else void el.requestFullscreen().catch(() => {})
  }, [])

  useShortcuts({
    togglePlay: () => {
      if (snap.playback.mediaId === null) return
      if (!canControl) return toast(m.onlyHost, 'warning')
      client.control(snap.playback.playing ? 'pause' : 'play')
    },
    seekBy: (d) => {
      if (!player || !canControl) return
      client.control('seek', Math.max(0, player.adapter.getPosition() + d))
    },
    volumeBy: (d) => setVolume((v) => Math.min(1, Math.max(0, Math.round((v + d) * 100) / 100))),
    mic: () => void call.setDevice('mic', !call.state.mic),
    cam: () => void call.setDevice('cam', !call.state.cam),
    fullscreen,
  })

  // A rejected seat is forgotten so the next visit asks for a name instead of failing again.
  const seatRejected = snap.phase === 'ended' && snap.endReason === 'invalid_token'
  useEffect(() => {
    if (seatRejected) tokens.clear(roomId)
  }, [seatRejected, roomId])

  if (snap.phase === 'ended') {
    if (snap.endReason === 'invalid_token') {
      return <Ended reason="invalid_token" onRetry={() => window.location.reload()} />
    }
    if (snap.endReason === 'too_many_connections') {
      return (
        <Ended
          reason="too_many_connections"
          onRetry={() => window.location.reload()}
          retryLabel={m.reload}
        />
      )
    }
    return <Ended reason={snap.endReason ?? 'not_found'} />
  }

  const waitingNames = snap.playback.waitingFor
    .map((id) => snap.members.find((x) => x.id === id)?.name)
    .filter(Boolean)
    .join(', ')

  return (
    <div className="grid min-h-full grid-rows-[auto_1fr] bg-bg lg:h-full">
      <header className="flex items-center gap-3 border-b border-line bg-surface px-4 py-2.5">
        <Logo compact />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold">
            {snap.playback.mediaTitle ?? 'New party'}
          </p>
          <ConnectionLabel phase={snap.phase} />
        </div>
        <CopyInvite roomId={roomId} />
        {isHost && (
          <button
            onClick={() => setSettingsOpen(true)}
            aria-label={m.settings}
            className="grid size-11 place-items-center rounded-full bg-surface-2 hover:bg-surface-3"
          >
            <SettingsIcon className="size-5" />
          </button>
        )}
      </header>
      <div className="grid grid-cols-1 lg:min-h-0 lg:grid-cols-[1fr_22rem]">
        <main className="flex min-h-0 flex-col">
          <h1 className="sr-only">{m.roomHeading}</h1>
          <CallTiles tiles={call.state.tiles} members={snap.members} />
          <div ref={stageRef} className="theater relative min-h-[40vh] flex-1">
            {snap.phase === 'connecting' ? (
              <div className="grid h-full place-items-center bg-black text-fg-muted">
                <span className="flex items-center gap-2">
                  <Loader2 className="size-5 animate-spin" aria-hidden /> {m.connecting}
                </span>
              </div>
            ) : (
              <Stage
                roomId={roomId}
                client={client}
                playback={snap.playback}
                canControl={canControl}
                onPlayer={setPlayer}
                volume={effectiveVolume}
                screen={call.state.screen}
                sharing={call.state.sharing}
                ownShare={ownShare}
                isHost={isHost}
                shareIssues={shareIssues}
                onShareTab={() => void shareTab()}
                found={videos.found}
                openingId={videos.opening}
                sharedVideo={activeVideo}
                onPlayFound={(media) => void playFound(media)}
                callReady={call.state.status === 'connected'}
                extension={extension}
                onUseExtension={() => void connectExtension()}
                memberCount={snap.members.length}
              />
            )}
            {snap.phase === 'reconnecting' && (
              <Banner tone="warning">
                <WifiOff className="size-4" aria-hidden /> {m.reconnecting}
              </Banner>
            )}
            {waitingNames && (
              <Banner tone="info">
                <Loader2 className="size-4 animate-spin" aria-hidden /> {m.waitingFor(waitingNames)}
                {isHost && (
                  <button
                    onClick={() => client.skipWaiting()}
                    className="ml-2 rounded-full bg-white/15 px-3 py-1 text-xs font-semibold hover:bg-white/25"
                  >
                    {m.skipWaiting}
                  </button>
                )}
              </Banner>
            )}
          </div>
          <ControlBar
            client={client}
            playback={snap.playback}
            player={player}
            canControl={canControl}
            volume={volume}
            setVolume={setVolume}
            call={{
              available: call.state.status === 'connected',
              mic: call.state.mic,
              cam: call.state.cam,
              sharing: call.state.sharing,
            }}
            onMic={() => void call.setDevice('mic', !call.state.mic)}
            onCam={() => void call.setDevice('cam', !call.state.cam)}
            onShare={() => void shareTab()}
            onFullscreen={fullscreen}
            onBlocked={() => toast(m.onlyHost, 'warning')}
          />
        </main>
        <div className="h-[70dvh] min-h-0 lg:h-auto">
          <SidePanel
            client={client}
            me={snap.me}
            host={snap.host}
            members={snap.members}
            chat={snap.chat}
          />
        </div>
      </div>
      {settingsOpen && snap.settings && (
        <SettingsDialog
          settings={snap.settings}
          onChange={(patch) => client.settings(patch)}
          onClose={() => setSettingsOpen(false)}
        />
      )}
    </div>
  )
}

function useShortcuts(a: {
  togglePlay: () => void
  seekBy: (ms: number) => void
  volumeBy: (d: number) => void
  mic: () => void
  cam: () => void
  fullscreen: () => void
}) {
  const ref = useRef(a)
  ref.current = a
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null
      if (
        t &&
        (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON'].includes(t.tagName))
      ) {
        if (!(t.tagName === 'BUTTON' && e.key !== ' ' && e.key !== 'Enter')) return
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return
      const k = ref.current
      switch (e.key) {
        case ' ':
          e.preventDefault()
          return k.togglePlay()
        case 'ArrowLeft':
          return k.seekBy(e.shiftKey ? -30_000 : -5000)
        case 'ArrowRight':
          return k.seekBy(e.shiftKey ? 30_000 : 5000)
        case 'ArrowUp':
          e.preventDefault()
          return k.volumeBy(0.1)
        case 'ArrowDown':
          e.preventDefault()
          return k.volumeBy(-0.1)
        case 'm':
        case 'M':
          return k.mic()
        case 'c':
        case 'C':
          return k.cam()
        case 'f':
        case 'F':
          return k.fullscreen()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
}

function ConnectionLabel({ phase }: { phase: string }) {
  const map: Record<string, [string, string]> = {
    connecting: [m.connecting, 'bg-warning'],
    syncing: [m.gettingInSync, 'bg-info'],
    live: ['Live', 'bg-success'],
    reconnecting: ['Reconnecting', 'bg-warning'],
  }
  const [label, color] = map[phase] ?? ['', '']
  return (
    <p className="flex items-center gap-1.5 text-xs text-fg-muted" data-testid="connection">
      <span aria-hidden className={`size-1.5 rounded-full ${color}`} /> {label}
    </p>
  )
}

function CopyInvite({ roomId }: { roomId: string }) {
  const toast = useToast()
  const [done, setDone] = useState(false)
  return (
    <button
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(inviteUrl(roomId))
          setDone(true)
          toast(m.linkCopied, 'success')
          setTimeout(() => setDone(false), 1500)
        } catch {
          toast(inviteUrl(roomId), 'info')
        }
      }}
      className="inline-flex h-11 items-center gap-2 rounded-full bg-surface-2 px-4 text-sm font-medium hover:bg-surface-3"
    >
      {done ? (
        <Check className="size-4 text-success" aria-hidden />
      ) : (
        <Copy className="size-4" aria-hidden />
      )}
      <span className="hidden sm:inline">{m.copyInvite}</span>
      <span className="sr-only sm:hidden">{m.copyInvite}</span>
    </button>
  )
}

function SettingsDialog({
  settings,
  onChange,
  onClose,
}: {
  settings: NonNullable<ReturnType<RoomClient['getSnapshot']>['settings']>
  onChange: (p: Partial<typeof settings>) => void
  onClose: () => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const d = ref.current
    d?.showModal()
    return () => d?.close()
  }, [])
  return (
    <dialog
      ref={ref}
      onClose={onClose}
      aria-labelledby="settings-title"
      className="m-auto w-full max-w-md rounded-card border border-line bg-surface p-0 text-fg shadow-float backdrop:bg-black/60"
    >
      <div className="flex items-center justify-between border-b border-line px-6 py-4">
        <h2 id="settings-title" className="text-lg font-semibold">
          {m.settings}
        </h2>
        <button
          onClick={onClose}
          aria-label="Close"
          className="grid size-11 place-items-center rounded-full hover:bg-surface-2"
        >
          <X className="size-5" />
        </button>
      </div>
      <div className="space-y-5 p-6">
        <fieldset>
          <legend className="mb-2 text-sm font-medium">Playback control</legend>
          <div className="grid grid-cols-2 gap-2">
            {(['everyone', 'host'] as const).map((mode) => (
              <label
                key={mode}
                className={`cursor-pointer rounded-control border px-3 py-3 text-sm has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent-2 ${
                  settings.controlMode === mode ? 'border-accent bg-accent/10' : 'border-line'
                }`}
              >
                <input
                  type="radio"
                  name="control"
                  className="sr-only"
                  checked={settings.controlMode === mode}
                  onChange={() => onChange({ controlMode: mode })}
                />
                {mode === 'everyone' ? m.controlEveryone : m.controlHost}
              </label>
            ))}
          </div>
        </fieldset>
        <Toggle
          label={m.lockParty}
          help={m.lockHelp}
          checked={settings.locked}
          onChange={(v) => onChange({ locked: v })}
        />
        <Toggle
          label={m.waitForBuffering}
          checked={settings.waitForBuffering}
          onChange={(v) => onChange({ waitForBuffering: v })}
        />
      </div>
    </dialog>
  )
}

function Toggle({
  label,
  help,
  checked,
  onChange,
}: {
  label: string
  help?: string
  checked: boolean
  onChange: (v: boolean) => void
}) {
  return (
    <label className="flex cursor-pointer items-start justify-between gap-4">
      <span>
        <span className="block text-sm font-medium">{label}</span>
        {help && <span className="mt-0.5 block text-sm text-fg-subtle">{help}</span>}
      </span>
      <input
        type="checkbox"
        role="switch"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="peer sr-only"
      />
      <span
        aria-hidden
        className="relative mt-0.5 h-6 w-11 shrink-0 rounded-full bg-surface-3 transition peer-checked:bg-accent peer-focus-visible:outline-2 peer-focus-visible:outline-accent-2 after:absolute after:top-0.5 after:left-0.5 after:size-5 after:rounded-full after:bg-white after:transition peer-checked:after:translate-x-5"
      />
    </label>
  )
}

function Banner({ children, tone }: { children: React.ReactNode; tone: 'warning' | 'info' }) {
  return (
    <div className="pointer-events-none absolute inset-x-0 top-4 flex justify-center" role="status">
      <div
        className={`animate-fade-in pointer-events-auto flex items-center gap-2 rounded-full px-4 py-2 text-sm font-medium shadow-float backdrop-blur ${
          tone === 'warning' ? 'bg-warning/90 text-black' : 'bg-surface-2/90 text-fg'
        }`}
      >
        {children}
      </div>
    </div>
  )
}

function Ended({
  reason,
  onRetry,
  retryLabel = m.joinAgain,
}: {
  reason: keyof typeof m.ended
  onRetry?: () => void
  retryLabel?: string
}) {
  // With a way back in, that is the primary action; starting over is the quieter alternative.
  const primary =
    'inline-flex h-12 items-center rounded-full px-6 font-semibold text-accent-fg brand-gradient'
  const secondary =
    'inline-flex h-12 items-center rounded-full bg-surface-2 px-6 font-semibold hover:bg-surface-3'
  return (
    <Centered>
      <div className="animate-pop max-w-sm text-center">
        <Logo />
        <h1 className="mt-6 text-2xl font-semibold">{m.ended[reason]}</h1>
        <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
          {onRetry && (
            <button onClick={onRetry} className={primary}>
              {retryLabel}
            </button>
          )}
          <Link to="/" className={onRetry ? secondary : primary}>
            {m.startNew}
          </Link>
        </div>
      </div>
    </Centered>
  )
}

function Centered({ children }: { children: React.ReactNode }) {
  return <main className="grid min-h-full place-items-center p-6">{children}</main>
}
