import { afterEach, describe, expect, it, vi } from 'vitest'
import { Html5Adapter } from '../src/html5-adapter'

type FrameMeta = { mediaTime: number; expectedDisplayTime?: number }
type FrameCallback = (now: number, meta: FrameMeta) => void

/** Just enough of a playing video element for the adapter's frame clock. */
function fakeVideo() {
  let pending: FrameCallback | null = null
  const video = {
    currentTime: 0,
    paused: false,
    seeking: false,
    playbackRate: 1,
    requestVideoFrameCallback(cb: FrameCallback): number {
      pending = cb
      return 1
    },
    cancelVideoFrameCallback(): void {
      pending = null
    },
  }
  const presentFrame = (now: number, meta: FrameMeta): void => {
    const cb = pending
    pending = null
    cb?.(now, meta)
  }
  return { video, presentFrame }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Html5Adapter position', () => {
  it('extrapolates from when the frame was shown, not from when its callback ran', () => {
    // Regression: the adapter used to stamp each frame with the time its callback ran. A
    // callback that runs a vsync late made the position read about 17 ms behind on some
    // ticks and not others, which made the drift controller hunt around a tight deadband.
    const clock = vi.spyOn(performance, 'now')
    const { video, presentFrame } = fakeVideo()
    const adapter = new Html5Adapter(video as unknown as HTMLVideoElement)

    // The frame for media time 10.000 s is shown at 1000 ms; its callback runs at 1017 ms.
    clock.mockReturnValue(1017)
    presentFrame(1017, { mediaTime: 10, expectedDisplayTime: 1000 })

    // 30 ms after it was shown, the video is at 10.030 s.
    clock.mockReturnValue(1030)
    video.currentTime = 10.03
    expect(adapter.getPosition()).toBeCloseTo(10_030, 3)
  })

  it('falls back to the callback time when the browser gives no display time', () => {
    const clock = vi.spyOn(performance, 'now')
    const { video, presentFrame } = fakeVideo()
    const adapter = new Html5Adapter(video as unknown as HTMLVideoElement)

    clock.mockReturnValue(1017)
    presentFrame(1017, { mediaTime: 10 })

    clock.mockReturnValue(1030)
    video.currentTime = 10.013
    expect(adapter.getPosition()).toBeCloseTo(10_013, 3)
  })
})
