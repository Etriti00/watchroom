import { useEffect, useState } from 'react'
import {
  ChevronDown,
  Maximize,
  Smile,
  Mic,
  MicOff,
  MonitorUp,
  MonitorX,
  Pause,
  Play,
  Video,
  VideoOff,
  Volume2,
  VolumeX,
} from 'lucide-react'
import {
  REACTIONS,
  SPEEDS,
  type PlaybackState,
  type Reaction,
  type Speed,
} from '@watchroom/protocol'
import { expectedPosition } from '@watchroom/sync-core'
import type { RoomClient } from '@watchroom/client'
import { m, REACTION_EMOJI } from '../lib/messages'
import type { ActivePlayer } from './Stage'

export function formatTime(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(s / 3600)
  const mm = Math.floor((s % 3600) / 60)
  const ss = String(s % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(mm).padStart(2, '0')}:${ss}` : `${mm}:${ss}`
}

interface Props {
  client: RoomClient
  playback: PlaybackState
  player: ActivePlayer | null
  canControl: boolean
  volume: number
  setVolume: (v: number) => void
  call: { available: boolean; mic: boolean; cam: boolean; sharing: boolean }
  onMic: () => void
  onCam: () => void
  onShare: () => void
  onFullscreen: () => void
  onBlocked: () => void
}

export function ControlBar(p: Props) {
  const [pos, setPos] = useState(0)
  const [duration, setDuration] = useState(0)
  const [scrub, setScrub] = useState<number | null>(null)
  const [pendingPlay, setPendingPlay] = useState<boolean | null>(null)
  const seekable = p.playback.source?.kind === 'url' || p.playback.source?.kind === 'youtube'

  useEffect(() => {
    let raf = 0
    let last = 0
    const loop = (t: number) => {
      if (t - last > 200) {
        last = t
        setPos(
          p.player
            ? p.player.adapter.getPosition()
            : expectedPosition(p.playback, p.client.serverNow()),
        )
        const d = p.player?.video?.duration
        const dur = d && Number.isFinite(d) ? d * 1000 : (p.player?.adapter.getDuration?.() ?? 0)
        setDuration(dur)
      }
      raf = requestAnimationFrame(loop)
    }
    raf = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(raf)
  }, [p.player, p.playback, p.client])

  // Clear the optimistic play state once the room confirms it.
  useEffect(() => setPendingPlay(null), [p.playback.revision])

  const playing = pendingPlay ?? p.playback.playing
  const hasMedia = p.playback.mediaId !== null

  function togglePlay() {
    if (!p.canControl) return p.onBlocked()
    setPendingPlay(!playing)
    p.client.control(playing ? 'pause' : 'play')
  }

  const shown = scrub ?? pos
  const fill = duration > 0 ? Math.min(100, (shown / duration) * 100) : 0

  return (
    <div className="flex flex-col gap-1 border-t border-line bg-surface/95 px-3 pb-3 pt-1 backdrop-blur sm:px-4">
      {hasMedia && seekable && (
        <div className="flex items-center gap-2 sm:gap-3">
          <span className="w-11 text-right text-xs sm:w-14 tabular-nums text-fg-muted">
            {formatTime(shown)}
          </span>
          <input
            type="range"
            className="seek min-w-0 flex-1"
            aria-label="Seek"
            min={0}
            max={Math.max(1, duration)}
            step={1000}
            value={Math.min(shown, Math.max(1, duration))}
            style={{ ['--fill' as string]: `${fill}%` }}
            aria-valuetext={`${formatTime(shown)} of ${formatTime(duration)}`}
            disabled={!p.canControl}
            onChange={(e) => setScrub(Number(e.target.value))}
            onPointerUp={() => commitScrub()}
            onKeyUp={() => commitScrub()}
          />
          <span className="w-11 text-xs sm:w-14 tabular-nums text-fg-muted">
            {formatTime(duration)}
          </span>
          <SpeedSelect
            rate={p.playback.rate}
            canControl={p.canControl}
            onChange={(r) => p.client.setRate(r)}
          />
        </div>
      )}
      <div className="flex items-center gap-1 sm:gap-2">
        {hasMedia && p.playback.source?.kind !== 'tab' && (
          <IconButton
            label={playing ? 'Pause (Space)' : 'Play (Space)'}
            onClick={togglePlay}
            primary
          >
            {playing ? (
              <Pause className="size-5 fill-current" />
            ) : (
              <Play className="size-5 fill-current" />
            )}
          </IconButton>
        )}
        <div className="group flex items-center">
          <IconButton
            label={p.volume === 0 ? 'Unmute video' : 'Mute video'}
            onClick={() => p.setVolume(p.volume === 0 ? 1 : 0)}
          >
            {p.volume === 0 ? <VolumeX className="size-5" /> : <Volume2 className="size-5" />}
          </IconButton>
          <input
            type="range"
            aria-label={m.volume}
            className="seek hidden w-24 sm:block"
            min={0}
            max={1}
            step={0.05}
            value={p.volume}
            style={{ ['--fill' as string]: `${p.volume * 100}%` }}
            onChange={(e) => p.setVolume(Number(e.target.value))}
          />
        </div>
        <ReactionBar onReact={(e) => p.client.react(e)} />
        <div className="ml-auto flex items-center gap-1 sm:gap-2">
          {p.call.available && (
            <>
              <IconButton label={m.mic} onClick={p.onMic} active={p.call.mic}>
                {p.call.mic ? <Mic className="size-5" /> : <MicOff className="size-5" />}
              </IconButton>
              <IconButton label={m.camera} onClick={p.onCam} active={p.call.cam}>
                {p.call.cam ? <Video className="size-5" /> : <VideoOff className="size-5" />}
              </IconButton>
              <IconButton label={m.shareTab} onClick={p.onShare} active={p.call.sharing}>
                {p.call.sharing ? (
                  <MonitorX className="size-5" />
                ) : (
                  <MonitorUp className="size-5" />
                )}
              </IconButton>
            </>
          )}
          <IconButton label={m.fullscreen} onClick={p.onFullscreen}>
            <Maximize className="size-5" />
          </IconButton>
        </div>
      </div>
    </div>
  )

  function commitScrub() {
    if (scrub === null) return
    if (p.canControl) p.client.control('seek', scrub)
    else p.onBlocked()
    setScrub(null)
  }
}

function SpeedSelect(p: { rate: number; canControl: boolean; onChange: (r: Speed) => void }) {
  return (
    <div className="relative shrink-0">
      <select
        aria-label={m.speed}
        title={p.canControl ? m.speed : m.onlyHost}
        value={p.rate}
        disabled={!p.canControl}
        onChange={(e) => {
          const next = SPEEDS.find((s) => s === Number(e.target.value))
          if (next) p.onChange(next)
        }}
        className="h-11 cursor-pointer appearance-none rounded-full bg-surface-2 pl-3 pr-7 text-sm tabular-nums text-fg transition hover:bg-surface-3 disabled:cursor-not-allowed disabled:bg-transparent disabled:text-fg-muted disabled:opacity-100"
      >
        {SPEEDS.map((s) => (
          <option key={s} value={s}>{`${s}×`}</option>
        ))}
      </select>
      {p.canControl && (
        <ChevronDown
          className="pointer-events-none absolute right-2 top-1/2 size-4 -translate-y-1/2 text-fg-muted"
          aria-hidden
        />
      )}
    </div>
  )
}

function ReactionBar({ onReact }: { onReact: (e: Reaction) => void }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="relative">
      {/* Small screens: one button opens the reactions above the bar. */}
      <div className="md:hidden">
        <IconButton label={m.react} onClick={() => setOpen((o) => !o)} active={open}>
          <Smile className="size-5" />
        </IconButton>
      </div>
      <div
        className={`${open ? 'flex' : 'hidden'} absolute bottom-full left-0 mb-2 items-center rounded-full bg-surface-2 px-1 shadow-float md:static md:mb-0 md:flex md:shadow-none`}
        role="group"
        aria-label="Reactions"
        onKeyDown={(e) => e.key === 'Escape' && setOpen(false)}
      >
        {REACTIONS.slice(0, 6).map((e) => (
          <button
            key={e}
            onClick={() => onReact(e)}
            aria-label={`React ${e}`}
            className="grid size-11 place-items-center rounded-full text-lg transition hover:scale-125 hover:bg-surface-3 active:scale-95"
          >
            {REACTION_EMOJI[e]}
          </button>
        ))}
      </div>
    </div>
  )
}

export function IconButton({
  label,
  onClick,
  children,
  primary,
  active,
}: {
  label: string
  onClick: () => void
  children: React.ReactNode
  primary?: boolean
  active?: boolean
}) {
  return (
    <button
      onClick={onClick}
      aria-label={label}
      title={label}
      aria-pressed={active}
      className={`grid size-11 shrink-0 place-items-center rounded-full transition active:scale-95 ${
        primary
          ? 'text-accent-fg brand-gradient hover:brightness-110'
          : active
            ? 'bg-fg text-bg hover:opacity-90'
            : 'bg-surface-2 text-fg hover:bg-surface-3'
      }`}
    >
      {children}
    </button>
  )
}
