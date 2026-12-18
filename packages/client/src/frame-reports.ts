/**
 * Merges the media reports of every frame in one tab and picks the main video. Pure logic: no
 * browser APIs, no I/O.
 */
import { pickMain, type MediaCandidate } from './media-heuristics.js'

export interface FrameReport {
  frameId: number
  candidates: MediaCandidate[]
  encrypted: boolean
  settled: boolean
}

export interface TabMedia {
  frameId: number
  candidate: MediaCandidate
  encrypted: boolean
  settled: boolean
}

/** Max number of frames tracked per tab. */
export const MAX_FRAMES = 50

/** Max candidates kept from a single frame report. */
export const MAX_CANDIDATES_PER_FRAME = 20

/** Holds one report per frame and picks the main video across all of them. */
export class FrameReports {
  private readonly frames = new Map<number, FrameReport>()

  /**
   * Replaces the earlier report of the same frameId. The data is copied. A frame without media is
   * not kept, so a page full of empty ad frames cannot crowd out the player's.
   */
  update(report: FrameReport): void {
    if (report.candidates.length === 0) {
      this.frames.delete(report.frameId)
      return
    }
    if (!this.frames.has(report.frameId) && this.frames.size >= MAX_FRAMES) return
    this.frames.set(report.frameId, {
      frameId: report.frameId,
      candidates: report.candidates.slice(0, MAX_CANDIDATES_PER_FRAME).map((c) => ({ ...c })),
      encrypted: report.encrypted,
      settled: report.settled,
    })
  }

  /** Forgets that frame. frameId 0 forgets every frame. */
  removeFrame(frameId: number): void {
    if (frameId === 0) {
      this.frames.clear()
      return
    }
    this.frames.delete(frameId)
  }

  /**
   * Picks the main video across all frames, as a copy. While the chosen frame is not settled, any
   * encrypted frame counts: assuming encryption too early only delays a choice, missing it would
   * offer one that cannot work.
   */
  main(): TabMedia | null {
    const reports = [...this.frames.values()].sort((a, b) => a.frameId - b.frameId)
    const entries = reports.flatMap((frame) =>
      frame.candidates.map((candidate) => ({ frame, candidate })),
    )
    // Two frames can use the same id, so each candidate gets its index as a unique one.
    const chosen = pickMain(entries.map((e, i) => ({ ...e.candidate, id: String(i) })))
    const entry = chosen && entries[Number(chosen.id)]
    if (!entry) return null
    const { frame, candidate } = entry
    return {
      frameId: frame.frameId,
      candidate: { ...candidate },
      encrypted: frame.encrypted || (!frame.settled && reports.some((r) => r.encrypted)),
      settled: frame.settled,
    }
  }
}
