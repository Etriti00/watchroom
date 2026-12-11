import type { Logger, Where } from './logger.js'

/**
 * Runs work the caller does not wait for, logging a failure under `where` instead of leaving an
 * unhandled rejection (F5).
 */
export function runDetached(
  work: Promise<unknown>,
  log: Pick<Logger, 'error'>,
  where: Where,
): void {
  work.catch((err: unknown) => log.error(where, err))
}
