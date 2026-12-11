import { defineConfig, devices } from '@playwright/test'
import { LOG_SALT } from './tests/fixtures/logs'

// Tests own this port and always start a fresh server with test settings; dev uses 8787.
const PORT = 8788

/**
 * `pnpm test:load` sets LOAD=1: then only the load project exists. It starts its own workers
 * (ManagedWorker), so neither the shared test server nor the generated clip is needed.
 */
const LOAD = process.env.LOAD === '1'

const uiUse = {
  ...devices['Desktop Chrome'],
  permissions: ['clipboard-read', 'clipboard-write'],
  launchOptions: {
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
      // Tab share tests capture the fixture tab without a picker.
      '--auto-select-tab-capture-source-by-title=Watchroom Tab Fixture',
    ],
  },
}

export default defineConfig({
  timeout: 60_000,
  globalSetup: LOAD ? undefined : './tests/global-setup.ts',
  fullyParallel: true,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: LOAD
    ? [
        // Manual load scenarios (hardening 17i): one at a time, each on its own worker.
        {
          name: 'load',
          testDir: 'tests/load',
          fullyParallel: false,
          workers: 1,
          // The window plus room setup and teardown for the largest fleet.
          timeout: (Number(process.env.LOAD_SECONDS ?? 60) + 600) * 1000,
        },
      ]
    : [
        { name: 'api', testDir: 'tests/api' },
        { name: 'ui', testDir: 'tests/e2e', grepInvert: /@perf/, use: uiUse },
        // Loads the E2E build of the extension (pnpm --filter @watchroom/extension build:e2e).
        { name: 'extension', testDir: 'tests/extension', grepInvert: /@perf/ },
        // Connection faults through a TCP proxy (ADR 0013). Serial and after the parallel projects:
        // the journeys measure sync after recovery, and parallel browsers would distort it. perf runs
        // after chaos, so a chaos failure also skips the sync latency gates.
        {
          name: 'chaos',
          testDir: 'tests/chaos',
          fullyParallel: false,
          workers: 1,
          use: uiUse,
          dependencies: ['api', 'ui', 'extension'],
        },
        // Sync latency gates measure wall clock timing, so they run alone, one at a time, after
        // everything else. Sharing the CPU with parallel browsers distorts the result.
        {
          name: 'perf',
          testDir: 'tests',
          testMatch: ['e2e/**/*.spec.ts', 'extension/**/*.spec.ts'],
          grep: /@perf/,
          fullyParallel: false,
          workers: 1,
          use: uiUse,
          dependencies: ['api', 'ui', 'extension', 'chaos'],
        },
      ],
  webServer: LOAD
    ? undefined
    : {
        // Serves the built web app and the API from one origin, exactly like production.
        command: `pnpm --filter @watchroom/web build && pnpm --filter @watchroom/extension build:e2e && node scripts/serve-test-worker.mjs --port ${PORT} --ip 127.0.0.1 --var ENVIRONMENT:local --var METRICS_ECHO:1 --var LOG_SALT:${LOG_SALT} --var HOST_GRACE_MS:2000 --var RATE_LIMIT_SCALE:100 --var UNCLAIMED_TTL_MS:20000 --var IDLE_EXPIRY_MS:15000 --var WAIT_TIMEOUT_MS:4000 --var DEAD_PEER_MS:25000 --var SWEEP_INTERVAL_MS:30000 --var MAX_MEMBERS_EVER:40 --var APP_ORIGINS:http://localhost:5173`,
        url: `http://127.0.0.1:${PORT}/health/live`,
        reuseExistingServer: false,
        // The E2E extension build trusts the test server.
        env: {
          WXT_APP_ORIGINS: `http://127.0.0.1:${PORT}`,
          // The web build writes these into its CSP (hardening 6.6); http is allowed only here.
          WEB_BUILD_TARGET: 'e2e',
          APP_ORIGIN: `http://127.0.0.1:${PORT}`,
          LIVEKIT_ORIGIN: 'http://127.0.0.1:7880',
        },
        timeout: 120_000,
      },
})
