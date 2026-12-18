// Checks built bundles against the release policy and size budgets (hardening 17b, ADR 0005 and
// ADR 0007). Node built ins only, so CI can run it without extra installs:
//   node scripts/check-extension.ts extension <unpacked build dir>   (store build)
//   node scripts/check-extension.ts web <apps/web/dist>
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { gzipSync } from 'node:zlib'
import { SITE_MATCHES } from '../apps/extension/src/sites.ts'
import {
  checkBudgets,
  checkIcons,
  checkManifest,
  scanBundle,
  type BudgetRow,
  type Manifest,
  type ScanAllow,
} from './lib/extension-policy.ts'

const root = join(import.meta.dirname, '..')

/** Accepted scan findings. Each names the library and why it is safe. */
const SCAN_ALLOW: ScanAllow[] = [
  ...['background.js', 'content-scripts/player.js'].map((file) => ({
    rule: 'function-constructor',
    file,
    text: 'try{return Function(``),!0}catch{return!1}',
    reason:
      'zod 4 probes whether code generation is allowed. The MV3 default CSP blocks it, the probe ' +
      'catches the error, and zod uses its non generating path. Verified in the built output.',
  })),
]

function filesWithExtension(dir: string, extensions: string[]): string[] {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((f) => extensions.some((e) => f.endsWith(e)))
    .map((f) => f.split(sep).join('/'))
    .sort()
}

const jsFiles = (dir: string) => filesWithExtension(dir, ['.js'])

function gzipSize(path: string): number {
  return gzipSync(readFileSync(path), { level: 9 }).length
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T
}

function printTable(rows: BudgetRow[]) {
  const kb = (b: number | null) => (b === null ? '-' : `${(b / 1024).toFixed(1)} KB`)
  console.log('\nbundle'.padEnd(42) + 'gzip'.padStart(11) + 'budget'.padStart(11) + '  status')
  for (const r of rows)
    console.log(
      r.file.padEnd(41) +
        kb(r.gzipBytes).padStart(11) +
        kb(r.budgetBytes).padStart(11) +
        `  ${r.ok ? 'ok' : 'FAIL'}`,
    )
}

function checkExtension(dir: string): string[] {
  const errors: string[] = []
  const pkg = readJson<{ version: string }>(join(root, 'apps/extension/package.json'))
  const appOrigins = (process.env.WXT_APP_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (!appOrigins.length) errors.push('WXT_APP_ORIGINS must name the app origins the build trusts')
  const manifest = readJson<Manifest>(join(dir, 'manifest.json'))
  errors.push(
    ...checkIcons(manifest, (file) => {
      try {
        return readFileSync(join(dir, file))
      } catch (e) {
        // A missing file is reported as "missing or not a PNG"; any other read error is a real fault.
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw e
      }
    }).map((e) => `manifest: ${e}`),
  )
  errors.push(
    ...checkManifest(manifest, {
      siteMatches: SITE_MATCHES,
      appOrigins,
      packageVersion: pkg.version,
      mainWorldScript: 'content-scripts/netflix-main.js',
      detectorScript: 'content-scripts/detect.js',
      release,
    }).map((e) => `manifest: ${e}`),
  )
  const files = jsFiles(dir)
  // Pages are scanned too, so a future popup with a remote script tag is caught.
  for (const f of filesWithExtension(dir, ['.js', '.html']))
    for (const hit of scanBundle(f, readFileSync(join(dir, f), 'utf8'), SCAN_ALLOW))
      errors.push(`scan: ${hit.rule} in ${hit.file}: ...${hit.snippet}...`)
  const sizes = Object.fromEntries(files.map((f) => [f, gzipSize(join(dir, f))]))
  const budgets = readJson<Record<string, { gzipKB: number }>>(
    join(root, 'apps/extension/budgets.json'),
  )
  const { rows, errors: budgetErrors } = checkBudgets(sizes, budgets)
  printTable(rows)
  return [...errors, ...budgetErrors]
}

/** Web budgets: the JS index.html loads up front, and everything loaded later. */
function checkWeb(dir: string): string[] {
  const html = readFileSync(join(dir, 'index.html'), 'utf8')
  const files = new Set(jsFiles(dir))
  const errors: string[] = []
  const initial = new Set<string>()
  for (const m of html.matchAll(/<(?:script|link)[^>]+(?:src|href)="([^"]+\.js)"/g)) {
    const path = m[1]!.replace(/^\.?\//, '')
    // A reference that matches no built file (a CDN URL, a wrong path) must not shrink the total.
    if (files.has(path)) initial.add(path)
    else errors.push(`web: index.html loads ${m[1]}, which is not a file in the build`)
  }
  if (!initial.size)
    errors.push('web: index.html loads no JS; the initial bundle cannot be measured')
  if (errors.length) return errors
  let initialBytes = 0
  let lazyBytes = 0
  for (const f of files) {
    const size = gzipSize(join(dir, f))
    if (initial.has(f)) initialBytes += size
    else lazyBytes += size
  }
  const budgets = readJson<Record<string, { gzipKB: number }>>(join(root, 'apps/web/budgets.json'))
  const { rows, errors: budgetErrors } = checkBudgets(
    { initial: initialBytes, lazy: lazyBytes },
    budgets,
  )
  printTable(rows)
  return budgetErrors
}

const [mode, dirArg, flag] = process.argv.slice(2)
// `--release`: the stricter checks that apply only to what is published (a real gecko id).
const release = flag === '--release'
if ((mode !== 'extension' && mode !== 'web') || !dirArg) {
  console.error('usage: node scripts/check-extension.ts <extension|web> <build dir> [--release]')
  process.exit(2)
}
// resolve, not join: the release workflow passes an absolute path.
const dir = resolve(process.cwd(), dirArg)
console.log(`Checking ${mode} build in ${relative(root, dir) || '.'}`)
const errors = mode === 'extension' ? checkExtension(dir) : checkWeb(dir)
for (const e of errors) console.error(`::error::${e}`)
console.log(errors.length ? `\n${errors.length} violation(s)` : '\nAll checks passed')
process.exit(errors.length ? 1 : 0)
