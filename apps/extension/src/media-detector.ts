import { FrameReports, type TabMedia } from '@watchroom/client'
import { z } from 'zod'
import {
  RoomId,
  type BridgeFromExtension,
  type FoundMedia,
  type MediaEnd,
} from '@watchroom/protocol'
import { toFrameReport, type MediaReport } from './media-message'
import { APP_ORIGINS } from './origins'
import { SITES } from './sites'

const PARTY_TAB_KEY = 'partyTab'

const PartyTab = z.object({ tabId: z.number(), roomId: RoomId })
type PartyTab = z.infer<typeof PartyTab>

/** One document in one frame, as the browser names the sender of a message. */
export interface PageFrame {
  tabId: number
  frameId: number
  /** Firefox may not name it. */
  documentId: string | undefined
  /** Host name, or empty for a page without one. */
  host: string
}

interface Found {
  frames: FrameReports
  /** The document each frame's report came from. */
  documents: Map<number, PageFrame>
}

/** The video the host picked, and the document that sends it. */
interface Session {
  id: string
  page: PageFrame
  signals: number
}

type FromPage = Extract<BridgeFromExtension, { session: string }>

const MAX_FOUND = 20
/** One offer and its network addresses. More is a page that misbehaves. */
const MAX_SIGNALS = 50
/** After a rest the background starts empty, and the pages report again within this time. */
const REPORT_WAIT_MS = 2500
const REPORT_POLL_MS = 100

function isPartyPage(url: string | undefined, roomId: string): boolean {
  if (!url) return false
  const u = new URL(url)
  return APP_ORIGINS.includes(u.origin) && u.pathname === `/r/${roomId}`
}

const hostOf = (url: string | undefined) => (url && URL.canParse(url) ? new URL(url).hostname : '')

const same = (a: PageFrame, b: PageFrame) =>
  a.tabId === b.tabId && a.frameId === b.frameId && a.documentId === b.documentId

/**
 * Background side of the detector. Holds what each tab's frames found, in memory only: nothing
 * here is stored or logged. The party tab gets the list, and connects to the video the host picks.
 *
 * It runs only while the tab that joined a party still shows that party. The room binding cannot
 * decide this, because it outlives the tab so that a streaming tab can keep playing.
 */
export class MediaDetector {
  readonly #tabs = new Map<number, Found>()
  /** Newest report of each frame that still waits its turn, so a busy page cannot fill the queue. */
  readonly #reports = new Map<string, { page: PageFrame; report: MediaReport }>()
  #on = false
  #session: Session | null = null
  #lastFound = ''
  /** One change at a time, so a tab that closes cannot overtake one that joins. */
  #queue: Promise<unknown> = Promise.resolve()

  /** Create it while the worker starts: an event that wakes the worker is lost otherwise. */
  constructor() {
    browser.tabs.onRemoved.addListener((tabId) => {
      this.#tabs.delete(tabId)
      this.#recheck()
    })
    browser.tabs.onUpdated.addListener((_tabId, change) => {
      if (change.url !== undefined || change.status !== undefined || change.title !== undefined)
        this.#recheck()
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

  async report(page: PageFrame, report: MediaReport): Promise<void> {
    const key = `${page.tabId} ${page.frameId}`
    const waiting = this.#reports.has(key)
    this.#reports.set(key, { page, report })
    if (waiting) return
    await this.#run(async () => {
      const newest = this.#reports.get(key)
      this.#reports.delete(key)
      if (!this.#on || !newest) return
      const { tabId, frameId } = page
      const tab = this.#tabs.get(tabId) ?? { frames: new FrameReports(), documents: new Map() }
      this.#tabs.set(tabId, tab)
      tab.frames.update(toFrameReport(frameId, newest.report))
      tab.documents.set(frameId, newest.page)
      await this.#showBadge(tabId)
      await this.#tellParty()
    })
  }

  /** A document went away. Its successor in the same frame may have reported already. */
  frameGone(page: PageFrame): Promise<void> {
    return this.#run(async () => {
      const { tabId, frameId } = page
      const tab = this.#tabs.get(tabId)
      if (!tab || tab.documents.get(frameId)?.documentId !== page.documentId) return
      tab.frames.removeFrame(frameId)
      if (frameId === 0) tab.documents.clear()
      else tab.documents.delete(frameId)
      await this.#showBadge(tabId)
      await this.#tellParty()
    })
  }

  /** The party tab asks what was found so far. Nobody else gets an answer. */
  list(partyTabId: number): Promise<BridgeFromExtension | null> {
    return this.#run(async () =>
      this.#on && (await this.#party())?.tabId === partyTabId
        ? { type: 'ext.media.found', media: await this.#found() }
        : null,
    )
  }

  /** The host picked a listed video. One at a time: an earlier one ends. */
  async open(partyTabId: number, session: string, id: string): Promise<BridgeFromExtension | null> {
    const refuse = (reason: MediaEnd) => ({ type: 'ext.media.ended', session, reason }) as const
    const giveUp = Date.now() + REPORT_WAIT_MS
    for (;;) {
      const done = await this.#run(async () => {
        if (!this.#on || (await this.#party())?.tabId !== partyTabId) return { reply: null }
        for (const tabId of this.#tabs.keys()) {
          const found = this.#main(tabId)
          if (found?.id !== id) continue
          if (found.media.encrypted) return { reply: refuse('encrypted') }
          await this.#endSession()
          this.#session = { id: session, page: found.page, signals: 0 }
          const element = found.media.candidate.id
          const sent = await this.#toPage({ kind: 'mediaOpen', session, id: element })
          return { reply: sent ? null : refuse('gone') }
        }
        return null
      })
      if (done) return done.reply
      if (Date.now() > giveUp) return refuse('gone')
      await new Promise((r) => setTimeout(r, REPORT_POLL_MS))
    }
  }

  /** From the party tab to the page that plays the video. */
  answer(partyTabId: number, session: string, sdp: string): Promise<void> {
    return this.#run(async () => {
      if (this.#session?.id !== session || (await this.#party())?.tabId !== partyTabId) return
      await this.#toPage({ kind: 'mediaAnswer', session, sdp })
    })
  }

  /** The party tab needs the video no longer. */
  close(partyTabId: number, session: string): Promise<void> {
    return this.#run(async () => {
      if (this.#session?.id !== session || (await this.#stored())?.tabId !== partyTabId) return
      await this.#endSession()
    })
  }

  /** From a page to the party tab, and only from the very document the host picked. */
  fromPage(page: PageFrame, msg: FromPage): Promise<void> {
    const allowed = () => {
      const s = this.#session
      return s !== null && s.id === msg.session && same(s.page, page) ? s : null
    }
    // Checked now as well, so other pages cannot fill the queue.
    const session = allowed()
    if (!session || ++session.signals > MAX_SIGNALS) return Promise.resolve()
    return this.#run(async () => {
      if (!allowed()) return
      if (msg.type === 'ext.media.ended') this.#session = null
      await this.#toParty(msg)
    })
  }

  #main(tabId: number): { id: string; media: TabMedia; page: PageFrame } | null {
    const tab = this.#tabs.get(tabId)
    const media = tab?.frames.main()
    const page = media && tab?.documents.get(media.frameId)
    if (!media || !page) return null
    const id = [tabId, page.frameId, page.documentId ?? '', media.candidate.id].join('/')
    return { id, media, page }
  }

  async #found(): Promise<FoundMedia[]> {
    const list = await Promise.all(
      [...this.#tabs.keys()].slice(0, MAX_FOUND).map(async (tabId): Promise<FoundMedia | null> => {
        const main = this.#main(tabId)
        // The browser's word for where the tab is, not the page's.
        const tab = main && (await browser.tabs.get(tabId).catch(() => null))
        const site = hostOf(tab?.url)
        if (!main || !tab || !site) return null
        const { page, media } = main
        return {
          id: main.id,
          title: (tab.title ?? '').slice(0, 200),
          site,
          player: page.host !== site ? page.host : null,
          kind: media.candidate.kind,
          encrypted: media.encrypted,
          ownAccounts: SITES.some((s) => s.hosts.includes(site)),
        }
      }),
    )
    return list.filter((f) => f !== null)
  }

  async #tellParty(): Promise<void> {
    if (!this.#on) return
    const media = await this.#found()
    const key = JSON.stringify(media)
    if (key === this.#lastFound) return
    this.#lastFound = key
    await this.#toParty({ type: 'ext.media.found', media })
  }

  async #toParty(payload: BridgeFromExtension): Promise<void> {
    const party = await this.#party()
    if (party)
      await browser.tabs
        .sendMessage(party.tabId, { kind: 'toApp', payload }, { frameId: 0 })
        .catch(() => {})
  }

  #toPage(msg: object): Promise<boolean> {
    const page = this.#session?.page
    if (!page) return Promise.resolve(false)
    const { frameId, documentId } = page
    return browser.tabs
      .sendMessage(page.tabId, msg, documentId ? { documentId } : { frameId })
      .then(
        () => true,
        () => false,
      )
  }

  async #endSession(): Promise<void> {
    if (!this.#session) return
    await this.#toPage({ kind: 'mediaClose', session: this.#session.id })
    this.#session = null
  }

  #run<T>(step: () => Promise<T>): Promise<T> {
    const done = this.#queue.then(step)
    this.#queue = done.catch(() => {})
    return done
  }

  #recheck(): void {
    this.#run(async () => {
      await this.#check()
      await this.#tellParty()
    }).catch((err: unknown) => console.error('[watchroom] detector check failed', err))
  }

  async #stored(): Promise<PartyTab | null> {
    const raw: unknown = (await browser.storage.session.get(PARTY_TAB_KEY))[PARTY_TAB_KEY]
    return PartyTab.safeParse(raw).data ?? null
  }

  /** The party tab, if it still shows the party. Another page in that tab must learn nothing. */
  async #party(): Promise<PartyTab | null> {
    const party = await this.#stored()
    const tab = party && (await browser.tabs.get(party.tabId).catch(() => null))
    return party && isPartyPage(tab?.url, party.roomId) ? party : null
  }

  /** Compares the state with the party tab's real address, whatever event led here. */
  async #check(): Promise<void> {
    if (!(await this.#stored())) return
    if (!(await this.#party())) return this.#stop()
    if (this.#on) return
    this.#on = true
    await this.#tellTabs(true)
  }

  /** Also right after a worker restart, when pages still scan but this worker never started them. */
  async #stop(): Promise<void> {
    await browser.storage.session.remove(PARTY_TAB_KEY)
    this.#on = false
    this.#session = null
    this.#lastFound = ''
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
    const found = this.#main(tabId) !== null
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
