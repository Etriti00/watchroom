// Runs the test Worker (wrangler dev) and copies its output to test-logs/worker.log, so the
// logging journey (tests/api/logging.spec.ts) can inspect real log lines. Not under test-results,
// which Playwright clears at startup. Usage: node scripts/serve-test-worker.mjs <wrangler dev args>
import { spawn } from 'node:child_process'
import { createWriteStream, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const logDir = join(root, 'test-logs')
mkdirSync(logDir, { recursive: true })
const file = createWriteStream(join(logDir, 'worker.log'), { flags: 'w' })

const child = spawn(
  'pnpm',
  ['--filter', '@watchroom/room', 'exec', 'wrangler', 'dev', ...process.argv.slice(2)],
  { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32' },
)
/**
 * Copies a child stream to both the log file and this process's own stream.
 * @param {import('node:stream').Readable} stream
 * @param {import('node:stream').Writable} out
 */
function tee(stream, out) {
  stream.on('data', (chunk) => {
    file.write(chunk)
    out.write(chunk)
  })
}
tee(child.stdout, process.stdout)
tee(child.stderr, process.stderr)
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal))
child.on('exit', (code, signal) => {
  file.end()
  process.exit(code ?? (signal ? 1 : 0))
})
