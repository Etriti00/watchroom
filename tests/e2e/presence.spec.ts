import { expect, test, type Page } from '@playwright/test'
import { dropPartySocket, recordSockets } from '../fixtures/livekit'
import { joinParty, newPerson, startParty } from '../fixtures/room'

/** Hides or shows the tab as far as the page can tell, as switching tabs would. */
async function setTabHidden(page: Page, hidden: boolean): Promise<void> {
  await page.evaluate((h) => {
    Object.defineProperty(document, 'hidden', { value: h, configurable: true })
    Object.defineProperty(document, 'visibilityState', {
      value: h ? 'hidden' : 'visible',
      configurable: true,
    })
    document.dispatchEvent(new Event('visibilitychange'))
  }, hidden)
}

async function partySockets(page: Page): Promise<number> {
  return page.evaluate(
    () =>
      (window as unknown as { __sockets: WebSocket[] }).__sockets.filter((ws) =>
        ws.url.includes('/v1/rooms/'),
      ).length,
  )
}

test('a member who is away still shows as away after their connection comes back (issue #12)', async ({
  browser,
}) => {
  const host = await newPerson(browser, 'Alex')
  const guest = await newPerson(browser, 'Sam')
  await recordSockets(guest.page)
  const url = await startParty(host.page, 'Alex')
  await joinParty(guest.page, url, 'Sam')
  await host.page.getByRole('tab', { name: /People/ }).click()
  const sam = host.page.getByRole('listitem').filter({ hasText: 'Sam' })

  await setTabHidden(guest.page, true)
  await expect(sam).toContainText('Away')

  // Sam's connection drops and comes back on a new socket, with the tab still hidden.
  await dropPartySocket(guest.page)
  await expect.poll(() => partySockets(guest.page), { timeout: 15_000 }).toBe(2)
  await expect(guest.page.getByTestId('connection')).toContainText('Live', { timeout: 15_000 })
  await expect(sam).toContainText('Away')

  // Coming back to the tab still clears it.
  await setTabHidden(guest.page, false)
  await expect(sam).not.toContainText('Away')
  await host.ctx.close()
  await guest.ctx.close()
})
