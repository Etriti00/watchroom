import { expect, test } from '@playwright/test'
import { API } from '../fixtures/wsclient'
import { Fleet } from '../load/fleet'

// A small always on slice of the load project (hardening 17i): 5 rooms of 8 for 10 s on every PR,
// so a fan out regression is caught without the manual load run.

/** p99 fan out budget in ms. Calibration value from the spec until the manual runs replace it. */
const P99_BUDGET_MS = 500

test('controls fan out to every member of 5 rooms of 8, in order and without loss', async () => {
  test.setTimeout(60_000)
  const fleet = await Fleet.start({ base: API, rooms: 5, members: 8 })
  try {
    await fleet.drive(10_000)
    const s = fleet.stats()
    test.info().annotations.push({ type: 'fan out', description: JSON.stringify(s.latency) })
    expect(s.connectFailures).toBe(0)
    // Guests join one by one here, so even a retried refusal means something is wrong.
    expect(s.connectRetries).toBe(0)
    expect(s.members).toBe(40)
    // 5 rooms, 7 receivers, about 10 controls each. With nothing lost or unacked, every control
    // sent was checked at every receiver; the loose floor only guards against a stalled timer.
    expect(s.latency.samples).toBeGreaterThanOrEqual(5 * 7 * 5)
    expect(s.unacked).toBe(0)
    expect(s.lost).toBe(0)
    expect(s.regressions).toBe(0)
    expect(s.errors).toEqual({})
    expect(s.closeCodes).toEqual({})
    expect(s.latency.p99).toBeLessThan(P99_BUDGET_MS)
  } finally {
    fleet.close()
  }
})
