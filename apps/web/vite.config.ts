import { readFileSync } from 'node:fs'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { renderHeaders } from '../../scripts/lib/csp'

/** Writes `_headers` with the CSP's exact socket origins; the build fails on a bad setting. */
function securityHeaders(): Plugin {
  return {
    name: 'watchroom-security-headers',
    apply: 'build',
    generateBundle() {
      const template = readFileSync(new URL('./headers.template', import.meta.url), 'utf8')
      this.emitFile({
        type: 'asset',
        fileName: '_headers',
        source: renderHeaders(template, process.env),
      })
    },
  }
}

export default defineConfig({
  plugins: [react(), tailwindcss(), securityHeaders()],
  server: {
    port: 5173,
    proxy: {
      '/v1': { target: 'http://127.0.0.1:8787', ws: true, changeOrigin: false },
      '/health': 'http://127.0.0.1:8787',
    },
  },
  build: { target: 'es2022', sourcemap: true },
})
