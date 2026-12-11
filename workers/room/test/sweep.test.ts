import { describe, expect, it } from 'vitest'
import { DEAD_PEER_MS, isSilent, seenNeedsWrite, SWEEP_INTERVAL_MS, sweepDue } from '../src/sweep'

describe('seenNeedsWrite', () => {
  it('writes the first time and then at most every 15 s in production', () => {
    expect(seenNeedsWrite(undefined, 1000, DEAD_PEER_MS)).toBe(true)
    expect(seenNeedsWrite(1000, 15_999, DEAD_PEER_MS)).toBe(false)
    expect(seenNeedsWrite(1000, 16_000, DEAD_PEER_MS)).toBe(true)
  })
  it('writes more often when the deadline is short, so the stored lag stays inside it', () => {
    expect(seenNeedsWrite(0, 6_249, 25_000)).toBe(false)
    expect(seenNeedsWrite(0, 6_250, 25_000)).toBe(true)
  })
})

describe('isSilent', () => {
  it('is silent only at or past the deadline', () => {
    expect(isSilent(1000, 0, 1000 + DEAD_PEER_MS - 1, DEAD_PEER_MS)).toBe(false)
    expect(isSilent(1000, 0, 1000 + DEAD_PEER_MS, DEAD_PEER_MS)).toBe(true)
  })
  it('treats a socket without a last seen time as seen at wake', () => {
    expect(isSilent(undefined, 50_000, 50_000 + DEAD_PEER_MS - 1, DEAD_PEER_MS)).toBe(false)
    expect(isSilent(undefined, 50_000, 50_000 + DEAD_PEER_MS, DEAD_PEER_MS)).toBe(true)
  })
})

describe('sweepDue', () => {
  it('runs from the alarm at the interval and inline at half of it', () => {
    expect(sweepDue(0, SWEEP_INTERVAL_MS - 1, SWEEP_INTERVAL_MS, false)).toBe(false)
    expect(sweepDue(0, SWEEP_INTERVAL_MS, SWEEP_INTERVAL_MS, false)).toBe(true)
    expect(sweepDue(0, SWEEP_INTERVAL_MS / 2 - 1, SWEEP_INTERVAL_MS, true)).toBe(false)
    expect(sweepDue(0, SWEEP_INTERVAL_MS / 2, SWEEP_INTERVAL_MS, true)).toBe(true)
  })
})
