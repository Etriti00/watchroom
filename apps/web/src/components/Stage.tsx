import { useEffect, useRef, useState, type FormEvent } from 'react'
import {
  AlertTriangle,
  Clapperboard,
  ExternalLink,
  Link2,
  MonitorUp,
  Puzzle,
  Sparkles,
  Users,
} from 'lucide-react'
import {
  classifyUrl,
  type FoundMedia,
  type MediaSource,
  type PlaybackState,
  type Reaction,
} from '@watchroom/protocol'
import {
  Html5Adapter,
  bindPlayer,
  mediaIdForUrl,
  type CaptureIssue,
  type RoomClient,
} from '@watchroom/client'
import type { PlayerAdapter } from '@watchroom/sync-core'
import type { VideoTrack, RemoteTrack } from 'livekit-client'
import { m, REACTION_EMOJI } from '../lib/messages'
import { consent } from '../lib/storage'
import { useToast } from '../lib/toast'
import { YouTubeAdapter } from '../player/youtube'

export interface ActivePlayer {
  adapter: PlayerAdapter & { getDuration?: () => number; setVolume?: (v: number) => void }
  video?: HTMLVideoElement
  /** Frees resources the player owns (for example an hls.js instance). */
  release?: () => void
}

interface StageProps {
  roomId: string
  client: RoomClient
  playback: PlaybackState
  canControl: boolean
  onPlayer: (p: ActivePlayer | null) => void
  volume: number
  screen: { identity: string; video: VideoTrack; audio: RemoteTrack | null } | null
  sharing: boolean
  /** This person's tab is the party's source, even if it is not being shared right now. */
  ownShare: boolean
  shareIssues: CaptureIssue[]
  onShareTab: () => void
  /** Videos in this person's other tabs. */
  found: FoundMedia[]
  openingId: string | null
  /** The video being shared, when it is not a whole tab. */
  sharedVideo: FoundMedia | null
  onPlayFound: (media: FoundMedia) => void
  isHost: boolean
  callReady: boolean
  extension: string | null
  onUseExtension: () => void
  memberCount: number
}

export function Stage(p: StageProps) {
  // After stopping, the host picks what is next instead of waiting for their own share.
  const stopped = p.ownShare && !p.sharing
  const src = stopped ? null : p.playback.source
  return (
    <div
      className={`theater relative flex h-full w-full justify-center bg-black ${
        src === null
          ? 'items-start overflow-y-auto sm:items-center'
          : 'items-center overflow-hidden'
      }`}
    >
      {src === null && <SourcePicker {...p} stopped={stopped} />}
      {src?.kind === 'url' && <UrlPlayer key={src.url} source={src} {...p} />}
      {src?.kind === 'youtube' && <YouTubePlayer key={src.videoId} source={src} {...p} />}
      {src?.kind === 'tab' && <TabView {...p} />}
      {src?.kind === 'site' && <SitePanel source={src} title={p.playback.mediaTitle} />}
      <Reactions client={p.client} />
    </div>
  )
}

// ------------------------------------------------------------------ players

function useBoundPlayer(
  client: RoomClient,
  make: () => Promise<ActivePlayer | null>,
  onPlayer: (p: ActivePlayer | null) => void,
  deps: unknown[],
) {
  const toast = useToast()
  const [needsClick, setNeedsClick] = useState(false)
  const unlockRef = useRef<(() => Promise<void>) | null>(null)
  useEffect(() => {
    let disposed = false
    let cleanup: (() => void) | null = null
    void make().then((active) => {
      if (!active) return
      if (disposed) {
        active.release?.()
        return
      }
      const bound = bindPlayer(client, active.adapter, {
        onBlocked: () => toast(m.onlyHost, 'warning'),
        onAutoplayBlocked: () => setNeedsClick(true),
      })
      unlockRef.current = () => bound.session.unlock()
      onPlayer(active)
      cleanup = () => {
        bound.dispose()
        active.release?.()
        onPlayer(null)
      }
    })
    return () => {
      disposed = true
      cleanup?.()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps)
  const overlay = needsClick ? (
    <AutoplayOverlay
      onClick={() => {
        setNeedsClick(false)
        void unlockRef.current?.()
      }}
    />
  ) : null
  return overlay
}

function UrlPlayer(p: StageProps & { source: Extract<MediaSource, { kind: 'url' }> }) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const origin = new URL(p.source.url).origin
  const [allowed, setAllowed] = useState(() => consent.has(p.roomId, origin))
  const [error, setError] = useState(false)

  const overlay = useBoundPlayer(
    p.client,
    async () => {
      const video = videoRef.current
      if (!video || !allowed) return null
      const isHls = /\.m3u8($|\?)/i.test(p.source.url)
      const Hls =
        isHls && !video.canPlayType('application/vnd.apple.mpegurl')
          ? (await import('hls.js')).default
          : null
      let release: (() => void) | undefined
      if (Hls?.isSupported()) {
        const hls = new Hls({ lowLatencyMode: false })
        hls.on(Hls.Events.ERROR, (_e, d) => d.fatal && setError(true))
        hls.loadSource(p.source.url)
        hls.attachMedia(video)
        release = () => hls.destroy()
      } else {
        video.src = p.source.url
      }
      video.onerror = () => setError(true)
      return {
        adapter: new Html5Adapter(video, 'webplayer'),
        video,
        ...(release ? { release } : {}),
      }
    },
    p.onPlayer,
    [allowed, p.source.url],
  )

  useEffect(() => {
    if (videoRef.current) videoRef.current.volume = p.volume
  }, [p.volume])

  if (!allowed) {
    return (
      <Card>
        <h2 className="text-xl font-semibold">{m.consentTitle(new URL(p.source.url).host)}</h2>
        <p className="mt-2 text-fg-muted">{m.consentBody}</p>
        <button
          className="mt-6 h-11 rounded-full px-6 font-semibold text-accent-fg brand-gradient"
          onClick={() => {
            consent.grant(p.roomId, origin)
            setAllowed(true)
          }}
        >
          {m.allow}
        </button>
      </Card>
    )
  }
  return (
    <>
      <video
        ref={videoRef}
        className="h-full w-full object-contain"
        playsInline
        preload="auto"
        data-testid="room-video"
      />
      {error && (
        <div className="absolute inset-x-6 top-6">
          <Card tone="danger">{m.linkError}</Card>
        </div>
      )}
      {overlay}
    </>
  )
}

function YouTubePlayer(p: StageProps & { source: Extract<MediaSource, { kind: 'youtube' }> }) {
  const hostRef = useRef<HTMLDivElement>(null)
  const adapterRef = useRef<YouTubeAdapter | null>(null)
  const overlay = useBoundPlayer(
    p.client,
    async () => {
      const host = hostRef.current
      if (!host) return null
      const el = document.createElement('div')
      host.replaceChildren(el)
      const a = await YouTubeAdapter.create(el, p.source.videoId)
      adapterRef.current = a
      a.setVolume(p.volume)
      return { adapter: a }
    },
    p.onPlayer,
    [p.source.videoId],
  )
  useEffect(() => () => adapterRef.current?.dispose(), [])
  useEffect(() => adapterRef.current?.setVolume(p.volume), [p.volume])
  return (
    <>
      <div ref={hostRef} className="h-full w-full [&>iframe]:h-full [&>iframe]:w-full" />
      {/* Clicks go to our controls, not the embed, so every action is synchronized. */}
      <div className="absolute inset-0" aria-hidden />
      {overlay}
    </>
  )
}

/** For when a focused button disappeared. Never takes the focus from something else. */
function focusIfLost(el: HTMLElement | null): void {
  const focused = document.activeElement
  if (!focused || focused === document.body) el?.focus()
}

function TabView(p: StageProps) {
  const ref = useRef<HTMLVideoElement>(null)
  const audioRef = useRef<HTMLAudioElement>(null)
  const [idle, setIdle] = useState(false)
  useEffect(() => {
    p.client.status('ready', 'in_sync', 0, Math.round(p.client.clock.rtt))
  }, [p.client])
  useEffect(() => {
    const el = ref.current
    if (!el || !p.screen) return
    p.screen.video.attach(el)
    return () => {
      p.screen?.video.detach(el)
    }
  }, [p.screen])
  useEffect(() => {
    const el = audioRef.current
    if (!el || !p.screen?.audio) return
    p.screen.audio.attach(el)
    return () => {
      p.screen?.audio?.detach(el)
    }
  }, [p.screen])
  useEffect(() => {
    if (ref.current) ref.current.volume = p.volume
    if (audioRef.current) audioRef.current.volume = p.volume
  }, [p.volume, p.screen])

  // Cinema mode: hide the cursor after 3 s without movement. The screen object is a new one after
  // every chat message or speaker change, so it must not restart the timer.
  const watching = !p.sharing && p.screen !== null
  useEffect(() => {
    if (!watching) return
    let timer: ReturnType<typeof setTimeout>
    const reset = () => {
      setIdle(false)
      clearTimeout(timer)
      timer = setTimeout(() => setIdle(true), 3000)
    }
    reset()
    window.addEventListener('pointermove', reset)
    window.addEventListener('pointerdown', reset)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('pointermove', reset)
      window.removeEventListener('pointerdown', reset)
    }
  }, [watching])

  // The button that started the share is gone, so keyboard and screen reader users continue here.
  const sharingTitle = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    if (p.sharing) focusIfLost(sharingTitle.current)
  }, [p.sharing])

  if (p.sharing) {
    // One at a time: without a picture, sound does not matter yet.
    const issue = p.shareIssues[0]
    return (
      <Card>
        <MonitorUp className="mx-auto size-8 text-accent" aria-hidden />
        <h2 ref={sharingTitle} tabIndex={-1} className="mt-3 text-xl font-semibold outline-none">
          {p.sharedVideo ? m.sharingVideo : m.sharing}
        </h2>
        {p.sharedVideo && <p className="mt-2 font-medium break-words">{titleOf(p.sharedVideo)}</p>}
        <p className="mt-2 text-fg-muted">{p.sharedVideo ? m.sharingVideoHelp : m.headphones}</p>
        <div role="status">
          {issue && (
            <div className="mt-4 flex gap-3 rounded-control border border-warning p-4 text-left">
              <AlertTriangle className="mt-0.5 size-5 shrink-0 text-warning" aria-hidden />
              <div>
                <p className="font-semibold">{m.shareIssue[issue].title}</p>
                <p className="mt-1 text-sm text-fg-muted">{m.shareIssue[issue].help}</p>
                {issue === 'black_picture' && !p.extension && (
                  <p className="mt-1 text-sm text-fg-muted">{m.extensionMissing}</p>
                )}
              </div>
            </div>
          )}
        </div>
        {(issue || p.sharedVideo) && (
          <div className="mt-4 flex flex-wrap justify-center gap-3">
            {issue === 'black_picture' && p.extension && (
              <button
                onClick={p.onUseExtension}
                className="h-11 rounded-control px-5 font-semibold text-accent-fg brand-gradient"
              >
                {m.useExtension}
              </button>
            )}
            <button
              onClick={p.onShareTab}
              className="h-11 rounded-control border border-line px-5 font-semibold hover:border-accent"
            >
              {m.stopSharing}
            </button>
          </div>
        )}
      </Card>
    )
  }
  if (!p.screen) return <Card>{m.waitingForShare}…</Card>
  return (
    <div className={`h-full w-full${idle ? ' cursor-none' : ''}`}>
      <video
        ref={ref}
        className="h-full w-full object-contain"
        autoPlay
        playsInline
        data-testid="tab-video"
      />
      <audio ref={audioRef} autoPlay />
    </div>
  )
}

const SITE_NAMES: Record<string, string> = {
  netflix: 'Netflix',
  youtube: 'YouTube',
  disney: 'Disney+',
  prime: 'Prime Video',
  hulu: 'Hulu',
  max: 'Max',
  crunchyroll: 'Crunchyroll',
  page: 'the web',
}

const SITE_HOSTS = [
  'netflix.com',
  'youtube.com',
  'disneyplus.com',
  'primevideo.com',
  'amazon.com',
  'hulu.com',
  'max.com',
  'crunchyroll.com',
]

function SitePanel({
  source,
  title,
}: {
  source: Extract<MediaSource, { kind: 'site' }>
  title: string | null
}) {
  const name = SITE_NAMES[source.site] ?? source.site
  let safeUrl: string | null = null
  try {
    const u = new URL(source.url)
    const host = u.hostname.replace(/^www\./, '')
    if (u.protocol === 'https:' && SITE_HOSTS.some((h) => host === h || host.endsWith(`.${h}`)))
      safeUrl = u.toString()
  } catch {
    safeUrl = null
  }
  return (
    <Card>
      <Puzzle className="mx-auto size-8 text-accent" aria-hidden />
      <h2 className="mt-3 text-xl font-semibold">{m.playingOnSite(name)}</h2>
      {title && <p className="mt-1 text-lg">{title}</p>}
      <p className="mt-2 text-fg-muted">{m.siteHelp}</p>
      {safeUrl && (
        <a
          href={safeUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-6 inline-flex h-11 items-center gap-2 rounded-full px-6 font-semibold text-accent-fg brand-gradient"
        >
          {m.openOnSite(name)} <ExternalLink className="size-4" aria-hidden />
        </a>
      )}
    </Card>
  )
}

// ------------------------------------------------------------------ source picker

function SourcePicker(p: StageProps & { stopped: boolean }) {
  const toast = useToast()
  const title = useRef<HTMLHeadingElement>(null)
  // The button that stopped the share is gone, so keyboard users continue here. A share can also end
  // by itself while the host types in the chat; taking the focus would turn letters into shortcuts.
  useEffect(() => {
    if (p.stopped) focusIfLost(title.current)
  }, [p.stopped])
  const [url, setUrl] = useState('')
  const [err, setErr] = useState<string | null>(null)

  async function submit(e: FormEvent) {
    e.preventDefault()
    const c = classifyUrl(url)
    if ('error' in c) {
      setErr(c.error)
      return
    }
    setErr(null)
    if (c.kind === 'youtube') {
      p.client.load({ mediaId: `youtube:${c.videoId}`, title: 'YouTube video', source: c })
    } else if (c.kind === 'url') {
      consent.grant(p.roomId, new URL(c.url).origin)
      const name = fileNameOf(c.url)
      p.client.load({ mediaId: await mediaIdForUrl(c.url), title: name.slice(0, 120), source: c })
    }
  }

  if (!p.canControl) {
    return (
      <Card>
        <Sparkles className="mx-auto size-8 text-accent" aria-hidden />
        <h2 className="mt-3 text-xl font-semibold">{m.pickTitle}</h2>
        <p className="mt-2 text-fg-muted">The host is picking something to watch.</p>
      </Card>
    )
  }

  return (
    <div className="w-full max-w-2xl px-6">
      <div className="animate-pop">
        {p.memberCount <= 1 && (
          <p className="mb-4 flex items-center justify-center gap-2 text-sm text-fg-muted">
            <Users className="size-4" aria-hidden /> {m.emptyRoomTitle}. {m.emptyRoomBody}
          </p>
        )}
        <h2 ref={title} tabIndex={-1} className="text-center text-2xl font-semibold outline-none">
          {m.pickTitle}
        </h2>
        <p className="mt-1 text-center text-fg-muted">{m.pickBody}</p>
        {p.isHost && <FoundVideos {...p} />}
        <form onSubmit={submit} noValidate className="mt-8">
          <label
            htmlFor="source-url"
            className="mb-1.5 flex items-center gap-2 text-sm font-medium"
          >
            <Link2 className="size-4" aria-hidden /> {m.pasteLink}
          </label>
          <div className="flex gap-2">
            <input
              id="source-url"
              type="url"
              inputMode="url"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://www.youtube.com/watch?v=…"
              aria-describedby="source-help"
              aria-invalid={err !== null}
              className="h-12 min-w-0 flex-1 rounded-control border border-line bg-surface px-4 focus:border-accent"
            />
            <button
              type="submit"
              className={`h-12 rounded-control px-6 font-semibold ${
                // One main button: a found video is the quicker choice.
                p.isHost && p.found.some((f) => f.kind === 'video' && !f.encrypted)
                  ? 'border border-line hover:border-accent'
                  : 'text-accent-fg brand-gradient'
              }`}
            >
              {m.play}
            </button>
          </div>
          <p
            id="source-help"
            className={`mt-1.5 text-sm ${err ? 'text-danger' : 'text-fg-subtle'}`}
          >
            {err ?? m.pasteHelp}
          </p>
        </form>
        <div className="mt-6 grid gap-3 sm:grid-cols-2">
          <button
            onClick={p.onShareTab}
            disabled={!p.callReady}
            className="rounded-card border border-line bg-surface p-4 text-left transition hover:border-accent disabled:opacity-50"
          >
            <MonitorUp className="size-5 text-accent" aria-hidden />
            <span className="mt-2 block font-semibold">{m.shareTab}</span>
            <span className="mt-1 block text-sm text-fg-muted">
              {p.callReady ? m.shareTabHelp : m.callUnavailable}
            </span>
          </button>
          <button
            onClick={() => (p.extension ? p.onUseExtension() : toast(m.extensionMissing, 'info'))}
            className="rounded-card border border-line bg-surface p-4 text-left transition hover:border-accent"
          >
            <Puzzle className="size-5 text-accent" aria-hidden />
            <span className="mt-2 block font-semibold">{m.useSites}</span>
            <span className="mt-1 block text-sm text-fg-muted">
              {p.extension ? m.extensionReady : m.useSitesHelp}
            </span>
          </button>
        </div>
      </div>
    </div>
  )
}

const titleOf = (f: FoundMedia) => f.title || f.site

function FoundVideos(p: StageProps) {
  const heading = useRef<HTMLHeadingElement>(null)
  const videos = p.found.filter((f) => f.kind === 'video')
  const opening = videos.find((f) => f.id === p.openingId)
  const ids = videos.map((f) => f.id).join(' ')
  const hadFocus = useRef(false)
  useEffect(() => {
    if (hadFocus.current) focusIfLost(heading.current)
  }, [ids])

  return (
    <section
      aria-labelledby="found-title"
      className="mt-8"
      onFocus={() => (hadFocus.current = true)}
      // A removed element gets no blur event in every browser, so only a real move counts.
      onBlur={(e) => {
        if (e.relatedTarget) hadFocus.current = false
      }}
    >
      <h3
        id="found-title"
        ref={heading}
        tabIndex={-1}
        className="flex items-center gap-2 text-sm font-medium outline-none"
      >
        <Clapperboard className="size-4" aria-hidden /> {m.foundTitle}
      </h3>
      <p role="status" className="sr-only">
        {opening ? m.openingFoundStatus(titleOf(opening)) : m.foundCount(videos.length)}
      </p>
      {videos.length === 0 && (
        <p className="mt-1.5 text-sm text-fg-subtle">
          {p.extension ? m.foundNone : m.foundNeedsExtension}
        </p>
      )}
      <ul className="mt-2 grid gap-2">
        {videos.map((f) => {
          const ready = p.callReady && p.openingId === null
          return (
            <li
              key={f.id}
              className="flex flex-wrap items-center gap-3 rounded-card border border-line bg-surface p-4"
            >
              <div className="min-w-0 flex-1 basis-56">
                <p className="line-clamp-2 font-semibold break-words" title={titleOf(f)}>
                  {titleOf(f)}
                </p>
                {/* Never cut short: the end of a host name says whose site it is. */}
                <p className="mt-0.5 text-sm break-all">
                  {f.site}
                  {f.player !== null && ` · ${m.foundPlayer(f.player)}`}
                </p>
                <p className="mt-0.5 text-sm text-fg-muted">
                  {f.encrypted
                    ? f.ownAccounts
                      ? m.foundOwnAccounts
                      : m.foundUnsupported
                    : p.callReady
                      ? m.foundHelp
                      : m.callUnavailable}
                </p>
              </div>
              {!f.encrypted && (
                <button
                  onClick={() => ready && p.onPlayFound(f)}
                  // Not disabled, which would drop the focus while connecting.
                  aria-disabled={!ready}
                  aria-label={`${p.openingId === f.id ? m.openingFound : m.playFound}: ${titleOf(f)}, ${f.site}`}
                  className="h-11 rounded-control px-5 font-semibold text-accent-fg brand-gradient aria-disabled:opacity-50"
                >
                  {p.openingId === f.id ? m.openingFound : m.playFound}
                </button>
              )}
            </li>
          )
        })}
      </ul>
    </section>
  )
}

// ------------------------------------------------------------------ overlays

function AutoplayOverlay({ onClick }: { onClick: () => void }) {
  return (
    <div className="absolute inset-0 grid place-items-center bg-black/60 backdrop-blur-sm">
      <div className="text-center">
        <button
          autoFocus
          onClick={onClick}
          className="h-14 rounded-full px-8 text-lg font-semibold text-accent-fg brand-gradient shadow-glow"
        >
          {m.joinShow}
        </button>
        <p className="mt-3 text-sm text-fg-muted">{m.joinShowHelp}</p>
      </div>
    </div>
  )
}

interface Floating {
  id: number
  e: Reaction
  left: number
  drift: number
}

function Reactions({ client }: { client: RoomClient }) {
  const [items, setItems] = useState<Floating[]>([])
  useEffect(
    () =>
      client.onReaction(({ e }) => {
        const id = Math.random()
        setItems((xs) => [
          ...xs.slice(-30),
          { id, e, left: 8 + Math.random() * 84, drift: (Math.random() - 0.5) * 80 },
        ])
        setTimeout(() => setItems((xs) => xs.filter((x) => x.id !== id)), 2500)
      }),
    [client],
  )
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-0 h-72" aria-hidden>
      {items.map((x) => (
        <span
          key={x.id}
          className="animate-float-up absolute bottom-4 text-4xl drop-shadow-lg"
          data-testid="reaction"
          style={{ left: `${x.left}%`, ['--drift' as string]: `${x.drift}px` }}
        >
          {REACTION_EMOJI[x.e]}
        </span>
      ))}
    </div>
  )
}

function Card({ children, tone }: { children: React.ReactNode; tone?: 'danger' }) {
  return (
    <div
      className={`animate-pop mx-6 max-w-md rounded-card border p-8 text-center shadow-float ${
        tone === 'danger' ? 'border-danger/50 bg-surface text-fg' : 'border-line bg-surface'
      }`}
    >
      {children}
    </div>
  )
}

/** A readable title for a pasted link: the decoded file name, or the host for odd paths. */
function fileNameOf(url: string): string {
  const u = new URL(url)
  const last = u.pathname.split('/').pop() ?? ''
  try {
    return decodeURIComponent(last) || u.host
  } catch {
    // A malformed escape such as %E0%A4 is not decodable; show it as typed.
    return last || u.host
  }
}
