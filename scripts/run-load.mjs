// Runs the load project (hardening 17i). LOAD=1 makes it the only project; LOAD_ROOMS,
// LOAD_MEMBERS and LOAD_SECONDS pass through from the caller's environment.
import { spawnSync } from 'node:child_process'

const result = spawnSync('pnpm', ['exec', 'playwright', 'test', ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: { ...process.env, LOAD: '1' },
  shell: process.platform === 'win32',
})
process.exit(result.status ?? 1)
