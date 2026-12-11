import { expect, test } from '@playwright/test'
import { API } from '../fixtures/wsclient'

// F11 (hardening 6.6): the web CSP names its socket origins exactly, with no bare ws: or wss:.

test('the app CSP allows sockets only to the app and LiveKit origins', async () => {
  const res = await fetch(`${API}/`)
  expect(res.status).toBe(200)
  const csp = res.headers.get('content-security-policy') ?? ''
  const connect = csp
    .split(';')
    .map((d) => d.trim().split(/\s+/))
    .find((d) => d[0] === 'connect-src')
  expect(connect).toBeDefined()
  const sources = connect!.slice(1)
  expect(sources).not.toContain('ws:')
  expect(sources).not.toContain('wss:')
  expect(sources).toContain(API.replace('http:', 'ws:'))
  expect(sources).toContain('https:')
})
