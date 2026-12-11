import type { EndReason } from '@watchroom/client'

/** Overlay status when this tab's party connection has ended, by reason. */
export const endedStatus: Record<EndReason, string> = {
  kicked: 'Removed from the party',
  not_found: 'Party ended',
  locked: 'Party locked',
  full: 'Party is full',
  invalid_token: 'Party ended',
  outdated: 'Update the extension',
  too_many_connections: 'Too many tabs. Close one to rejoin.',
}
