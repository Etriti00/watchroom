import { describe, expect, it } from 'vitest'
import type { MediaCandidate } from '../src/media-heuristics'
import {
  type FrameReport,
  type TabMedia,
  FrameReports,
  MAX_CANDIDATES_PER_FRAME,
  MAX_FRAMES,
} from '../src/frame-reports'

function candidate(overrides: Partial<MediaCandidate> = {}): MediaCandidate {
  return {
    id: 'a',
    kind: 'video',
    width: 1280,
    height: 720,
    visibleArea: 1280 * 720,
    muted: false,
    volume: 1,
    paused: false,
    duration: 120,
    adActive: false,
    ...overrides,
  }
}

function report(frameId: number, overrides: Partial<FrameReport> = {}): FrameReport {
  return {
    frameId,
    candidates: [],
    encrypted: false,
    settled: false,
    ...overrides,
  }
}

function mainOf(fr: FrameReports): TabMedia | null {
  return fr.main()
}

describe('FrameReports', () => {
  it('picks the main video from a single frame', () => {
    const fr = new FrameReports()
    fr.update(
      report(0, {
        candidates: [candidate({ id: 'a', paused: true }), candidate({ id: 'b', paused: false })],
      }),
    )
    const m = mainOf(fr)
    expect(m?.frameId).toBe(0)
    expect(m?.candidate.id).toBe('b')
    expect(m?.encrypted).toBe(false)
    expect(m?.settled).toBe(false)
  })

  it('picks the main video inside an iframe over the page', () => {
    const fr = new FrameReports()
    fr.update(
      report(0, { candidates: [candidate({ id: 'page', paused: true, visibleArea: 100 })] }),
    )
    fr.update(
      report(7, {
        candidates: [candidate({ id: 'frame', paused: false, visibleArea: 1280 * 720 })],
      }),
    )
    const m = mainOf(fr)
    expect(m?.frameId).toBe(7)
    expect(m?.candidate.id).toBe('frame')
  })

  it('keeps the original candidate id when two frames share it', () => {
    const fr = new FrameReports()
    const shared = candidate({ id: 'shared', paused: false, visibleArea: 1280 * 720 })
    fr.update(report(1, { candidates: [candidate({ id: 'shared', paused: true })] }))
    fr.update(report(2, { candidates: [shared] }))
    const m = mainOf(fr)
    expect(m?.frameId).toBe(2)
    expect(m?.candidate.id).toBe('shared')
    expect(m?.candidate).toEqual(shared)
  })

  it('replaces the earlier report of the same frame', () => {
    const fr = new FrameReports()
    fr.update(report(1, { candidates: [candidate({ id: 'old' })] }))
    fr.update(report(1, { candidates: [candidate({ id: 'new' })] }))
    expect(mainOf(fr)?.candidate.id).toBe('new')
  })

  it('removes a single iframe', () => {
    const fr = new FrameReports()
    fr.update(report(1, { candidates: [candidate({ id: 'a', paused: false })] }))
    fr.update(report(2, { candidates: [candidate({ id: 'b', paused: false })] }))
    fr.removeFrame(1)
    expect(mainOf(fr)?.candidate.id).toBe('b')
  })

  it('removes every frame when frameId is 0', () => {
    const fr = new FrameReports()
    fr.update(report(1, { candidates: [candidate({ id: 'a', paused: false })] }))
    fr.removeFrame(0)
    expect(mainOf(fr)).toBeNull()
  })

  it('ignores new frames beyond MAX_FRAMES but still updates known frames', () => {
    const fr = new FrameReports()
    for (let i = 0; i < MAX_FRAMES; i++) {
      fr.update(report(i, { candidates: [candidate({ id: String(i), paused: false })] }))
    }
    fr.update(
      report(MAX_FRAMES, {
        candidates: [candidate({ id: 'new', paused: false, visibleArea: 999999 })],
      }),
    )
    fr.update(report(0, { candidates: [candidate({ id: 'updated', paused: false })] }))
    expect(mainOf(fr)?.candidate.id).toBe('updated')
    expect(mainOf(fr)?.frameId).toBe(0)
  })

  it('does not count frames without media towards MAX_FRAMES', () => {
    const fr = new FrameReports()
    for (let i = 0; i < MAX_FRAMES; i++) fr.update(report(i))
    fr.update(report(MAX_FRAMES, { candidates: [candidate({ id: 'player' })] }))
    expect(mainOf(fr)?.candidate.id).toBe('player')
    fr.update(report(MAX_FRAMES))
    expect(mainOf(fr)).toBeNull()
  })

  it('keeps only the first MAX_CANDIDATES_PER_FRAME candidates', () => {
    const fr = new FrameReports()
    const best = candidate({ id: 'best', paused: false, visibleArea: 999999 })
    const others = Array.from({ length: MAX_CANDIDATES_PER_FRAME }, (_, i) =>
      candidate({ id: `o${i}`, paused: false, visibleArea: 100 }),
    )
    fr.update(report(0, { candidates: [...others, best] }))
    expect(mainOf(fr)?.candidate.id).toBe('o0')
  })

  it('copies the input so later caller changes have no effect', () => {
    const fr = new FrameReports()
    const c = candidate({ id: 'c', paused: false })
    const rep = report(0, { candidates: [c] })
    fr.update(rep)
    c.paused = true
    rep.candidates.push(candidate({ id: 'extra', paused: false, visibleArea: 999999 }))
    const m = mainOf(fr)
    expect(m?.candidate.id).toBe('c')
    expect(m?.candidate.paused).toBe(false)
  })

  it('returns a copy so the caller cannot change the stored report', () => {
    const fr = new FrameReports()
    fr.update(report(1, { candidates: [candidate({ id: 'main' })] }))
    fr.main()!.candidate.id = 'changed'
    expect(fr.main()?.candidate.id).toBe('main')
  })

  it('settled is the chosen frame settled value', () => {
    const fr = new FrameReports()
    fr.update(report(0, { settled: false, candidates: [candidate({ id: 'a', paused: true })] }))
    fr.update(report(1, { settled: true, candidates: [candidate({ id: 'b', paused: false })] }))
    expect(mainOf(fr)?.settled).toBe(true)
  })

  it('encrypted is false when an encrypted ad frame sits next to a settled clear main video', () => {
    const fr = new FrameReports()
    fr.update(report(1, { encrypted: true, candidates: [candidate({ id: 'ad', adActive: true })] }))
    fr.update(report(2, { settled: true, candidates: [candidate({ id: 'main', paused: false })] }))
    expect(mainOf(fr)?.encrypted).toBe(false)
  })

  it('encrypted is true when an encrypted frame sits next to an unsettled clear main video', () => {
    const fr = new FrameReports()
    fr.update(report(1, { encrypted: true, candidates: [candidate({ id: 'ad', adActive: true })] }))
    fr.update(report(2, { settled: false, candidates: [candidate({ id: 'main', paused: false })] }))
    expect(mainOf(fr)?.encrypted).toBe(true)
  })

  it('encrypted is true when the chosen frame itself is encrypted', () => {
    const fr = new FrameReports()
    fr.update(
      report(1, { encrypted: true, candidates: [candidate({ id: 'main', paused: false })] }),
    )
    expect(mainOf(fr)?.encrypted).toBe(true)
  })

  it('returns null when every candidate is rejected', () => {
    const fr = new FrameReports()
    fr.update(report(0, { candidates: [candidate({ adActive: true })] }))
    fr.update(report(1, { candidates: [candidate({ duration: 5 })] }))
    expect(mainOf(fr)).toBeNull()
  })
})
