import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  closeCodeLabel,
  createMetrics,
  driftValue,
  routeTemplate,
  statusClass,
  syncTransition,
} from '../src/metrics'

afterEach(() => vi.restoreAllMocks())

describe('syncTransition', () => {
  it('accounts the finished interval when the class changes', () => {
    const r = syncTransition({ sync: 'in_sync', since: 1000 }, 'behind', 4000)
    expect(r.finished).toEqual({ sync: 'in_sync', ms: 3000 })
    expect(r.clock).toEqual({ sync: 'behind', since: 4000 })
  })
  it('keeps the clock while the class is unchanged', () => {
    const clock = { sync: 'in_sync', since: 1000 }
    expect(syncTransition(clock, 'in_sync', 9000)).toEqual({ finished: null, clock })
  })
  it('closes the last interval when the socket ends', () => {
    expect(syncTransition({ sync: 'ahead', since: 1000 }, null, 1500).finished).toEqual({
      sync: 'ahead',
      ms: 500,
    })
  })
  it('never reports a negative duration after a clock step', () => {
    expect(syncTransition({ sync: 'in_sync', since: 5000 }, 'behind', 4000).finished?.ms).toBe(0)
  })
})

describe('routeTemplate', () => {
  it.each([
    ['/v1/rooms', '/v1/rooms'],
    ['/v1/rooms/AbCdEfGhIjKlMnOpQrStUv', '/v1/rooms/:id'],
    ['/v1/rooms/AbCdEfGhIjKlMnOpQrStUv/ws', 'ws'],
    ['/health/ready', 'health'],
    ['/v1/unknown/thing', '/v1/other'],
    ['/assets/index.js', null],
    ['/r/AbCdEfGhIjKlMnOpQrStUv', null],
  ])('%s becomes %s, never the raw path', (path, label) => {
    expect(routeTemplate(path)).toBe(label)
  })
})

describe('statusClass', () => {
  it('groups by hundreds', () => {
    expect([101, 201, 404, 503].map(statusClass)).toEqual(['1xx', '2xx', '4xx', '5xx'])
  })
})

describe('createMetrics', () => {
  it('is a no op without a binding', () => {
    expect(() => createMetrics({}).emit({ event: 'http' })).not.toThrow()
  })
  it('writes the documented columns', () => {
    const writeDataPoint = vi.fn()
    createMetrics({ METRICS: { writeDataPoint } }, 'abcd').emit({
      event: 'hello',
      blob2: 'ok',
      blob3: 'web',
      double1: 12,
      double2: 2,
    })
    expect(writeDataPoint).toHaveBeenCalledWith({
      indexes: ['abcd'],
      blobs: ['hello', 'ok', 'web'],
      doubles: [12, 2],
    })
  })
  it('never throws when the write fails, and logs the failure without its message', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const writeDataPoint = vi.fn(() => {
      throw new Error('quota exceeded for SECRETMARKER')
    })
    expect(() =>
      createMetrics({ METRICS: { writeDataPoint } }).emit({ event: 'http' }),
    ).not.toThrow()
    expect(errors.mock.calls.flat().join(' ')).not.toContain('SECRETMARKER')
  })
  it('echoes points only in local with METRICS_ECHO set', () => {
    const lines = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    createMetrics({ METRICS_ECHO: '1' }).emit({ event: 'http' })
    createMetrics({ ENVIRONMENT: 'production', METRICS_ECHO: '1' }).emit({ event: 'http' })
    expect(lines).not.toHaveBeenCalled()
    createMetrics({ ENVIRONMENT: 'local', METRICS_ECHO: '1' }, 'abcd').emit({ event: 'http' })
    expect(JSON.parse(lines.mock.calls[0]![0] as string)).toEqual({
      metric: { index: 'abcd', blobs: ['http', 'none', 'none'], doubles: [0, 0] },
    })
  })
})

describe('client chosen values', () => {
  it('keeps known close codes and collapses the rest', () => {
    expect([1000, 1006, 4404, 3999, 4999].map(closeCodeLabel)).toEqual([
      '1000',
      '1006',
      '4404',
      'other',
      'other',
    ])
  })
  it('clamps drift to an hour and makes it absolute', () => {
    expect([-250, 1e308, null, undefined].map(driftValue)).toEqual([250, 3_600_000, 0, 0])
  })
})
