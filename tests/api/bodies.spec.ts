import { expect, test } from '@playwright/test'
import { API, createRoom, TestClient } from '../fixtures/wsclient'

// F3 and F6 (hardening 8.1): request bodies and socket frames are limited in bytes, and an
// oversized body is refused without being read to its end.

test('a create body over 2048 bytes in multibyte characters is refused', async () => {
  // 1,000 characters, 3,000 bytes: a character count would let it through.
  const res = await fetch(`${API}/v1/rooms`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: '€'.repeat(1000) }),
  })
  expect(res.status).toBe(413)
})

test('a chunked create body is refused before it ends', async () => {
  // 3,000 bytes, then the stream stays open: a server that reads to the end never answers.
  let pull = 0
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pull++ < 3) controller.enqueue(new TextEncoder().encode('x'.repeat(1000)))
      else return new Promise(() => {})
    },
  })
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 8000)
  try {
    const res = await fetch(`${API}/v1/rooms`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      signal: ac.signal,
      duplex: 'half',
    } as RequestInit)
    expect(res.status).toBe(413)
  } finally {
    clearTimeout(timer)
    ac.abort()
  }
})

test('a socket frame over 4096 bytes in multibyte characters closes with 4413', async () => {
  const { json } = await createRoom()
  const c = new TestClient(json.roomId)
  try {
    await c.hello('Kim', { claim: json.claimToken })
    // 2,000 characters, 6,000 bytes.
    c.send({ t: 'chat', cid: 'c1', text: '€'.repeat(2000) })
    expect(await c.waitClose()).toBe(4413)
  } finally {
    c.close()
  }
})
