import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Generate the fixture video once (VP9 and Opus, which Chromium plays without proprietary codecs). */
export default function globalSetup() {
  const out = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'media', 'clip.webm')
  if (existsSync(out)) return
  mkdirSync(dirname(out), { recursive: true })
  execFileSync('ffmpeg', [
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=640x360:rate=30',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=48000',
    '-t',
    '120',
    '-c:v',
    'libvpx-vp9',
    '-b:v',
    '300k',
    '-deadline',
    'realtime',
    '-cpu-used',
    '8',
    '-g',
    '30',
    '-c:a',
    'libopus',
    '-b:a',
    '48k',
    out,
  ])
}
