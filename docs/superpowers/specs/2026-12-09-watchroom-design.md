# Watchroom: Design

Status: Accepted (Etrit asked to proceed autonomously on 2026-12-09; open questions resolved with the defaults in section 16)
Date: 2026-12-09
Working name: watchroom
Related ADRs: `docs/adr/0001` to `docs/adr/0012`

Style note: prose in this document avoids dashes by request. Code, identifiers and file names are exempt.

---

## 1. Context and goals

### 1.1 Context

Watch parties today are served by browser extensions and sites such as TwoSeven, which users report as glitchy: the extension can hang Chrome, playback drifts, and rooms stall. It also needs broad access (cookies, all sites). Watchroom is a replacement that feels instant, looks great, and is effortless: a room in two clicks, a guest in a room in two more.

Audience for v1 is private (Etrit and friends). The architecture must let accounts, store publishing, scaling, moderation and persistence be added later without a rewrite.

### 1.2 Goals

1. Playback that stays aligned across viewers: steady state inter viewer offset under 50 ms at p95 for HTML5 and YouTube on the same continent (realistic per site targets in section 4.4).
2. Control actions (play, pause, seek) take effect everywhere within about 120 to 250 ms and are acknowledged in the UI within 100 ms.
3. Two modes: **Sync** (each viewer plays their own copy, extension controls the player; required for DRM sites) and **Broadcast** (pasted URL played locally by each guest and synchronized, or host tab share through LiveKit).
4. Room UI: video, chat, emoji reactions, participant list with sync status, host controls, invite link copy, voice and webcam.
5. Minimal extension permissions, lightweight content scripts, no cookies or credentials ever read.
6. Resilience: reconnect, resync, host transfer, clear states for every failure.
7. Free or nearly free to run while private.

### 1.3 Non goals (v1)

* Accounts, profiles, friends lists, room history, persistence in Postgres or D1.
* Public store listings, billing, content moderation tooling, reporting flows.
* Rebroadcasting DRM content (impossible and not attempted).
* Server side proxying or transcoding of pasted URLs.
* Mobile apps; mobile web is supported for Broadcast guests only.
* Subtitle upload, playlists and queues, screen annotation.
* Room passwords (field reserved, not shipped).
* Safari extension.

---

## 2. Requirements and assumptions

### 2.1 Functional requirements

Covered in the sections below. Acceptance journeys are listed in section 10.

### 2.2 Numeric assumptions

| Item | Assumption |
|---|---|
| Typical room size | 2 to 8 members |
| Hard cap per room (v1) | 16 members, 32 connections (member can have a `player` and a `ui` connection) |
| Concurrent rooms at launch | at most 50; design headroom 10x (500 rooms, about 4,000 connections) |
| Room lifetime | 2 to 4 hours typical; idle expiry 24 h |
| Clock sync | burst of 8 pings at join, then 1 ping per 10 s per connection |
| Status messages | on change only, typically under 0.2 per second per member |
| Chat | up to 1 message per second per member burst, mean far lower |
| Frame size | typical 60 to 300 bytes; max 4 KB for client frames, 16 KB for `welcome` |
| Server one way latency to viewers | 10 to 150 ms; cross continent up to about 250 ms RTT |
| Scheduling lead | default 120 ms, up to 500 ms |
| Availability target | 99.5 percent monthly (private; no paging outside Etrit's hours) |
| Data sensitivity | low: ephemeral display names, chat text for room lifetime, no accounts |
| Budget | near zero: Cloudflare free or $5 Workers plan, LiveKit free tier first |
| Browsers | Chrome and Edge (Chromium, current and previous major), Firefox (current ESR and latest) for extension; Chromium for tab share host; any evergreen browser for Broadcast guests |
| Team | one engineer, reviewed PRs |

Cost sanity check (to be re verified against live pricing before launch): an 8 member room generates roughly 0.8 pings per second plus about 0.3 other messages per second incoming. Over 4 hours that is about 16,000 incoming messages. If incoming WebSocket messages are billed at 20 to 1 as Cloudflare's documentation indicates, this is under 1,000 billable requests per room evening, against a free plan allowance of 100,000 requests per day. Duration is only billed while the DO is awake. Free plan DOs must use SQLite storage, which this design does.

LiveKit Cloud free plan (reported as 100 concurrent participants and about 5,000 WebRTC minutes per month; confirm on the live pricing page): one 8 person, 2 hour evening consumes 960 participant minutes, so the free plan covers about five evenings a month. This is the first cost cliff and is listed as an open question.

### 2.3 Assumptions about third parties (each needs a spike or manual verification)

* Streaming site players expose a standard `<video>` element reachable from a content script, except where noted. Setting `playbackRate` works on some but not all; adapters declare capabilities at runtime.
* Netflix rejects `video.currentTime` assignment (error M7375) and requires the page context player API. The seek path is an undocumented internal API (`netflix.appContext.state.playerApp.getAPI().videoPlayer`, then session and player lookup) and can change without notice.
* Streaming site CSP may restrict iframes and connections from the page; the design avoids relying on either from the content script (ADR 0007, ADR 0012).
* Terms of service of streaming sites may forbid automation of their players. Risk accepted for private use; flagged for public release.

---

## 3. Options considered and decision

Detailed reasoning is in the ADRs. Summary of the genuinely different options at each major fork:

| Decision | Chosen | Main rejected alternative | Why |
|---|---|---|---|
| Realtime backbone | Cloudflare Worker plus one Durable Object per room with Hibernation (ADR 0002) | Node server on a VM with Redis fan out | No sharding, scale to zero cost, authoritative single writer per room without distributed locks |
| Sync authority | Server authoritative, scheduled commands, client drift controller (ADR 0003) | Host authoritative relay with apply on arrival | Error independent of network latency; no host dependence |
| Media | LiveKit SFU (ADR 0006) | Mesh WebRTC | Mesh fails past 4 participants and for screen share |
| Web app | React plus Vite SPA (ADR 0005) | Next.js | One live screen, no SSR benefit, extra server boundary |
| Extension topology | Background relay, sync logic in content script (ADR 0007) | Direct WebSocket from every content script | MV3 and CSP resilience trade; swappable behind `RoomTransport` |
| Rooms | Capability URL plus anonymous member tokens (ADR 0009) | Accounts first | Two click UX, minimal data |
| Wire format | Versioned JSON validated by Zod (ADR 0004) | MessagePack | Not the bottleneck; debuggability |

Decision: **Approach A as described by the user**, with the specific design choices in the ADRs. The simplest version that works is: URL sync in the web player plus chat, presence and the DO state machine (PRs 1 to 9). The extension and LiveKit are layered on top and can ship independently.

---

## 4. Architecture

### 4.1 Components and responsibilities

| Component | Location | Responsibility |
|---|---|---|
| Room Worker (router) | `workers/room` | HTTP routes (`POST /v1/rooms`, `GET /v1/rooms/{id}`, health), WebSocket upgrade routing to the DO, origin check, per IP rate limiting, serves static assets for the web app |
| Room Durable Object | `workers/room` | Authoritative playback state, members, settings, chat ring buffer, clock sync responses, scheduling lead computation, buffering policy, rate limits per connection, LiveKit token minting, alarms |
| `packages/protocol` | shared | Zod schemas and inferred types for every message, limits, protocol version, JSON Schema export |
| `packages/sync-core` | shared, pure | Clock offset estimator, `expectedPosition`, control reducer (used by the DO), lead computation, drift controller, buffering policy, `SyncSession` orchestrator with injected `Clock`, `Scheduler`, `PlayerAdapter` ports |
| Web app | `apps/web` | Landing, create and join, name prompt, room UI, web player (native video, hls.js, YouTube IFrame API), LiveKit client, install prompt, `/embed/tiles` route for the overlay iframe |
| Extension background | `apps/extension` | One room socket per browser profile, relay to content scripts through ports, room binding in `storage.session`, tab navigation to canonical title URLs, web app messaging endpoint |
| Extension content script | `apps/extension` | Site adapter, `SyncSession`, intent detection, lazy overlay injection |
| Main world bridge | `apps/extension` | Netflix only (initially): calls page player API, typed `CustomEvent` channel with nonce |
| Overlay | `apps/extension` | Shadow DOM panel: chat, reactions, participants, host controls, camera tiles iframe |
| LiveKit | external | SFU for voice, camera, tab share |

Module structure inside each package follows the global layering: transport, application services, domain, infrastructure. In the DO: `transport/` (socket handlers), `app/` (use cases: join, control, status, settings, chat), `domain/` (pure types, imports from `sync-core`), `infra/` (storage, LiveKit signer, clock, logger). Dependencies point inward; the domain imports no Cloudflare types.

### 4.2 Data flow

```mermaid
flowchart LR
  subgraph Browser A host
    WA[Web app tab]
    XA[Streaming tab: content script + overlay]
    BA[Extension background relay]
    XA <-->|runtime port| BA
  end
  subgraph Browser B guest
    WB[Web app tab]
    XB[Streaming tab: content script + overlay]
    BB[Extension background relay]
    XB <-->|runtime port| BB
  end
  W[Worker router] --> DO[(Room Durable Object)]
  WA <-->|WebSocket| W
  BA <-->|WebSocket| W
  WB <-->|WebSocket| W
  BB <-->|WebSocket| W
  WA <-->|WebRTC| LK[LiveKit SFU]
  WB <-->|WebRTC| LK
  DO -->|sign token| LK
```

### 4.3 Control sequence (play, scheduled)

```mermaid
sequenceDiagram
  participant H as Host client
  participant D as Room DO
  participant G as Guest client
  H->>D: ctl play (baseRevision 41)
  Note over D: authorize, reduce state, lead = 120 ms
  D-->>H: state rev 42, playing, serverTimeAtPosition = T+120
  D-->>G: state rev 42, playing, serverTimeAtPosition = T+120
  Note over H,G: each client converts T+120 to local time using its clock offset
  H->>H: at local(T+120) play from position
  G->>G: at local(T+120) play from position
  loop every 333 ms
    G->>G: drift = actual minus expected; ignore, rate nudge, or seek
  end
```

### 4.4 Sync design (specification)

All times are integer milliseconds on the server epoch unless stated. All positions are integer milliseconds of media time.

**Clock model.** `serverNow()` is the DO's `Date.now()`. Each client keeps `offset` such that `serverTime = localTime + offset`, where `localTime = performance.timeOrigin + performance.now()` (monotonic within a context).

**Clock estimation (per connection).**
* Ping `{t:"ping", i, c}` carries a client send time `c`. Pong `{t:"pong", i, c, s}` echoes `c` and adds the server time `s` taken when the DO handled the ping. On receipt at `c1`: `rtt = c1 - c`, `offset_sample = s + rtt/2 - c1`.
* At join: burst of 8 pings, 60 ms apart. Keep the 3 lowest RTT samples; `offset` is their median. The session reports `clockReady` after the burst (about 0.6 s). Until then the client may show the room but does not execute scheduled commands; it applies the snapshot position directly once.
* Steady state: one ping every 10 s. Maintain a window of the last 16 samples; discard samples with `rtt > 3 * minRtt`; recompute the median over the lowest RTT half. If the new offset differs from the current by less than 20 ms, move toward it with an exponential filter (alpha 0.3). If it differs by 20 ms or more, require two consecutive confirming samples, then step. Run a fresh burst after `visibilitychange` to visible, after a WebSocket reconnect, and when a wall clock versus monotonic discontinuity is detected (system sleep).
* Each client reports its smoothed `rtt` in status messages; the DO keeps a rolling window per member for the lead computation. The DO itself never needs its clock corrected; it is the reference.
* Note: the pong cannot use WebSocket auto response because it must contain the server time, so a ping wakes the DO briefly. This is accepted and priced in section 2.2.

**Authoritative state.**
```
PlaybackState {
  mediaId: string | null
  playing: boolean
  position: number            // ms of media time at serverTimeAtPosition
  rate: number                // 0.25 to 2, default 1
  serverTimeAtPosition: number
  revision: number            // strictly increasing, per room
}
expected(state, tServer) =
  playing ? position + max(0, tServer - serverTimeAtPosition) * rate : position
```
`serverTimeAtPosition` may be in the future (scheduled). A client holds `current` and optionally `pending`; for `tServer < pending.serverTimeAtPosition` it uses `current`, after that it promotes `pending`. The reducer `applyControl(state, command, effectiveAt)` first computes the position at `effectiveAt` under the old state, then applies the command:
* `play`: `playing=true`, position = given position or the old position at `effectiveAt`.
* `pause`: `playing=false`, position = old position at `effectiveAt`.
* `seek`: position = target, `playing` unchanged.
* `rate`: position = old position at `effectiveAt`, new rate.
* `load`: new `mediaId`, `playing=false`, position = given start (default 0), rate 1.
* In every case `serverTimeAtPosition = effectiveAt`, `revision += 1`.
A command that does not change the resulting state (pause while paused, same rate) is acknowledged without a revision bump.

**Lead time.** `lead = clamp(max(120, p95OneWay + 40), 120, 500)` where `p95OneWay` is the maximum over connected members of their p95 `rtt/2` over the last 60 seconds. Members whose one way delay exceeds the lead receive the command late; their session jumps to the correct expected position immediately (counted as a late command in metrics) rather than executing at a past time.

**Concurrency.** The DO handles messages serially per room. A command carries `br` (the revision the client based it on) and a client command id. The DO applies it regardless of staleness (last writer wins) except when `br` is stale and the command is idempotent against the current state, in which case it is acknowledged as a no op. Every `state` message carries the `by` member and the optional `ack` (client command id) so the sender can clear its pending UI.

**Executing a scheduled command on the client.** Convert `effectiveAt` to local time with `offset`. Set a timer for `local - 15 ms`, then complete with a bounded tail of at most 15 ms using `MessageChannel` ticks (no busy loop, never blocks the main thread). Start latency compensation: the adapter measures the delay between `play()` and the first `playing` or frame callback with an exponential moving average and the session starts that much earlier. For play, first seek if the player is more than 40 ms off the expected position, then play.

**Reading the position.** Use `requestVideoFrameCallback` (`metadata.mediaTime`) when available (Chromium, Safari, recent Firefox), because `video.currentTime` can lag or be coarse; otherwise `currentTime`. Extrapolate between frames from the frame's `expectedDisplayTime`, not from when the callback ran, because a late callback adds about one vsync of noise. While the tab is hidden and silent, `requestVideoFrameCallback` and timers are throttled; the drift controller falls back to `setInterval` and fidelity degrades until the tab returns. Audible tabs are generally exempt from the heaviest throttling.

**Drift controller (per client, every 333 ms while playing).**
* `drift = actualPosition - expectedPosition` (positive means ahead). Smooth with the median of the last 3 samples.
* Skip evaluation when: paused, seeking, buffering, in an ad, `readyState < HAVE_FUTURE_DATA`, or within 500 ms after a command execution.
* Not currently correcting: start only where starting cannot end worse than waiting. Starting a rate correction makes a Chromium player fall about 25 ms behind, once (issue #2), which the controller learns per player and expects. Ahead, the loss moves the player toward sync, so it starts from max(15 ms, loss / 2); behind, the loss is paid first, so it starts from 15 ms plus the loss (40 ms in Chromium); never above 40 ms. Two viewers can therefore rest up to 55 ms apart in the worst case (80 ms before the fix). Measured on 2026-12-16 with millisecond `currentTime` offsets over 12 gate runs per variant: the median offset between viewers is 1.2 to 1.8 ms for the old and new controllers alike, because the gate's viewers start within the dead band; a viewer pushed 20 to 28 ms ahead stayed there with the old controller (6 of 6 runs) and returned to within 11 ms with the new one (6 of 6).
* Correcting with rate (adapter `rate` capability is `continuous`): `rate = baseRate * (1 - clamp(drift / 1000 ms, -0.05, 0.05))`, so 40 ms of drift runs at 4 % off speed and closes in about a second; a gentler gain (for example 4000 ms) settles too slowly to finish within a few seconds. Correction ends when `|drift| < 15 ms` (hysteresis), and the rate returns to `baseRate`.
* `|drift| >= hardSeekThreshold` (default 1500 ms, adapter overridable): hard seek to `expected(now) + seekLatencyEstimate`, then enter a 1 s cool down.
* Adapter without rate control (`rate: "none"`, or `"discrete"` as with the YouTube IFrame API): seek only, with the adapter's declared tolerance (default 300 ms), and a minimum interval of 5 s between corrections to avoid seek loops.
* At most one hard seek per 5 s unless the user caused the divergence; three hard seeks in 30 s moves the member to `resyncing` and shows "Having trouble staying in sync" with a "Reload player" action.
* Member status classification for the UI: `in_sync` (|drift| under 100 ms), `behind` (drift under -100 ms), `ahead` (over 100 ms), `resyncing` (a correction in progress above 100 ms).

**Intent detection (local events versus remote state).** The adapter emits `play`, `pause`, `seeked`, `ratechange`, `waiting`, `playing`, `ended` events. The session compares each against the expected state:
* A `pause` event while expected state is paused, or while a pending pause is within 500 ms, is ours; ignore. Otherwise it is a user action: send `ctl pause` if the user may control, or revert (resume at expected position) with a toast "Only the host can control playback" if not.
* A `seeked` event with no outstanding own seek token and a difference over 250 ms from the expected position is a user seek.
* Rate changes by the user are ignored unless the room allows them (rate sync is a later feature; v1 locks rate to 1 and reverts site level rate changes).
This diff approach is deterministic and avoids timers that suppress "echo" events.

**Media identity.** `mediaId` is a normalized, namespaced string: `netflix:<watchId>`, `disney:<id>`, `prime:<asin>`, `hulu:<id>`, `max:<id>`, `crunchyroll:<id>`, `youtube:<videoId>`, `url:<first 16 hex of sha256(normalizedUrl)>`, `livekit:<trackId>`. The state also carries `mediaTitle` (display only, 120 chars max, plain text) and, for sites, enough canonical data to rebuild the open URL. When a member's adapter reports a different `mediaId`, their status becomes `wrong_title`; they do not control or block the room; the overlay shows "Sam is watching Episode 3. Open it" and the click asks the background to navigate the tab to a canonical URL built locally from the site enum and a validated id (regex per site), never from a server provided URL. When the host's tab navigates to a new title, their session sends `ctl load` (if control mode allows).

**Buffering and ads.** Policy in ADR 0010 (grace 3 s, auto pause with "waiting for X", auto resume when all are ready with a margin, 60 s timeout, ads 5 minute timeout, manual override). The policy function is pure and lives in `sync-core`.

**Realistic targets per site (confidence is my own estimate; to be replaced by measured values from manual verification).**

| Target | Steady state p95 offset | Confidence | Notes |
|---|---|---|---|
| Web player with mp4 or HLS | under 50 ms | high | Full control, fine rate control, `requestVideoFrameCallback` |
| YouTube through the extension (real `<video>`) | under 50 ms | medium | Fine rate control to be verified; ad detection heuristic |
| YouTube IFrame embed in web app | under 150 ms | medium | Discrete playback rates, seek only correction |
| Crunchyroll, Max, Disney+, Hulu, Prime Video | 50 to 150 ms | low to medium | Depends on whether `currentTime` seeks and `playbackRate` work; some rate changes may be disallowed |
| Netflix | 100 to 250 ms initially | low | Seeks through the player API are coarse and slow (roughly a second to rebuffer); rate control availability unknown |
| Tab share (Broadcast) | not applicable | high | All viewers see the same live stream within about 200 to 500 ms of the host |

### 4.5 Extension and room architecture

**Where the room UI lives.** Both. The web app tab at `/r/<roomId>` is the canonical room UI and always works. In Sync mode the extension additionally injects an overlay (chat, reactions, participants, camera tiles) into the streaming page so users need not switch tabs (ADR 0012).

**Connection roles.** A member may have several connections with a declared `role`: at most one `player` (the extension session driving a real player, which reports status and executes commands) and any number of `ui` connections (the web app tab, an overlay). The DO addresses members by `memberId`; chat, reactions and presence are delivered to all of a member's connections; status and drift come only from the `player` connection. The web app in Broadcast URL mode is itself the `player`.

**Binding flow (Sync mode).**
1. Host clicks "Start a party" on the landing page (or the extension toolbar button on a streaming tab). A room is created and the link is copied. The host's web tab connects.
2. Guest opens the link, enters a display name (remembered in `localStorage`), is in the room. The web tab asks the extension (if installed) for a handshake over `externally_connectable` (Chromium) or the app origin content script bridge (Firefox). If the room mode is Sync and there is no extension, the page shows an install card: "This party plays each person's own Netflix, so you need the Watchroom extension to keep everyone in sync. Install it, then come back to this link."
3. The extension stores the room binding in `storage.session` (`roomId`, member token handed over by the web app) and opens the single relay WebSocket. On any matching streaming tab, a small prompt "Use this tab for the party" appears; accepting binds `tabId` and starts the content script session and overlay.
4. Closing the streaming tab unbinds the `player` role; status becomes `no_player`.

**MV3 lifecycle handling** is specified in ADR 0007: relay in the background, application level keepalive, eviction as a normal event with resume, sync logic in the content script so playback does not depend on the background staying awake.

**Content script performance rules.** No work on page load except registering a tiny listener and checking the room binding. Adapter detection uses a scoped `MutationObserver` for the `<video>` element with a throttle, disconnecting once found (re armed on SPA navigation events). No polling faster than the 333 ms drift loop, and only while playing in a room. No layout reads in hot paths. No synchronous storage access. Bundle budget: base content script 40 KB gzip, overlay chunk 250 KB gzip loaded lazily. CI fails if budgets are exceeded. A recorded performance trace of a 10 minute session on the fixture page is a release checklist item (long task count under 5 over 50 ms, main thread time under 1 percent).

### 4.6 Player adapter contract

```
PlayerAdapter {
  id: string                                  // "netflix", "youtube", "html5", "webplayer"
  capabilities: { seek: "native"|"api"; rate: "continuous"|"discrete"|"none";
                  volume: boolean; adDetection: boolean }
  attach(): Promise<void>  // finds the player, resolves when usable
  getState(): { position: ms; paused: boolean; rate: number; readyState: ...;
                buffering: boolean; adActive: boolean; duration: ms }
  getMedia(): { mediaId; title; canonicalUrl? } | null
  play(): Promise<void>; pause(): void; seek(positionMs): Promise<void>; setRate(r): void
  setVolume?(v): void
  on(event, handler): unsubscribe              // play, pause, seeked, ratechange, waiting, playing, adstart, adend, media
  dispose(): void
}
```
The contract lives in `packages/sync-core` as a type only. Implementations: `html5` (generic fallback; works for any `<video>`, activated per site by the user with an optional host permission request), `youtube` (real `<video>` and `#movie_player` ad markers), `netflix` (main world API for seek and identity), and one adapter per remaining site. A per site registry maps host patterns and URL patterns to adapters; the same registry generates manifest `matches`, the overlay frame ancestor list for CSP, and the install prompt text, so there is one source of truth.

Planned site registry (host patterns indicative, verified against each site's current domains during its adapter PR, since brands and domains change):

| Site | Hosts | Known risks to verify |
|---|---|---|
| YouTube | youtube.com | Discrete versus fine rate; ad markers; SPA navigation |
| Netflix | netflix.com | `currentTime` forbidden (M7375); undocumented API; seek latency |
| Disney+ | disneyplus.com | Shadow DOM or iframes around the player; seek behavior |
| Prime Video | primevideo.com and the Prime video pages on amazon domains | Ad breaks (with ads tier); multiple video elements |
| Hulu | hulu.com | Ad breaks; position reported across ad boundaries |
| Max (HBO) | max.com and its player subdomain, possibly legacy hbomax.com | Rebranding; seek behavior |
| Crunchyroll | crunchyroll.com | Player in iframe on some pages |

Iframe hosted players need `all_frames` content scripts limited to the same listed hosts; documented per adapter.

### 4.7 Broadcast mode details

**URL source.** Host pastes a URL. Validation: `https` only (reject `http`, `data`, `blob`, `javascript`, `file`), max length 2048, parse with the URL API. Classification: YouTube link (watch, short, embed, `youtu.be`) to `youtube:<id>` with the IFrame player; path ending in `.mp4`, `.webm` or `.m3u8` or any https URL that loads in a `<video>` element to `url:<hash>`. Each guest, before first load of a new origin, sees "The host wants to play video from example.com. Allow?" (remembered for the room). HLS plays through `hls.js` where Media Source Extensions exist, and natively on Safari and iOS. CORS: HLS needs CORS from the media host for manifest and segments; failure shows "This link does not allow other sites to play it. Try a tab share instead." No server side proxy. The web player is a `PlayerAdapter` (`webplayer`), so sync, drift and buffering behave exactly as in Sync mode. Guests need no extension. Autoplay: the first join shows a "Join the show" button because browsers require a user gesture for audible playback; clicking it also unlocks audio.

**Tab share.** Host selects "Share a browser tab" which calls `getDisplayMedia({video: {frameRate: 30}, audio: true})` (Chromium on desktop supports tab audio; other browsers get video only or are blocked from hosting with an explanatory message). The track publishes through LiveKit screen share with simulcast and a maximum bitrate (about 4 Mbps for 1080p30) and `contentHint = "motion"`. Guests subscribe in the video area. The room state records `mediaId = livekit:<trackSid>`; no drift control; control lock does not apply to guest play and pause. If the host's frames are black for more than 5 seconds the host sees "Looks like this site blocks sharing. Use Sync mode with the extension" (nice to have, uses a sampled canvas read on the host's own track only). Tab audio has echo risk if the host also uses speakers and a microphone; UI recommends headphones.

### 4.8 Voice and webcam

LiveKit audio and video through the web app (or the `/embed/tiles` iframe for the overlay). Microphone on by default after the user's first explicit click, camera off by default. Mute and camera toggles in the room bar and keyboard shortcuts. Camera tiles: a strip beside the video on wide screens, floating draggable tiles over the video on narrow ones; maximum 8 camera tiles rendered with simulcast layer selection by tile size, extra participants as audio only avatars. Echo guidance: use headphones. **Nice to have: auto ducking.** While a remote participant's `isSpeaking` holds for more than 200 ms, video volume ramps to 35 percent in 150 ms; it restores 800 ms after speech ends. Per user toggle, default on. Skipped for Sync mode sites where the adapter has no `setVolume`.

### 4.9 UX specification

* **Two clicks to a room.** Landing page: one primary button "Start a party". It creates a room, copies the link, shows a toast "Link copied", and opens the room. The host picks what to watch inside the room ("Share a tab", "Paste a link", "Use my Netflix or YouTube"), with the extension path described as "Watch the same show on your own accounts".
* **Guest join.** Link opens a card: name field (prefilled if remembered), one primary button "Join party". If the room is Sync mode and the extension is missing: install card with the one line reason, a link to the store or sideload instructions, and a "I already installed it" re check.
* **Room layout.** Video area is dominant. Right side panel (collapsible) with tabs: Chat, People. Reaction bar under the video, emoji float up over the video. Room bar: play and pause (when allowed), seek bar, volume, mic, camera, share, invite link copy, settings. Host controls in a People panel and settings sheet: control mode (Host only, Everyone), lock room, kick, make host.
* **Participant list.** Name, role badge, presence dot (online, away, reconnecting), voice indicator, sync status chip with text and icon, never color alone: "In sync", "Buffering", "Behind by 1.2 s", "Watching a different title", "Ad playing".
* **Dark mode first**, light mode supported through semantic design tokens (Tailwind theme variables for color, spacing on a 4 point scale, radius, shadow, motion). Type scale 12, 14, 16, 20, 24, 30; one sans family. `prefers-reduced-motion` respected (reactions fade instead of float).
* **Keyboard shortcuts** in the web room, ignored when a text field has focus: Space play or pause, Left and Right arrows seek by 5 s (Shift for 30 s), Up and Down volume, `M` toggle microphone, `C` toggle camera, `F` fullscreen, `?` shortcut sheet. Single character shortcuts can be turned off in settings (WCAG 2.2 criterion 2.1.4). On the streaming site the extension never binds keys; the site's own shortcuts act on the real player and the session turns them into room actions through intent detection.
* **States designed:** connecting (skeleton room with "Connecting"), clock syncing (short, "Getting in sync"), reconnecting (banner "Reconnecting, your place is saved", auto retry), resynced (toast), host left (banner "Alex left. Sam is now the host."), empty room ("You're the first one here. Share the link."), room not found or expired ("This party has ended. Start a new one"), locked ("The host has locked this party"), full, kicked ("You were removed from this party"), unsupported version ("Update the extension"), media errors with the reason and the next action, permission denied for camera and microphone with browser specific recovery text.
* **Accessibility (WCAG 2.2 AA):** Radix UI primitives for dialogs, menus, tabs, tooltips and sliders; focus management for dialogs and route changes; visible focus; chat log as an `aria-live="polite"` region with rate limited announcements; reaction and status changes announced concisely; contrast 4.5 to 1 in both themes; touch targets at least 44 pixels; axe checks in E2E on landing, join, room and install screens with zero serious or critical violations.
* **Responsive:** works down to a small laptop (1280 by 720) with side panel; below 900 px the panel becomes a bottom sheet; mobile web for Broadcast guests uses stacked layout, fullscreen video, tap to join, picture in picture where supported.
* **Copy** is plain and action oriented ("Join party", "Copy invite link", "Skip waiting"), errors say what happened and what to do, never technical detail.
* **Internationalization:** all user facing strings come from a typed message catalog (`messages.en.ts`) and dates and numbers use `Intl`, so adding Albanian and German later is a catalog task. No i18n runtime library until a second language is requested.

---

## 5. Data model

v1 stores data only inside each room's Durable Object (SQLite backed storage, key value API). There is no external database. Everything is deleted with the room.

### 5.1 Durable Object storage records

| Key | Value | Constraints and notes |
|---|---|---|
| `meta` | `{schemaVersion, createdAt, lastActivityAt, hostMemberId, settings, mode}` | `settings`: `controlMode` (`host` or `everyone`), `locked` (bool), `waitForBuffering` (bool), `maxMembers` (2 to 16, default 16). `lastActivityAt` written at most once per 5 minutes |
| `playback` | `{mediaId, mediaTitle, playing, position, rate, serverTimeAtPosition, revision, autoPaused, waitingFor[], waitSince}` | Written on every accepted control or policy decision; `revision` monotonic; `rate` 0.25 to 2 |
| `member:<memberId>` | `{id, tokenHash, name, role, joinedAt, lastSeenAt, banned}` | `id` is 8 random bytes base64url; `tokenHash` SHA 256 of the 128 bit token; `name` 1 to 32 chars after trim and Unicode normalization; max 16 active plus up to 64 banned records; banned members keep only `id` and `tokenHash` |
| `chat:<seq>` | `{seq, memberId, name, text, at}` | `seq` zero padded 12 digits; ring of the last 50; `text` at most 500 characters; deleted on overflow |
| `due` | `{expireAt, hostGraceAt?, stallCheckAt?, waitTimeoutAt?}` | The single DO alarm is armed for the minimum; recomputed on each change |

**Per socket attachment** (`serializeAttachment`, under 2 KB): `{connId, memberId, role, joinedAt, status, lastRtt}` so volatile member status survives hibernation. In memory only (rebuilt after wake): token bucket state, the rolling RTT window, derived indices.

**Integrity.** No other persistence layer exists to enforce constraints, so the DO validates writes with the same Zod schemas as the protocol before storing, and a storage schema version triggers lazy migrations on wake. Member names are not unique; the UI disambiguates duplicates with a suffix client side only.

**Indexes.** Key prefix scans (`member:`, `chat:`) with explicit `limit`. No secondary indexes.

**Expiry.** The idle alarm deletes all storage (`deleteAll`) 24 hours after the last activity if no connection is open. A room with active connections never expires while active. The host can also end the party immediately.

### 5.2 Deferred relational model ("public later")

When accounts and persistence arrive (D1 or Postgres), the natural tables are `accounts`, `rooms` (id, owner_account_id, created_at, ended_at, settings), `room_memberships`, `bans`, `abuse_reports`. The DO stays the live state authority; the relational store holds durable facts and history only. `memberId` gains an optional `accountId` without changing the protocol.

### 5.3 Client side storage

Web: `localStorage` for display name, per room member token (key `wr:<roomId>`; entries older than 7 days are pruned), theme and shortcut preference. Extension: `storage.session` for the active binding (not persisted to disk), `storage.local` for settings and enabled optional sites. No cookies anywhere.

---

## 6. API contracts

### 6.1 HTTP (OpenAPI 3.1, generated from Zod in `packages/protocol` and committed at `docs/api/openapi.json`)

All paths under `/v1`. camelCase JSON. Errors use RFC 9457 Problem Details with a `requestId`. Every response carries `X-Request-Id`; an incoming one is honored if it matches a safe pattern. Request bodies max 2 KB. Timeouts: the Worker completes HTTP requests within 5 s. These endpoints are public (no auth); rate limits apply.

**`POST /v1/rooms`** creates a room.
* Request: `{ "displayName": "Alex", "mode": "sync" | "broadcast" }` (both optional; mode may change later).
* `201 Created`, `Location: /v1/rooms/{roomId}`:
```json
{ "roomId": "k3Jx...22chars", "inviteUrl": "https://watchroom.example/r/k3Jx...",
  "expiresAt": "2026-12-10T21:00:00Z" }
```
The creator becomes host when they connect and send `hello` for the first time with `create: true` (a one time creation claim) within 60 seconds; otherwise the room is deleted by the alarm. The creation claim token is returned in the response as `claimToken` and consumed by the DO (hash stored). This prevents a third party from claiming host on a freshly created room whose link leaked in the meantime.
* Errors: `422` validation, `429` with `Retry-After` (limit 10 rooms per IP per hour, 3 per minute), `503` if the DO binding is unavailable.
* Idempotency: `Idempotency-Key` is not supported on this endpoint by design (rooms are free, anonymous and expire; duplicates are harmless). Documented deviation from the API rules.

**`GET /v1/rooms/{roomId}`** public minimal room info for the join screen.
* `200`: `{ "roomId", "exists": true, "mode": "sync"|"broadcast", "memberCount": 3, "locked": false, "requiresExtension": true, "hostName": "Alex" }`
* `404` for unknown or expired rooms (also for malformed ids, so existence is not distinguishable from format errors beyond `404`).
* Rate limited per IP (60 per minute).

**`GET /v1/rooms/{roomId}/ws`** WebSocket upgrade (`101 Switching Protocols`). The Worker checks `Origin` against the allowlist, rate limits the IP (30 upgrades per minute), and forwards to the DO. The DO closes the socket with 4408 if no valid `hello` arrives within 5 seconds. Non upgrade requests get `426`.

**`GET /health/live`** returns `200 {"status":"ok"}`. **`GET /health/ready`** returns `200` when the DO binding responds to a trivial RPC and required secrets are present, else `503`; no detail in the body.

**Versioning.** Path version `/v1`. The WebSocket protocol is versioned separately by `pv` in `hello` (ADR 0004).

### 6.2 WebSocket protocol (`packages/protocol`)

Envelope: JSON object with required `t` (type). Fields marked `?` are optional. Strings are trimmed and length capped by schema. IDs are strings. Unknown types and fields in client messages cause an `error` (`bad_message`) and count toward the abuse budget.

**Client to server**

| `t` | Fields | Purpose |
|---|---|---|
| `hello` | `pv: [min,max]`, `client: {kind: "web"\|"ext", ver, role: "ui"\|"player"}`, `name`, `token?`, `claim?`, `create?`, `resume?: {lastRevision, lastChatSeq}`, `pw?` (reserved) | First message on every connection. No token means a new member; a token means an existing member (resume or second connection) |
| `ping` | `i: number`, `c: number` | Clock sync; `c` is the client send time |
| `ctl` | `id`, `a: "play"\|"pause"\|"seek"\|"rate"\|"load"`, `p?` position ms, `r?` rate, `m?: {mediaId, title?, source?}`, `br` base revision | A control action |
| `status` | `s: "ready"\|"buffering"\|"seeking"\|"ad"\|"wrong_title"\|"no_player"`, `sync: "in_sync"\|"behind"\|"ahead"\|"resyncing"`, `d?` drift ms, `rtt?`, `mid?` (deprecated: no longer sent, still accepted from older clients, issue #30), `voice?: {mic: bool, cam: bool}` | Player and sync status, sent on change |
| `tel` | `w` window ms, `d50`, `d95`, `rtt`, `seeks`, `rateAdj`, `late` | Aggregated sync telemetry every 10 s; not relayed to others |
| `presence` | `a: "active"\|"away"` | Tab visibility based presence. Per socket: a new socket starts active, so the client sends `away` again after every welcome while hidden |
| `chat` | `cid`, `text` | Chat message |
| `react` | `e: "heart"\|"laugh"\|"wow"\|"clap"\|"fire"\|"sad"\|"up"\|"eyes"` | Reaction from a fixed allowlist of ids (not arbitrary Unicode) |
| `settings` | `patch: {controlMode?, locked?, waitForBuffering?, mode?}` | Host only |
| `kick` | `member` | Host only |
| `host` | `to` | Host only; transfer host |
| `lk` | `op: "token"` | Request a LiveKit token |
| `skip` | none | Host only; skip waiting for stalled members |

**Server to client**

| `t` | Fields | Purpose |
|---|---|---|
| `welcome` | `pv`, `memberId`, `token?` (only on first join), `serverNow`, `host`, `settings`, `state: PlaybackState + {mediaTitle, autoPaused, waitingFor}`, `members: Member[]`, `chat: ChatMessage[]`, `limits` | Full snapshot after a valid `hello`; also the resync payload on reconnect |
| `pong` | `i`, `c`, `s` | Clock sync reply with the server time |
| `state` | `state`, `by`, `cause: "user"\|"auto_wait"\|"auto_resume"\|"load"\|"join_sync"`, `ack?` | New authoritative state (scheduled); `state.serverTimeAtPosition` is the effective time |
| `member` | `op: "join"\|"leave"\|"update"`, `member: {id, name, role, online, away, status, sync, drift, voice, connections}` | Membership and status changes (status updates batched at most every 250 ms) |
| `chat` | `seq`, `from`, `name`, `text`, `at` | Chat message (rendered as text only) |
| `react` | `from`, `e`, `at` | Reaction |
| `settings` | `settings`, `by` | Settings changed |
| `host` | `member`, `reason: "transfer"\|"left"` | Host changed |
| `lk` | `url`, `token`, `room`, `expiresAt` | LiveKit connection details |
| `error` | `code`, `msg`, `ref?`, `retryAfterMs?` | Errors, never leaking internals. Codes: `bad_message` (a frame that failed to parse), `rate_limited`, `forbidden`, `stale`, `not_found`, `locked`, `full`, `too_large`, `unsupported_version`, `unavailable`, `internal`, `hello_timeout`. A client drops an error frame whose code it does not know and acts on the close code that follows, so new codes can be added without a protocol version change |

**Close codes** (4000 to 4999): 4400 bad hello or unsupported version, 4401 invalid token, 4403 kicked, 4404 room not found or expired, 4408 hello timeout (also: a pending socket evicted by the per source or per room pending limit, hardening 17j2), 4409 too many connections for this member (terminal for that client only, hardening 17j2), 4413 frame too large, 4423 room locked, 4429 abuse (rate limit exceeded repeatedly), 4503 room full or temporarily unavailable. Clients reconnect automatically on every code except the terminal set 4400, 4401, 4403, 4404, 4409, 4423 and 4503, which show a terminal state (see ADR 0004).

**Limits and rate limits (enforced in the DO, token bucket per connection, in memory):**

| Class | Rate | Burst | On violation |
|---|---|---|---|
| `ping` | 1 per second | 12 (join burst) | drop |
| `ctl` | 5 per second | 10 | `error rate_limited`, drop; clients coalesce seeks (scrubbing) to one per 200 ms |
| `status` | 5 per second | 10 | drop, last wins |
| `tel` | 1 per 5 seconds | 2 | drop |
| `chat` | 1 per second | 5 | `error rate_limited` with `retryAfterMs` |
| `react` | 3 per second | 8 | drop silently |
| `settings`, `kick`, `host`, `lk` | 1 per second | 3 | `error rate_limited` |
| All messages | 40 per second | 80 | `error`, then close 4429 after 10 violations in 30 s |

Frame limit 4 KB (`welcome` up to 16 KB outbound only). Chat text 500 characters, display name 32, media title 120, URL 2048. Strings are Unicode normalized (NFC) and stripped of control and bidirectional override characters. LiveKit token requests are limited to 6 per minute per member.

**`hello` rules.** Within 5 seconds of the socket opening. A room that does not exist or has expired yields close 4404. A locked room admits only members who present a valid existing token. A full room yields 4503. `resume` lets the DO send only what is missing (state is always sent in full; chat is limited to messages after `lastChatSeq`). A second `hello` on an established connection is a violation.

**Protocol compatibility.** The server speaks the current and previous protocol versions; `hello.pv` is the client's supported range; `welcome.pv` is the chosen one. Additive changes (new optional fields, new server to client types ignored by old clients) do not bump the version.

### 6.3 Extension internal and external interfaces

* **Web app to extension** (`externally_connectable` on Chromium, app origin content script bridge on Firefox), all messages Zod validated, sender origin checked, replies only to the app origin: `ext.ping` (is installed, version), `ext.bindRoom {roomId, token, name}`, `ext.unbind`, `ext.openTitle {mediaId}` (the extension builds the URL itself), `ext.status` (binding and tab state).
* **Content script to background**: a long lived port carrying the same protocol frames plus a small control envelope (`bind`, `unbind`, `tabState`).
* **Main world bridge**: `CustomEvent` names with a per session random nonce; typed commands (`seek`, `getState`, `getMedia`) and readouts; Zod validated on the isolated side.
* **Overlay iframe handshake**: `postMessage` with strict origin on both sides; schema validated; carries token and room id in, and mic and camera toggle events out.

---

## 7. Failure modes and user experience

| Failure | Detection | Handling | What the user sees |
|---|---|---|---|
| WebSocket drops (network blip, Wi Fi change) | `close` event or no pong within 25 s | Reconnect with exponential backoff (250 ms doubling to 10 s, full jitter), `hello` with token and `resume`, receive `welcome`, rerun clock burst, jump to expected position | Banner "Reconnecting, your place is saved" under about 2 s feels like nothing; the video keeps playing meanwhile |
| Reconnect storm after a Worker deploy or DO restart | Many closes at once | Jittered backoff; DO accepts hellos serially; clients ignore 4503 for 2 s | Brief reconnecting banner |
| DO evicted or restarted | Sockets close | Same as above; state restored from storage; `welcome` carries it | Same |
| Extension background evicted (MV3) | Port disconnect | Content script keeps playing, reconnects the port which wakes the background, which resumes the room socket from `storage.session` | Nothing, or "Reconnecting" for a moment |
| Host leaves or loses connection | Connection count for the host member is zero for 60 s (immediate on explicit leave) | DO transfers host to the longest connected member with a `ui` connection; sends `host` | Banner "Alex left. Sam is now the host." If the old host returns they are a normal member and the new host can hand it back |
| Everyone leaves | Zero connections | Alarm keeps room 24 h then deletes it | Link works within 24 h with the previous media state paused |
| A viewer buffers | Status `buffering` | Policy in ADR 0010 | "Waiting for Sam" |
| Ad on a viewer | Adapter `adstart` | Immediate wait, auto resume | "Waiting for Sam (ad)" |
| Ad detection missed | Position stuck while others advance, buffering signals | Falls back to the long stall rule; host can "Skip waiting" | "Waiting for Sam" |
| Wrong title or episode | `mediaId` mismatch | Member excluded from control and waiting | "Sam is watching a different title. Open it" |
| Autoplay blocked | `play()` rejects with `NotAllowedError` | Show a "Join the show" or "Click to resume" overlay; sync resumes on click | Prompt |
| Seek or rate not allowed by a site | Adapter capability probe fails, or position does not change after a command | Capability downgraded for the session; controller degrades to seek only or larger tolerance; metric emitted | Status chip may show "Behind" more often; no error |
| Netflix changes internal API | Main world calls throw or return undefined | Adapter marks itself `degraded`, falls back to UI driven control (best effort) and shows the user a message with a "Report problem" link (copies a redacted diagnostics block) | "Netflix sync is limited right now" |
| Selector or player structure changes on a site | Adapter attach timeout (10 s) | Fallback to generic HTML5 adapter if a `<video>` exists; otherwise `no_player` status | "Can't find the video on this page" |
| Tab hidden or throttled | `visibilitychange`, low timer cadence | Burst re sync on visible; the drift controller catches up | None, or briefly "Resyncing" |
| System sleep or clock jump | Wall versus monotonic discontinuity | Fresh clock burst, resync | Brief "Getting in sync" |
| Clock offset error (bad estimate) | Large drift immediately after a command | Burst re estimation, outlier rejection | Brief "Resyncing" |
| Conflicting commands | Two controls in the same lead window | Serial application in the DO, last writer wins, both senders receive the final state | The video follows the last action; no stuck states |
| Stale state after reconnect | `revision` lower than the current | Dropped | None |
| Rate limited or flooding | Token buckets | `rate_limited` error, drop, close 4429 on abuse | "You're sending messages too fast" (chat only) |
| Malformed or hostile messages | Zod failure | `bad_message`, close on repetition | None |
| LiveKit unavailable or quota exhausted | Token mint fails, connect fails | Room continues without media; error shown with retry; Cloud quota alert before exhaustion | "Voice and video are unavailable. Chat and playback still work." |
| LiveKit token expires mid session | Token TTL is for connecting only; the SDK refreshes via a new `lk` request on reconnect | Rate limited mint | None |
| Camera or microphone permission denied | `getUserMedia` error | Per browser recovery text, room continues | Inline help |
| Tab share black frames (DRM) | Black frame heuristic | Prompt the host to switch to Sync mode | Warning to host |
| Pasted URL fails (CORS, 403, codec) | Media error or hls.js fatal error | Show reason class and options (try tab share) | Error card in the player area |
| Guest lacks extension in Sync mode | Handshake fails | Install card | "Install the extension to join this party" |
| Extension older than server | `unsupported_version` close | Update prompt | "Update the extension" |
| Worker deploy bug | Smoke test or error rate alert | Rollback (section 9) | Reconnect blip |
| Room never claimed | Alarm at 60 s | Room deleted | None |
| Cloudflare free plan quota hit | Errors on DO operations | Alert at 70 percent of daily usage via the metrics; upgrade plan | Rooms fail to connect with a "Service busy, try again" message |
| Region or edge issue | Health probe fails | Alert; no automatic failover (DOs are single location) | Reconnect loop with a status banner |

**Behavior at 10x load.** DOs are independent, so 500 rooms is 500 independent actors with no shared contention; the Worker is stateless. The first limits are external: LiveKit concurrent participants and minutes (the Cloud free plan allows 100 concurrent participants, about 12 full rooms), and the Cloudflare free plan request quota. A load test in the hardening PR drives 100 simulated rooms of 8 members with scripted clients to measure DO CPU per message, fan out latency p99 and memory. Known per room ceilings: serial processing in one DO handles on the order of thousands of small messages per second, far above the roughly 5 per second a 16 member room produces. If a room's fan out ever became a bottleneck, status batching (already 250 ms) and the 16 member cap bound it.

---

## 8. Security

### 8.1 Trust boundaries

1. Browser page (any web page or streaming site) to extension content script: **untrusted**. Anything read from the page DOM or from the main world bridge is untrusted data.
2. Content script to background: trusted code on both sides, but frames are still schema validated (defense in depth and shared code).
3. Web app origin to extension: only our origin (checked by the browser through `externally_connectable` and by us through `sender.origin`); messages validated.
4. Any client to Worker and DO: **untrusted network input**, validated, rate limited, authorized per message.
5. Worker to LiveKit: signed tokens only; LiveKit key and secret exist only as Worker secrets.
6. Guest browser to third party media hosts (pasted URLs): untrusted content, consent gated.

### 8.2 Assets and threats (OWASP Top 10 and ASVS oriented)

| Asset | Attacker | Attack | Controls |
|---|---|---|---|
| Room access | Anyone | Guess room ids | 128 bit ids; unknown ids yield 404 and no storage; per IP rate limits on `GET` and upgrade |
| Room access | Leaked link | Join uninvited | Host `locked` setting; kick; (later) password |
| Host powers | Guest | Send host only messages | Authorization in the DO per message by `memberId` role; tokens hashed; forbidden returns `error forbidden` |
| Member identity | Another guest | Impersonate a member | Random per room tokens, only hashes stored, never in URLs or logs |
| Chat integrity | Malicious guest | XSS through chat, titles, names | Rendered as text through React escaping, never `dangerouslySetInnerHTML`; control and bidi characters stripped; length caps; strict CSP; overlay uses text nodes |
| Availability | Spammer | Chat or control flooding, connection floods | Token buckets, close on abuse, per IP upgrade limits, room cap 16, creation rate limits (Workers Rate Limiting binding or a DO based limiter; to be confirmed during implementation) |
| User's streaming accounts | Malicious site or room | Steal cookies or tokens through the extension | Extension requests no `cookies` permission, never reads or transmits cookies, storage keys, or request headers; no `webRequest`; no remote code; Content Security Policy for extension pages default; reviewed dependency list |
| User's browsing | Malicious page | Talk to the extension to trigger actions | `externally_connectable` limited to our origin; content scripts accept messages only from their own port or the nonce channel; main world bridge accepts only typed player commands |
| Navigation | Malicious host or server | Make the extension open a hostile URL via `openTitle` | URL built locally from site enum plus validated id regex; never a server provided URL |
| Guest privacy | Malicious host | Track guests through a pasted URL (IP exposure) or serve malicious media | Consent prompt showing the domain; https only; no credentials; media elements are sandboxed by the browser |
| Camera and microphone | Malicious host | Force media on | Never forced; devices enable only after a local user click; host cannot toggle remote devices |
| LiveKit budget | Attacker | Burn minutes through tokens | Tokens only for connected members (rate limited, 10 minute TTL), room cap, usage alerts, Cloud hard cap behavior is a safe failure |
| Secrets | Developer error | Leak | Secrets only in Worker secrets and GitHub environment secrets, secret scanning in CI, `.env.example` only |
| Supply chain | Malicious dependency | Code in extension or Worker | Minimal dependency list (section 12), lockfile, `pnpm audit` in CI, pinned actions by SHA, Renovate, extension build reproducibility notes |
| Cross site socket hijack | Attacker page | Open a socket to our Worker from the victim's browser | Origin allowlist; authentication by token in `hello`, not cookies |
| Room creation, LiveKit minutes | Anyone with the URL | Create rooms when the deploy forgot a secret or variable | Fail closed: missing `ENVIRONMENT` is production, handler returns 503 without a valid `CREATE_CODE` (F8); no `vars` block may set `ENVIRONMENT` |
| Availability | Vanished client (not hostile) | Half open socket keeps a ghost member online and blocks host handover | F1 sweep with attachment based `lastSeenAt` |
| Availability | Hostile guest or outsider holding the link | Keep the room's pending slots full, or flood fresh upgrades from rotating networks, so others cannot connect or reconnect | Newest wins: at the cap the oldest pending socket is closed (4408); 2 pending per source network (IPv6 keyed on the /64, HMAC keyed source), 8 per room. A returning member presents a member pass when the socket opens and is counted only against its own 2 pending slots, so no anonymous flood can push it out. Residual, accepted by the owner: sockets without a pass (brand new members, older extension builds) can be delayed while a flood of more than about 8 upgrades per round trip lasts (F2, hardening 3.4) |
| Availability | Hostile member with a valid token | Open many sockets to crowd out their own member, or loop evictions | 6 sockets per member; the seventh is rejected with terminal 4409 and the existing sockets are untouched, so there is nothing to thrash; other members unaffected |
| Cost | Hostile | Request random valid room ids on the info or ws routes to instantiate Durable Objects | IP limits keyed on the /64, quota notification, `room_info_miss` metric (accepted residual, F9) |
| Cost | Hostile | Brute force the creation code | 16 character minimum generated with a random source, per IP limit, hashed constant time compare, `rate_limited` log |
| Privacy | Log reader | Learn room ids, chat or tokens from logs | Field allowlist, `roomHash`, exceptions logged without messages, invocation logs disabled, hygiene E2E, config test (F12) |
| Configuration | Developer error | Test only overrides left in a deploy disable limits | Overrides ignored outside local, readiness unavailable if set |
| Supply chain | Malicious dependency or action | Code in extension, CI, or a release | Dependabot PRs where supported (7 day cooldown), pnpm lockfile policies checked on every install (versions at least 7 days old, no git or tarball subdependencies, no trust downgrade; issue #7), SHA pinned actions, scanners, no new npm dependencies in this plan, `persist-credentials: false`, release build, verify and publish split, no cache restore in the release build |
| Release integrity | Compromised dependency, or a hostile tag on an unreviewed branch | Ship an extension with broader permissions, or ship from outside main | **The tag ruleset restricting who can create `ext-v*` tags is the real control against a hostile tag**: for a tag push GitHub runs the workflow file from the tagged commit, so a tag on an unreviewed branch can carry its own edited workflow with the checks removed. The in workflow ancestor check (run before any install) only stops an accidental tag from executing unreviewed dependency code. Manifest policy runs on the extracted zips in a job separate from the build; tag name passed only through `env`. Checksums computed in the publish job detect corruption, not compromise; provenance or an offline signature is deferred |
| Probe credential | Anyone with artifact or issue access | Read the code from traces or issue text | Plain script, no Playwright traces, no artifacts, issue body is step name and run link only, separate `PROBE_CODE` |
| Availability | Hostile client | Send an unbounded or slow request body, or a frame that is small in characters but large in bytes | Create bodies read through a bounded reader that stops at 2048 bytes and refuses a larger declared length; frames compared in UTF 8 bytes in the Durable Object and in `parseClientFrame` (F3, F6) |
| Availability and privacy | Any client triggering a bug | Crash a member's socket or learn internals from an error | `app.onError` answers a generic 500 problem with `requestId`; the Durable Object answers `internal` and keeps the socket, except for a hello that fails before welcome, which is closed with 1011 so the client reconnects; errors logged once, without their message; detached work logs its failures (F4, F5) |
| Data exfiltration | Script injected into the app | Open sockets to an attacker's host | The main control is `script-src 'self'` with no inline script, so injection is hard to begin with. CSP `connect-src` names the app and LiveKit socket origins exactly (no bare `ws:` or `wss:`), validated as exact origins at build time (F11). Accepted consequence: LiveKit Cloud region failover to other hosts is blocked, so a call that fails on the primary region does not fail over; `wss://*.livekit.cloud` is not allowed because all LiveKit customers share it. `https:` stays for pasted media, so an injected script could still send data with `fetch` to any https host; F11 closes sockets only |
| Cost and access | Anyone (F9: any random well formed id, no knowledge needed); a non browser client or a malicious installed extension (F10) | Instantiate Durable Objects with random ids; connect from any `chrome-extension://` or `moz-extension://` origin | Accepted (F9, F10). F9: IP limits on the /64, `room_info_miss` metric, quota notification (see also the Cost row above). F10: the member token is still required to join; pin the extension id once the distribution channel fixes it |

### 8.3 Controls summary

* **Authentication:** none in v1 beyond capability and member tokens (ADR 0009). A proven provider (Auth.js, Clerk or equivalent) is the plan for accounts; no custom password code ever.
* **Authorization:** deny by default in the DO; per message checks (role, control mode, lock); object level checks trivial (one room per DO); LiveKit grants scoped to the room.
* **Input validation:** Zod at every boundary (HTTP, WebSocket, extension messaging, main world bridge, overlay handshake, URL paste).
* **Headers for the web app:** strict CSP (`default-src 'self'`; `connect-src 'self' wss://<app-host> <livekit-wss>`; `media-src https: blob: mediastream:`; `frame-src https://www.youtube-nocookie.com https://www.youtube.com`; `script-src 'self'` plus the YouTube IFrame API script only on routes that need it; `img-src 'self' data: blob:`; `frame-ancestors 'none'` on every route except `/embed/tiles`, which allows only the supported streaming site origins from the site registry); `X-Content-Type-Options: nosniff`; `Referrer-Policy: no-referrer`; HSTS; `Permissions-Policy` limiting camera, microphone and display capture to our origin.
* **Extension CSP:** default MV3 policy, no `unsafe-eval`, no remotely hosted code.
* **Privacy:** no analytics identifiers; telemetry is aggregate drift numbers without member names; room ids hashed in logs; chat never logged; display names never logged. GDPR posture: data minimization, purpose limited to running the room, retention 24 hours after idle, no cross room tracking. Data location: Cloudflare edge; DO location hints can be set to Europe for rooms created in Europe if required.
* **Audit log of security events** (rate limit abuse closes, kicks, locks, host transfers, token mints) as structured log events with hashed room id and member id.
* Threat review is repeated in each PR touching these areas, with the `security` reviewer agent.

---

## 9. Deployment, environments and rollback

* **Environments:** `local` (wrangler dev with persisted local state, a LiveKit dev server in Docker for E2E), `staging` (separate Worker, separate DO namespace, separate LiveKit project and secrets), `production`. Environment specific behavior only through configuration (`wrangler.jsonc` environments, vars and secrets), one build artifact promoted from staging to production.
* **Repository and CI** (GitHub Actions per the global CI rules): install with frozen lockfile and cache; parallel format, lint, typecheck; build all packages; unit tests (sync-core, protocol); E2E (API and WebSocket against wrangler dev, UI and extension through Playwright, sharded); security scans (dependency audit, secret scanning, CodeQL or Semgrep); extension bundle size budget check and release manifest check (no fixture hosts, no broad host permissions); target under 10 minutes. Workflow permissions read only by default; third party actions pinned to commit SHAs.
* **Deploy:** merge to main deploys the artifact to staging automatically, runs smoke tests (create room, two scripted clients, control propagation, clock sync sanity), then production after a manual approval gate using GitHub Environments. Cloudflare does not support GitHub OIDC federation to my knowledge (re verify), so this is a documented exception to the OIDC rule: a narrowly scoped API token stored as an environment secret and rotated on a schedule.
* **Durable Object migrations** (class additions and renames) are declared in `wrangler.jsonc` `migrations` and are forward only; avoid renames; storage records carry `schemaVersion` and migrate lazily so rollback to the previous version tolerates the previous schema (expand and contract, one release overlap).
* **Rollback:** redeploy the previous Worker version (`wrangler rollback` or redeploy the previous artifact by SHA). Because storage migrations are expand only within a release, the previous version can read the data. Clients reconnect automatically within seconds. Extension rollback is slower (store review), which is why protocol compatibility windows exist; the Worker never drops the previous protocol version until two extension releases later.
* **Feature flags:** simple Worker vars (`FEATURE_TAB_SHARE`, `FEATURE_OVERLAY_TILES`, etc.) read at room creation; removed after rollout. Extension feature flags are build time.
* **Extension distribution (v1 private):** CI builds Chromium and Firefox zips and attaches them to GitHub Releases. Friends install through developer mode sideloading, or an unlisted Chrome Web Store item (open question); Firefox requires an AMO signed unlisted build. Store publishing is deferred.
* **Cost controls:** alerts at 70 percent of free plan daily DO request quota and at 80 percent of LiveKit monthly minutes.

---

## 10. Observability

**Logs.** Structured JSON on every boundary event with `ts`, `level`, `service` (`room-worker`, `room-do`), `requestId` or `connId`, `roomHash`, `memberId` (random per room), `event`. `roomHash` is the first 8 bytes (hex) of HMAC SHA 256 over the room id with a log salt secret; the invite id never appears in logs. Never logged: tokens, chat text, display names, pasted URLs (log the domain only), IP addresses beyond what Cloudflare provides by default. Events: `room.created`, `room.expired`, `ws.open`, `ws.close` (code), `hello.ok`, `hello.fail`, `control.applied` (action, lead, revision), `wait.start`, `wait.end` (duration, reason), `host.changed`, `kick`, `rate_limited`, `lk.token`, `error`. Delivered to Workers Logs and `wrangler tail` for debugging.

**Metrics.** Four golden signals plus domain quality. Emitted from the DO to Workers Analytics Engine data points (to be verified for availability and limits at implementation) and also visible through logs.
* Sync quality: `drift_ms` histogram (from `tel` messages, by adapter id), `rtt_ms` histogram, `clock_offset_confidence_ms`, `late_commands_total`, `hard_seeks_total`, `rate_corrections_total`, `resync_total`, time from join to `in_sync` (a headline UX metric, target p95 under 2 s).
* Control latency: `control_to_effective_ms` (server side lead) and, from client telemetry, `control_to_applied_ms`.
* Traffic and saturation: connections, rooms, members per room, messages per second by type, DO CPU time and wall time per message, storage size per room.
* Errors: close codes by count, `rate_limited_total`, token mint failures, schema validation failures (by type), LiveKit connect failures (client reported).
* Waits: `wait_total` by reason, wait duration.
* Costs: DO requests and duration, LiveKit minutes (from the LiveKit dashboard or webhooks later).

**Traces.** OpenTelemetry style correlation through `requestId` propagated from the Worker to the DO and returned to clients, and `connId` per socket. Full distributed tracing is limited to Worker to DO to LiveKit token mint; client side performance traces are manual.

**Alerts (symptom based, owner Etrit).** WebSocket upgrade or hello failure rate above 2 percent for 10 minutes; `control_to_effective_ms` p95 above 400 ms for 15 minutes; fleet wide drift p95 above 150 ms for 15 minutes on HTML5 and YouTube adapters; Worker 5xx rate above 1 percent; reconnect rate spike (3x baseline); synthetic probe failure (a scheduled GitHub Action every 5 minutes creates a room with two scripted clients, sends a control, asserts propagation and RTT, and notifies on failure); quota thresholds from section 9.

**Client diagnostics.** A "Copy diagnostics" action in settings produces a redacted block (versions, adapter id, capabilities, recent drift stats, close codes) for bug reports. No automatic crash reporting in v1; revisit with Sentry or equivalent when going public, with personal data scrubbing.

---

## 11. Testing strategy

Principles follow the global testing rules: E2E first, mocks only for third parties at the network boundary, tests independent and deterministic, resilient locators, axe on key pages.

**Unit tests (pure logic only):** `sync-core` (clock estimator with synthetic samples and outliers, `expectedPosition`, reducer table tests including boundary cases, lead computation, drift controller state machine with hysteresis and cooldown, buffering policy at 2.9 and 3.1 seconds, multi member cases, a deterministic multi client simulator with simulated latency, jitter, asymmetric delay, clock skew and packet delay, asserting convergence bounds); `protocol` (schema accept and reject tables, size limits, unknown field handling, Unicode normalization).

**API and WebSocket E2E** (real `wrangler dev` with a real DO, test client library using the actual protocol package):
* create room, get room info, 404s, malformed ids, rate limits (429 with `Retry-After`);
* hello success, bad hello, hello timeout, unsupported version, wrong token, locked room, full room, kicked member rejoin behavior;
* clock ping and pong correctness bounds;
* control authorization (host only versus everyone), non host `kick` forbidden, revision monotonicity under concurrent commands from three clients, last writer wins, no op idempotence;
* scheduled `serverTimeAtPosition` equals receipt time plus lead within tolerance;
* reconnect with resume returns the right snapshot; hibernation (idle the room, wake with a message, state intact);
* host leave transfers host after the grace period (using a configurable short grace in test);
* buffering policy end to end with scripted status messages; auto resume; timeout;
* chat limits, flooding, markup in chat returned verbatim (text only); reaction allowlist;
* room expiry alarm (short test TTL) deletes state;
* LiveKit token claims (room, identity, grants, TTL) verified by decoding with the test secret;
* unauthorized origin rejected.

**UI E2E (Playwright, multiple browser contexts in one room):**
1. Host starts a party in two clicks, link is copied (clipboard permission granted in test), the room opens.
2. Guest opens the link, enters a name, is in; the name is remembered on the next visit.
3. URL source: host pastes a local fixture mp4 and an HLS fixture; guests consent; play, pause, seek propagate; measured inter context offset stays within budget (p95 under 60 ms at 80 ms simulated RTT with injected clock skew of plus or minus 5 s in one context).
4. Drift correction: artificially delay one guest's player and assert it converges back through rate adjustment without a hard seek (and with a hard seek above the threshold).
5. Buffering wait: throttle one guest, assert "Waiting for X", then auto resume.
6. Control lock: guest cannot pause when host only; local pause is reverted with a toast; everyone mode lets guests control.
7. Chat and reactions between three contexts; XSS payload appears as text; rate limit message appears.
8. Presence and participant status chips reflect in sync, buffering and behind states.
9. Host leaves: banner and host transfer; the new host can use host controls.
10. Reconnect: kill the socket (test hook through network emulation), the banner appears, the room recovers, playback resyncs.
11. Locked and kicked states and copy.
12. Voice and camera (Chromium with fake media devices and a LiveKit dev server container): tiles appear, mute and camera toggles reflect for others, ducking lowers video volume when the fake speaker is active (nice to have test).
13. Tab share: host shares a fixture tab with a test pattern (Chromium flags for auto select display capture), guest sees frames; black frame warning test using a fixture page that renders black.
14. Install prompt: Sync mode guest without the extension sees the card; with it (extension context) proceeds.
15. Accessibility: axe on landing, join, room (each state), install; keyboard only journey for join and chat; reduced motion respected.
16. Responsive screenshots at small laptop and mobile widths for the Broadcast guest view (visual regression on a small set of critical layouts).
17. Performance smoke: page load budgets and join to in sync under 2 s on the local stack.

**Extension E2E (Playwright with the unpacked extension in Chromium, fixture site pages; ADR 0011):**
* generic HTML5 adapter binds and syncs between two contexts on a fixture page;
* each site fixture: media identity extraction, wrong title prompt, canonical open title navigation, ad state causes waiting, rate capability probes;
* Netflix fixture: the adapter seeks through the mocked player API and never assigns `currentTime` (the mock throws on assignment, simulating M7375);
* intent detection: user pause on the site player propagates; locked user pause is reverted; programmatic commands do not echo;
* background eviction simulation (terminate the service worker through CDP) while playing: playback continues, the room reconnects, sync resumes;
* overlay: renders in a shadow root, does not break page styles (assert page computed styles unchanged), keyboard focus rules, strict CSP fixture exercises the iframe fallback path;
* permissions: the release manifest contains only the listed hosts, no `cookies`, no `<all_urls>`; a test asserts the extension never sends cookie headers (inspect traffic from the extension);
* performance: long task and main thread cost sampled on the fixture page during a 2 minute session stays within budget; the task time budget applies to what the extension adds over a control run of the same page without it (issue #21). On PRs that is 60 s each, so the long task count is also over 60 s; the 10 minute release soak keeps 10 minutes on the extension, after a 5 minute control. The video must paint at a similar frame rate in both windows, or the comparison fails;
* messaging security: a hostile page script posting spoofed messages (to the nonce channel or `window`) does not cause actions.

**Manual verification (documented in `docs/manual/site_verification.md`, run before releases touching adapters):** real Netflix, Disney+, Prime Video, Hulu, Max, Crunchyroll and YouTube with ads, on Chrome, Edge and Firefox: login, play, pause, seek, rate probe, ad break, episode change, buffering, reload; record measured offset using a two screen camera test or the debug HUD (a hidden developer overlay shows drift and RTT). Firefox gets manual coverage plus a `web-ext` smoke test.

---

## 12. Dependencies

Verification note: in this session I verified through web search that WXT is MIT licensed with active releases (the exact current version could not be pinned from the results), the LiveKit Cloud free plan facts above (marked as needing re confirmation), that Cloudflare Durable Objects are available on the free plan with SQLite storage and that hibernation avoids duration billing for idle objects, that MV3 service workers stay alive with WebSocket traffic inside the 30 second window from Chrome 116, and that Firefox lacks web page to extension messaging through `externally_connectable`. Licenses and maintenance status of the other libraries below are from my existing knowledge and must be re confirmed (license file, last release date, open security advisories) when each dependency is first added in its PR; exact versions are pinned by the lockfile. Per the global rules, each addition states why, license and maintenance in the PR.

| Dependency | Why | License | Maintenance (to confirm at install) |
|---|---|---|---|
| TypeScript | Strict typing everywhere | Apache 2.0 | Active (Microsoft) |
| pnpm | Workspaces and lockfile | MIT | Active |
| Zod | Protocol and API schemas, JSON Schema export (`z.toJSONSchema` in v4) | MIT | Active, widely used; consider `zod/mini` for the content script |
| Vite | Web app and extension build base | MIT | Active |
| React and React DOM | Web UI and overlay | MIT | Active (Meta and community) |
| React Router | Four routes in the SPA | MIT | Active |
| Tailwind CSS | Utility styling with design tokens | MIT | Active |
| Radix UI primitives | Accessible dialogs, menus, tabs, sliders | MIT | Active (WorkOS) |
| lucide-react | Icons | ISC | Active |
| hls.js | HLS playback in browsers with MSE | Apache 2.0 | Active, widely used |
| livekit-client | Voice, camera, screen share | Apache 2.0 | Active (LiveKit) |
| livekit-server-sdk or jose | Mint LiveKit JWTs in the Worker (decision in PR 10: SDK if it runs in workerd, else `jose` HS256) | Apache 2.0 or MIT | Active |
| Hono | Tiny Worker router with typed middleware | MIT | Active |
| WXT | MV3 build, multi browser output, content script UI helpers | MIT (verified) | Active |
| wrangler and Miniflare and workerd | Local dev, test and deploy of Workers and DOs | Apache 2.0 and MIT | Active (Cloudflare) |
| Playwright | UI, API and extension E2E | Apache 2.0 | Active (Microsoft) |
| axe-core via `@axe-core/playwright` | Accessibility checks | MPL 2.0 | Active (Deque) |
| Vitest | Unit tests for pure logic | MIT | Active |
| ESLint, typescript-eslint, Prettier | Lint and format (floating promise rule on) | MIT | Active |
| ffmpeg (CI tool, not bundled) | Generate fixture videos | LGPL or GPL (tool only) | Active |
| web-ext (dev tool) | Firefox extension smoke tests and signing | MPL 2.0 | Active (Mozilla) |

No analytics, tracking, UI kit or state management dependency is added in v1. Room state uses a small hand written external store.

---

## 13. Delivery plan

Each PR is independently mergeable, under about 400 changed lines where possible, with its own E2E or unit tests and docs, reviewed by the agents per `git.md`. Feature flags hide incomplete user facing paths.

| PR | Scope | Notes |
|---|---|---|
| 0 | `docs`: this design and ADRs | Awaiting approval |
| 1 | `chore`: pnpm monorepo, TypeScript strict, ESLint, Prettier, Vitest, CI skeleton (install, static checks, build, unit), `.env.example`, README | No product code |
| 2 | `feat(protocol)`: Zod schemas, limits, version constants, JSON Schema export, unit tests | Pure |
| 3 | `feat(sync-core)`: clock estimator, `expectedPosition`, reducer, lead computation, unit tests | Pure |
| 4 | `feat(sync-core)`: drift controller, buffering policy, `SyncSession` and multi client simulator, unit tests | Pure; likely split in two |
| 5 | `feat(room)`: Worker router, Room DO skeleton, create and get room, WebSocket `hello` and `welcome`, ping and pong, health, rate limits, wrangler config, API and WebSocket E2E harness | First deployable; add staging deploy workflow in 5b |
| 5b | `ci`: deploy to staging on main, smoke test, manual production gate, rollback doc | Needs Etrit's Cloudflare account and secrets |
| 6 | `feat(room)`: control, scheduled state, revisions, settings, members, host transfer, buffering policy, alarms and expiry, E2E | Likely two PRs: control, then policy and lifecycle |
| 7 | `feat(web)`: app shell, tokens, landing, create and join, name prompt, room shell with every connection state, room store, E2E | Dark mode first design tokens |
| 8 | `feat(web)`: web player (mp4, hls.js, YouTube embed), pasted URL source, consent prompt, `webplayer` adapter wired to `SyncSession`, E2E with measured sync budgets | First end to end sync; usable by friends for non DRM URLs |
| 9 | `feat(web)`: chat, reactions overlay, presence, participant list with sync status, host controls, shortcuts, a11y pass, E2E | |
| 10 | `feat(room,web)`: LiveKit token minting (spike on SDK versus `jose`), voice and camera tiles, mute toggles, E2E with LiveKit container | Ducking behind a flag |
| 11 | `feat(web)`: tab share broadcast, black frame warning, E2E | Chromium host |
| 12 | `feat(extension)`: WXT skeleton, minimal permissions, background relay, web app handshake, popup, binding flow, generic HTML5 adapter, fixture pages, extension E2E, bundle budget checks | |
| 13 | `feat(extension)`: overlay in shadow DOM with chat, reactions, participants, status, host controls; iframe tiles spike and fallback decision (ADR 0012 amendment) | Likely two PRs |
| 14 | `feat(extension)`: YouTube adapter, ad detection, fine rate probe | |
| 15 | `feat(extension)`: Netflix adapter with main world bridge and M7375 safe seek | Manual verification doc |
| 16 | `feat(extension)`: Disney+, Prime Video, Hulu, Max, Crunchyroll adapters (one PR each) | Each with fixture and manual checklist entry |
| 17 | `chore`: hardening: load test, chaos tests (drops, evictions), performance traces, security review and threat model update, alerts and synthetic probe, store prep notes, release pipeline for extension zips | Done as 17a to 17n (`2026-12-10-hardening-design.md`) |

Suggested milestones: after PR 9, friends can already watch pasted URLs with chat; after PR 12 to 15, DRM sites work; after PR 17, ready for a wider private audience.

**Deferred to "public later":** accounts through a proven provider (Auth.js or Clerk), room passwords and invite management, store publishing (Chrome Web Store, Edge Add ons, Firefox AMO listing, privacy policy, store review), billing, moderation and reporting, persistence in D1 or Postgres (history, saved rooms), self hosted LiveKit for scale, automatic crash reporting, MessagePack, native side panel UI, Safari support, server side URL proxy, subtitles, queues, i18n beyond English, a more formal SLO and on call setup.

---

## 14. Risks

| Risk | Impact | Mitigation |
|---|---|---|
| Site internals change (especially Netflix) | Sync breaks for that site | Adapter isolation, degraded mode, canary, manual checklist, fast release path |
| Overlay iframe blocked by site CSP | No camera tiles on page | Spike early; fallbacks in ADR 0012 |
| MV3 and Firefox background lifecycle behavior differ from assumptions | Reconnect glitches | Eviction is a first class tested event; relay can be swapped for direct connection behind `RoomTransport` |
| Per site rate or seek limitations | Larger drift on DRM sites | Per site targets, seek only fallback, honest status chips |
| LiveKit free tier too small | Voice and video stop for friends | Alerts, audio only default, self host plan |
| Streaming site terms of service | Account or legal exposure when public | Private first; legal review before store publishing |
| Free tier limits on Cloudflare | Rooms fail at peak | Alerts and the $5 plan |
| Time estimates | The extension surface is the long pole | PRs 1 to 11 deliver value first; site adapters ship incrementally |

---

## 15. Open questions for Etrit

Only decisions that only you can make:

1. **Name and domain.** Do you want to keep "watchroom" and register a domain now? The domain affects the extension manifest, CSP, the `externally_connectable` origin and store listing. Until decided I use `watchroom.example`.
2. **Budget ceiling for media.** LiveKit Cloud free allows roughly five 8 person two hour evenings a month (to be confirmed). Should I plan to move to a paid LiveKit plan, or to self host on a small VPS you are willing to pay for, once the free tier is exceeded? Is a monthly spend of about 5 to 10 dollars for Cloudflare and a VPS acceptable?
3. **Cloudflare account.** Which account and plan will host staging and production (Workers Free supports SQLite DOs; the paid plan is $5 per month), and are you comfortable with a scoped API token in GitHub environment secrets, since Cloudflare does not offer OIDC for deploys (to my knowledge)?
4. **Extension distribution to friends.** Unlisted Chrome Web Store item (small one time developer fee, review delay) versus developer mode sideloading, and for Firefox users an AMO signed unlisted build. Which browsers do your friends actually use (Chrome, Edge, Firefox)?
5. **Terms of service comfort.** Automating the players of Netflix and other services may violate their terms. Are you comfortable with that for a private tool, and should the public release plan include a legal review before store listing?
6. **Guest local pause policy.** With "host only" control, a guest's pause on the real site is reverted. Do you prefer that, or allow a local pause that marks the guest as "paused locally" and lets them rejoin with one click? (Default in this design: revert.)
7. **Keyboard shortcut `M`.** You listed "M mute" next to the camera toggle. I assumed it means microphone. Should `M` instead mute the video volume, with another key for the microphone?
8. **Room size cap.** Is 16 members per room right for v1, or should it be lower (for example 8) to protect the LiveKit free tier?
9. **Languages.** English only for v1 with a message catalog ready for Albanian and German, or should one of those ship in v1?
10. **Extension to web app messaging.** You specified `externally_connectable` restricted to our origin. Because Firefox does not support it, I propose it for Chromium plus a small bridge content script on our origin for Firefox. If you prefer one mechanism everywhere (the bridge only), that is simpler to test but gives up the browser enforced origin check on Chromium. Which do you want?

## 16. Resolutions (2026-12-09)

Etrit asked to proceed without further questions, so the recommended defaults apply. Each can be revisited.

| Question | Resolution |
|---|---|
| Site priority | Generic HTML5 and YouTube first, then Netflix, then the other sites |
| Room creation | Gated by a creation code (`CREATE_CODE` Worker secret) while private; guests with an invite link join without a code. Unset in local dev |
| Geography | Europe plus occasional transatlantic; simulator tests include 150 ms RTT |
| Extension distribution | Developer mode sideloading now; unlisted Chrome Web Store later (needs the one time developer fee, Etrit's decision) |
| Media budget | LiveKit dev server locally; LiveKit Cloud free tier or a small VPS later (Etrit's decision before deploy) |
| Name, domain, Cloudflare account | Keep "watchroom"; nothing deployed publicly until Etrit provides the account and domain |
| Terms of service | Accepted for private use; legal review before any public listing |
| Languages | English with a typed message catalog |
| Host only guest pause | Revert with a toast |
| `M` key | Microphone |
| Room cap | 8 members |
| Extension messaging | One bridge content script on the app origin for every browser, origin and schema checked |
| Sync acceptance gate | CI fails above 50 ms p95 in the simulator and on the HTML5 fixture; per site numbers are reported only |
| Default control mode | Everyone; in host only mode only the host loads media or shares a tab |
| LiveKit token signing | `jose` HS256 in the Worker (no SDK dependency in workerd) |
