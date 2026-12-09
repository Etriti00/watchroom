/**
 * Runs in the page's main world on Netflix so it can reach the page's own player API.
 * Accepts only one typed command (seek) and replies with a boolean. Everything it reads
 * from the page is treated as untrusted.
 */
interface NetflixPlayer {
  seek(ms: number): void
}
interface NetflixVideoPlayer {
  getAllPlayerSessionIds(): string[]
  getVideoPlayerBySessionId(id: string): NetflixPlayer | undefined
}

export default defineContentScript({
  matches: ['https://www.netflix.com/*'],
  world: 'MAIN',
  runAt: 'document_start',
  main() {
    const reply = (id: string, ok: boolean) =>
      document.dispatchEvent(
        new CustomEvent('watchroom:reply', { detail: JSON.stringify({ id, ok }) }),
      )

    document.addEventListener('watchroom:cmd', (ev) => {
      const detail = (ev as CustomEvent<unknown>).detail
      if (typeof detail !== 'string' || detail.length > 200) return
      let cmd: { id?: unknown; op?: unknown; ms?: unknown }
      try {
        cmd = JSON.parse(detail) as typeof cmd
      } catch {
        return
      }
      if (
        typeof cmd.id !== 'string' ||
        cmd.op !== 'seek' ||
        typeof cmd.ms !== 'number' ||
        !Number.isFinite(cmd.ms)
      )
        return
      try {
        const w = window as unknown as {
          netflix?: {
            appContext?: {
              state?: { playerApp?: { getAPI?: () => { videoPlayer?: NetflixVideoPlayer } } }
            }
          }
        }
        const vp = w.netflix?.appContext?.state?.playerApp?.getAPI?.().videoPlayer
        const ids = vp?.getAllPlayerSessionIds() ?? []
        const sid = ids.find((s) => s.startsWith('watch')) ?? ids[0]
        const player = sid ? vp?.getVideoPlayerBySessionId(sid) : undefined
        if (!player) return reply(cmd.id, false)
        player.seek(Math.max(0, Math.round(cmd.ms)))
        reply(cmd.id, true)
      } catch {
        reply(cmd.id, false)
      }
    })
  },
})
