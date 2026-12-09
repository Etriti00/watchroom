# ADR 0012: Sync mode overlay in a shadow root, with camera tiles hosted in an app origin iframe

Status: Proposed (2026-12-09). Contains a risk that must be proven by a spike in the overlay PR.

## Context

In Sync mode the video is on a third party tab. Making users switch to our tab to read chat or see friends defeats the purpose. Teleparty and TwoSeven inject a sidebar. But calling `getUserMedia` from a content script prompts for camera and microphone on the streaming site's origin (for example netflix.com), which is confusing and unsafe, and heavy WebRTC code inside a content script violates the "lightweight" requirement.

## Decision

* The content script lazily injects an **overlay** (a collapsible right side panel and a floating reaction layer) into the streaming page using a closed shadow root with its own stylesheet (WXT `createShadowRootUi`), after the user is bound to a room. It contains chat, reactions, the participant list with sync status, host controls, and invite copy. Nothing is injected until the user joins a room on that tab.
* The overlay is built with the same React component library as the web app, as a separate lazily loaded chunk (budget 250 KB gzip, loaded only after joining). It never touches page DOM outside its host element, uses `pointer-events` carefully so it does not block the player, and hides with the player in fullscreen via the site's fullscreen element (the overlay host is attached inside the fullscreen element when needed).
* **Voice and webcam are hosted by our app origin, not by the extension.** Camera tiles are rendered by an `<iframe src="https://<app>/embed/tiles" allow="camera; microphone">` embedded by the overlay. The iframe is our origin, owns the LiveKit connection and the permission grant for our origin, and receives its member token through a validated `postMessage` handshake from the overlay (origin checked both ways). Microphone and camera toggles in the overlay message the iframe.
* **Risk:** the streaming site's CSP `frame-src` may block our iframe. Spike in the overlay PR on every supported site. **Fallbacks, in order:** (1) iframe hosted as an extension page declared in `web_accessible_resources` (extension scheme frames may be treated differently by CSP, to be tested; it would need camera permission on the extension origin); (2) Document Picture in Picture window from the web app tab (Chromium only) showing tiles over the streaming window; (3) a small popout window of the room app. Each fallback keeps the same overlay chat and status; only tile placement changes. The result of the spike is recorded as an ADR amendment.
* Ducking (nice to have) is performed in the overlay: speaking events from the iframe lower the page video volume through the adapter's optional `setVolume`.

## Alternatives considered

* **Run LiveKit directly in the content script.** Heavy, wrong permission origin, and risks page CSP and performance problems. Rejected.
* **No overlay; room lives only in the web app tab.** Simplest, and still supported as the baseline (the web room page works in Sync mode with the extension binding). Worse UX on one monitor; users who prefer it can ignore the overlay.
* **Native side panel API (`chrome.sidePanel`).** Chromium only, one panel per window, not available on Firefox (which has `sidebar_action`); different UX per browser. Possible later improvement; not v1.

## Consequences

* The overlay is a hostile environment (page CSS, key handlers, fullscreen quirks); Shadow DOM and the keyboard handling rule (the overlay never intercepts keys when the video has focus; it only handles keys when its own inputs are focused) limit conflicts.
* More surface to test; the fixture pages include a strict CSP variant (`frame-src 'none'`) to prove the fallback path.
* Two clients per member (the extension relay connection and the iframe's LiveKit connection) are consistent with the DO's `player` and `ui` connection roles.
