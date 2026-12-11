import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

describe('platform request logs stay off (F12 regression)', () => {
  it('wrangler config disables invocation logs, which would record room ids', () => {
    const cfg = readFileSync(new URL('../../workers/room/wrangler.jsonc', import.meta.url), 'utf8')
    expect(cfg).toMatch(/"invocation_logs":\s*false/)
  })
})
