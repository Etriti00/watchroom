import { defineConfig, devices } from '@playwright/test'

const PORT = 8787

export default defineConfig({
  timeout: 60_000,
  globalSetup: './tests/global-setup.ts',
  fullyParallel: true,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: 'api', testDir: 'tests/api' },
    // Loads the built extension (pnpm --filter @watchroom/extension build) into persistent contexts.
    {
      name: 'extension',
      testDir: 'tests/extension',
      // Runs after the UI suite: both launch many browsers, and overlapping them starves the CPU
      // enough to distort the sync latency measurements in either suite.
      dependencies: ['ui'],
    },
    {
      name: 'ui',
      testDir: 'tests/e2e',
      use: {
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
      },
    },
  ],
  webServer: {
    // Serves the built web app and the API from one origin, exactly like production.
    command: `pnpm --filter @watchroom/web build && pnpm --filter @watchroom/extension build:e2e && pnpm --filter @watchroom/room exec wrangler dev --port ${PORT} --ip 127.0.0.1 --var HOST_GRACE_MS:2000 --var RATE_LIMIT_SCALE:100 --var APP_ORIGINS:http://localhost:5173`,
    url: `http://127.0.0.1:${PORT}/health/live`,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
})
