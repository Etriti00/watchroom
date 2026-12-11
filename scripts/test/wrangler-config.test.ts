import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

describe('platform request logs stay off (F12 regression)', () => {
  it('wrangler config disables invocation logs, which would record room ids', () => {
    const raw = readFileSync(new URL('../../workers/room/wrangler.jsonc', import.meta.url), 'utf8')
    // Drop comment lines, so a commented out setting cannot satisfy the check.
    const cfg = raw
      .split('\n')
      .filter((l) => !l.trim().startsWith('//'))
      .join('\n')
    expect(cfg).toMatch(/"invocation_logs":\s*false/)
  })
})
