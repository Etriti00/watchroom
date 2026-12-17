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
    expect(new DriftController('continuous').step(1010, 1000, 0)).toEqual({ kind: 'none' })
  })
  it('starts correcting at 15 ms of drift while no rate start loss is known', () => {
    expect(new DriftController('continuous').step(1014, 1000, 0)).toEqual({ kind: 'none' })
    expect(new DriftController('continuous').step(986, 1000, 0)).toEqual({ kind: 'none' })
    const ahead = new DriftController('continuous').step(1015, 1000, 0)
    const behind = new DriftController('continuous').step(985, 1000, 0)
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
  it('settles back to normal speed once the drift crosses zero', () => {
    const d = new DriftController('continuous')
    d.step(1100, 1000, 0)
    d.step(1100, 1000, 333)
    d.step(1100, 1000, 666)
    for (const t of [1000, 1333]) d.step(1010, 1000, t)
    expect(d.isCorrecting).toBe(true) // 10 ms ahead: still on the way
    for (const t of [1666, 2000, 2333]) d.step(998, 1000, t)
    expect(d.isCorrecting).toBe(false)
  })
  it('falls back to the 15 ms band when the drift will not cross zero', () => {
    // A player that ignores playbackRate must not be corrected forever.
    const d = new DriftController('continuous')
    d.step(1100, 1000, 0)
    let t = 333
    for (; t < 5000; t += 333) d.step(1010, 1000, t)
    expect(d.isCorrecting).toBe(true)
    for (; t < 7000; t += 333) d.step(1010, 1000, t)
    expect(d.isCorrecting).toBe(false)
  })
  it('uses seeks only for players without rate control, rate limited', () => {
    const d = new DriftController('none')
    expect(d.step(1500, 1000, 10_000).kind).toBe('seek')
    expect(d.step(1500, 1000, 11_000).kind).toBe('none')
  })
  it('does not leave the rate behind after its own hard seek', () => {
    const d = new DriftController('continuous')
    expect(d.step(1100, 1000, 0).kind).toBe('rate')
    expect(d.step(3000, 1000, 333)).toEqual({ kind: 'seek', toMs: 1000 })
    // The session resets the player to rate 1 on a seek action, so the next start pays the loss
    // again and is measured as one.
    expect(d.step(1100, 1000, 3000).kind).toBe('rate')
    expect(d.step(1100 + 333 * d.lastRate - 25, 1333, 3333).kind).toBe('rate')
    expect(d.rateStartLoss).toBeCloseTo(25, 0)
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

/**
 * Leaving rate 1 makes a Chromium player lose about 25 ms, once (issue #2): measured 24 to 26 ms
 * for every rate from 0.998 down and 1.01 up, with and without sound, in Chromium and its
 * headless shell. Rates within 0.001 of 1 count as 1; changes between other rates cost nothing.
 */
describe('DriftController and the rate start loss (issue #2)', () => {
  const TICK = 333
  /** Drives a controller over a player that loses `loss` ms whenever it leaves rate 1. */
  function sim(loss: number, startDrift: number, ticks = 30) {
    const d = new DriftController('continuous')
    let drift = startDrift
    let rate = 1
    const drifts: number[] = []
    let starts = 0
    for (let k = 0; k < ticks; k++) {
      const a = d.step(1000 + drift, 1000, k * TICK)
      if (a.kind === 'rate') {
        if (Math.abs(rate - 1) <= 0.001 && Math.abs(a.rate - 1) > 0.001) {
          drift -= loss
          starts++
        }
        rate = a.rate
      }
      drift += (rate - 1) * TICK
      drifts.push(drift)
    }
    return { d, drifts, starts, final: drift }
  }

  it('learns the loss from the first correction', () => {
    expect(sim(25, 60).d.rateStartLoss).toBeCloseTo(25, 0)
    expect(sim(0, 60).d.rateStartLoss).toBeCloseTo(0, 0)
  })
  it('throws away a measurement no rate change explains, instead of learning it', () => {
    // A stall or a jump right after the start is not the rate change.
    expect(sim(500, 60).d.rateStartLoss).toBe(0)
    expect(sim(-40, 60).d.rateStartLoss).toBe(0)
    const { d } = sim(25, 60)
    d.reset()
    d.step(1060, 1000, 50_000)
    d.step(1060 - 300 + (d.lastRate - 1) * 333, 1000, 50_333) // a 300 ms stall
    expect(d.rateStartLoss).toBeCloseTo(25, 0)
  })
  it('does not measure after more than one tick, such as across one the session skipped', () => {
    const d = new DriftController('continuous')
    d.step(1060, 1000, 0)
    d.step(1060 - 25 + (d.lastRate - 1) * 666, 1000, 666)
    expect(d.rateStartLoss).toBe(0)
  })
  it('learns about 0 from noise when there is no loss, and less biased with each correction', () => {
    // The reported loss is clamped at 0, so one noisy measurement reads slightly positive; the
    // signed average removes that as corrections add up.
    let seed = 1
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647
    const noise = () => (rnd() + rnd() + rnd() - 1.5) * 4 // about 2 ms standard deviation
    const meanLearned = (corrections: number) => {
      let total = 0
      for (let r = 0; r < 200; r++) {
        const d = new DriftController('continuous')
        for (let c = 0; c < corrections; c++) {
          d.reset()
          const t0 = c * 100_000
          d.step(1060 + noise(), 1000, t0)
          d.step(1060 + (d.lastRate - 1) * 333 + noise(), 1000, t0 + 333)
        }
        total += d.rateStartLoss
      }
      return total / 200
    }
    expect(meanLearned(1)).toBeLessThan(1.5)
    expect(meanLearned(5)).toBeLessThan(0.5)
  })
  it('lets the loss correct a viewer who is ahead, then finishes near zero', () => {
    const { d } = sim(25, 60)
    d.reset() // a fresh window, as after a command; the learned loss stays
    // Ahead by 20: the start alone brings it to about -5; a gentle rate finishes the job.
    let drift = 20
    const a = d.step(1000 + drift, 1000, 100_000)
    expect(a.kind).toBe('rate')
    if (a.kind !== 'rate') return
    // The rate leaves Chromium's "same as 1" band, or the loss would not happen.
    expect(Math.abs(a.rate - 1)).toBeGreaterThanOrEqual(0.005 - 1e-9)
    let rate = a.rate
    drift += -25 + (rate - 1) * TICK
    expect(Math.abs(drift)).toBeLessThan(15) // never worse than where it started
    // Keep going well past the settle, so a second start would be seen.
    let starts = 0
    for (let k = 1; k < 30; k++) {
      const b = d.step(1000 + drift, 1000, 100_000 + k * TICK)
      if (b.kind === 'rate') {
        if (Math.abs(rate - 1) <= 0.001 && Math.abs(b.rate - 1) > 0.001) starts++
        rate = b.rate
      }
      drift += (rate - 1) * TICK
    }
    expect({ starts, correcting: d.isCorrecting }).toEqual({ starts: 0, correcting: false })
    // Within settleNearMs (4) plus one tick of the final approach: near zero, not the 15 ms edge.
    expect(Math.abs(drift)).toBeLessThan(4.5)
  })
  it('leaves a viewer behind by less than 15 ms plus the loss alone', () => {
    const { d } = sim(25, 60)
    d.reset()
    expect(d.step(1000 - 39, 1000, 100_000)).toEqual({ kind: 'none' })
    d.reset()
    expect(d.step(1000 - 40, 1000, 100_333).kind).toBe('rate')
  })
  it('starts an ahead correction at half the loss when that exceeds 15 ms', () => {
    const { d } = sim(50, 80)
    expect(d.rateStartLoss).toBeCloseTo(50, 0)
    d.reset()
    expect(d.step(1000 + 24, 1000, 100_000)).toEqual({ kind: 'none' })
    expect(d.step(1000 + 25, 1000, 100_333).kind).toBe('rate')
  })
  it('aims the first rate at the drift left after the loss', () => {
    const { d } = sim(25, 60)
    d.reset()
    const a = d.step(1000 + 60, 1000, 100_000)
    // 60 ms ahead, 25 of it removed by the loss: the rate corrects the other 35.
    expect(a.kind === 'rate' && a.rate).toBeCloseTo(1 - 35 / 1000, 2)
    expect(d.smoothed).toBeCloseTo(35, 0)
  })
  it('converges without hunting, ahead or behind, once the loss is learned', () => {
    for (const start of [100, 60, 30, 20, -20, -45, -100, -300]) {
      const { d } = sim(25, 200)
      d.reset()
      let drift = start
      let rate = 1
      let starts = 0
      for (let k = 0; k < 40; k++) {
        const a = d.step(1000 + drift, 1000, 100_000 + k * TICK)
        if (a.kind === 'rate') {
          if (Math.abs(rate - 1) <= 0.001 && Math.abs(a.rate - 1) > 0.001) {
            drift -= 25
            starts++
          }
          rate = a.rate
        }
        drift += (rate - 1) * TICK
      }
      expect({ start, starts, settled: rate === 1 }).toEqual({
        start,
        starts: start === -20 ? 0 : 1,
        settled: true,
      })
      // Corrected viewers end near zero, not at the edge of the 15 ms band (issue #37).
      expect(Math.abs(drift)).toBeLessThan(start === -20 ? 21 : 4.5)
    }
  })
  it('does not learn across a reset or a long gap', () => {
    const d = new DriftController('continuous')
    d.step(1100, 1000, 0)
    d.reset()
    d.step(900, 1000, 333)
    expect(d.rateStartLoss).toBe(0)
    const e = new DriftController('continuous')
    e.step(1100, 1000, 0)
    e.step(900, 1000, 5000)
    expect(e.rateStartLoss).toBe(0)
  })
  it('keeps the learned loss across a reset', () => {
    const { d } = sim(25, 60)
    d.reset()
    expect(d.rateStartLoss).toBeCloseTo(25, 0)
  })
})

describe('DriftController settles near zero (issue #37)', () => {
  /**
   * A player without rate start loss and with reading noise of up to `noise` ms, run for 20 s:
   * when it first settled, how many times a correction started after that, and where it ended.
   */
  function settle(start: number, noise: number, seed = 7) {
    // Spread the seeds and drop the first draws: nearby seeds start the generator almost alike.
    let x = (seed * 7919 + 104_729) % 2147483647
    const draw = () => (x = (x * 16807) % 2147483647) / 2147483647
    for (let i = 0; i < 5; i++) draw()
    const rnd = () => (draw() - 0.5) * 2 * noise
    const d = new DriftController('continuous')
    let drift = start
    let rate = 1
    let settledMs: number | null = null
    let restarts = 0
    for (let k = 0; k < 60; k++) {
      const a = d.step(1000 + drift + rnd(), 1000, k * 333)
      if (a.kind === 'rate') {
        if (settledMs !== null && rate === 1 && a.rate !== 1) restarts++
        rate = a.rate
      }
      drift += (rate - 1) * 333
      if (k > 0 && settledMs === null && !d.isCorrecting) settledMs = k * 333
    }
    return { drift, ms: settledMs ?? Infinity, restarts }
  }
  it('brings a viewer behind to within a few ms, not to the band edge', () => {
    for (const start of [-20, -40, -100]) {
      const r = settle(start, 0)
      expect({ start, near: Math.abs(r.drift) < 3 }).toEqual({ start, near: true })
    }
  })
  it('stays near zero with reading noise, and settles within 5 s', () => {
    for (let seed = 1; seed <= 20; seed++)
      for (const start of [-40, 40]) {
        const r = settle(start, 4, seed)
        expect({
          seed,
          start,
          near: Math.abs(r.drift) < 6,
          quick: r.ms <= 5000,
          restarts: r.restarts,
        }).toEqual({ seed, start, near: true, quick: true, restarts: 0 })
      }
  })
  it('is not stopped far from zero by one outlier reading (review of #40)', () => {
    // Learn a 25 ms loss, then start 45 ms behind; one reading of +5 ms arrives mid correction.
    const TICK = 333
    const d = new DriftController('continuous')
    {
      // Learn the loss as the issue #2 tests do: correct a viewer 60 ms ahead with it applied.
      let drift = 60
      let rate = 1
      for (let k = 0; k < 60; k++) {
        const a = d.step(1000 + drift, 1000, k * TICK)
        if (a.kind === 'rate') {
          if (Math.abs(rate - 1) <= 0.001 && Math.abs(a.rate - 1) > 0.001) drift -= 25
          rate = a.rate
        }
        drift += (rate - 1) * TICK
      }
    }
    expect(d.rateStartLoss).toBeCloseTo(25, 0)
    d.reset()
    let drift = -45
    let rate = 1
    let starts = 0
    let t = 100_000
    for (let k = 0; k < 40; k++, t += TICK) {
      const reading = k === 3 ? 5 : drift
      const a = d.step(1000 + reading, 1000, t)
      if (a.kind === 'rate') {
        if (Math.abs(rate - 1) <= 0.001 && Math.abs(a.rate - 1) > 0.001) {
          drift -= 25 // rate start loss
          starts++
        }
        rate = a.rate
      }
      drift += (rate - 1) * TICK
    }
    expect(Math.abs(drift)).toBeLessThan(5)
    expect(starts).toBe(1)
  })
  it('ends a correction the drift overshoots by more than the band, without a hard seek (review round 3 of #40)', () => {
    // A stall or a clock step can move the drift past zero mid correction: 60 ms ahead, then -50.
    const TICK = 333
    const cases: [start: number, jump: number][] = [
      [60, -50],
      [-60, 120],
    ]
    for (const [start, jump] of cases) {
      const d = new DriftController('continuous')
      let drift = start
      let rate = 1
      let seeks = 0
      for (let k = 0; k < 40; k++) {
        if (k === 2) drift += jump
        const a = d.step(1000 + drift, 1000, k * TICK)
        if (a.kind === 'seek') seeks++
        if (a.kind === 'rate') {
          if (Math.abs(rate - 1) <= 0.001 && Math.abs(a.rate - 1) > 0.001) drift -= 25
          rate = a.rate
        }
        drift += (rate - 1) * TICK
      }
      expect({ start, jump, seeks }).toEqual({ start, jump, seeks: 0 })
      expect(Math.abs(drift)).toBeLessThan(15)
    }
  })
  it('is not ended by one outlier on the tick after a start, when the window holds two samples (review round 4 of #40)', () => {
    const TICK = 333
    const cases: [start: number, outlier: number][] = [
      [-60, 200],
      [60, -200],
    ]
    for (const [start, outlier] of cases) {
      const d = new DriftController('continuous')
      let drift = start
      let rate = 1
      let starts = 0
      for (let k = 0; k < 40; k++) {
        const a = d.step(1000 + (k === 1 ? outlier : drift), 1000, 100_000 + k * TICK)
        if (a.kind === 'rate') {
          if (Math.abs(rate - 1) <= 0.001 && Math.abs(a.rate - 1) > 0.001) {
            drift -= 25
            starts++
          }
          rate = a.rate
        }
        drift += (rate - 1) * TICK
      }
      expect({ start, outlier, starts }).toEqual({ start, outlier, starts: 1 })
      expect(Math.abs(drift)).toBeLessThan(5)
    }
  })
})

describe('DriftController with a player that only shows whole video frames (issue #37, J1 on #40)', () => {
  const FRAME = 16.667
  const TICK = 333
  /** A player at 1000 / `frame` fps: readings lag the true position by up to one frame; leaving rate 1 costs 25 ms. */
  function run(start: number, phase: number, seed: number, frame = FRAME, ticks = 60) {
    let x = (seed * 7919 + 104_729) % 2147483647
    const draw = () => (x = (x * 16807) % 2147483647) / 2147483647
    for (let i = 0; i < 5; i++) draw()
    const d = new DriftController('continuous')
    let drift = start
    let rate = 1
    let restarts = 0
    let seeks = 0
    let settled = false
    for (let k = 0; k < ticks; k++) {
      const shown = Math.floor((1000 + drift - phase) / frame) * frame + phase
      const a = d.step(shown + (draw() - 0.5) * 2, 1000, k * TICK)
      if (a.kind === 'seek') {
        seeks++
        drift = 0
        rate = 1
      }
      if (a.kind === 'rate') {
        if (rate === 1 && a.rate !== 1) {
          if (settled) restarts++
          drift -= 25
        }
        rate = a.rate
      }
      drift += (rate - 1) * TICK
      if (k > 0 && !d.isCorrecting) settled = true
    }
    return { restarts, seeks, drift }
  }
  it('settles once and does not hunt around the band edge', () => {
    const bad: unknown[] = []
    for (const start of [-60, -90])
      for (let phase = 0; phase < FRAME; phase += 1.1)
        for (let seed = 1; seed <= 5; seed++) {
          const r = run(start, phase, seed)
          if (r.restarts > 0) bad.push({ start, phase: +phase.toFixed(1), seed, ...r })
        }
    expect(bad).toEqual([])
  })
  it('never drives a 30 or 24 fps player away until a hard seek (review round 3 of #40)', () => {
    const bad: unknown[] = []
    for (const frame of [1000 / 30, 1000 / 24])
      for (const start of [-40, -60, -90, 40, 60])
        for (let phase = 0; phase < frame; phase += frame / 15)
          for (let seed = 1; seed <= 5; seed++) {
            const r = run(start, phase, seed, frame, 120)
            if (r.seeks > 0)
              bad.push({
                fps: Math.round(1000 / frame),
                start,
                phase: +phase.toFixed(1),
                seed,
                ...r,
              })
          }
    expect(bad).toEqual([])
  })
})
