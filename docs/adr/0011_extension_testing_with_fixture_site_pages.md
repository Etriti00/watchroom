# ADR 0011: Test the extension against fixture pages that mimic site players

Status: Proposed (2026-12-09)

## Context

Real Netflix, Disney+ and the others cannot be used in CI: they require paid accounts, DRM capable browsers, and they block automation. Their markup and player APIs also change without notice. We still need automated proof that adapters, the main world bridge, intent detection and the overlay work, and a way to detect site breakage.

## Decision

* Playwright E2E is the primary layer. For the extension, tests launch Chromium with a persistent context and the built unpacked extension (`--disable-extensions-except`, `--load-extension`) against a local fixture server.
* **Fixture pages** in `tests/fixtures/sites/<site>/` serve a local, non DRM test video (generated at test setup with ffmpeg, not committed) wrapped to imitate the parts of each site's player that the adapter touches: the `<video>` element placement, readiness events, title and episode identity (URL patterns and DOM), ad state markers, and for Netflix a mock `window.netflix.appContext.state.playerApp.getAPI().videoPlayer` whose `seek` works while assigning `video.currentTime` throws a simulated M7375 style error. Host matching in the extension manifest is overridden for test builds to include `localhost` fixture origins (test only build flag, never in release builds, asserted by a CI check on the release manifest).
* **Network and clock realism:** a delaying WebSocket proxy in the test harness adds configurable latency and jitter per browser context, and an init script skews `Date.now` and `performance.now` per context, so clock estimation and drift control are exercised for real.
* **Multiple browser contexts in one room** (host, guest A, guest B) assert alignment by sampling each player's position against the server timeline, with budgets (for example p95 under 60 ms for HTML5 fixtures under 80 ms RTT).
* **Real site verification is manual**, documented in `docs/manual/site_verification.md` as a checklist per site (login, play, pause, seek, rate support probe, ad break, episode change, resume after reload), run before each release that touches adapters, and recorded with date, browser version and extension version.
* **Firefox:** Playwright cannot load Firefox extensions as conveniently; v1 CI covers Chromium (which also represents Edge). Firefox gets a smoke test through `web-ext` where feasible and manual checks otherwise.
* **Canary for site drift:** an optional scheduled job (not required for merge) loads public pages that need no login (for example YouTube) and checks adapter selectors still match, filing an issue on failure.

## Alternatives considered

* **Mock only at the unit level.** Violates the E2E first rule and would miss isolation, lifecycle and messaging bugs, which are the likeliest failures.
* **Automate real sites with stored cookies.** Fragile, against terms of service, risks credentials in CI.
* **Record and replay site HTML.** Stale quickly, and replay of DRM players is not meaningful.

## Consequences

* Fixtures prove our logic, not that Netflix still behaves; the manual checklist and the canary cover that gap, and the doc says so plainly.
* Fixtures must be kept faithful; each real site breakage that is fixed adds a fixture assertion.
* The test only build flag adds a manifest variant; the release pipeline verifies the shipped manifest contains no fixture hosts.
