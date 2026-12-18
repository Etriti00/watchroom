/**
 * A settle regression gate at 30 fps, the frame rate of the test media (tests/global-setup.ts).
 * #40 passed every 60 fps unit test and still failed CI in 2 of 5 runs, because at 30 fps a
 * reading can be a frame off and the controller hunted: it kept restarting corrections (#46).
 * This grid runs the controller as such a player sees it, and checks for hunting and the party
 * settle budget rather than the 5 s J1 budget: settle time at 5 s depends on how often the reading
 * re-anchors (`redraw`, not measured yet) and on when a test starts waiting, so it is not a
 * reliable verdict, while restarts are.
 *
 * Measured on this grid (gate limits in brackets):
 * - re-anchored, redraw 0, 0.3, 0.6 and 1: the 15 ms band has 0 cases with more than 2 starts and
 *   0 over 6 s at every redraw; #40 had 16 and 48 at 0.3, 32 and 0 at 1 [0 and 0].
 * - frame-floored: the band has 0 over 8 s and at most 3 starts; #40 had 11 and 6 [0 and 3].
 * Full matrix: drift-matrix.test.ts.
 */
import { describe, expect, it } from 'vitest'
import { DriftController } from '../src/index.js'
import { grid, simulate, type PlayerModel, type SimCase, type SimResult } from './drift-sim.js'

const FPS = 30

function run(model: PlayerModel, redraw?: number): Array<{ c: SimCase; r: SimResult }> {
  return grid({
    phase: Array.from({ length: 16 }, (_, i) => (i * 1000) / FPS / 16),
    seed: [1, 2, 3],
    start: [-60, -45, -30, 30, 45, 60],
  }).map((g) => {
    const c: SimCase = { model, fps: FPS, loss: 25, redraw, ...g }
    return { c, r: simulate(() => new DriftController('continuous'), c) }
  })
}

/** The first few offending cases with what went wrong, for the failure message. */
const show = (bad: Array<{ c: SimCase; r: SimResult }>) =>
  JSON.stringify(
    bad.slice(0, 3).map(({ c, r }) => ({
      start: c.start,
      phase: Number(c.phase.toFixed(2)),
      seed: c.seed,
      redraw: c.redraw,
      starts: r.starts,
      calmAtMs: r.calmAtMs,
    })),
  )

describe('drift settle at 30 fps (issue #46)', () => {
  it.each([0, 0.3, 0.6, 1])(
    'does not hunt for a player that re-anchors per frame (redraw %s)',
    (redraw) => {
      const rs = run('stepped', redraw)
      const hunting = rs.filter(({ r }) => r.starts > 2)
      expect(hunting.length, `cases with more than 2 starts: ${show(hunting)}`).toBe(0)
      const late = rs.filter(({ r }) => (r.calmAtMs ?? Infinity) > 6000)
      expect(late.length, `cases still correcting after 6 s: ${show(late)}`).toBe(0)
    },
  )

  it('settles within the party budget and does not hunt for a frame-floored player', () => {
    const rs = run('floored')
    const late = rs.filter(({ r }) => (r.calmAtMs ?? Infinity) > 8000)
    expect(late.length, `cases still correcting after 8 s: ${show(late)}`).toBe(0)
    const hunting = rs.filter(({ r }) => r.starts > 3)
    expect(hunting.length, `cases with more than 3 starts: ${show(hunting)}`).toBe(0)
  })
})
