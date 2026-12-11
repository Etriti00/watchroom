import net from 'node:net'
import { API } from './wsclient'

/**
 * A TCP fault proxy in front of the test Worker (ADR 0013). It forwards bytes unchanged, so the
 * Worker sees the same Host and Origin headers as without it, and a browser or TestClient that
 * connects through it can be cut off without touching anyone else.
 *
 * Modes: pass through (default), `severAll()` (abrupt close of every open connection, with a FIN
 * or an RST), `blackhole(true)` (connections stay open but nothing is forwarded, like a peer that
 * vanished), `refuse(true)` (new connections are accepted and reset at once, which a client sees as
 * a failed connection, though not as a true ECONNREFUSED). `refuseAfter: n` refuses every
 * connection after the first n.
 */
export class ChaosProxy {
  /** Connections forwarded, refused, and currently open. */
  readonly stats = { accepted: 0, refused: 0, open: 0 }
  /** When each refused connection arrived (ms since the epoch), to check a client's backoff. */
  readonly refusedAt: number[] = []
  private readonly pairs = new Set<[net.Socket, net.Socket]>()
  /** Every socket on either side, so close() can never wait on one that is left open. */
  private readonly sockets = new Set<net.Socket>()
  private refusing = false
  private dark = false

  private readonly server: net.Server
  readonly port: number

  private constructor(server: net.Server, port: number) {
    this.server = server
    this.port = port
  }

  /** Starts a proxy on a free local port in front of the test Worker. */
  /** `target` is the server to forward to: the shared test server unless a test owns another. */
  static async start(opts: { refuseAfter?: number; target?: string } = {}): Promise<ChaosProxy> {
    const target = new URL(opts.target ?? API)
    let proxy: ChaosProxy | null = null
    // Half open, so a FIN from one side is forwarded as a FIN, not turned into a full close.
    const server = net.createServer({ allowHalfOpen: true }, (client) =>
      proxy!.accept(client, target, opts.refuseAfter),
    )
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    proxy = new ChaosProxy(server, (server.address() as net.AddressInfo).port)
    return proxy
  }

  /** The proxy's base URL, same scheme and host as the Worker's, on the proxy's port. */
  get url(): string {
    const u = new URL(API)
    u.port = String(this.port)
    return u.origin
  }

  /** Rewrites a URL on the Worker (for example an invite link) to go through the proxy. */
  via(url: string): string {
    const u = new URL(url)
    u.port = String(this.port)
    return u.toString()
  }

  /** Closes every open connection: `fin` ends both sides cleanly, `rst` resets them. */
  severAll(kind: 'fin' | 'rst' = 'rst'): void {
    for (const pair of [...this.pairs]) {
      for (const s of pair) {
        if (kind === 'rst') s.resetAndDestroy()
        else s.end()
      }
      this.pairs.delete(pair)
    }
  }

  /** While on, open connections stay up but no byte is forwarded in either direction. */
  blackhole(on: boolean): void {
    this.dark = on
  }

  /** While on, every new connection is reset as soon as it is accepted. */
  refuse(on: boolean): void {
    this.refusing = on
  }

  async close(): Promise<void> {
    // Stop accepting first, then drop every socket: server.close() waits for all of them.
    const closed = new Promise<void>((resolve) => this.server.close(() => resolve()))
    this.severAll('rst')
    for (const s of this.sockets) s.destroy()
    await closed
  }

  private accept(client: net.Socket, target: URL, refuseAfter: number | undefined): void {
    this.track(client)
    if (this.refusing || (refuseAfter !== undefined && this.stats.accepted >= refuseAfter)) {
      this.stats.refused++
      this.refusedAt.push(Date.now())
      client.resetAndDestroy()
      return
    }
    this.stats.accepted++
    this.stats.open++
    const upstream = this.track(
      net.connect({ port: Number(target.port), host: target.hostname, allowHalfOpen: true }),
    )
    const pair: [net.Socket, net.Socket] = [client, upstream]
    this.pairs.add(pair)
    const forward = (from: net.Socket, to: net.Socket) => {
      // Backpressure is ignored: test traffic (including the video file) is small and local.
      from.on('data', (chunk) => {
        if (!this.dark && !to.destroyed && !to.writableEnded) to.write(chunk)
      })
      // A clean close on one side ends the other, as a direct connection would.
      from.on('end', () => to.end())
    }
    forward(client, upstream)
    forward(upstream, client)
    let closed = false
    const done = () => {
      if (closed) return
      closed = true
      this.stats.open--
      this.pairs.delete(pair)
      client.destroy()
      upstream.destroy()
    }
    for (const s of pair) {
      s.on('close', done)
      // Errors are expected here (resets are the point); each one closes the pair.
      s.on('error', done)
    }
  }

  private track(socket: net.Socket): net.Socket {
    this.sockets.add(socket)
    socket.on('close', () => this.sockets.delete(socket))
    return socket
  }
}
