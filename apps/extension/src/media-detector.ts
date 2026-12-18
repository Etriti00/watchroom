import { FrameReports, MediaRequestLog, type MediaLink, type TabMedia } from '@watchroom/client'
import { toFrameReport, type MediaReport } from './media-message'

const ALL_PAGES = ['http://*/*', 'https://*/*']
const PARTY_TAB_KEY = 'partyTab'

/**
 * Background side of the detector. Holds what each tab's frames found and which media links they
 * requested, in memory only: nothing here is stored, logged or sent anywhere.
 *
 * It runs only while the Watchroom tab that joined a party stays open on that page. The room
 * binding cannot decide this, because it outlives the tab so that a streaming tab can keep playing.
 */
export class MediaDetector {
  readonly #links = new MediaRequestLog()
  readonly #tabs = new Map<number, FrameReports>()
  #on = false

  readonly #onRequest = (d: {
    tabId: number
    frameId: number
    type: string
    url: string
    timeStamp: number
  }) => {
    if (d.tabId < 0) return undefined
    if (d.type === 'main_frame') this.#leave(d.tabId)
    else if (d.type === 'sub_frame') this.#forgetFrame(d.tabId, d.frameId)
    else this.#links.record(d.tabId, d.frameId, d.url, d.timeStamp)
    return undefined
  }

  constructor() {
    browser.tabs.onRemoved.addListener((tabId) => this.#leave(tabId))
  }

  /** Picks up after a worker restart. Only the party tab's id is kept in storage. */
  async resume(): Promise<void> {
    const tabId = await this.partyTab()
    if (tabId === null) return
    const open = await browser.tabs.get(tabId).then(
      () => true,
      () => false,
    )
    await this.setPartyTab(open ? tabId : null)
  }

  async partyTab(): Promise<number | null> {
    const raw: unknown = (await browser.storage.session.get(PARTY_TAB_KEY))[PARTY_TAB_KEY]
    return typeof raw === 'number' ? raw : null
  }

  async setPartyTab(tabId: number | null): Promise<void> {
    if (tabId === null) await browser.storage.session.remove(PARTY_TAB_KEY)
    else await browser.storage.session.set({ [PARTY_TAB_KEY]: tabId })
    await this.#setActive(tabId !== null)
  }

  /** The tab closed or its page went away. The party page joins again after a reload. */
  #leave(tabId: number): void {
    this.#forget(tabId)
    this.partyTab()
      .then((party) => (party === tabId ? this.setPartyTab(null) : undefined))
      .catch((err: unknown) => console.error('[watchroom] detector stop failed', err))
  }

  /** Turning off forgets everything and stops the scanners in every tab. */
  async #setActive(on: boolean): Promise<void> {
    if (on === this.#on) return
    this.#on = on
    if (on) {
      // Only during a party: the browser wakes the worker for every request a listener matches.
      // No extraInfoSpec, so it never hands over headers or cookies, and the listener cannot
      // block or change a request.
      browser.webRequest.onBeforeRequest.addListener(this.#onRequest, {
        urls: ALL_PAGES,
        types: ['main_frame', 'sub_frame', 'media', 'xmlhttprequest', 'other'],
      })
    } else {
      browser.webRequest.onBeforeRequest.removeListener(this.#onRequest)
      this.#links.clear()
      for (const tabId of [...this.#tabs.keys()]) this.#forget(tabId)
    }
    for (const tab of await browser.tabs.query({}))
      // Tabs without our script (browser pages, the store) have no receiver.
      if (tab.id !== undefined)
        browser.tabs.sendMessage(tab.id, { kind: 'detect', on }).catch(() => {})
  }

  report(tabId: number, frameId: number, r: MediaReport): void {
    if (!this.#on) return
    const reports = this.#tabs.get(tabId) ?? new FrameReports()
    this.#tabs.set(tabId, reports)
    reports.update(toFrameReport(frameId, r))
    this.#showBadge(tabId)
  }

  /** The tab's main media and its frame's links. For the extension's own pages only. */
  detection(tabId: number): { media: TabMedia; links: MediaLink[] } | null {
    const media = this.#tabs.get(tabId)?.main()
    if (!media) return null
    return { media, links: this.#links.links(tabId).filter((l) => l.frameId === media.frameId) }
  }

  #forgetFrame(tabId: number, frameId: number): void {
    this.#links.clearFrame(tabId, frameId)
    this.#tabs.get(tabId)?.removeFrame(frameId)
    this.#showBadge(tabId)
  }

  #forget(tabId: number): void {
    this.#links.clearTab(tabId)
    if (this.#tabs.delete(tabId)) this.#showBadge(tabId)
  }

  #showBadge(tabId: number): void {
    const found = this.detection(tabId) !== null
    const set = [
      browser.action.setBadgeText({ tabId, text: found ? '1' : '' }),
      browser.action.setTitle({
        tabId,
        title: found ? 'Watchroom: video found on this page' : 'Watchroom',
      }),
    ]
    // The tab may have closed in the meantime.
    Promise.all(set).catch(() => {})
  }
}
