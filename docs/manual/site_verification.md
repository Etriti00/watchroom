# Real site verification

The extension E2E tests run against fake pages that imitate YouTube and Netflix (ADR 0011). Real
streaming sites change their players without notice, so before any release that touches
`apps/extension`, run this checklist by hand on the real sites. Record the result in the release
notes or the PR, one row per site and browser.

## Setup

1. Two browser profiles, or two machines, each logged in to the streaming service. Most services
   allow two streams on one plan; check yours.
2. Build and load the extension in both profiles: `pnpm --filter @watchroom/extension build`,
   then load `apps/extension/.output/chrome-mv3-sideload` as an unpacked extension
   (`chrome://extensions`, developer mode). For Firefox use `build:firefox` and load the add on
   temporarily from `about:debugging`.
3. Start the app (`pnpm dev`, see the README) or use the deployed URL, create a party in
   profile A and join it from profile B with the invite link.
4. In both profiles open the same title on the site and click "Watch with your party".

The participant list shows each member's sync status: "In sync" means under 100 ms from the
room timeline. For a finer check, put both screens next to each other and film them with a
phone at 60 fps or more while a scene with fast motion or a visible clock plays; count frames
between the two screens.

## Checklist per site

Run every step from profile A, then repeat the control steps from profile B.

| # | Step | Pass when |
|---|---|---|
| 1 | Bind | Both members show the site's title and "In sync" within 2 s of binding |
| 2 | Play | Both start within about 250 ms of each other |
| 3 | Pause | Both pause; positions match on the filmed screens within 2 frames |
| 4 | Seek forward and back, using the site's own scrubber | Both land on the same frame region and resume in sync |
| 5 | Keyboard shortcuts of the site (space, arrows) | Same as steps 2 to 4 |
| 6 | Steady play for 5 minutes | Status stays "In sync"; no repeated stutter or audible speed change |
| 7 | Ad break (YouTube, Prime, Hulu) | The room waits ("Waiting for ...") and resumes in sync after the ad |
| 8 | Buffering: throttle one profile (DevTools network "Slow 4G") | The room waits after about 3 s and resumes in sync |
| 9 | Different title: profile B opens another episode | B shows "Different title"; the overlay offers "Open it" and it opens A's title |
| 10 | Next episode (autoplay or the site's next button) on A | B is offered the new title; both resume in sync |
| 11 | Reload the tab in B | B rejoins and resyncs within a few seconds |
| 12 | Close and reopen the browser in B, open the invite link again | B rejoins the same party |
| 13 | Netflix only: seek several times quickly | No Netflix error page (M7375); seeks go through the player |

## Sites and browsers

Fill one row per site and browser. Chrome is required; Edge and Firefox before a wider release.

| Site | Chrome | Edge | Firefox | Notes |
|---|---|---|---|---|
| YouTube (with ads) | | | | |
| Netflix | | | | |
| Disney+ | | | | |
| Prime Video | | | | |
| Hulu | | | | |
| Max | | | | |
| Crunchyroll | | | | |

## When a step fails

Note the site, browser and version, the step, and what you saw. Open an issue with that and,
if possible, the extension's service worker console output (`chrome://extensions`, "Inspect
views"). Site specific selectors and id patterns live in `apps/extension/src/sites.ts`. The
fake site pages the E2E tests serve (through `route` in `tests/extension/extension.spec.ts`)
exist only for YouTube and Netflix so far; update them together with any selector change, and
add one when a fix touches another site.
