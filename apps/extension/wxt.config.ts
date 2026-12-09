import { defineConfig } from 'wxt'

// The extension asks for storage only. Content scripts run on the listed streaming sites and
// on the Watchroom app origin; no cookies, no webRequest, no access to all sites.
export default defineConfig({
  manifestVersion: 3,
  manifest: {
    name: 'Watchroom',
    description: 'Watch Netflix, YouTube and more together, perfectly in sync.',
    version: '0.1.0',
    permissions: ['storage'],
    action: { default_title: 'Watchroom' },
    browser_specific_settings: { gecko: { id: 'watchroom@watchroom.example' } },
  },
})
