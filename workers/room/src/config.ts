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
