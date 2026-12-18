/**
 * Release policy for the extension manifest, built bundles and size budgets (hardening 17b).
 * Pure functions: the caller reads files; these only decide. Every violation names its rule.
 */

export interface ContentScript {
  matches?: string[]
  js?: string[]
  world?: string
  all_frames?: boolean
  match_about_blank?: boolean
  run_at?: string
}

export interface Manifest {
  manifest_version?: number
  name?: string
  description?: string
  background?: unknown
  version?: string
  icons?: Record<string, string>
  action?: { default_title?: string; default_icon?: Record<string, string> }
  minimum_chrome_version?: string
  permissions?: string[]
  host_permissions?: string[]
  optional_host_permissions?: unknown
  optional_permissions?: unknown
  externally_connectable?: unknown
  update_url?: unknown
  key?: unknown
  content_security_policy?: unknown
  web_accessible_resources?: Array<{ matches?: string[]; use_dynamic_url?: boolean }>
  content_scripts?: ContentScript[]
  browser_specific_settings?: {
    gecko?: {
      id?: string
      data_collection_permissions?: { required?: string[]; optional?: unknown }
    }
  }
}

/**
 * Every web page, for the video detector (ADR 0020). Nothing wider: no file:, ftp: or <all_urls>.
 */
export const ALL_PAGES: readonly string[] = ['http://*/*', 'https://*/*']
export const EXTENSION_PERMISSIONS: readonly string[] = ['storage']

/** The gecko id the config falls back to; a release must replace it (hardening 17m). */
export const PLACEHOLDER_GECKO_ID = 'watchroom@watchroom.example'

/**
 * Firefox data collection categories the extension declares as required (issue #30), for what
 * its background script sends the room server:
 * - websiteActivity: play, pause and seek actions with positions, and the player's sync status;
 * - browsingActivity: the shared title's canonical watch URL, content id and page title;
 * - personalCommunications: party chat messages and reactions typed in the overlay.
 * The display name is a nickname typed for the party, not an account identity, so it is not
 * personallyIdentifyingInfo (owner decision). Nothing is optional: optional categories need a
 * runtime consent request the extension does not make, so the check rejects them. Change this
 * only together with the store privacy disclosures (docs/release/store_prep.md, hardening 17n).
 */
export const DATA_COLLECTION_REQUIRED: readonly string[] = [
  'websiteActivity',
  'browsingActivity',
  'personalCommunications',
]

/** Icon sizes every build ships: toolbar (16, 32), extension pages (48), store and install (128). */
export const ICON_SIZES: readonly number[] = [16, 32, 48, 128]

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const PNG_RGBA = 6

/** Width, height and colour type from a PNG's IHDR chunk, or null if the bytes are not a PNG. */
export function pngHeader(
  bytes: Uint8Array,
): { width: number; height: number; colorType: number } | null {
  if (bytes.length < 26 || PNG_SIGNATURE.some((b, i) => bytes[i] !== b)) return null
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const isIhdr = v.getUint32(8) === 13 && String.fromCharCode(...bytes.subarray(12, 16)) === 'IHDR'
  if (!isIhdr) return null
  return { width: v.getUint32(16), height: v.getUint32(20), colorType: bytes[25]! }
}

/**
 * The manifest names one square RGBA PNG per size in `ICON_SIZES`, and the toolbar button uses the
 * same set. The Chrome Web Store needs the 128 px icon inside the zip; transparency keeps the
 * rounded mark from sitting on a white square. `read` returns a file's bytes, or null if absent.
 */
export function checkIcons(m: Manifest, read: (file: string) => Uint8Array | null): string[] {
  const errors: string[] = []
  const icons = m.icons ?? {}
  const sizes = Object.keys(icons)
    .map(Number)
    .sort((a, b) => a - b)
  if (JSON.stringify(sizes) !== JSON.stringify(ICON_SIZES))
    errors.push(
      `icons must name ${ICON_SIZES.join(', ')} px, got ${JSON.stringify(m.icons ?? null)}`,
    )
  if (!m.icons || JSON.stringify(m.action?.default_icon) !== JSON.stringify(m.icons))
    errors.push('action.default_icon must equal icons')
  for (const size of ICON_SIZES) {
    const file = icons[String(size)]
    if (!file) continue
    const head = (() => {
      const bytes = read(file)
      return bytes ? pngHeader(bytes) : null
    })()
    if (!head) errors.push(`icon ${file} is missing or not a PNG`)
    else if (head.width !== size || head.height !== size)
      errors.push(`icon ${file} is ${head.width}x${head.height}, expected ${size}x${size}`)
    else if (head.colorType !== PNG_RGBA)
      errors.push(
        `icon ${file} has no alpha channel (PNG colour type ${head.colorType}, expected ${PNG_RGBA})`,
      )
  }
  return errors
}

export interface ManifestContext {
  /** `SITE_MATCHES` from apps/extension/src/sites.ts, the single source of supported hosts. */
  siteMatches: string[]
  /** App origins the build trusts, as exact origins (https://host). */
  appOrigins: string[]
  /** apps/extension/package.json version. */
  packageVersion: string
  /** The only script allowed to run in the page's MAIN world (Netflix's player API). */
  mainWorldScript: string
  /** The only script allowed on every page and in every frame: the video detector. */
  detectorScript: string
  /** A release build: the gecko id must be the real one, not the placeholder. */
  release?: boolean
}

export const MIN_CHROME_VERSION = 116

/** Everything else is refused, so a new browser feature cannot widen a build unnoticed. */
const MANIFEST_KEYS = new Set([
  'manifest_version',
  'name',
  'description',
  'version',
  'icons',
  'action',
  'minimum_chrome_version',
  'permissions',
  'host_permissions',
  'background',
  'content_scripts',
  'web_accessible_resources',
  'browser_specific_settings',
])
const CONTENT_SCRIPT_KEYS = new Set([
  'matches',
  'js',
  'css',
  'world',
  'all_frames',
  'match_about_blank',
  'run_at',
])

export function checkManifest(m: Manifest, ctx: ManifestContext): string[] {
  const errors: string[] = []
  const perms = m.permissions ?? []
  if (!sameSet(perms, EXTENSION_PERMISSIONS))
    errors.push(
      `permissions must be exactly ${JSON.stringify(EXTENSION_PERMISSIONS)}, got ${JSON.stringify(perms)}`,
    )
  if (!sameSet(m.host_permissions ?? [], ALL_PAGES))
    errors.push(
      `host_permissions must be exactly ${JSON.stringify(ALL_PAGES)}, got ${JSON.stringify(m.host_permissions ?? [])}`,
    )
  for (const key of Object.keys(m))
    if (!MANIFEST_KEYS.has(key)) errors.push(`${key} is not allowed`)

  for (const origin of ctx.appOrigins) {
    const problem = appOriginProblem(origin)
    if (problem) errors.push(`app origin ${origin} ${problem}`)
  }
  const appMatches = ctx.appOrigins.map((o) => `${o}/*`)
  const allowedMatches = new Set([...ctx.siteMatches, ...appMatches])
  const siteMatches = new Set(ctx.siteMatches)

  const nested: [string, object | undefined, string[]][] = [
    ['action', m.action, ['default_title', 'default_icon']],
    ['browser_specific_settings', m.browser_specific_settings, ['gecko']],
    [
      'gecko',
      m.browser_specific_settings?.gecko,
      ['id', 'strict_min_version', 'data_collection_permissions'],
    ],
  ]
  for (const [name, value, allowed] of nested)
    for (const key of Object.keys(value ?? {}))
      if (!allowed.includes(key)) errors.push(`${name}.${key} is not allowed`)

  for (const [i, r] of (m.web_accessible_resources ?? []).entries()) {
    const matches = r.matches ?? []
    if (!matches.length || matches.some((x) => !siteMatches.has(x)))
      errors.push(`web_accessible_resources[${i}] must match only supported site hosts`)
    if (r.use_dynamic_url !== true)
      errors.push(`web_accessible_resources[${i}] must set use_dynamic_url`)
  }

  for (const cs of m.content_scripts ?? []) {
    const name = (cs.js ?? []).join(',') || '(no js)'
    const matches = cs.matches ?? []
    for (const key of Object.keys(cs))
      if (!CONTENT_SCRIPT_KEYS.has(key)) errors.push(`content script ${name} may not use ${key}`)
    if (!matches.length) errors.push(`content script ${name} has no matches`)
    if ((cs.js ?? []).length === 1 && cs.js?.[0] === ctx.detectorScript) {
      if (!sameSet(matches, ALL_PAGES))
        errors.push(`content script ${name} must match exactly ${JSON.stringify(ALL_PAGES)}`)
      if (cs.world === 'MAIN') errors.push(`content script ${name} may not run in the MAIN world`)
      if (cs.match_about_blank) errors.push(`content script ${name} may not use match_about_blank`)
      continue
    }
    for (const match of matches) {
      if (!match.startsWith('https://'))
        errors.push(`content script ${name} match ${match} must be https`)
      else if (!allowedMatches.has(match))
        errors.push(`content script ${name} match ${match} is not a supported site or app origin`)
    }
    if (cs.world === 'MAIN') {
      const only = (cs.js ?? []).length === 1 && cs.js?.[0] === ctx.mainWorldScript
      if (!only) errors.push(`content script ${name} may not run in the MAIN world`)
      if (matches.some((x) => appMatches.includes(x)))
        errors.push(`content script ${name} runs in the MAIN world on the app origin`)
    }
    if (cs.all_frames) errors.push(`content script ${name} may not use all_frames`)
    if (cs.match_about_blank) errors.push(`content script ${name} may not use match_about_blank`)
  }

  const chrome = Number(m.minimum_chrome_version)
  if (!Number.isInteger(chrome) || chrome < MIN_CHROME_VERSION)
    errors.push(`minimum_chrome_version must be at least ${MIN_CHROME_VERSION}`)
  if (m.version !== ctx.packageVersion)
    errors.push(`version ${m.version} does not equal package.json ${ctx.packageVersion}`)

  // Every build carries the gecko block (Chrome ignores it), so a missing block or declaration is
  // an error, not a reason to skip the check.
  const gecko = m.browser_specific_settings?.gecko
  if (!gecko) {
    errors.push('browser_specific_settings.gecko is missing')
  } else {
    const required = gecko.data_collection_permissions?.required ?? []
    // Sorted comparison: exact even if either list had duplicates.
    const exact =
      JSON.stringify([...required].sort()) === JSON.stringify([...DATA_COLLECTION_REQUIRED].sort())
    if (!exact)
      errors.push(
        `gecko data_collection_permissions.required must be exactly ${JSON.stringify(DATA_COLLECTION_REQUIRED)}`,
      )
    if (gecko.data_collection_permissions?.optional !== undefined)
      errors.push('gecko data_collection_permissions.optional must be absent')
    if (!gecko.id) errors.push('gecko id is missing')
    else if (ctx.release && gecko.id === PLACEHOLDER_GECKO_ID)
      errors.push('gecko id is the placeholder; set WXT_GECKO_ID for a release build')
  }
  return errors
}

/** Same entries in any order. Sorted comparison, so a duplicate counts as a difference. */
function sameSet(a: readonly string[], b: readonly string[]): boolean {
  return JSON.stringify([...a].sort()) === JSON.stringify([...b].sort())
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '0.0.0.0'])

/** A store build may only trust exact https origins on public hosts. */
export function appOriginProblem(origin: string): string | null {
  let url: URL
  try {
    url = new URL(origin)
  } catch {
    return 'is not a URL'
  }
  if (origin.includes('*')) return 'must not contain a wildcard'
  if (url.origin !== origin) return 'must be an exact origin (no path, slash or whitespace)'
  if (url.protocol !== 'https:') return 'must be https'
  if (LOOPBACK_HOSTS.has(url.hostname) || url.hostname.endsWith('.localhost'))
    return 'must not be a loopback host'
  return null
}

/** A pattern the bundle scan flags, with a short reason. */
export interface ScanRule {
  id: string
  pattern: RegExp
}

/** An accepted occurrence: exact text in one file, with the library and the reason. */
export interface ScanAllow {
  rule: string
  file: string
  text: string
  reason: string
}

/**
 * Text patterns for code loading and code generation. A text scan cannot see through aliasing
 * (`let f = Function; f(code)`, as zod itself does), so these catch the direct and common indirect
 * forms; the MV3 default CSP remains the runtime backstop for everything else.
 */
export const SCAN_RULES: ScanRule[] = [
  // Cookies and request headers: the extension never reads them.
  { id: 'credential-access', pattern: /document\.cookie|extraHeaders|requestHeaders/g },
  { id: 'localhost', pattern: /localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0/g },
  // import("https://...") and protocol relative import("//...").
  { id: 'remote-import', pattern: /import\(\s*["'`](?:https?:)?\/\//g },
  { id: 'remote-importScripts', pattern: /importScripts\(\s*["'`](?:https?:)?\/\//g },
  { id: 'remote-script-src', pattern: /<script[^>]+src\s*=\s*["'`]?(?:https?:)?\/\//gi },
  // Building script elements is how remote code gets injected; the bundles have none today.
  { id: 'script-element', pattern: /createElement\(\s*["'`]script["'`]\s*\)/gi },
  // Any reference to eval: eval(x), (0,eval)(x), globalThis.eval(x), eval`x`.
  { id: 'eval', pattern: /(?<![\w$])eval(?![\w$])/g },
  // Calls of Function, bare or through a global: Function(x), new Function(x),
  // window.Function(x), new self.Function(x), Function`x`.
  { id: 'function-constructor', pattern: /(?<![\w$])Function\s*[(`]/g },
]

export interface ScanFinding {
  rule: string
  file: string
  snippet: string
}

/**
 * Finds rule matches in one file. A match is accepted only if an allowlist entry for the same
 * rule and the same file contains it within its exact text.
 */
export function scanBundle(file: string, source: string, allow: ScanAllow[]): ScanFinding[] {
  const findings: ScanFinding[] = []
  for (const rule of SCAN_RULES) {
    for (const match of source.matchAll(rule.pattern)) {
      const at = match.index
      const accepted = allow.some((a) => {
        if (a.rule !== rule.id || a.file !== file) return false
        // The allowed text must surround this exact match.
        for (
          let start = source.indexOf(a.text);
          start >= 0;
          start = source.indexOf(a.text, start + 1)
        )
          if (start <= at && at + match[0].length <= start + a.text.length) return true
        return false
      })
      if (!accepted)
        findings.push({ rule: rule.id, file, snippet: source.slice(Math.max(0, at - 40), at + 40) })
    }
  }
  return findings
}

export interface BudgetRow {
  file: string
  gzipBytes: number
  budgetBytes: number | null
  ok: boolean
}

/**
 * Compares gzip sizes to budgets in KB (1 KB = 1024 bytes). Exactly at the budget passes. Every
 * built file needs a budget and every budget needs a built file, so nothing grows unwatched.
 */
export function checkBudgets(
  sizes: Record<string, number>,
  budgets: Record<string, { gzipKB: number }>,
): { rows: BudgetRow[]; errors: string[] } {
  const rows: BudgetRow[] = []
  const errors: string[] = []
  for (const [file, gzipBytes] of Object.entries(sizes).sort()) {
    const budget = budgets[file]
    const budgetBytes = budget ? Math.round(budget.gzipKB * 1024) : null
    const ok = budgetBytes !== null && gzipBytes <= budgetBytes
    rows.push({ file, gzipBytes, budgetBytes, ok })
    if (budgetBytes === null) errors.push(`${file} has no budget`)
    else if (!ok)
      errors.push(`${file} is ${gzipBytes} bytes gzip, over its ${budgetBytes} byte budget`)
  }
  for (const file of Object.keys(budgets))
    if (!(file in sizes)) errors.push(`budget for ${file} matches no built file`)
  return { rows, errors }
}
