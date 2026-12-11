import type { SocketLike } from '@watchroom/client'
import { PortFrame } from './shared'

/**
 * WebSocket shaped wrapper over a runtime port to the background relay.
 * If the service worker is evicted the port disconnects, the room client sees a close,
 * and its reconnect opens a new port, which wakes the background again.
 */
export class PortSocket implements SocketLike {
  readyState = 0
  onopen: ((ev: unknown) => void) | null = null
  onmessage: ((ev: { data: unknown }) => void) | null = null
  onclose: ((ev: { code: number }) => void) | null = null
  onerror: ((ev: unknown) => void) | null = null
  private port: Browser.runtime.Port

  /** `roomId` is the party this tab joined; the relay refuses to connect anywhere else. */
  /** `protocols` are the subprotocols the relay offers, including the member pass (F2). */
  constructor(roomId: string, protocols: string[] = []) {
    this.port = browser.runtime.connect({ name: 'ws' })
    this.port.onMessage.addListener((raw) => {
      const f = PortFrame.safeParse(raw)
      if (!f.success) return
      if (f.data.type === 'open') {
        this.readyState = 1
        this.onopen?.({})
      } else if (f.data.type === 'message') {
        this.onmessage?.({ data: f.data.data })
      } else {
        this.finish(f.data.code)
      }
    })
    this.port.onDisconnect.addListener(() => this.finish(1006))
    this.port.postMessage({ type: 'open', roomId, protocols } satisfies PortFrame)
  }

  private finish(code: number): void {
    if (this.readyState === 3) return
    this.readyState = 3
    try {
      this.port.disconnect()
    } catch {
      // Already disconnected.
    }
    this.onclose?.({ code })
  }

  send(data: string): void {
    if (this.readyState === 1) this.port.postMessage({ type: 'message', data } satisfies PortFrame)
  }

  close(code = 1000): void {
    if (this.readyState === 3) return
    try {
      this.port.postMessage({ type: 'close', code } satisfies PortFrame)
    } catch {
      // Port already gone.
    }
    this.finish(code)
  }
}
