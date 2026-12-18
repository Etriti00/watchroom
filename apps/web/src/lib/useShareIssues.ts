import { useEffect, useState } from 'react'
import { BlackPictureDetector, captureIssues, type CaptureIssue } from '@watchroom/client'

/** Enough to tell black from a picture, cheap enough to run during a whole film. */
const SAMPLE_WIDTH = 64
const SAMPLE_HEIGHT = 36
const SAMPLE_EVERY_MS = 500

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
    const timer = setInterval(() => {
      if (!picture || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return
      picture.drawImage(video, 0, 0, SAMPLE_WIDTH, SAMPLE_HEIGHT)
      detector.add(performance.now(), picture.getImageData(0, 0, SAMPLE_WIDTH, SAMPLE_HEIGHT).data)
      setBlack(detector.verdict())
    }, SAMPLE_EVERY_MS)
    return () => {
      clearInterval(timer)
      video.srcObject = null
      setBlack(null)
    }
  }, [track])

  return track ? captureIssues({ surface: surfaceOf(track), hasAudio, black }) : []
}
