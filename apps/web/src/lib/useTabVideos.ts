import { useCallback, useEffect, useRef, useState } from 'react'
import type { FoundMedia, MediaEnd } from '@watchroom/protocol'
import { MediaEndedError, openTabVideo, watchFoundMedia, type TabVideo } from './mediaSource'

/**
 * Videos in this browser's other tabs, and the one being sent to the party. `send` publishes it;
 * `onEnd` runs when it stops by itself, such as when its tab is closed.
 */
export function useTabVideos(
  enabled: boolean,
  send: (v: TabVideo) => Promise<boolean>,
  onEnd: (reason: MediaEnd) => void,
) {
  const [found, setFound] = useState<FoundMedia[]>([])
  const [opening, setOpening] = useState<number | null>(null)
  const [active, setActive] = useState(false)
  const current = useRef<TabVideo | null>(null)
  const latest = useRef({ send, onEnd })
  useEffect(() => {
    latest.current = { send, onEnd }
  })

  useEffect(() => {
    if (!enabled) return
    const stop = watchFoundMedia(setFound)
    return () => {
      stop()
      setFound([])
    }
  }, [enabled])

  const close = useCallback(() => {
    current.current?.close()
    current.current = null
    setActive(false)
  }, [])
  useEffect(() => close, [close])

  /** Null once friends get the video, otherwise why they do not. */
  const open = useCallback(
    async (tabId: number): Promise<MediaEnd | null> => {
      setOpening(tabId)
      try {
        close()
        const video = await openTabVideo(tabId, (reason) => {
          close()
          latest.current.onEnd(reason)
        })
        current.current = video
        if (!(await latest.current.send(video))) {
          close()
          return 'unsupported'
        }
        // It may have ended while it was being published.
        if (current.current !== video) return 'gone'
        setActive(true)
        return null
      } catch (err) {
        if (err instanceof MediaEndedError) return err.reason
        throw err
      } finally {
        setOpening(null)
      }
    },
    [close],
  )

  return { found, opening, active, open, close }
}
