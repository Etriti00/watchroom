const NAME_KEY = 'wr:name'
const CODE_KEY = 'wr:code'
const TOKEN_PREFIX = 'wr:t:'
const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000

function safe<T>(fn: () => T, fallback: T): T {
  try {
    return fn()
  } catch {
    return fallback
  }
}

export const prefs = {
  name: () => safe(() => localStorage.getItem(NAME_KEY) ?? '', ''),
  setName: (n: string) => safe(() => localStorage.setItem(NAME_KEY, n), undefined),
  code: () => safe(() => localStorage.getItem(CODE_KEY) ?? '', ''),
  setCode: (c: string) => safe(() => localStorage.setItem(CODE_KEY, c), undefined),
}

/** Member token per room, pruned after a week. */
export const tokens = {
  get(roomId: string): string | undefined {
    return safe(() => {
      const raw = localStorage.getItem(TOKEN_PREFIX + roomId)
      if (!raw) return undefined
      const v = JSON.parse(raw) as { t: string; at: number }
      return Date.now() - v.at < TOKEN_TTL_MS ? v.t : undefined
    }, undefined)
  },
  set(roomId: string, t: string): void {
    safe(() => {
      localStorage.setItem(TOKEN_PREFIX + roomId, JSON.stringify({ t, at: Date.now() }))
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i)
        if (!k?.startsWith(TOKEN_PREFIX)) continue
        const v = JSON.parse(localStorage.getItem(k) ?? '{}') as { at?: number }
        if (!v.at || Date.now() - v.at > TOKEN_TTL_MS) localStorage.removeItem(k)
      }
    }, undefined)
  },
  clear(roomId: string): void {
    safe(() => localStorage.removeItem(TOKEN_PREFIX + roomId), undefined)
  },
}

/** One time creation claim, kept only for this tab. */
export const claims = {
  take(roomId: string): string | undefined {
    return safe(() => {
      // Read only: React may run initializers twice, and the server accepts a claim once anyway.
      return sessionStorage.getItem(`wr:c:${roomId}`) ?? undefined
    }, undefined)
  },
  set(roomId: string, c: string): void {
    safe(() => sessionStorage.setItem(`wr:c:${roomId}`, c), undefined)
  },
}

/** Origins the user agreed to load media from, per room. */
export const consent = {
  has(roomId: string, origin: string): boolean {
    return safe(() => sessionStorage.getItem(`wr:ok:${roomId}:${origin}`) === '1', false)
  },
  grant(roomId: string, origin: string): void {
    safe(() => sessionStorage.setItem(`wr:ok:${roomId}:${origin}`, '1'), undefined)
  },
}
