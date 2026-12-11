// Runs the load project (hardening 17i). LOAD=1 makes it the only project; LOAD_ROOMS,
// LOAD_MEMBERS and LOAD_SECONDS pass through from the caller's environment.
import { spawnSync } from 'node:child_process'
import { rmSync } from 'node:fs'

// A fresh report per run. Not in the tests: Playwright restarts its worker after a failure, and
// a reset there would erase the scenarios that already ran.
rmSync('load-report.json', { force: true })

const result = spawnSync('pnpm', ['exec', 'playwright', 'test', ...process.argv.slice(2)], {
  stdio: 'inherit',
  // LOAD_STARTED_AT lets the report count the minutes used; the Load workflow sets it earlier.
  env: { LOAD_STARTED_AT: String(Date.now()), ...process.env, LOAD: '1' },
  shell: process.platform === 'win32',
})
process.exit(result.status ?? 1)
