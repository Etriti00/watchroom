import { randomBytes } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { API, TestClient } from '../fixtures/wsclient'
import { workerLogLines, type LogLine } from '../fixtures/logs'

// J8: an operator reading the logs can follow one room through its life, but never learns its
// invite id, tokens, chat, names or media links.

const unique = (label: string) => `${label}_${randomBytes(6).toString('hex')}`

async function linesWhere(pred: (lines: LogLine[]) => boolean): Promise<LogLine[]> {
  let lines: LogLine[] = []
  await expect
    .poll(() => {
      lines = workerLogLines()
      return pred(lines)
    })
    .toBe(true)
  return lines
}

test('room logs are correlated by roomHash and carry no identifying data', async () => {
  const createId = unique('create')
  const wsId = unique('ws')
  const chatMarker = unique('chatmarker')
  const nameMarker = unique('namemarker')
  const mediaUrl = `https://media.example.test/${unique('media')}.mp4`

  const created = await fetch(`${API}/v1/rooms`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-request-id': createId },
    body: '{}',
  })
  expect(created.status).toBe(201)
  const { roomId, claimToken } = (await created.json()) as { roomId: string; claimToken: string }

  const host = new TestClient(roomId, undefined, { 'x-request-id': wsId })
  const welcome = await host.hello(nameMarker, { claim: claimToken })
  host.send({ t: 'chat', cid: '1', text: chatMarker })
  await host.next('chat')
  host.send({
    t: 'ctl',
    id: 'c1',
    a: 'load',
    m: {
      mediaId: 'url:0123456789abcdef',
      title: nameMarker,
      source: { kind: 'url', url: mediaUrl },
    },
    br: 0,
  })
  await host.next('state', (s) => s.cause === 'load')
  host.close()
  await host.waitClose()

  const lines = await linesWhere((all) => {
    const open = all.find((l) => l.event === 'ws.open' && l.requestId === wsId)
    return Boolean(open && all.some((l) => l.event === 'ws.close' && l.connId === open.connId))
  })

  // One stable roomHash links the Worker's creation line and every line from the room object.
  const createdLine = lines.find((l) => l.event === 'room.created' && l.requestId === createId)
  expect(createdLine?.service).toBe('room-worker')
  const roomHash = createdLine?.roomHash
  expect(roomHash).toMatch(/^[0-9a-f]{16}$/)
  const open = lines.find((l) => l.event === 'ws.open' && l.requestId === wsId)!
  expect(open).toMatchObject({ service: 'room-do', roomHash })
  const roomLines = lines.filter((l) => l.roomHash === roomHash)
  for (const event of ['do.wake', 'hello.ok', 'control.applied', 'ws.close'])
    expect(roomLines.map((l) => l.event)).toContain(event)
  const close = roomLines.find((l) => l.event === 'ws.close' && l.connId === open.connId)!
  expect(close.code).toEqual(expect.any(Number))
  expect(close.durationMs).toEqual(expect.any(Number))
  // Other rooms never share this hash.
  const otherCreates = lines.filter((l) => l.event === 'room.created' && l.requestId !== createId)
  for (const l of otherCreates) expect(l.roomHash).not.toBe(roomHash)

  // Nothing identifying appears anywhere in the Worker's own log output.
  const text = lines.map((l) => JSON.stringify(l)).join('\n')
  for (const secret of [roomId, claimToken, welcome.token, chatMarker, nameMarker, mediaUrl])
    expect(text).not.toContain(secret)
})
