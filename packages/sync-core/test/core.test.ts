import { describe, expect, it } from 'vitest'
import type { PlaybackState } from '@watchroom/protocol'
import {
  ClockEstimator,
  DriftController,
  applyControl,
  classifySync,
  computeLead,
  expectedPosition,
  initialState,
  waitDecision,
} from '../src/index.js'

const loaded = (): PlaybackState => ({
  ...initialState(),
  mediaId: 'url:0123456789abcdef',
  source: { kind: 'url', url: 'https://example.com/a.mp4' },
})

describe('expectedPosition', () => {
  it('stays put while paused', () => {
    expect(expectedPosition({ ...loaded(), position: 5000 }, 99_999)).toBe(5000)
  })
  it('advances with rate while playing', () => {
    const s = { ...loaded(), playing: true, position: 1000, serverTimeAtPosition: 10_000, rate: 1 }
    expect(expectedPosition(s, 12_000)).toBe(3000)
  })
  it('does not go backwards before a scheduled start', () => {
    const s = { ...loaded(), playing: true, position: 1000, serverTimeAtPosition: 10_000 }
    expect(expectedPosition(s, 9_000)).toBe(1000)
  })
})

describe('applyControl', () => {
  it('play schedules from the paused position and bumps revision', () => {
    const s = applyControl({ ...loaded(), position: 4200 }, { a: 'play' }, 50_000)
    expect(s).toMatchObject({
      playing: true,
      position: 4200,
      serverTimeAtPosition: 50_000,
      revision: 1,
    })
  })
  it('pause captures the position at the effective time', () => {
    const playing = { ...loaded(), playing: true, position: 0, serverTimeAtPosition: 1000 }
    expect(applyControl(playing, { a: 'pause' }, 3500)).toMatchObject({
      playing: false,
      position: 2500,
    })
  })
  it('pause while paused is a no op', () => {
    expect(applyControl(loaded(), { a: 'pause' }, 10)).toBeNull()
  })
  it('play without media is a no op', () => {
    expect(applyControl(initialState(), { a: 'play' }, 10)).toBeNull()
  })
  it('seek keeps playing flag and clamps at zero', () => {
    const playing = { ...loaded(), playing: true }
    expect(applyControl(playing, { a: 'seek', p: -5 }, 10)).toMatchObject({
      playing: true,
      position: 0,
    })
  })
  it('load resets playback', () => {
    const s = applyControl(
      { ...loaded(), playing: true, position: 9000 },
      {
        a: 'load',
        mediaId: 'youtube:dQw4w9WgXcQ',
        title: 'x',
        source: { kind: 'youtube', videoId: 'dQw4w9WgXcQ' },
      },
      100,
    )
    expect(s).toMatchObject({
      mediaId: 'youtube:dQw4w9WgXcQ',
      playing: false,
      position: 0,
      rate: 1,
    })
  })
})

describe('computeLead', () => {
  it('has a floor of 120 ms', () => expect(computeLead([])).toBe(120))
  it('adds a margin to the worst one way delay', () => expect(computeLead([30, 150])).toBe(190))
  it('is capped at 500 ms', () => expect(computeLead([900])).toBe(500))
})

describe('ClockEstimator', () => {
  it('recovers a known offset despite asymmetric outliers', () => {
    const trueOffset = 5000
    const c = new ClockEstimator()
    const rtts = [40, 42, 300, 41, 45, 250, 43, 44]
    let t = 1000
    for (const rtt of rtts) {
      const s = t + trueOffset + rtt / 2
      c.addSample(t, s, t + rtt)
      t += 60
    }
    c.update()
    expect(Math.abs(c.offset - trueOffset)).toBeLessThan(2)
  })
  it('requires confirmation before stepping by a large amount', () => {
    const c = new ClockEstimator()
    c.addSample(0, 100, 10)
    c.update()
    const before = c.offset
    c.reset()
    c.addSample(0, 100, 10)
    c.update()
    expect(c.offset).toBe(before)
  })
  it('replaces the welcome seed with the first real burst on a slow network', () => {
    // Regression: the seed used to be a zero RTT sample that outranked every real one.
    const trueOffset = 5000
    const oneWay = 50
    const c = new ClockEstimator()
    c.seed(1000 + trueOffset, 1000 + oneWay) // the welcome arrives one way late
    let t = 2000
    for (let i = 0; i < 8; i++) {
      c.addSample(t, t + trueOffset + oneWay, t + 2 * oneWay)
      t += 60
    }
    c.update()
    expect(Math.abs(c.offset - trueOffset)).toBeLessThan(2)
    expect(c.rtt).toBe(2 * oneWay)
  })
  it('replaces an offset from a stalled round trip at once when a much faster one disagrees', () => {
    // Regression: a busy page answered the first burst ping after 731 ms, the offset was set
    // 365 ms wrong from that one sample, and fixing it needed two steady updates (about 22 s).
    const trueOffset = 5000
    const c = new ClockEstimator()
    c.addSample(0, 10 + trueOffset, 731)
    c.update()
    expect(Math.abs(c.offset - trueOffset)).toBeGreaterThan(300)
    let t = 800
    for (let i = 0; i < 7; i++) {
      c.addSample(t, t + 13 + trueOffset, t + 26)
      t += 60
    }
    c.update()
    expect(Math.abs(c.offset - trueOffset)).toBeLessThan(2)
  })
  it('still asks for confirmation before a large step from a similar round trip', () => {
    const c = new ClockEstimator()
    for (let i = 0; i < 4; i++) c.addSample(i * 60, i * 60 + 20 + 5000, i * 60 + 40)
    c.update()
    expect(c.offset).toBe(5000)
    // Push all 16 old samples out of the window: same round trip, new offset.
    for (let i = 0; i < 16; i++)
      c.addSample(1000 + i * 60, 1000 + i * 60 + 20 + 5100, 1000 + i * 60 + 40)
    c.update()
    expect(c.offset).toBe(5000)
    c.update()
    expect(c.offset).toBe(5100)
  })
  it('reports the 95th percentile round trip, not the minimum', () => {
    const c = new ClockEstimator()
    const rtts = [40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 180]
    rtts.forEach((rtt, i) => c.addSample(i * 60, i * 60 + rtt / 2, i * 60 + rtt))
    expect(c.rtt).toBe(180)
  })
})

describe('DriftController', () => {
  it('ignores small drift', () => {
    expect(new DriftController('continuous').step(1015, 1000, 0)).toEqual({ kind: 'none' })
  })
  it('leaves drift under 40 ms alone, since starting a rate change costs more than that', () => {
    // Leaving rate 1 makes an HTML5 player lose 30 to 50 ms at once (issue #2), so correcting
    // a viewer 35 ms behind would first leave it further behind.
    expect(new DriftController('continuous').step(1035, 1000, 0)).toEqual({ kind: 'none' })
    expect(new DriftController('continuous').step(965, 1000, 0)).toEqual({ kind: 'none' })
  })
  it('starts correcting at 40 ms of drift', () => {
    const ahead = new DriftController('continuous').step(1040, 1000, 0)
    const behind = new DriftController('continuous').step(960, 1000, 0)
    expect(ahead.kind === 'rate' && ahead.rate < 1).toBe(true)
    expect(behind.kind === 'rate' && behind.rate > 1).toBe(true)
  })
  it('slows down when ahead and speeds up when behind', () => {
    const ahead = new DriftController('continuous').step(1200, 1000, 0)
    const behind = new DriftController('continuous').step(800, 1000, 0)
    expect(ahead.kind === 'rate' && ahead.rate < 1).toBe(true)
    expect(behind.kind === 'rate' && behind.rate > 1).toBe(true)
  })
  it('bounds the rate to 5 percent', () => {
    const a = new DriftController('continuous').step(2600, 1000, 0)
    expect(a).toEqual({ kind: 'seek', toMs: 1000 })
    const b = new DriftController('continuous').step(1900, 1000, 0)
    expect(b.kind === 'rate' && b.rate).toBeCloseTo(0.95)
  })
  it('settles back to normal speed with hysteresis', () => {
    const d = new DriftController('continuous')
    d.step(1100, 1000, 0)
    d.step(1100, 1000, 333)
    d.step(1100, 1000, 666)
    for (const t of [1000, 1333, 1666]) d.step(1010, 1000, t)
    expect(d.isCorrecting).toBe(false)
  })
  it('uses seeks only for players without rate control, rate limited', () => {
    const d = new DriftController('none')
    expect(d.step(1500, 1000, 10_000).kind).toBe('seek')
    expect(d.step(1500, 1000, 11_000).kind).toBe('none')
  })
  it('classifies sync status for the UI', () => {
    expect(classifySync(50, false)).toBe('in_sync')
    expect(classifySync(-500, false)).toBe('behind')
    expect(classifySync(500, true)).toBe('resyncing')
  })
})

describe('waitDecision', () => {
  const base = {
    playing: true,
    autoPaused: false,
    waitForBuffering: true,
    now: 10_000,
    waitSince: null,
    excused: [] as string[],
  }
  it('absorbs stalls shorter than the grace period', () => {
    const d = waitDecision({ ...base, members: [{ id: 'a', status: 'buffering', since: 7_100 }] })
    expect(d.kind).toBe('none')
  })
  it('pauses the room for stalls longer than the grace period', () => {
    const d = waitDecision({ ...base, members: [{ id: 'a', status: 'buffering', since: 6_900 }] })
    expect(d).toEqual({ kind: 'pause', waitingFor: ['a'] })
  })
  it('pauses immediately for ads', () => {
    const d = waitDecision({ ...base, members: [{ id: 'a', status: 'ad', since: 9_999 }] })
    expect(d.kind).toBe('pause')
  })
  it('resumes when everyone is ready', () => {
    const d = waitDecision({
      ...base,
      playing: false,
      autoPaused: true,
      waitSince: 5000,
      members: [{ id: 'a', status: 'ready', since: 9000 }],
    })
    expect(d.kind).toBe('resume')
  })
  it('gives up waiting after the timeout', () => {
    const d = waitDecision({
      ...base,
      playing: false,
      autoPaused: true,
      now: 70_000,
      waitSince: 5000,
      members: [{ id: 'a', status: 'buffering', since: 5000 }],
    })
    expect(d).toEqual({ kind: 'resume', excuse: ['a'] })
  })
  it('does not pause again for a member it gave up on', () => {
    // Regression: after a timeout or skip the 1 s re-check used to pause the room again.
    const d = waitDecision({
      ...base,
      excused: ['a'],
      members: [{ id: 'a', status: 'buffering', since: 1_000 }],
    })
    expect(d.kind).toBe('none')
  })
  it('still waits for others while one member is excused', () => {
    const d = waitDecision({
      ...base,
      excused: ['a'],
      members: [
        { id: 'a', status: 'ad', since: 9_000 },
        { id: 'b', status: 'buffering', since: 1_000 },
      ],
    })
    expect(d).toEqual({ kind: 'pause', waitingFor: ['b'] })
  })
})
