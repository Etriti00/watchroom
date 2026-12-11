import { RoomClient, bindPlayer } from '@watchroom/client'
import type { MediaSource } from '@watchroom/protocol'
import { SiteAdapter, waitForVideo } from '../src/adapters'
import { endedStatus } from '../src/messages'
import { Overlay } from '../src/overlay'
import { PortSocket } from '../src/port-socket'
import { Binding } from '../src/shared'
import { SITE_MATCHES, mediaIdFor, siteForUrl, urlForMediaId } from '../src/sites'

// One version source: the manifest, which the build takes from package.json.
const VERSION = browser.runtime.getManifest().version

/**
 * Streaming site content script. Does nothing until the user has bound a room in the web app
 * and clicks "Watch with your party" on this tab. Sync logic runs here, next to the video,
 * so playback never depends on the background staying awake.
 */
export default defineContentScript({
  matches: SITE_MATCHES,
  runAt: 'document_idle',
  async main(ctx) {
    const site = siteForUrl(new URL(location.href))
    let overlay: Overlay | null = null
    let started = false
    /** The running party session in this tab, if any. */
    let session: { roomId: string; stop: () => void } | null = null

    const readBinding = async (): Promise<Binding | null> => {
      const raw: unknown = await browser.runtime
        .sendMessage({ kind: 'getBinding' })
        .catch(() => null)
      const b = Binding.safeParse(raw)
      return b.success ? b.data : null
    }

    const check = async () => {
      if (ctx.isInvalid) return
      const binding = await readBinding()
      // The web app bound another party (or none): leave the old one in this tab.
      if (session && session.roomId !== binding?.roomId) {
        session.stop()
        session = null
        started = false
        overlay?.destroy()
        overlay = null
      }
      if (started) return
      if (!binding) {
        overlay?.destroy()
        overlay = null
        return
      }
      if (!overlay) {
        overlay = new Overlay({
          // Read the binding at click time, never the one from when the pill appeared.
          onUse: () => void readBinding().then((b) => b && start(b)),
          onChat: (t) => client?.chat(t),
          onReact: (e) => client?.react(e),
          onOpenTitle: () => {
            const mid = client?.getSnapshot().playback.mediaId
            if (mid && urlForMediaId(mid))
              void browser.runtime.sendMessage({ kind: 'openTitle', mediaId: mid })
          },
        })
        overlay.showPill()
      }
    }

    let client: RoomClient | null = null

    const currentMedia = (): { mediaId: string; source: MediaSource; title: string } | null => {
      const u = new URL(location.href)
      if (!site) return null
      const id = site.contentId(u)
      const mediaId = id ? mediaIdFor(site, id) : null
      if (!mediaId || !id) return null
      const title = document.title
        .replace(/\s*[-|]\s*(YouTube|Netflix|Disney\+|Prime Video|Hulu|Max|Crunchyroll)\s*$/i, '')
        .trim()
      return {
        mediaId,
        source: { kind: 'site', site: site.id, url: site.canonicalUrl(id) },
        title: (title || site.name).slice(0, 120),
      }
    }

    async function start(binding: Binding) {
      if (started || !overlay) return
      started = true
      const ov = overlay
      ov.showPanel()
      ov.setStatus('Finding video', true)
      const video = await waitForVideo(site?.videoSelector)
      if (!video) {
        ov.setStatus("Can't find the video", true)
        started = false
        return
      }
      const c = new RoomClient({
        url: binding.wsUrl,
        name: binding.name,
        kind: 'ext',
        role: 'player',
        version: VERSION,
        token: binding.token,
        createSocket: (_url, protocols) => new PortSocket(binding.roomId, protocols),
      })
      client = c
      let adapter = new SiteAdapter(site, video)
      let bound: ReturnType<typeof bindPlayer> | null = null
      let lastHref = location.href
      /** True after this tab navigated to a new title while it was in sync with the room. */
      let navigatedWhileSynced = false

      const reconcile = () => {
        const snap = c.getSnapshot()
        if (snap.phase === 'connecting' || snap.phase === 'ended') return
        const mine = currentMedia()
        const roomMedia = snap.playback.mediaId
        const roomHasSiteTitle = roomMedia !== null && urlForMediaId(roomMedia) !== null
        // Load this tab's title when the room has none yet, or when we moved on to a new
        // episode while in sync. Never override another member's title just by joining.
        const shouldLoad =
          mine &&
          roomMedia !== mine.mediaId &&
          c.canControl &&
          (!roomHasSiteTitle || navigatedWhileSynced)
        if (shouldLoad) {
          navigatedWhileSynced = false
          c.load(
            { mediaId: mine.mediaId, title: mine.title, source: mine.source },
            Math.round(adapter.getPosition()),
          )
          return
        }
        const matches = mine !== null && roomMedia === mine.mediaId
        ov.setWrongTitle(!matches && roomMedia !== null && urlForMediaId(roomMedia) !== null)
        if (matches && !bound) {
          bound = bindPlayer(c, adapter, {
            onBlocked: () => ov.setStatus('Host controls playback', true),
            mediaId: () => currentMedia()?.mediaId,
          })
        } else if (!matches && bound) {
          bound.dispose()
          bound = null
        }
        if (!matches) c.status('wrong_title', 'in_sync', 0, Math.round(c.clock.rtt), mine?.mediaId)
      }

      c.subscribe(() => {
        const snap = c.getSnapshot()
        ov.setMembers(snap.members)
        ov.setChat(snap.chat, snap.me)
        if (snap.phase === 'ended') ov.setStatus(endedStatus[snap.endReason ?? 'not_found'], true)
        else if (snap.phase === 'reconnecting') ov.setStatus('Reconnecting', true)
        else if (bound) {
          const d = Math.abs(bound.session.driftMs)
          ov.setStatus(d < 100 ? 'In sync' : `Off by ${(d / 1000).toFixed(1)} s`, d >= 100)
        } else ov.setStatus('Connected', false)
      })
      c.onState(() => reconcile())
      c.onReaction(({ e }) => ov.float(e))
      let wasPhase = c.getSnapshot().phase
      c.subscribe(() => {
        const p = c.getSnapshot().phase
        if (p !== wasPhase && (p === 'syncing' || p === 'live')) reconcile()
        wasPhase = p
      })
      c.connect()

      // Single page apps change titles without reloading; check cheaply once a second.
      const onNavigate = async () => {
        if (location.href === lastHref) return
        lastHref = location.href
        navigatedWhileSynced = bound !== null
        bound?.dispose()
        bound = null
        const v = await waitForVideo(site?.videoSelector)
        if (v && v !== adapter.video) {
          adapter.dispose()
          adapter = new SiteAdapter(site, v)
        }
        reconcile()
      }
      const navTimer = ctx.setInterval(() => void onNavigate(), 1000)

      const onVisibility = () => {
        c.presence(document.hidden)
        if (!document.hidden) c.resyncClock()
      }
      document.addEventListener('visibilitychange', onVisibility)
      const stop = () => {
        clearInterval(navTimer)
        document.removeEventListener('visibilitychange', onVisibility)
        bound?.dispose()
        bound = null
        adapter.dispose()
        c.close()
        client = null
      }
      session = { roomId: binding.roomId, stop }
      ctx.onInvalidated(() => {
        stop()
        ov.destroy()
      })
    }

    await check()
    // Pick up a room bound after this page loaded, without polling.
    window.addEventListener('focus', () => void check())
    document.addEventListener('visibilitychange', () => !document.hidden && void check())
  },
})
