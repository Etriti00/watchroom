import { expect, test } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import {
  MEDIA_URL,
  currentTimeOffset,
  joinParty,
  lineFitSync,
  loadLink,
  newPerson,
  offsetP95,
  sampleVideo,
  startParty,
  waitUntilSettled,
} from '../fixtures/room'

test.describe('watch party', () => {
  test('host starts a party in two clicks and the invite link is copied', async ({ browser }) => {
    const host = await newPerson(browser, 'Alex')
    const url = await startParty(host.page, 'Alex')
    const copied = await host.page.evaluate(() => navigator.clipboard.readText())
    expect(copied).toBe(url)
    await expect(host.page.getByRole('heading', { name: 'What are we watching?' })).toBeVisible()
    await host.ctx.close()
  })

  test('guest joins by link, the name is remembered, and both see each other', async ({
    browser,
  }) => {
    const host = await newPerson(browser, 'Alex')
    const guest = await newPerson(browser, 'Sam')
    const url = await startParty(host.page, 'Alex')
    await joinParty(guest.page, url, 'Sam')
    await host.page.getByRole('tab', { name: /People/ }).click()
    await expect(host.page.getByRole('list', { name: 'People' })).toContainText('Sam')
    await guest.page.reload()
    await expect(guest.page.getByTestId('connection')).toContainText('Live')
    await host.ctx.close()
    await guest.ctx.close()
  })

  test(
    'play, pause and seek stay in sync between two viewers',
    { tag: '@perf' },
    async ({ browser }) => {
      const host = await newPerson(browser, 'Alex')
      const guest = await newPerson(browser, 'Sam')
      const url = await startParty(host.page, 'Alex')
      await joinParty(guest.page, url, 'Sam')

      await loadLink(host.page)
      // The guest is asked before loading video from a new site.
      await guest.page.getByRole('button', { name: 'Allow' }).click()
      const hv = host.page.getByTestId('room-video')
      const gv = guest.page.getByTestId('room-video')
      await expect(hv).toHaveJSProperty('readyState', 4, { timeout: 15_000 })
      await expect(gv).toHaveJSProperty('readyState', 4, { timeout: 15_000 })

      await host.page.getByRole('button', { name: 'Play (Space)' }).click()
      await expect(gv).toHaveJSProperty('paused', false)
      await expect(hv).toHaveJSProperty('paused', false)

      // Play for 3 s, wait until the drift controller has finished correcting, then compare.
      await expect
        .poll(() => hv.evaluate((v: HTMLVideoElement) => v.currentTime))
        .toBeGreaterThan(3)
      const settleMs = await waitUntilSettled([host.page, guest.page])
      const [a, b] = await Promise.all([
        sampleVideo(host.page, 25, 120),
        sampleVideo(guest.page, 25, 120),
      ])
      const sync = lineFitSync(a, b)
      test.info().annotations.push(
        { type: 'sync p95 ms', description: sync.p95.toFixed(1) },
        { type: 'max residual ms', description: sync.maxResidual.toFixed(1) },
        { type: 'settle wait ms', description: settleMs.toFixed(0) },
        { type: 'fitted rates', description: sync.rates.map((r) => r.toFixed(4)).join(' / ') },
        {
          // Diagnostics for #15: a late callback points at the machine, a rate away from 1 at
          // the drift controller.
          type: 'max callback lateness ms / max rate deviation',
          description: `${Math.max(...[...a, ...b].map((x) => x.late)).toFixed(1)} / ${Math.max(
            ...[...a, ...b].map((x) => Math.abs(x.rate - 1)),
          ).toFixed(4)}`,
        },
      )
      expect(sync.p95).toBeLessThan(50)
      // Each player runs smoothly: no frame strays from its line by more than the sync budget,
      // which a stutter of a few frames would.
      expect(sync.maxResidual).toBeLessThan(50)

      // The guest pauses with Space; the host follows.
      await guest.page.keyboard.press('Space')
      await expect(hv).toHaveJSProperty('paused', true)
      const [hp, gp] = await Promise.all([
        hv.evaluate((v: HTMLVideoElement) => v.currentTime),
        gv.evaluate((v: HTMLVideoElement) => v.currentTime),
      ])
      expect(Math.abs(hp - gp)).toBeLessThan(0.1)

      // A seek lands everyone on the same spot.
      await host.page.evaluate(() => {
        const v = document.querySelector<HTMLVideoElement>('[data-testid="room-video"]')!
        v.currentTime = 60
      })
      await expect
        .poll(() => gv.evaluate((v: HTMLVideoElement) => Math.round(v.currentTime)), {
          timeout: 5000,
        })
        .toBe(60)

      await host.ctx.close()
      await guest.ctx.close()
    },
  )

  test(
    'a viewer a little ahead is corrected, not left there (issue #2)',
    { tag: '@perf' },
    async ({ browser }) => {
      // Starting a correction makes a Chromium player lose about 25 ms (issue #2). The drift
      // controller used to wait for 40 ms so that loss could not make things worse, and left
      // a viewer 15 to 40 ms ahead there for good. Ahead, the loss itself helps, so it now
      // corrects from 15 ms.
      const host = await newPerson(browser, 'Alex')
      const guest = await newPerson(browser, 'Sam')
      const url = await startParty(host.page, 'Alex')
      await joinParty(guest.page, url, 'Sam')
      await loadLink(host.page)
      await guest.page.getByRole('button', { name: 'Allow' }).click()
      const hv = host.page.getByTestId('room-video')
      const gv = guest.page.getByTestId('room-video')
      await expect(gv).toHaveJSProperty('readyState', 4, { timeout: 15_000 })
      await host.page.getByRole('button', { name: 'Play (Space)' }).click()
      await expect(gv).toHaveJSProperty('paused', false)
      await expect(hv).toHaveJSProperty('paused', false)
      await expect
        .poll(() => hv.evaluate((v: HTMLVideoElement) => v.currentTime))
        .toBeGreaterThan(3)
      await waitUntilSettled([host.page, guest.page])
      const before = await currentTimeOffset(host.page, guest.page)

      // Push the guest about 30 ms ahead: 1.15 for 370 ms gains 55 ms, and leaving rate 1 costs 25.
      // About one controller tick, so the push and a correction rarely overlap; under the old
      // 40 ms threshold, so the old controller left it there. Not a seek, which the session
      // would treat as the user's.
      await gv.evaluate(async (v: HTMLVideoElement) => {
        v.playbackRate = 1.15
        await new Promise((r) => setTimeout(r, 370))
        v.playbackRate = 1
      })
      await waitUntilSettled([host.page, guest.page], 1500, 8000)
      const after = await currentTimeOffset(host.page, guest.page)
      test
        .info()
        .annotations.push(
          { type: 'offset before ms', description: before.toFixed(1) },
          { type: 'offset after ms', description: after.toFixed(1) },
        )
      // Each viewer settles within 15 ms of the room timeline, so two can be a little more than
      // 15 ms apart; the old controller left this one about 30 ms ahead.
      expect(Math.abs(after)).toBeLessThan(22)
      await host.ctx.close()
      await guest.ctx.close()
    },
  )

  // Waits for drift correction to settle, so it runs alone like the other timing tests.
  test(
    'the host changes the speed for everyone, and viewers stay in sync',
    { tag: '@perf' },
    async ({ browser }) => {
      const host = await newPerson(browser, 'Alex')
      const guest = await newPerson(browser, 'Sam')
      const url = await startParty(host.page, 'Alex')
      await joinParty(guest.page, url, 'Sam')
      await loadLink(host.page)
      await guest.page.getByRole('button', { name: 'Allow' }).click()
      const videos = [host.page.getByTestId('room-video'), guest.page.getByTestId('room-video')]
      for (const v of videos) await expect(v).toHaveJSProperty('readyState', 4, { timeout: 15_000 })
      await host.page.getByRole('button', { name: 'Play (Space)' }).click()
      for (const v of videos) await expect(v).toHaveJSProperty('paused', false)

      await host.page.getByLabel('Playback speed').selectOption('1.5')
      await expect(guest.page.getByLabel('Playback speed')).toHaveValue('1.5')
      await expect(guest.page.getByText('Speed is now 1.5×')).toBeVisible()
      // Drift correction moves each player by up to 0.05 around the shared speed.
      for (const v of videos) {
        await expect
          .poll(() => v.evaluate((el: HTMLVideoElement) => Math.abs(el.playbackRate - 1.5)))
          .toBeLessThanOrEqual(0.051)
      }
      await waitUntilSettled([host.page, guest.page], 1500, 10_000, 1.5)
      const [a, b] = await Promise.all([
        sampleVideo(host.page, 25, 120),
        sampleVideo(guest.page, 25, 120),
      ])
      expect(offsetP95(a, b)).toBeLessThan(200)
      await host.ctx.close()
      await guest.ctx.close()
    },
  )

  test('a viewer that drifts is pulled back into sync', async ({ browser }) => {
    const host = await newPerson(browser, 'Alex')
    const guest = await newPerson(browser, 'Sam')
    const url = await startParty(host.page, 'Alex')
    await joinParty(guest.page, url, 'Sam')
    await loadLink(host.page)
    await guest.page.getByRole('button', { name: 'Allow' }).click()
    const gv = guest.page.getByTestId('room-video')
    await expect(gv).toHaveJSProperty('readyState', 4, { timeout: 15_000 })
    await host.page.getByRole('button', { name: 'Play (Space)' }).click()
    await expect(gv).toHaveJSProperty('paused', false)
    await expect
      .poll(() => gv.evaluate((v: HTMLVideoElement) => v.currentTime))
      .toBeGreaterThan(1.5)

    // Knock the guest behind without a user seek event the session would treat as intent.
    await gv.evaluate((v: HTMLVideoElement) => {
      v.playbackRate = 0.5
    })
    // The drift controller pulls it back into sync.
    await expect
      .poll(
        async () => {
          const [a, b] = await Promise.all([
            sampleVideo(host.page, 10, 100),
            sampleVideo(guest.page, 10, 100),
          ])
          return offsetP95(a, b)
        },
        { timeout: 20_000, intervals: [500] },
      )
      .toBeLessThan(80)
    await host.ctx.close()
    await guest.ctx.close()
  })

  test('chat shows markup as plain text, and reactions float on screen', async ({ browser }) => {
    const host = await newPerson(browser, 'Alex')
    const guest = await newPerson(browser, 'Sam')
    const url = await startParty(host.page, 'Alex')
    await joinParty(guest.page, url, 'Sam')
    const payload = '<img src=x onerror="window.__pwned=1">hello'
    await guest.page.getByLabel('Say something nice').fill(payload)
    await guest.page.getByRole('button', { name: 'Send' }).click()
    const log = host.page.getByRole('list', { name: 'Messages' })
    await expect(log).toContainText(payload)
    expect(
      await host.page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned),
    ).toBeUndefined()
    await guest.page.getByRole('button', { name: 'React fire' }).click()
    await expect(host.page.getByTestId('reaction').filter({ hasText: '🔥' })).toBeVisible()
    await host.ctx.close()
    await guest.ctx.close()
  })

  test('in host only mode a guest cannot control playback', async ({ browser }) => {
    const host = await newPerson(browser, 'Alex')
    const guest = await newPerson(browser, 'Sam')
    const url = await startParty(host.page, 'Alex')
    await joinParty(guest.page, url, 'Sam')
    await loadLink(host.page)
    await guest.page.getByRole('button', { name: 'Allow' }).click()
    await host.page.getByRole('button', { name: 'Party settings' }).click()
    await host.page.getByText('Only the host controls').click()
    await host.page.getByRole('button', { name: 'Close' }).click()
    // Retry until the new setting has reached the guest.
    await expect(async () => {
      await guest.page.getByRole('button', { name: 'Play (Space)' }).click()
      await expect(guest.page.getByText('Only the host can control playback')).toBeVisible({
        timeout: 1000,
      })
    }).toPass({ timeout: 10_000 })
    await expect(host.page.getByTestId('room-video')).toHaveJSProperty('paused', true)
    await host.ctx.close()
    await guest.ctx.close()
  })

  test('host can remove a guest, who sees a clear message', async ({ browser }) => {
    const host = await newPerson(browser, 'Alex')
    const guest = await newPerson(browser, 'Sam')
    const url = await startParty(host.page, 'Alex')
    await joinParty(guest.page, url, 'Sam')
    await host.page.getByRole('tab', { name: /People/ }).click()
    await host.page.getByRole('button', { name: 'Remove: Sam' }).click()
    // Removing asks first and names the consequence; Cancel keeps Sam in the party.
    await expect(host.page.getByRole('alert')).toContainText("Remove Sam? They can't rejoin")
    await host.page.getByRole('button', { name: 'Cancel' }).click()
    await expect(
      guest.page.getByRole('heading', { name: 'You were removed from this party.' }),
    ).toBeHidden()
    await host.page.getByRole('button', { name: 'Remove: Sam' }).click()
    await host.page.getByRole('button', { name: 'Remove Sam' }).click()
    await expect(
      guest.page.getByRole('heading', { name: 'You were removed from this party.' }),
    ).toBeVisible()
    await host.ctx.close()
    await guest.ctx.close()
  })

  test('unknown parties show a friendly ended state', async ({ page }) => {
    await page.goto('/r/AAAAAAAAAAAAAAAAAAAAAA')
    await expect(page.getByRole('heading', { name: 'This party has ended.' })).toBeVisible()
    await page.getByRole('link', { name: 'Start a new party' }).click()
    await expect(page).toHaveURL(/\/$/)
  })

  test('invalid links get a helpful message', async ({ browser }) => {
    const host = await newPerson(browser, 'Alex')
    await startParty(host.page, 'Alex')
    await host.page.getByLabel('Paste a video link').fill('http://insecure.example/video.mp4')
    await host.page.getByRole('button', { name: 'Play', exact: true }).click()
    await expect(host.page.getByText('Only https links can be played.')).toBeVisible()
    await host.ctx.close()
  })

  test('key screens have no serious accessibility violations', async ({ browser }) => {
    const host = await newPerson(browser, 'Alex')
    const page = host.page
    await page.goto('/')
    const landing = await new AxeBuilder({ page }).analyze()
    expect(
      landing.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical'),
    ).toEqual([])
    await page.getByRole('button', { name: 'Start a party' }).click()
    await page.waitForURL(/\/r\//)
    const join = await new AxeBuilder({ page }).analyze()
    expect(
      join.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical'),
    ).toEqual([])
    await page.getByLabel('Your name').fill('Alex')
    await page.getByRole('button', { name: 'Join party' }).click()
    await expect(page.getByTestId('connection')).toContainText('Live')
    await loadLink(page, MEDIA_URL)
    const room = await new AxeBuilder({ page }).analyze()
    expect(
      room.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical'),
    ).toEqual([])
    await host.ctx.close()
  })
})

test('an expired seat is forgotten and the person can join again', async ({ browser }) => {
  const host = await newPerson(browser, 'Alex')
  const url = await startParty(host.page, 'Alex')
  const roomId = new URL(url).pathname.split('/').pop()!
  const guest = await newPerson(browser, 'Sam')
  // A token the room does not know, as left behind by an old or pruned seat.
  await guest.page.goto('/')
  await guest.page.evaluate(
    ([key]) =>
      localStorage.setItem(key!, JSON.stringify({ t: 'AAAAAAAAAAAAAAAAAAAAAA', at: Date.now() })),
    [`wr:t:${roomId}`],
  )
  await guest.page.goto(url)
  await guest.page.getByLabel('Your name').fill('Sam')
  await guest.page.getByRole('button', { name: 'Join party' }).click()
  await expect(
    guest.page.getByRole('heading', { name: 'Your seat in this party expired. Join again.' }),
  ).toBeVisible()
  await guest.page.getByRole('button', { name: 'Join again' }).click()
  // The stale seat is gone, so joining now succeeds.
  await joinParty(guest.page, url, 'Sam')
  await host.ctx.close()
  await guest.ctx.close()
})

test('a link with a malformed escape still plays', async ({ browser }) => {
  const host = await newPerson(browser, 'Alex')
  await startParty(host.page, 'Alex')
  // %E0%A4 is an incomplete UTF-8 sequence; decoding it used to throw and nothing happened.
  await loadLink(host.page, 'https://media.example.test/movies/bad%E0%A4name.webm')
  await expect(host.page.getByTestId('room-video')).toHaveJSProperty('readyState', 4, {
    timeout: 15_000,
  })
  await host.ctx.close()
})

test('only the real host is marked as host in chat, whatever names people pick', async ({
  browser,
}) => {
  const host = await newPerson(browser, 'Alex')
  const guest = await newPerson(browser, 'Alex')
  const url = await startParty(host.page, 'Alex')
  // The guest picks the host's name on purpose.
  await joinParty(guest.page, url, 'Alex')
  await host.page.getByLabel('Say something nice').fill('from the host')
  await host.page.keyboard.press('Enter')
  await guest.page.getByLabel('Say something nice').fill('from the impostor')
  await guest.page.keyboard.press('Enter')
  const chat = host.page.getByRole('list', { name: 'Messages' })
  const real = chat.getByRole('listitem').filter({ hasText: 'from the host' })
  const fake = chat.getByRole('listitem').filter({ hasText: 'from the impostor' })
  await expect(real.getByText('Host', { exact: true })).toBeVisible()
  await expect(fake).toBeVisible()
  await expect(fake.getByText('Host', { exact: true })).toHaveCount(0)
  await host.ctx.close()
  await guest.ctx.close()
})

test('on a phone, the host can reach People and remove someone while a video is loaded', async ({
  browser,
}) => {
  const host = await newPerson(browser, 'Alex')
  await host.page.setViewportSize({ width: 390, height: 844 })
  const guest = await newPerson(browser, 'Sam')
  const url = await startParty(host.page, 'Alex')
  await joinParty(guest.page, url, 'Sam')
  await loadLink(host.page)
  await expect(host.page.getByRole('button', { name: 'Play (Space)' })).toBeVisible()
  // On a small phone, every control stays on screen, fullscreen (the last one) included.
  await host.page.setViewportSize({ width: 360, height: 740 })
  await expect(host.page.getByLabel('Playback speed')).toBeInViewport({ ratio: 1 })
  await expect(host.page.getByRole('button', { name: 'Fullscreen (F)' })).toBeInViewport({
    ratio: 1,
  })
  expect(await host.page.evaluate(() => document.documentElement.scrollWidth)).toBe(360)
  await host.page.setViewportSize({ width: 390, height: 844 })
  // A real click, so it fails if anything covers the tab.
  await host.page.getByRole('tab', { name: /People/ }).click({ timeout: 5000 })
  await host.page.getByRole('button', { name: 'Remove: Sam' }).click({ timeout: 5000 })
  const confirm = host.page.getByRole('button', { name: 'Remove Sam' })
  await expect(confirm).toBeVisible()
  // The confirmation keeps the whole name readable.
  expect(await confirm.evaluate((b) => b.scrollWidth <= b.clientWidth)).toBe(true)
  // The People list, status pills and confirmation stay readable in both themes.
  for (const colorScheme of ['light', 'dark'] as const) {
    await host.page.emulateMedia({ colorScheme })
    // Let color transitions from the theme switch finish before measuring contrast.
    await host.page.evaluate(() =>
      Promise.allSettled(
        document
          .getAnimations()
          .filter((anim) => anim instanceof CSSTransition)
          .map((anim) => anim.finished),
      ),
    )
    const scan = await new AxeBuilder({ page: host.page }).withTags(['wcag2aa']).analyze()
    expect(
      scan.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical'),
      colorScheme,
    ).toEqual([])
  }
  await confirm.click()
  await expect(guest.page.getByText('You were removed from this party.')).toBeVisible()
  await host.ctx.close()
  await guest.ctx.close()
})
