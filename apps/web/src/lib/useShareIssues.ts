import { useEffect, useState } from 'react'
import { BlackPictureDetector, captureIssues, type CaptureIssue } from '@watchroom/client'
import { m } from './messages'

/** Enough to tell black from a picture, cheap enough to run during a whole film. */
const SAMPLE_WIDTH = 64
const SAMPLE_HEIGHT = 36
const SAMPLE_EVERY_MS = 500
/** Picture and sound start separately, so a share is judged only after both had time to. */
const SETTLE_MS = 2000

function surfaceOf(track: MediaStreamTrack) {
  const { displaySurface } = track.getSettings()
  return displaySurface === 'browser' || displaySurface === 'window' || displaySurface === 'monitor'
    ? displaySurface
    : 'unknown'
}

/**
 * What guests cannot see or hear in the host's own share. The pictures are judged here, in the
 * host's browser, and kept nowhere.
 */
export function useShareIssues(track: MediaStreamTrack | null, hasAudio: boolean): CaptureIssue[] {
  const [black, setBlack] = useState<boolean | null>(null)
  const [settled, setSettled] = useState(false)

  useEffect(() => {
    if (!track) return
    const detector = new BlackPictureDetector()
    const canvas = document.createElement('canvas')
    canvas.width = SAMPLE_WIDTH
    canvas.height = SAMPLE_HEIGHT
    const picture = canvas.getContext('2d', { willReadFrequently: true })
    const video = document.createElement('video')
    video.muted = true
    video.srcObject = new MediaStream([track])
    // A share that ends right away aborts this; there is nothing to judge then.
    video.play().catch(() => {})
    const settle = setTimeout(() => setSettled(true), SETTLE_MS)
    const timer = setInterval(() => {
      if (!picture || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return
      picture.drawImage(video, 0, 0, SAMPLE_WIDTH, SAMPLE_HEIGHT)
      detector.add(performance.now(), picture.getImageData(0, 0, SAMPLE_WIDTH, SAMPLE_HEIGHT).data)
      setBlack(detector.verdict())
    }, SAMPLE_EVERY_MS)
    return () => {
      clearTimeout(settle)
      clearInterval(timer)
      video.srcObject = null
      setBlack(null)
      setSettled(false)
    }
  }, [track])

  const issues =
    track && settled ? captureIssues({ surface: surfaceOf(track), hasAudio, black }) : []

  // The host is usually looking at the shared tab, so the party tab's name carries the warning.
  const worst = issues[0]
  useEffect(() => {
    if (!worst) return
    const before = document.title
    document.title = `⚠ ${m.shareIssue[worst].title}`
    return () => {
      document.title = before
    }
  }, [worst])

  return issues
}
