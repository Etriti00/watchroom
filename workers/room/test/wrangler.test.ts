// Bundled as text by Vite, so the test needs no Node file APIs (this package uses Workers types).
import wranglerText from '../wrangler.jsonc?raw'
import { describe, expect, it } from 'vitest'

/** Removes // and /* *\/ comments and trailing commas outside strings, so JSON.parse can read JSONC. */
function parseJsonc(text: string): unknown {
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (ch === '"') {
      let j = i + 1
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1
      out += text.slice(i, j + 1)
      i = j
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++
      out += '\n'
    } else if (ch === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i + 2) + 1
    } else out += ch
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'))
}

type Config = {
  vars?: Record<string, string>
  env?: Record<string, { vars?: Record<string, string> }>
  observability?: { enabled?: boolean; logs?: { enabled?: boolean; invocation_logs?: boolean } }
}

const config = parseJsonc(wranglerText) as Config

describe('wrangler.jsonc', () => {
  it('keeps Workers Logs on and invocation logs (which record URLs) off', () => {
    expect(config.observability?.logs).toEqual({ enabled: true, invocation_logs: false })
  })

  it('never sets ENVIRONMENT, so a deploy can never ship an open local gate', () => {
    const blocks = [config.vars, ...Object.values(config.env ?? {}).map((e) => e.vars)]
    for (const vars of blocks) expect(vars ?? {}).not.toHaveProperty('ENVIRONMENT')
  })
})
