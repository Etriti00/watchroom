/**
 * The drift settle matrix (design: docs/superpowers/specs/2026-12-18-drift-settle-redesign.md).
 * A measurement, not a gate: it prints a table and is skipped unless DRIFT_MATRIX=1.
 * DRIFT_IMPL may name another drift.ts (an absolute path) to compare controller versions:
 *
 *   DRIFT_MATRIX=1 pnpm exec vitest run packages/sync-core/test/drift-matrix.test.ts
 */
import { describe, it } from 'vitest'
import { DriftController } from '../src/index.js'
import { grid, simulate, type Controller, type SimCase, type SimResult } from './drift-sim.js'

type Make = () => Controller

// sync-core has no Node types (a pure package); the test runner itself runs in Node.
const host = (
  globalThis as unknown as {
    process: { env: Record<string, string | undefined>; stdout: { write(s: string): void } }
  }
).process

async function loadImpl(): Promise<Make> {
  const path = host.env.DRIFT_IMPL
  if (!path) return () => new DriftController('continuous')
  const mod = (await import(/* @vite-ignore */ path)) as {
    DriftController: new (cap: 'continuous') => Controller
  }
  return () => new mod.DriftController('continuous')
}

const pct = (xs: number[], p: number) => {
  if (xs.length === 0) return NaN
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor(p * s.length))] ?? NaN
}

function row(label: string, budgetMs: number, rs: SimResult[]): string {
  const calm = rs.map((r) => r.calmAtMs ?? Infinity)
  const over = calm.filter((t) => t > budgetMs).length
  const restart = rs.filter((r) => r.startsAfterSettle > 0).length
  const final = rs.map((r) => Math.abs(r.finalDrift))
  const cells = [
    label.padEnd(44),
    `n=${rs.length}`.padEnd(7),
    `over ${budgetMs}: ${over}`.padEnd(15),
    `calm p50 ${pct(calm, 0.5)} p95 ${pct(calm, 0.95)} max ${Math.max(...calm)}`.padEnd(40),
    `restarted ${restart}`.padEnd(14),
    `seeks ${rs.reduce((a, r) => a + r.seeks, 0)}`.padEnd(9),
    `|final| p95 ${pct(final, 0.95).toFixed(1)}`,
  ]
  return cells.join(' ')
}

describe.runIf(host.env.DRIFT_MATRIX === '1')('drift settle matrix', () => {
  it('prints settle time, restarts and final drift per scenario', async () => {
    const make = await loadImpl()
    const lines: string[] = [`impl: ${host.env.DRIFT_IMPL ?? 'src/drift.ts'}`]
    const run = (label: string, budget: number, cases: SimCase[]) =>
      lines.push(
        row(
          label,
          budget,
          cases.map((c) => simulate(make, c)),
        ),
      )
    const phases = (fps: number) => Array.from({ length: 16 }, (_, i) => (i * 1000) / fps / 16)
    const seeds = Array.from({ length: 10 }, (_, i) => i + 1)

    for (const model of ['floored', 'stepped', 'noisy'] as const)
      for (const fps of [24, 25, 30, 60]) {
        if (model === 'noisy' && fps !== 60) continue
        for (const [starts, budget] of [
          [[-60, -45, -30, 30, 45, 60], 5000],
          [[-150, -90, 90, 150], 8000],
        ] as const)
          run(
            `${model} ${fps}fps starts ${starts.join(',')}`,
            budget,
            grid({ phase: phases(fps), seed: seeds, start: starts }).map((g) => ({
              model,
              fps,
              loss: 25,
              ...g,
            })),
          )
      }
    run(
      'stepped 30fps, loss 0',
      5000,
      grid({ phase: phases(30), seed: seeds, start: [-60, -30, 30, 60] }).map((g) => ({
        model: 'stepped' as const,
        fps: 30,
        loss: 0,
        ...g,
      })),
    )
    for (const event of [
      { stall: { atMs: 666, ms: 300 } },
      { stall: { atMs: 666, ms: 30 } },
      { clockStep: { atMs: 666, ms: 100 } },
      { clockStep: { atMs: 666, ms: -100 } },
      { skipEvery: 3 },
    ])
      run(
        `stepped 30fps -60/+60 with ${JSON.stringify(event)}`,
        8000,
        grid({ phase: phases(30), seed: seeds, start: [-60, 60] }).map((g) => ({
          model: 'stepped' as const,
          fps: 30,
          loss: 25,
          ...event,
          ...g,
        })),
      )
    const loss = grid({ phase: phases(30), seed: seeds, start: [-60, 60] }).map(
      (g) => simulate(make, { model: 'stepped', fps: 30, loss: 25, ...g }).learnedLoss,
    )
    lines.push(
      `learned loss (true 25), stepped 30fps: p5 ${pct(loss, 0.05).toFixed(1)} p50 ${pct(loss, 0.5).toFixed(1)} p95 ${pct(loss, 0.95).toFixed(1)}`,
    )
    host.stdout.write(`\n${lines.join('\n')}\n`)
  }, 120_000)
})
