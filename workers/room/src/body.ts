/**
 * Reads a request body as text, up to `maxBytes` (F3). A declared Content-Length over the limit
 * is refused without reading; a chunked body is read only until it passes the limit. Returns
 * null when the body is too large.
 */
export async function readBoundedText(req: Request, maxBytes: number): Promise<string | null> {
  const declared = req.headers.get('content-length')
  if (declared !== null && Number(declared) > maxBytes) return null
  if (!req.body) return ''
  const reader = req.body.getReader() as ReadableStreamDefaultReader<Uint8Array>
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maxBytes) {
      await reader.cancel()
      return null
    }
    chunks.push(value)
  }
  const all = new Uint8Array(size)
  let at = 0
  for (const c of chunks) {
    all.set(c, at)
    at += c.byteLength
  }
  return new TextDecoder().decode(all)
}
