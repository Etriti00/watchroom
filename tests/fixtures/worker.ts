import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect } from '@playwright/test'

const ROOM_DIR = join(import.meta.dirname, '..', '..', 'workers', 'room')
const WRANGLER = join(ROOM_DIR, 'node_modules', 'wrangler', 'bin', 'wrangler.js')

async function freePort(): Promise<number> {
  const server = net.createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as net.AddressInfo
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return port
}

/** Ends a process and everything it started (wrangler runs the runtime as a child process). */
function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' })
  } else {
    process.kill(-child.pid, 'SIGKILL')
  }
}

/**
 * A `wrangler dev` process the test owns (ADR 0013): its own ports, its own storage directory that
 * survives restarts, and its own log. `restart()` kills the whole process tree without warning and
 * starts it again on the same port and storage, like a crashed and replaced server.
 */
export class ManagedWorker {
  private child: ChildProcess | null = null
  private output = ''
  private readonly persistDir = mkdtempSync(join(tmpdir(), 'watchroom-worker-'))
  private port = 0
  private inspectorPort = 0
  private readonly vars: Record<string, string>

  private constructor(vars: Record<string, string>) {
    this.vars = vars
  }

  static async start(vars: Record<string, string>): Promise<ManagedWorker> {
    const w = new ManagedWorker(vars)
    w.port = await freePort()
    w.inspectorPort = await freePort()
    await w.spawn()
    return w
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`
  }

  /** JSON log lines written since the worker was first started, across restarts. */
  lines(): Array<Record<string, unknown>> {
    const out: Array<Record<string, unknown>> = []
    for (const raw of this.output.split('\n')) {
      const start = raw.indexOf('{"ts"')
      if (start < 0) continue
      try {
        out.push(JSON.parse(raw.slice(start)) as Record<string, unknown>)
      } catch {
        // A line still being written; the next read sees it whole.
      }
    }
    return out
  }

  async restart(): Promise<void> {
    this.stop()
    await this.spawn()
  }

  stop(): void {
    if (this.child) killTree(this.child)
    this.child = null
  }

  /** Stops the worker and deletes its storage. */
  dispose(): void {
    this.stop()
    // The runtime can hold files open for a moment after it is killed (Windows), so retry.
    rmSync(this.persistDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })
  }

  private async spawn(): Promise<void> {
    // An env file, even an empty one, makes wrangler skip workers/room/.dev.vars, so a developer's
    // local secrets never leak into a test: only the vars passed here apply.
    const envFile = join(this.persistDir, 'empty.env')
    writeFileSync(envFile, '')
    const args = [
      WRANGLER,
      'dev',
      '--port',
      String(this.port),
      '--ip',
      '127.0.0.1',
      '--inspector-port',
      String(this.inspectorPort),
      '--persist-to',
      this.persistDir,
      '--env-file',
      envFile,
      ...Object.entries(this.vars).flatMap(([k, v]) => ['--var', `${k}:${v}`]),
    ]
    const child = spawn(process.execPath, args, {
      cwd: ROOM_DIR,
      stdio: ['ignore', 'pipe', 'pipe'],
      // Its own process group on POSIX, so the whole tree can be killed.
      detached: process.platform !== 'win32',
    })
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', (chunk: Buffer) => (this.output += chunk.toString()))
    }
    this.child = child
    await expect
      .poll(
        async () => {
          if (child.exitCode !== null)
            throw new Error(`wrangler exited:\n${this.output.slice(-2000)}`)
          return fetch(`${this.url}/health/live`).then(
            (r) => r.status,
            () => 0,
          )
        },
        { timeout: 60_000, message: 'managed worker answers /health/live' },
      )
      .toBe(200)
  }
}
