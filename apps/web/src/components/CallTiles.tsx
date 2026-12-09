import { useEffect, useRef } from 'react'
import { MicOff } from 'lucide-react'
import type { Member } from '@watchroom/protocol'
import type { CallTile } from '../lib/useCall'
import { Avatar } from './SidePanel'

/** Camera strip. Only shows people with a camera on, or who are speaking. */
export function CallTiles({ tiles, members }: { tiles: CallTile[]; members: Member[] }) {
  const names = new Map(members.map((x) => [x.id, x.name]))
  const visible = tiles.filter((t) => t.camera || t.speaking || t.micOn).slice(0, 8)
  if (visible.length === 0) return null
  return (
    <div
      className="flex gap-2 overflow-x-auto border-b border-line bg-surface p-2"
      aria-label="Call"
    >
      {visible.map((t) => (
        <Tile key={t.identity} tile={t} name={names.get(t.identity) ?? 'Guest'} />
      ))}
    </div>
  )
}

function Tile({ tile, name }: { tile: CallTile; name: string }) {
  const ref = useRef<HTMLVideoElement>(null)
  useEffect(() => {
    const el = ref.current
    if (!el || !tile.camera) return
    tile.camera.attach(el)
    return () => {
      tile.camera?.detach(el)
    }
  }, [tile.camera])
  return (
    <figure
      className={`relative aspect-video w-36 shrink-0 overflow-hidden rounded-xl bg-surface-3 transition ${
        tile.speaking ? 'ring-2 ring-success' : 'ring-1 ring-line'
      }`}
    >
      {tile.camera ? (
        <video
          ref={ref}
          muted={tile.isLocal}
          autoPlay
          playsInline
          className={`h-full w-full object-cover ${tile.isLocal ? '-scale-x-100' : ''}`}
        />
      ) : (
        <div className="grid h-full place-items-center">
          <Avatar name={name} size="lg" />
        </div>
      )}
      <figcaption className="absolute inset-x-1 bottom-1 flex items-center gap-1 truncate rounded-md bg-black/55 px-1.5 py-0.5 text-[11px] text-white">
        {!tile.micOn && <MicOff className="size-3" aria-label="Muted" />}
        {name}
        {tile.isLocal && ' (you)'}
      </figcaption>
    </figure>
  )
}
