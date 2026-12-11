export type BodyResult = { ok: true; text: string } | { ok: false; reason: 'too_large' | 'aborted' }

/**
 * Reads a request body as text, up to `maxBytes` (F3). A declared Content-Length over the limit
 * is refused without reading; a chunked body is read only until it passes the limit. A client
 * that drops the upload midway is `aborted`, a client fault rather than a server error.
 */
export async function readBoundedText(req: Request, maxBytes: number): Promise<BodyResult> {
  const declared = req.headers.get('content-length')
  if (declared !== null && Number(declared) > maxBytes) return { ok: false, reason: 'too_large' }
  if (!req.body) return { ok: true, text: '' }
  const reader = req.body.getReader() as ReadableStreamDefaultReader<Uint8Array>
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    let chunk: ReadableStreamReadResult<Uint8Array>
    try {
      chunk = await reader.read()
    } catch {
      return { ok: false, reason: 'aborted' }
    }
    if (chunk.done) break
    size += chunk.value.byteLength
    if (size > maxBytes) {
      // The answer is 413 whether or not the stream can still be cancelled.
      await reader.cancel().catch(() => undefined)
      return { ok: false, reason: 'too_large' }
    }
    chunks.push(chunk.value)
  }
  const all = new Uint8Array(size)
  let at = 0
  for (const c of chunks) {
    all.set(c, at)
    at += c.byteLength
  }
  return { ok: true, text: new TextDecoder().decode(all) }
}
