import { useCallback, useEffect, useRef, useState } from 'react'
import type { FoundMedia, MediaEnd } from '@watchroom/protocol'
import { MediaEndedError, openTabVideo, watchFoundMedia, type TabVideo } from './mediaSource'

interface Share {
  /** Publishes the video to the party. False if it could not. */
  start: (v: TabVideo) => Promise<boolean>
  stop: () => Promise<unknown>
  /** A video that friends were watching stopped by itself, such as when its tab closed. */
  ended: (reason: MediaEnd) => void
}

/** Videos in this browser's other tabs, and the one being sent to the party. */
export function useTabVideos(enabled: boolean, share: Share) {
  const [found, setFound] = useState<FoundMedia[]>([])
  const [opening, setOpening] = useState<string | null>(null)
  const [active, setActive] = useState<FoundMedia | null>(null)
  const current = useRef<AbortController | null>(null)
  const latest = useRef(share)
  useEffect(() => {
    latest.current = share
  })

  useEffect(() => {
    if (!enabled) return
    const life = new AbortController()
    watchFoundMedia(setFound, life.signal)
    return () => {
      life.abort()
      setFound([])
    }
  }, [enabled])

  /** Lets go of the video, also while it is still connecting. Publishing is the caller's to stop. */
  const close = useCallback(() => {
    current.current?.abort()
    current.current = null
    setOpening(null)
    setActive(null)
  }, [])
  useEffect(() => close, [close])

  /** Null once friends get the video or the host changed their mind, otherwise why they do not. */
  const open = useCallback(
    async (media: FoundMedia): Promise<MediaEnd | 'cancelled' | null> => {
      close()
      const mine = new AbortController()
      current.current = mine
      setOpening(media.id)
      let ended: MediaEnd | null = null
      let published = false
      try {
        const video = await openTabVideo(media.id, mine.signal, (reason) => {
          ended = reason
          if (current.current !== mine) return
          close()
          // While it is being published, the code below cleans up.
          if (published) latest.current.ended(reason)
        })
        const ok = await latest.current.start(video)
        published = true
        if (current.current === mine && ok) {
          setActive(media)
          return null
        }
        // It ended or was cancelled in the meantime, and nothing else would take it down.
        if (current.current === null || current.current === mine) await latest.current.stop()
        if (current.current === mine) close()
        return ended ?? (ok ? 'cancelled' : 'unsupported')
      } catch (err) {
        if (current.current === mine) close()
        if (err instanceof MediaEndedError) return err.reason
        if (err instanceof DOMException && err.name === 'AbortError') return 'cancelled'
        throw err
      } finally {
        if (current.current === mine) setOpening(null)
      }
    },
    [close],
  )

  return { found, opening, active, open, close }
}
