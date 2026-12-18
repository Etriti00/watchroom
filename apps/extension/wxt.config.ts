import { readFileSync } from 'node:fs'
import { defineConfig } from 'wxt'
// Placeholder until the store listing fixes the id; the release policy check rejects it.
import {
  ALL_PAGES,
  DATA_COLLECTION_REQUIRED,
  EXTENSION_PERMISSIONS,
  ICON_SIZES,
  PLACEHOLDER_GECKO_ID,
} from '../../scripts/lib/extension-policy'

// One version source: package.json. The release tag must equal it (scripts/release-version.ts).
// Rendered from apps/web/public/favicon.svg by scripts/render-icons.ts; the toolbar uses the same set.
const icons = Object.fromEntries(ICON_SIZES.map((s) => [String(s), `icon/${s}.png`]))

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as {
  version: string
}

// Access to all sites and webRequest serve the video detector only (ADR 0020). It is off without
// an open party tab, listens without headers or cookies, and cannot change a request. No cookies permission.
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
    version: pkg.version,
    // ADR 0007: MAIN world content scripts and the APIs the adapters use need Chrome 116.
    minimum_chrome_version: '116',
    permissions: [...EXTENSION_PERMISSIONS],
    host_permissions: [...ALL_PAGES],
    icons,
    action: { default_title: 'Watchroom', default_icon: icons },
    browser_specific_settings: {
      gecko: {
        id: process.env.WXT_GECKO_ID || PLACEHOLDER_GECKO_ID,
        // data_collection_permissions needs Firefox 140; the store linter warns without this.
        strict_min_version: '140.0',
        // Firefox's required declaration; the list and its reasoning live with the policy check.
        data_collection_permissions: { required: [...DATA_COLLECTION_REQUIRED] },
      },
    },
  },
  zip: {
    // Fixed names: the release workflow names exactly these files (hardening 7.6).
    artifactTemplate: 'watchroom-{{version}}-{{browser}}.zip',
    sourcesTemplate: 'watchroom-{{version}}-sources.zip',
    // Firefox reviewers rebuild from source, which needs the shared workspace packages too.
    sourcesRoot: '../..',
    includeSources: [
      'apps/extension/**',
      'packages/**',
      'scripts/check-extension.ts',
      'scripts/lib/**',
      'package.json',
      // Every workspace manifest, so the lockfile installs exactly from the sources zip.
      'apps/*/package.json',
      'workers/*/package.json',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
      'tsconfig.base.json',
      'tsconfig.json',
    ],
  },
})
