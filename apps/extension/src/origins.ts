/** Local Watchroom servers, trusted only by local, development and E2E builds. */
const LOCAL_ORIGINS = 'http://127.0.0.1:8787,http://localhost:8787,http://localhost:5173'

/**
 * Origins of the Watchroom web app this build trusts. A production build must set
 * WXT_APP_ORIGINS (wxt.config.ts fails the build otherwise), so it never trusts localhost.
 */
export const APP_ORIGINS: string[] = (
  import.meta.env.WXT_APP_ORIGINS ?? (import.meta.env.MODE === 'production' ? '' : LOCAL_ORIGINS)
)
  .split(',')
  .map((s: string) => s.trim())
  .filter(Boolean)
