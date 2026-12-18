/**
 * A settle regression gate at 30 fps, the frame rate of the test media (tests/global-setup.ts).
 * #40 passed every 60 fps unit test and still failed CI in 2 of 5 runs, because at 30 fps a
 * reading is up to a frame off (#46). This grid runs the controller as such a player sees it.
 * Measured on this grid: the 15 ms band controller has 0 stepped cases over 5 s, 0 floored over
 * 8 s and at most 3 starts; #40 had 32, 10 and 6. Full matrix: drift-matrix.test.ts.
 */
import { describe, expect, it } from 'vitest'
import { DriftController } from '../src/index.js'
import { grid, simulate, type PlayerModel } from './drift-sim.js'

const FPS = 30
const cases = (model: PlayerModel) =>
  grid({
    phase: Array.from({ length: 16 }, (_, i) => (i * 1000) / FPS / 16),
    seed: [1, 2, 3],
    start: [-60, -45, -30, 30, 45, 60],
  }).map((g) => ({ model, fps: FPS, loss: 25, ...g }))

const run = (model: PlayerModel) =>
  cases(model).map((c) => ({ c, r: simulate(() => new DriftController('continuous'), c) }))

describe('drift settle at 30 fps (issue #46)', () => {
  it('settles within the J1 budget for a player that re-anchors per frame', () => {
    const late = run('stepped').filter(({ r }) => (r.calmAtMs ?? Infinity) > 5000)
    // At most 1 % of 288 cases, so one aliasing corner does not fail the build; #40 had 32.
    const first = JSON.stringify(late.slice(0, 3).map(({ c }) => c))
    expect(late.length, `cases still correcting after 5 s, first: ${first}`).toBeLessThanOrEqual(2)
  })

  it('settles within the party budget and does not hunt for a frame-floored player', () => {
    const rs = run('floored')
    const late = rs.filter(({ r }) => (r.calmAtMs ?? Infinity) > 8000).map(({ c }) => c)
    expect(late, 'cases still correcting after 8 s').toEqual([])
    const hunting = rs.filter(({ r }) => r.starts > 3).map(({ c }) => c)
    expect(hunting, 'cases with more than 3 correction starts').toEqual([])
  })
})
