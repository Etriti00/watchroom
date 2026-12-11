import { describe, expect, it, vi } from 'vitest'
import { utf8Over } from '@watchroom/protocol'
import { runDetached } from '../src/detached'

describe('utf8Over (F6)', () => {
  it('counts bytes, not UTF 16 units', () => {
    expect(utf8Over('a'.repeat(10), 10)).toBe(false)
    expect(utf8Over('a'.repeat(11), 10)).toBe(true)
    expect(utf8Over('€'.repeat(4), 10)).toBe(true) // 4 units, 12 bytes
    expect(utf8Over('€'.repeat(3), 10)).toBe(false) // 9 bytes
    expect(utf8Over('😀'.repeat(3), 10)).toBe(true) // 6 units, 12 bytes
  })
})

describe('runDetached (F5)', () => {
  it('logs a rejection under its place instead of leaving it unhandled', async () => {
    const error = vi.fn()
    const boom = new Error('storage failed')
    runDetached(Promise.reject(boom), { error }, 'do.detached')
    await vi.waitFor(() => expect(error).toHaveBeenCalledWith('do.detached', boom))
  })

  it('logs nothing when the work succeeds', async () => {
    const error = vi.fn()
    runDetached(Promise.resolve(), { error }, 'do.detached')
    await new Promise((r) => setTimeout(r, 0))
    expect(error).not.toHaveBeenCalled()
  })
})
