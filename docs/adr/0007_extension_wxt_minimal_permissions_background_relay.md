# ADR 0007: Extension on WXT, minimal host permissions, background relay with sync logic in the content script

Status: Proposed (2026-12-09)

## Context

The extension controls a video element on third party streaming sites. Complaints about the incumbent: it hangs Chrome, and it demands broad access (cookies, all sites). Manifest V3 service workers are evicted after about 30 seconds of inactivity (and after 5 minutes for a single long task), so any design that keeps the only copy of state or the only socket in the service worker will glitch exactly like the competitor. A content script on a streaming site, meanwhile, runs next to the page's main thread and must stay cheap. Page CSP `connect-src` rules on streaming sites may also restrict network access initiated from content scripts (unverified; treat as a risk to prove in a spike).

## Decision

**Framework:** WXT (MV3) producing Chrome, Edge and Firefox builds from one codebase.

**Permissions** (widened by ADR 0020 for the video detector: all sites and read only `webRequest`):
* `host_permissions` and content script `matches` only for the supported streaming domains and our app origin. No `<all_urls>`, no `cookies`, no `webRequest`, no `tabs` permission (host permission grants URL and title access on matched hosts only).
* `storage` (and `storage.session` for the active room binding). `activeTab` plus `scripting` for the generic HTML5 fallback, and `optional_host_permissions` requested per origin at a user click ("Enable Watchroom on this site"). Never a blanket grant.
* `externally_connectable.matches` restricted to our app origin (Chromium). Firefox does not support web page to extension messaging through this key (per MDN, to be re checked), so on Firefox a content script injected only on our app origin bridges with `window.postMessage`, behind the same `ExtensionBridge` interface. Every message is validated with the protocol Zod schemas and sender checked (`sender.origin`, `sender.id`).

**Process topology:**
* The **content script** on the streaming tab hosts the player adapter, the `sync-core` session (clock offset, expected position, drift controller). Keeping timing logic beside the video avoids cross context jitter and lets playback stay correct for seconds even if the background is evicted.
* The **background** (service worker on Chromium, event page on Firefox) owns one WebSocket per room per browser profile and acts as a dumb relay: it forwards validated frames to and from the content script over a long lived `runtime.connect` port, holds the room binding (`roomId`, member token) in `storage.session`, and performs privileged tasks (open or navigate a tab to a canonical title URL built from an allowlist).
* **Keepalive:** application level ping/pong every 10 seconds on the socket (Chrome 116 and later resets the idle timer on WebSocket traffic within the 30 second window; the manifest sets `minimum_chrome_version` accordingly). No alarms based hacks or silent audio tricks.
* **Eviction is a normal event:** on wake the background reads the binding, reconnects with `hello{resume}`, receives a fresh snapshot; the content script keeps playing under its last known state and re syncs its clock with a new burst. Port disconnect triggers content script reconnect.
* Clock sync pings are stamped in the content script (the relay adds roughly 1 to 3 ms symmetric jitter, removed by min RTT filtering).
* **Main world bridge** only for sites that need page context (Netflix): a tiny script with `world: "MAIN"` talks to the isolated content script through `CustomEvent` with a per session nonce. The page can see and forge these messages, so they only ever carry typed player commands and readouts, validated on receipt, and trigger nothing privileged.

**Overlay:** see ADR 0012.

## Alternatives considered

* **Content script connects directly to the Worker.** Lowest latency and no service worker lifecycle, but subject to page CSP and CORS rules on hostile pages, one socket per tab, and duplicates connection logic per tab. Kept as a fallback if the spike shows the relay adds measurable latency; the `RoomTransport` interface makes it swappable.
* **Offscreen document hosting the socket.** Chromium only, constrained reasons, no Firefox equivalent. Rejected.
* **Persistent background (MV2 style).** Not available in MV3 on Chrome.
* **Plasmo or hand rolled build.** WXT has a healthier trajectory and first class multi browser output.

## Consequences

* Adding a streaming site means editing the manifest `matches`, which triggers a permission prompt on update in Chrome; sites ship in batches to limit re prompts.
* The extra hop costs about 1 to 3 ms and is measured in E2E.
* More moving parts than direct connect; offset by resilience and by the fact that the web app tab and overlay can share the single relay connection.
* Content script size budget: 40 KB gzip for the base (adapter, sync core, port client); everything UI is lazy loaded.
