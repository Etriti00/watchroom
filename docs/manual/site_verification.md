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
   * Firefox: build with `build:firefox` instead, then load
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

**Netflix is looser.** Netflix does not allow speed nudging, so its drift is only corrected by a
seek once it is 300 ms off, at most every 5 s. On Netflix, "Behind" or "Ahead" up to 0.3 s is
expected; the bound in steps 1, 3 and 6 is 300 ms instead of 100 ms.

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
| 7   | Speed correction (not Netflix): in profile B, open the streaming tab's console and run `document.querySelector('video').currentTime += 0.2`                                                                | B shows "In sync" again within a few seconds, with no visible jump                                                                                      |
| 8   | Ad break (YouTube, Prime Video, Hulu)                                                                                                                                                                      | The party tab shows "Waiting for ..." and both resume in sync after the ad                                                                              |
| 9   | Buffering: in profile B's DevTools, set the network to "Offline" for about 5 s, then back                                                                                                                  | The party tab shows "Waiting for ..." after about 3 s, then both resume in sync. If B stays stalled for 60 s, the room resumes without B; that is expected |
| 10  | Different title: in party settings ("Party settings") choose "Only the host controls" with A as host. In profile B, open another episode in a new tab and click "Watch with your party" there               | B's overlay says "The party is watching a different title."; clicking "Open it" opens A's title and B resumes in sync                                   |
| 11  | Next episode (autoplay or the site's next button) on A                                                                                                                                                     | B is offered the new title, and both resume in sync after B opens it                                                                                    |
| 12  | Reload the streaming tab in B, then click "Watch with your party" again                                                                                                                                    | B resyncs within a few seconds of the click                                                                                                             |
| 13  | Close and reopen the browser in B, then open the invite link again                                                                                                                                         | B rejoins the same party                                                                                                                                |
| 14  | Netflix only: seek several times quickly                                                                                                                                                                   | No Netflix error page (M7375); playback continues in sync                                                                                               |

With "Everyone can control" (the default), opening another episode from a bound tab moves the
whole party to it. That is intended, which is why step 10 switches to host control first.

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

## When a step fails

Note the site, browser and version, the step, and what you saw. Open an issue with that and the
console output of both places sync code runs: the streaming tab's own DevTools console (the
content script logs there) and the extension's service worker (`chrome://extensions`, "Inspect
views").

Site specific selectors and id patterns live in `apps/extension/src/sites.ts`. The fake site
pages the E2E tests serve (through `route` in `tests/extension/extension.spec.ts`) exist only for
YouTube and Netflix so far; update them together with any selector change, and add one when a
fix touches another site.
