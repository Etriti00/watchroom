import { describe, expect, it } from 'vitest'
import { pendingEvictions } from '../src/limits'

const p = (id: string, source: string, order: number) => ({ id, source, order })

describe('pendingEvictions (hardening 3.4 F2): the newest socket always wins', () => {
  it('evicts nothing under both limits', () => {
    expect(pendingEvictions([p('a', 's1', 1)], 's1')).toEqual([])
  })

  it('evicts the oldest pending socket of the same source at 2 per source', () => {
    const pending = [p('new', 's1', 3), p('old', 's1', 1), p('other', 's2', 0)]
    expect(pendingEvictions(pending, 's1')).toEqual([{ id: 'old', scope: 'source' }])
  })

  it('leaves other sources alone at the per source limit', () => {
    expect(pendingEvictions([p('a', 's2', 1), p('b', 's2', 2)], 's1')).toEqual([])
  })

  it('evicts the oldest pending socket in the room at 8 per room', () => {
    const pending = Array.from({ length: 8 }, (_, i) => p(`x${i}`, `s${i}`, 10 - i))
    expect(pendingEvictions(pending, 'new-source')).toEqual([{ id: 'x7', scope: 'room' }])
  })

  it('applies both limits, without evicting one socket twice', () => {
    const pending = [
      ...Array.from({ length: 6 }, (_, i) => p(`x${i}`, `s${i}`, 10 + i)),
      p('mine-old', 'me', 1),
      p('mine-new', 'me', 20),
    ]
    // The per source eviction frees a room slot, so the room limit needs nothing more.
    expect(pendingEvictions(pending, 'me')).toEqual([{ id: 'mine-old', scope: 'source' }])
  })
})
