import { defineConfig } from 'wxt'

// The extension asks for storage only. Content scripts run on the listed streaming sites and
// on the Watchroom app origin; no cookies, no webRequest, no access to all sites.
export default defineConfig({
  manifestVersion: 3,
  hooks: {
    'build:before': (wxt) => {
      // A store build must name its app origins; it must never fall back to trusting localhost.
      if (wxt.config.mode === 'production' && !process.env.WXT_APP_ORIGINS) {
        throw new Error(
          'Set WXT_APP_ORIGINS (for example https://watchroom.example) for production builds, or use the sideload build (pnpm build).',
        )
      }
    },
  },
  manifest: {
    name: 'Watchroom',
    description: 'Watch Netflix, YouTube and more together, perfectly in sync.',
    version: '0.1.0',
    // ADR 0007: MAIN world content scripts and the APIs the adapters use need Chrome 116.
    minimum_chrome_version: '116',
    permissions: ['storage'],
    action: { default_title: 'Watchroom' },
    browser_specific_settings: { gecko: { id: 'watchroom@watchroom.example' } },
  },
})
