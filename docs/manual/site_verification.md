# Real site verification

The extension E2E tests run against fake pages that imitate YouTube and Netflix (ADR 0011). Real
streaming sites change their players without notice, so before any release that touches
`apps/extension`, run this checklist by hand on the real sites. Record the result in the release
notes or the PR, one row per site and browser.

## Setup

Pick one of these two setups.

**Local app, one machine.** A sideload build only trusts a Watchroom app on localhost, so both
viewers must be browser profiles on the machine that runs the app.

1. Start the app with `pnpm dev` (see the README).
2. Build the extension: `pnpm --filter @watchroom/extension build`.

**Deployed app, any machines.** Build the extension so it trusts the deployed address:
`WXT_APP_ORIGINS=https://your.domain pnpm --filter @watchroom/extension build`.

Then, for either setup:

1. Use two browser profiles (profile A and profile B), each logged in to the streaming service.
   Most services allow two streams on one plan; check yours.
2. Load the extension in both profiles as an unpacked extension, with developer mode on:
   * Chrome: `chrome://extensions`, folder `apps/extension/.output/chrome-mv3-sideload`.
   * Edge: `edge://extensions`, the same folder.
   * Firefox: build with `pnpm --filter @watchroom/extension build:firefox` instead (with the
     same `WXT_APP_ORIGINS=...` prefix for a deployed app), then load
     `apps/extension/.output/firefox-mv3-sideload` from `about:debugging`. Firefox lets the user
     withhold site access, so check in the add on's permissions that it may run on the site.
3. In profile A create a party; in profile B join it with the invite link. Keep the party tab
   open in both profiles: the participant list and the "Waiting for ..." banner appear there,
   not on the streaming tab.
4. In both profiles open the same title on the site and click "Watch with your party" in the
   Watchroom pill.

**How to read sync.** The participant list in the party tab shows each member's status. "In
sync" means under 100 ms from the room timeline; "Behind 0.2 s" or "Ahead 0.2 s" means more.
For a finer check, put both screens next to each other and film them with a phone at 60 fps or
more while a scene with fast motion plays. Count video frames between the two screens, stepping
the phone recording frame by frame. The design spec also plans a hidden debug overlay with drift
and round trip time, and a `web-ext` smoke test for Firefox; neither is built yet, so this
checklist does not rely on them.

**Netflix is looser.** The extension does not nudge playback speed on Netflix, so its drift is
only corrected by a seek once it is 300 ms off, at most every 5 s. On Netflix, wherever a step
expects "In sync", "Behind 0.2 s" or "Ahead 0.2 s" (up to 0.3 s) also passes. Pauses land with
an exact seek, so step 3 keeps its bound.

## Checklist per site

Run every step from profile A, then repeat steps 2 to 5 from profile B.

| #   | Step                                                                                                                                                                                                       | Pass when                                                                                                                                               |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Bind                                                                                                                                                                                                       | The party tab shows "Playing on" the site, and both members show "In sync" within 2 s                                                                   |
| 2   | Play                                                                                                                                                                                                       | Both start, and both show "In sync" within 2 s                                                                                                          |
| 3   | Pause                                                                                                                                                                                                      | Both pause; the filmed screens are within 3 video frames (about 100 ms) of each other                                                                   |
| 4   | Seek forward and back with the site's own scrubber                                                                                                                                                         | Both land on the same scene and resume "In sync"                                                                                                        |
| 5   | The site's keyboard shortcuts (space, arrows)                                                                                                                                                              | Same as steps 2 to 4                                                                                                                                    |
| 6   | Steady play for 5 minutes                                                                                                                                                                                  | Status stays "In sync"; no repeated stutter or audible speed change                                                                                     |
| 7   | Speed correction (not Netflix): in profile B, open the streaming tab's console and run `document.querySelector('video').currentTime += 0.15` (on YouTube use `'video.html5-main-video'`) | B shows "In sync" again within a few seconds, with no second jump back |
| 8   | Ad break (YouTube, Prime Video, Hulu)                                                                                                                                                                      | The party tab shows "Waiting for ..." and both resume in sync after the ad                                                                              |
| 9   | Buffering: in profile B's DevTools, set the network to "Offline" and keep it there until B's video actually stalls (streaming players keep a buffer, so this can take a while). Wait about 5 s, then go back online | The party tab shows "Waiting for ..." about 3 s after the stall, then both resume in sync. If B stays stalled for 60 s, the room resumes without B; that is expected |
| 10  | Different title: in profile B, close the streaming tab, open another episode in a new tab and click "Watch with your party" there | B's overlay says "The party is watching a different title."; clicking "Open it" reloads the tab on A's title, then B clicks "Watch with your party" again and resyncs |
| 11  | Next episode (autoplay or the site's next button) on A | B is offered the new title ("Open it", then "Watch with your party"), or B's player advances on its own; both end on the same episode and resume in sync |
| 12  | Reload the streaming tab in B, then click "Watch with your party" again                                                                                                                                    | B resyncs within a few seconds of the click                                                                                                             |
| 13  | Close and reopen the browser in B, then open the invite link again                                                                                                                                         | B rejoins the same party                                                                                                                                |
| 14  | Netflix only: seek several times quickly                                                                                                                                                                   | No Netflix error page (M7375); playback continues in sync                                                                                               |

Once the party has a title, a tab that binds to it never changes it, so step 10 works under
either control mode. A tab that was already bound and then moves to another episode without a
full page reload does move the party when its member may control playback; step 11 relies on
that. If a site reloads the whole page for the next episode, write that in the Notes column
instead of failing step 11.

## Sites and browsers

Fill one row per site and browser. Chrome is required; Edge and Firefox before a wider release.

| Site               | Chrome | Edge | Firefox | Notes |
| ------------------ | ------ | ---- | ------- | ----- |
| YouTube (with ads) |        |      |         |       |
| Netflix            |        |      |         |       |
| Disney+            |        |      |         |       |
| Prime Video        |        |      |         |       |
| Hulu               |        |      |         |       |
| Max                |        |      |         |       |
| Crunchyroll        |        |      |         |       |

## Mixed browser parties

CI runs one Chromium and one Firefox viewer in the same room on every pull request (the
`@perf` test in `tests/e2e/cross-browser.spec.ts`, issue #3). It compares `currentTime`, the
position each engine reports, so it cannot see a difference in how long each engine takes to put
a frame on screen. Safari is not automated: Playwright's WebKit on Windows and Linux is not
Safari, and lacks `requestVideoFrameCallback`.

Before a wider release, check by eye with the web app and a direct video link (no extension):

1. Start a party in Chrome on one computer and join it in Safari on a Mac. Load a direct video
   link with fast motion, and play.
2. Wait 10 s, then film both screens with a phone at 60 fps or more and count frames between
   them, as above. Record the offset in the table, with the sign (which screen is ahead).
3. Repeat with Firefox and Safari, and with Chrome and Firefox. The last pair is automated, but
   only by reported position, so the camera checks what CI cannot: a constant offset between two
   engines shows up here and not in CI.
4. Pause, seek and play again in each pair, and check the other screen follows each time.

A constant offset over about 30 ms between two engines, the same sign each time, means an engine
reports its position earlier or later than it shows the frame. File it with the numbers.

| Pair            | Offset (ms, which is ahead) | Follows pause, seek, play | Date, versions |
| --------------- | --------------------------- | ------------------------- | -------------- |
| Chrome, Safari  |                             |                           |                |
| Firefox, Safari |                             |                           |                |
| Chrome, Firefox |                             |                           |                |

## When a step fails

Note the site, browser and version, the step, and what you saw. Open an issue with that and the
console output of both places sync code runs: the streaming tab's own DevTools console (the
content script logs there) and the extension's service worker (`chrome://extensions`, "Inspect
views").

Site specific selectors and id patterns live in `apps/extension/src/sites.ts`. The fake site
pages the E2E tests serve (through `route` in `tests/extension/extension.spec.ts`) exist only for
YouTube and Netflix so far; update them together with any selector change, and add one when a
fix touches another site.
