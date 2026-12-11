import { safeEqual, sha256 } from './util.js'

/**
 * Reads an optional numeric override from the Worker environment. Unset means the default; a
 * value that is not a positive number fails loudly, so a typo can never silently turn a limit or
 * timer off (NaN compares false with everything).
 */
export function positiveNumberVar(
  value: string | undefined,
  fallback: number,
  name: string,
): number {
  if (value === undefined || value === '') return fallback
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number`)
  return n
}

/** Settings that only local end to end tests may change. Outside local they are ignored. */
export const TEST_OVERRIDES = [
  'RATE_LIMIT_SCALE',
  'HOST_GRACE_MS',
  'IDLE_EXPIRY_MS',
  'UNCLAIMED_TTL_MS',
  'WAIT_TIMEOUT_MS',
  'MAX_MEMBERS_EVER',
  'METRICS_ECHO',
  'DEAD_PEER_MS',
  'SWEEP_INTERVAL_MS',
  'FAULT_INJECT',
] as const
export type TestOverride = (typeof TEST_OVERRIDES)[number]

export type ConfigEnv = {
  ENVIRONMENT?: string
  CREATE_CODE?: string
  PROBE_CODE?: string
  LOG_SALT?: string
} & Partial<Record<TestOverride, string>>

export const MIN_CODE_LENGTH = 16
export const MIN_SALT_LENGTH = 32

/** Only the exact value `local` is local. A missing ENVIRONMENT means production (fail closed). */
export function isLocal(env: ConfigEnv): boolean {
  return env.ENVIRONMENT === 'local'
}

/** A numeric test override, honoured only in local; everywhere else the default applies. */
export function testOverride(env: ConfigEnv, name: TestOverride, fallback: number): number {
  return isLocal(env) ? positiveNumberVar(env[name], fallback, name) : fallback
}

/**
 * Test only fault injection, honoured only in local: `FAULT_INJECT=<point>:<message>` makes the
 * named point throw an Error with that message, to prove errors are answered and logged safely.
 */
export function injectFault(env: ConfigEnv, point: 'route' | 'message' | 'hello'): void {
  if (!isLocal(env)) return
  const [at, ...msg] = (env.FAULT_INJECT ?? '').split(':')
  if (at === point) throw new Error(msg.join(':') || 'injected fault')
}

/** Names of test overrides set outside local (they are ignored, and readiness reports it). */
export function overridesSetOutsideLocal(env: ConfigEnv): TestOverride[] {
  if (isLocal(env)) return []
  return TEST_OVERRIDES.filter((n) => env[n] !== undefined && env[n] !== '')
}

/** The HMAC key for roomHash, or null when missing or too short (roomHash is then omitted). */
export function logSalt(env: ConfigEnv): string | null {
  const s = env.LOG_SALT
  return s !== undefined && s.length >= MIN_SALT_LENGTH ? s : null
}

/** PROBE_CODE counts only when present and long enough, in every environment. */
function probeCode(env: ConfigEnv): string | null {
  const p = env.PROBE_CODE
  return p !== undefined && p.length >= MIN_CODE_LENGTH ? p : null
}

export type GateDecision = 'allow' | 'deny' | 'misconfigured'

/**
 * Room creation gate. Outside local a missing or short CREATE_CODE fails closed (503). In local an
 * empty CREATE_CODE leaves the gate open. Codes are compared through their hashes so the
 * comparison never depends on the secret's length.
 */
export async function creationGate(env: ConfigEnv, supplied: string): Promise<GateDecision> {
  const create = env.CREATE_CODE ?? ''
  const local = isLocal(env)
  if (!local && create.length < MIN_CODE_LENGTH) return 'misconfigured'
  const probe = probeCode(env)
  if (local && create === '' && probe === null) return 'allow'
  const given = await sha256(supplied)
  for (const secret of [create, probe]) {
    if (!secret) continue
    if (safeEqual(given, await sha256(secret))) return 'allow'
  }
  // In local an empty CREATE_CODE keeps the gate open even when a probe code is configured.
  return local && create === '' ? 'allow' : 'deny'
}

/** Names of the settings that make the deployment not ready. Empty means ready. */
export function readinessProblems(env: ConfigEnv): string[] {
  if (isLocal(env)) return []
  const problems: string[] = []
  if (logSalt(env) === null) problems.push('LOG_SALT')
  if ((env.CREATE_CODE ?? '').length < MIN_CODE_LENGTH) problems.push('CREATE_CODE')
  if (env.PROBE_CODE !== undefined && env.PROBE_CODE !== '' && probeCode(env) === null)
    problems.push('PROBE_CODE')
  return [...problems, ...overridesSetOutsideLocal(env)]
}
