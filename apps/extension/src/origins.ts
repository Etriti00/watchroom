/** Origins of the Watchroom web app this build trusts. Set at build time. */
export const APP_ORIGINS: string[] = (
  import.meta.env.WXT_APP_ORIGINS ??
  'http://127.0.0.1:8787,http://localhost:8787,http://localhost:5173'
)
  .split(',')
  .map((s: string) => s.trim())
  .filter(Boolean)
