import { FrameReports, type TabMedia } from '@watchroom/client'
import { z } from 'zod'
import { RoomId } from '@watchroom/protocol'
import { toFrameReport, type MediaReport } from './media-message'
import { APP_ORIGINS } from './origins'

const PARTY_TAB_KEY = 'partyTab'

const PartyTab = z.object({ tabId: z.number(), roomId: RoomId })
type PartyTab = z.infer<typeof PartyTab>

interface Found {
  frames: FrameReports
  /** The document each frame's report came from. Firefox may not name it. */
  documents: Map<number, string | undefined>
}

function isPartyPage(url: string | undefined, roomId: string): boolean {
  if (!url) return false
  const u = new URL(url)
  return APP_ORIGINS.includes(u.origin) && u.pathname === `/r/${roomId}`
}

/**
 * Background side of the detector. Holds what each tab's frames found, in memory only: nothing
 * here is stored, logged or sent anywhere.
 *
 * It runs only while the tab that joined a party still shows that party. The room binding cannot
 * decide this, because it outlives the tab so that a streaming tab can keep playing.
 */
export class MediaDetector {
  readonly #tabs = new Map<number, Found>()
  #on = false
  /** One change at a time, so a tab that closes cannot overtake one that joins. */
  #queue: Promise<unknown> = Promise.resolve()

  /** Create it while the worker starts: an event that wakes the worker is lost otherwise. */
  constructor() {
    browser.tabs.onRemoved.addListener((tabId) => {
      this.#tabs.delete(tabId)
      this.#recheck()
    })
    browser.tabs.onUpdated.addListener((_tabId, change) => {
      if (change.url !== undefined || change.status !== undefined) this.#recheck()
    })
    this.#recheck()
  }

  join(tabId: number, roomId: string): Promise<void> {
    return this.#run(async () => {
      await browser.storage.session.set({ [PARTY_TAB_KEY]: { tabId, roomId } satisfies PartyTab })
      await this.#check()
    })
  }

  /** Whether this was the party tab. Another tab may have joined since. */
  leave(tabId: number): Promise<boolean> {
    return this.#run(async () => {
      if ((await this.#stored())?.tabId !== tabId) return false
      await this.#stop()
      return true
    })
  }

  isOn(): Promise<boolean> {
    return this.#run(() => Promise.resolve(this.#on))
  }

  report(tabId: number, frameId: number, documentId: string | undefined, r: MediaReport) {
    return this.#run(async () => {
      if (!this.#on) return
      const tab = this.#tabs.get(tabId) ?? { frames: new FrameReports(), documents: new Map() }
      this.#tabs.set(tabId, tab)
      tab.frames.update(toFrameReport(frameId, r))
      tab.documents.set(frameId, documentId)
      await this.#showBadge(tabId)
    })
  }

  /** A document went away. Its successor in the same frame may have reported already. */
  frameGone(tabId: number, frameId: number, documentId: string | undefined) {
    return this.#run(async () => {
      const tab = this.#tabs.get(tabId)
      if (!tab || tab.documents.get(frameId) !== documentId) return
      tab.frames.removeFrame(frameId)
      tab.documents.delete(frameId)
      await this.#showBadge(tabId)
    })
  }

  /** The tab's main media. For the extension's own pages only. */
  detection(tabId: number): TabMedia | null {
    return this.#tabs.get(tabId)?.frames.main() ?? null
  }

  #run<T>(step: () => Promise<T>): Promise<T> {
    const done = this.#queue.then(step)
    this.#queue = done.catch(() => {})
    return done
  }

  #recheck(): void {
    this.#run(() => this.#check()).catch((err: unknown) =>
      console.error('[watchroom] detector check failed', err),
    )
  }

  async #stored(): Promise<PartyTab | null> {
    const raw: unknown = (await browser.storage.session.get(PARTY_TAB_KEY))[PARTY_TAB_KEY]
    return PartyTab.safeParse(raw).data ?? null
  }

  /** Compares the state with the party tab's real address, whatever event led here. */
  async #check(): Promise<void> {
    const party = await this.#stored()
    if (!party) return
    const tab = await browser.tabs.get(party.tabId).catch(() => null)
    if (!isPartyPage(tab?.url, party.roomId)) return this.#stop()
    if (this.#on) return
    this.#on = true
    await this.#tellTabs(true)
  }

  /** Also right after a worker restart, when pages still scan but this worker never started them. */
  async #stop(): Promise<void> {
    await browser.storage.session.remove(PARTY_TAB_KEY)
    this.#on = false
    this.#tabs.clear()
    await this.#tellTabs(false)
  }

  async #tellTabs(on: boolean): Promise<void> {
    for (const { id } of await browser.tabs.query({})) {
      if (id === undefined) continue
      // Tabs without our script (browser pages, the store) have no receiver.
      browser.tabs.sendMessage(id, { kind: 'detect', on }).catch(() => {})
      if (!on) await this.#showBadge(id)
    }
  }

  async #showBadge(tabId: number): Promise<void> {
    const found = this.detection(tabId) !== null
    await Promise.all([
      browser.action.setBadgeText({ tabId, text: found ? '1' : '' }),
      browser.action.setTitle({
        tabId,
        title: found ? 'Watchroom: video found on this page' : 'Watchroom',
      }),
      // The tab may have closed in the meantime.
    ]).catch(() => {})
  }
}
