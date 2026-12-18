import { z } from 'zod'
import type { FrameReport } from '@watchroom/client'

/** Ids of elements in one frame; they mean nothing outside it. */
const Candidate = z.strictObject({
  id: z.string().max(20),
  kind: z.enum(['video', 'audio']),
  width: z.number().min(0),
  height: z.number().min(0),
  visibleArea: z.number().min(0),
  muted: z.boolean(),
  volume: z.number().min(0).max(1),
  paused: z.boolean(),
  // Messages travel as JSON, which turns both Infinity and NaN into null.
  duration: z.union([z.number().min(0), z.literal('live'), z.literal('unknown')]),
  adActive: z.boolean(),
})

/** What one frame found, sent by the detector. It never carries a URL. */
export const MediaReport = z.strictObject({
  kind: z.literal('mediaReport'),
  candidates: z.array(Candidate).max(20),
  encrypted: z.boolean(),
  settled: z.boolean(),
})
export type MediaReport = z.infer<typeof MediaReport>

const DURATIONS = { live: Infinity, unknown: NaN }

export function toFrameReport(frameId: number, r: MediaReport): FrameReport {
  return {
    frameId,
    encrypted: r.encrypted,
    settled: r.settled,
    candidates: r.candidates.map((c) => ({
      ...c,
      duration: typeof c.duration === 'number' ? c.duration : DURATIONS[c.duration],
    })),
  }
}
