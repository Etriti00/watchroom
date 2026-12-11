import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect } from '@playwright/test'

const ROOM_DIR = join(import.meta.dirname, '..', '..', 'workers', 'room')
const WRANGLER = join(ROOM_DIR, 'node_modules', 'wrangler', 'bin', 'wrangler.js')

/** Distinct free ports: all listeners stay open until every port is read. */
async function freePorts(n: number): Promise<number[]> {
  const servers = Array.from({ length: n }, () => net.createServer())
  await Promise.all(
    servers.map((s) => new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve))),
  )
  const ports = servers.map((s) => (s.address() as net.AddressInfo).port)
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))))
  return ports
}

/** Kills a process and everything it started (wrangler runs the runtime as a child process). */
function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return
  if (process.platform === 'win32') {
    // Synchronous; a tree that is already gone is not an error worth reporting.
    spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' })
    return
  }
  // The whole process group, even if wrangler itself already exited and the runtime did not.
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err
  }
}

async function portRefuses(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1')
    socket.once('connect', () => {
      socket.destroy()
      resolve(false)
    })
    socket.once('error', () => resolve(true))
  })
}

/**
 * A `wrangler dev` process the test owns (ADR 0013): its own ports, its own storage directory that
 * survives restarts, and its own log. `restart()` kills the whole process tree without warning and
 * starts it again on the same port and storage, like a crashed and replaced server.
 */
export class ManagedWorker {
  private child: ChildProcess | null = null
  /** Output of each start, kept apart so a killed process's last lines cannot interleave. */
  private readonly outputs: string[] = []
  private readonly persistDir = mkdtempSync(join(tmpdir(), 'watchroom-worker-'))
  private port = 0
  private inspectorPort = 0
  private readonly vars: Record<string, string>

  private constructor(vars: Record<string, string>) {
    this.vars = vars
  }

  /** Starts a worker; on failure it is disposed before the error is rethrown, so nothing leaks. */
  static async start(vars: Record<string, string>): Promise<ManagedWorker> {
    const w = new ManagedWorker(vars)
    try {
      ;[w.port, w.inspectorPort] = (await freePorts(2)) as [number, number]
      await w.spawn()
      return w
    } catch (err) {
      await w.dispose()
      throw err
    }
  }

  /** Process id of the wrangler process (the runtime is one of its descendants). */
  get pid(): number | undefined {
    return this.child?.pid
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`
  }

  /** JSON log lines from every start of this worker, in order. */
  lines(): Array<Record<string, unknown>> {
    const out: Array<Record<string, unknown>> = []
    for (const colored of this.outputs.join('\n').split('\n')) {
      // wrangler colors error output; strip the escape codes around the JSON.
      // eslint-disable-next-line no-control-regex
      const raw = colored.replace(/\x1b\[[0-9;]*m/g, '')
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
    await this.stop()
    await this.spawn()
  }

  /** Kills the worker and resolves once the process has exited and its port is free again. */
  async stop(): Promise<void> {
    const child = this.child
    this.child = null
    if (!child) return
    const exited =
      child.exitCode !== null || child.signalCode !== null
        ? Promise.resolve()
        : new Promise<void>((resolve) => child.once('exit', () => resolve()))
    killTree(child)
    await exited
    if (this.port) {
      await expect
        .poll(() => portRefuses(this.port), {
          timeout: 15_000,
          message: 'old worker released its port',
        })
        .toBe(true)
    }
  }

  /** Stops the worker and deletes its storage. */
  async dispose(): Promise<void> {
    await this.stop()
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
    const index = this.outputs.push('') - 1
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', (chunk: Buffer) => (this.outputs[index] += chunk.toString()))
    }
    this.child = child
    await expect
      .poll(
        async () => {
          if (child.exitCode !== null) {
            throw new Error(`wrangler exited:\n${this.outputs[index]!.slice(-2000)}`)
          }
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
