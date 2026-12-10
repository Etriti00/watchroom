# Watchroom: Hardening (delivery plan item 17)

Status: Proposed, revised after review round 1 (code reviewer and security reviewer on PR #5), awaiting Etrit's approval
Date: 2026-12-10
Parent design: `docs/superpowers/specs/2026-12-09-watchroom-design.md` (sections 7, 8, 9, 10, 11, 13, 14, 16)
Related ADRs: `docs/adr/0013` to `docs/adr/0017` (new), `docs/adr/0007`, `docs/adr/0011`
Base: main at 96a4cc5 (MVP merged)

Style note: prose avoids dashes by request. Code, identifiers and file names are exempt.

---

## 1. Context and goals

### 1.1 Context

The MVP is merged and passes its own E2E suite. What it has not yet had is adversarial treatment: abrupt network loss, restarts of the room object, many rooms at once, a hostile reader of the code, or an operator trying to understand a bad evening from logs. Plan item 17 closes that gap so that the product can be handed to a wider private audience with known failure behavior, known limits, and a way to notice trouble.

No Cloudflare account, API token or GitHub secret exists yet. Anything that needs a live deployment is therefore split into (a) code and configuration that is built and tested locally and in CI now, and (b) an owner action list (section 12) that activates it later. Nothing in this plan deploys anything.

The repository is private, on a personal account. GitHub Actions minutes are therefore the binding operating cost (section 2.4), and the plan is shaped by that.

### 1.2 Goals

1. Prove, with repeatable tests, that the failure modes in parent section 7 behave as written: socket drops, silent peers, Durable Object restart and hibernation, extension service worker eviction.
2. Measure load behavior (100 rooms of 8, join storm, reconnect storm) on demand, and keep a small fan out regression test on every PR.
3. Make production behavior observable: structured logs with `roomHash`, a metrics dataset, a synthetic probe, and documented alert definitions, all inert until configured.
4. Close the CI gaps from parent section 9: secret scanning, static analysis, dependency updates, extension bundle budget, release manifest policy.
5. Review the code as an attacker would, fix what is found, and update the threat model.
6. Produce the extension release pipeline (zips, checksums, GitHub Release) and the store preparation notes.

### 1.3 Non goals

* Deploying to staging or production (plan item 5b), Cloudflare dashboard configuration, real capacity numbers on Cloudflare hardware.
* Publishing to any store, writing the privacy policy text for a public audience.
* New product features, new site adapters, accounts.
* Client side telemetry (`tel` message) and drift histograms; see section 3.3 and ADR 0014.
* An automated alert evaluator (deferred, section 15; the alert definitions are documented in 17n).

---

## 2. Requirements and assumptions

### 2.1 Requirements

| Id | Requirement | Source |
|---|---|---|
| R1 | A dropped socket (RST, FIN, silent blackhole) recovers without user action; playback stays within the sync budget after recovery | Parent 7 |
| R2 | A Durable Object restart or hibernation loses no state (members, host, playback, chat, alarms) | Parent 5, 7 |
| R3 | An extension service worker eviction during playback causes no playback interruption and the room reconnects | ADR 0007 |
| R4 | A room of 8 does not degrade under a fleet of 100 such rooms; no lost control fan out; reconnect storm fully recovers | Parent 7 (10x load) |
| R5 | Logs are structured JSON with `service`, `requestId` or `connId`, `roomHash`, `memberId`, `event`; never tokens, chat, names, media URLs, room ids, IP addresses, or exception messages | Parent 10, 8.3 |
| R6 | Metrics for the golden signals and the sync quality headline (time in sync, join to in sync) | Parent 10 |
| R7 | A synthetic probe exists as code and runs hourly once configured; alert definitions are documented | Parent 10 |
| R8 | CI scans for secrets and runs static analysis; dependencies update through reviewed PRs | Parent 9, cicd rules |
| R9 | CI fails when an extension bundle exceeds its budget or the release manifest is broader than policy | Parent 4.5, 9 |
| R10 | A tag produces verified extension zips and checksums as a GitHub Release without any manual build, with the publishing credential never exposed to dependency code | Parent 9 |
| R11 | A deployment that is missing its environment or secrets fails closed, never open | Security review |

### 2.2 Numbers used for design

| Item | Value | Basis |
|---|---|---|
| Load test fleet | 100 rooms, 8 members each, 800 sockets | Parent 7, 10x of the 50 room launch assumption is 500; 100 is the agreed hardening step |
| Steady load per room | 1 ctl per 2 s, 1 chat per member per 5 s, 1 ping per member per 10 s, status on change | Parent 2.2 (chat and ping rates), deliberately above typical |
| Join storm | 800 hellos in 10 s | About 4x the burst a real evening produces |
| Reconnect storm | all 800 sockets closed at once, jittered reconnect per `RoomClient` backoff | Parent 7 |
| Probe cadence | hourly, 24 rooms per day | Section 2.4 |
| Probe cost per run | 1 HTTP request, 2 upgrades, about 30 messages (billed 20 to 1) | About 6 billable Cloudflare requests per run, about 150 per day |
| Dead peer sweep | `lastSeenAt` refreshed at most every 15 s, sweep alarm every 60 s, silence deadline 90 s | Section 3.4 F1 |
| Analytics Engine limits | 20 blobs, 20 doubles, 1 index of at most 96 bytes, 250 data points per invocation, 16 KB blobs per point, 3 months retention | Cloudflare documentation fetched 2026-12-10 |
| Extension budgets | base content script 40 KB gzip, overlay chunk 250 KB gzip | ADR 0007, ADR 0012 |
| Web initial JS | under 200 KB gzip excluding lazy `livekit-client` and `hls.js` | ADR 0005 |
| Extension CPU | main thread under 1 percent, fewer than 5 long tasks over 50 ms in a 2 minute session | Parent 4.5 |

### 2.3 Assumptions (each checked in the PR named)

* A1 (17f): wrangler dev local Durable Objects hibernate when idle. Cloudflare documents that local hibernation exists since wrangler 3.13.2. The idle time is not documented, so tests wait for an observable `do.wake` log line instead of a fixed time.
* A2 (17f): `wrangler dev --persist-to <dir>` restores Durable Object storage and alarms across process restarts.
* A3 (17g): an extension service worker can be stopped from Playwright through a CDP session (`ServiceWorker.stopWorker` or `Target.closeTarget`). Spike first; outcome recorded in the PR.
* A4 (17c): the wrangler configuration schema in the installed wrangler supports `observability.logs.invocation_logs` (the security review found it in `workers/room/node_modules/wrangler/config-schema.json`). The first deploy must verify the effect on real logs (owner action).
* A5 (17d): Analytics Engine `writeDataPoint` is callable in `wrangler dev`. The design does not rely on local storage of the points; tests use the echo path (ADR 0014).
* A6 (17e): wrangler dev passes a raw TCP proxied WebSocket upgrade through unchanged, and the Worker's origin check passes because the proxy preserves the `Host` and `Origin` headers.
* A7: the repository is private (resolved). Static analysis is therefore Semgrep CE. Switching the repository to public would allow adding a CodeQL job; nothing else changes.
* A8 (17a): Dependabot supports the workspace's pinned `pnpm@12.28.0` lockfile. A GitHub changelog reports pnpm 12 support, but the search result was internally inconsistent, so this is unverified. 17a checks the first Dependabot run; if it fails, the `npm` ecosystem entry is dropped, only `github-actions` stays, and dependency updates stay manual with the existing `pnpm audit` gate.

### 2.4 GitHub Actions minutes (private repository, estimates)

Private repositories on a personal account include 2,000 minutes per month (Free) or 3,000 (Pro). Linux minutes are 1x, and every job is billed rounded up to a whole minute. The figures below are estimates to be replaced by measured values in 17e and 17l.

| Consumer | Arithmetic | Minutes per month |
|---|---|---|
| Hourly probe | 24 runs per day x 30 = 720 runs; each is a sparse checkout, Node, one script, 15 to 30 s, billed 1 minute | 720 |
| Weekly security schedule | 4 runs x about 3 minutes (secrets plus Semgrep) | 12 |
| PR CI (`checks` about 6, `e2e` about 12 plus about 3 for the chaos project, `security` about 3) | about 24 per push; assume 20 pushes per month | 480 |
| Dependabot PRs | about 4 grouped PRs per month x 24 | 96 |
| Subtotal of recurring use | 720 + 12 + 480 + 96 | about 1,310 |
| Manual load run | one dispatch, about 20 minutes | 20 per run |
| Manual 10 minute soak | one dispatch, about 20 minutes | 20 per run |

Expected total: about 1,310 recurring plus 20 per manual run, against 2,000 (Free), so roughly two thirds of the allowance and about 44 percent of a 3,000 (Pro) allowance.

Controls: load and soak are `workflow_dispatch` only; the probe runs hourly and uses no dependency install (a plain Node script, see 17l); the alert evaluator is not built; a small fan out test stays in the per PR API project. If measured usage exceeds 70 percent of the allowance, move the probe to every 3 hours (240 minutes), or replace it with a free external check on `/health/live` plus a Cloudflare Cron Trigger. A path filter so documentation only PRs skip the E2E job is listed in section 15.

### 2.5 Chaos suite CI time (estimate)

The `chaos` Playwright project runs serially. Connection fault journeys (17e) are about 4 tests of 15 to 25 s each (backoff up to 10 s), dead peer journeys (17j1) add two tests of about 40 s, restart and hibernation journeys (17f) add about 90 s including three wrangler start ups. Total about 3 to 4 minutes added to the `e2e` job (timeout 20 minutes). 17e measures the real number; if the `e2e` job then exceeds 15 minutes, the chaos project moves to its own parallel job (same billed minutes, shorter wall clock).

---

## 3. Current state: what exists and what is missing

Verified by reading the code at 96a4cc5. "Spec" means the parent design.

### 3.1 Already in place (no work planned)

| Area | Evidence |
|---|---|
| CI: install frozen, format, lint, typecheck, unit tests, build, `pnpm audit --prod --audit-level high` | `.github/workflows/ci.yml` lines 16 to 34 |
| CI: E2E job with a pinned LiveKit container, Playwright traces uploaded on failure | `.github/workflows/ci.yml` lines 36 to 69 |
| Actions pinned to commit SHAs, read only default permissions, concurrency control | `.github/workflows/ci.yml` lines 8 to 13 and every `uses:` line |
| Serialized `@perf` project for latency gates, sync p95 gate on the extension fixture | `playwright.config.ts` lines 33 to 46, `tests/extension/extension.spec.ts` lines 101 to 134 |
| Extension manifest permission test (storage only, no host permissions, no `<all_urls>`) on the E2E build | `tests/extension/extension.spec.ts` lines 82 to 99 |
| Store build refuses to run without `WXT_APP_ORIGINS`, so it never trusts localhost | `apps/extension/wxt.config.ts` lines 8 to 16, `apps/extension/src/origins.ts` |
| `zip` and `build:store` scripts | `apps/extension/package.json` lines 10, 14 |
| Request id on every response, validated if supplied | `workers/room/src/index.ts` lines 54 to 61 |
| JSON log helper with a "never pass tokens, chat, names, URLs" contract | `workers/room/src/util.ts` lines 27 to 42 |
| Per connection token buckets, violation based close (4429), frame limit, hello timeout, member cap | `workers/room/src/room.ts` lines 99 to 122, 213 to 237, 857 to 866 |
| Per IP limits on create, info, upgrade (approximate, per isolate) | `workers/room/src/index.ts` lines 22 to 39, 71, 106, 124 |
| Origin allowlist, extension origins accepted | `workers/room/src/index.ts` lines 139 to 151 |
| Timers shortened by env vars for tests, validated loudly | `workers/room/src/config.ts`, `playwright.config.ts` line 50 |
| Lifecycle E2E: hello timeout, unclaimed room removal, idle expiry, host handover, wait timeout | `tests/api/room.spec.ts` lines 73 to 84, 264 to 357, 460 to 500 |
| Client reconnect with jittered backoff, pong timeout, resume with token; terminal close codes 4400, 4401, 4403, 4404, 4423, 4503 | `packages/client/src/room-client.ts` lines 172 to 203, 319 to 329 |
| MV3 relay designed for eviction (one socket per content script port, port reconnect) | `apps/extension/entrypoints/background.ts` lines 69 to 115, `apps/extension/src/port-socket.ts` |
| Web app security headers and CSP | `apps/web/public/_headers` |
| Workers Logs enabled | `workers/room/wrangler.jsonc` line 15 |

### 3.2 Missing or different from the spec (work planned)

| Gap | Evidence | Planned in |
|---|---|---|
| No `roomHash`, `requestId`, `connId` or `memberId` in logs; `service` is `room`, spec says `room-worker` and `room-do`; no `ws.open`, `ws.close`, `hello.fail`, `error` events | `util.ts` lines 33 to 39; only `room.created` and `ws.origin_rejected` log in the Worker | 17c |
| No log salt secret; no environment variable; every limit and test override is honored in any environment | `.dev.vars.example`, `wrangler.jsonc`, `index.ts` line 13, `room.ts` `Env` | 17c |
| Creation gate fails open: an empty or missing `CREATE_CODE` disables it | `index.ts` lines 86 to 89 | 17c |
| `/health/ready` only checks that the binding exists; unauthenticated and unlimited | `index.ts` lines 64 to 66 | 17c |
| Platform invocation logs record request paths containing room ids | `wrangler.jsonc` line 15 | 17c |
| No Analytics Engine binding, no metrics anywhere | `wrangler.jsonc`; grep for `writeDataPoint` is empty | 17d |
| `tel` client message does not exist in the protocol or the Durable Object, so spec drift histograms cannot be fed | `packages/protocol/src/index.ts` lines 128 to 178, `room.ts` switch lines 243 to 274 | Replaced by server derived metrics (17d, ADR 0014); `tel` deferred |
| No bundle size budget, no release manifest check | `ci.yml`, no script; ADR 0007, 0012, 0005 state budgets that nothing enforces | 17b |
| The sideload manifest trusts `localhost`; nothing verifies the store build does not | `.output/chrome-mv3-sideload/manifest.json` bridge matches | 17b |
| `minimum_chrome_version` (ADR 0007) not set; Firefox `data_collection_permissions` missing; gecko id is a placeholder | `wxt.config.ts` lines 17 to 24 | 17b, 17m |
| Extension version in three places | `wxt.config.ts` line 20, `package.json` line 3, `player.content.ts` line 9 | 17m |
| No secret scanning, no static analysis, no Dependabot, `actions/checkout` keeps credentials | `.github/` contains only `ci.yml` | 17a |
| No tests for abrupt socket loss, UI reconnect banner, silent peers, Durable Object restart, hibernation, service worker eviction | grep of `tests/` finds only a manifest read | 17e, 17j1, 17f, 17g |
| No performance trace or long task measurement | `tests/` | 17h |
| No load test | `tests/` | 17i |
| No release workflow, no checksums, no GitHub Release | `.github/workflows` | 17m |
| No probe | none | 17l |
| No alert documentation | none | 17n |
| No `docs/manual/site_verification.md` (parent 11) | `docs/` | 17n |

### 3.3 Decision on `tel`

The parent design relies on a client `tel` message for drift histograms and seek counters. It was never built. The `status` message already carries `sync`, `d` (drift) and `rtt`, and the Durable Object sees every change. Time spent per sync class, join to in sync time, and wait durations can all be derived server side without a protocol change. Drift histograms of an in sync client are not available this way, because `status` is sent on change only. This is accepted for private use; ADR 0014 records it and the later `tel` addition is listed in section 15.

### 3.4 Findings from reading the code

Each finding has a test first fix in the PR named, unless marked accepted.

| Id | Finding | Where | Severity | Action and PR |
|---|---|---|---|---|
| F1 | No dead peer detection. The server never closes a socket whose client vanished without a FIN (laptop lid, Wi Fi gone). The member stays online forever; if it is the host, handover never starts because the host "has a socket". Only `webSocketClose` and `webSocketError` call `onDisconnect`. | `room.ts` `armAlarm` lines 645 to 674, `onDisconnect` | High (resilience) | 17j1, design below |
| F2 | No limit on sockets, pending or established. `fetch` accepts unconditionally; hello caps only new members, and a token holder can open unlimited sockets. | `room.ts` lines 187 to 211 and `onHello` token branch | Medium | 17j2, design below |
| F3 | The body is fully read before the 2 KB check, so a body without `Content-Length` is unbounded; and `body.length` counts UTF 16 units, not bytes. | `index.ts` lines 77 to 78 | Low | 17j2: reject on a declared `Content-Length` over 2048, and read through a bounded stream reader that stops at 2048 bytes for chunked bodies; compare bytes |
| F4 | No central error handling. The Worker has no `app.onError`, so an unexpected error is logged unstructured by Hono's default handler and returned as plain text, not Problem Details. The Durable Object's `webSocketMessage` has no try and catch. | `index.ts`, `room.ts` line 213 | Medium | 17j2: `app.onError` returns a generic 500 problem with `requestId`; the handler catches and logs under the `error` rules in 6.1 and replies `unavailable` |
| F5 | Floating promises hidden behind `void`: storage write in `onStatus`, `autoPause`, `resumeFromWait`. A rejection is unhandled. | `room.ts` lines 453, 580, 581 | Low | 17j2: `runDetached(promise, where)` helper that logs failures |
| F6 | Frame limit compares UTF 16 code units, not bytes, in two places. A 4,096 character frame can be about 12 KB. | `room.ts` line 216, `packages/protocol/src/index.ts` line 296 | Low | 17j2: compare byte length in both |
| F7 | Creation limit is 10 per minute (code), spec says 3 per minute and 10 per hour. The limiter is per isolate and approximate. | `index.ts` line 71 | Low | Accepted. Safe only because the creation gate now fails closed (F8). Document the real numbers. Workers Rate Limiting binding deferred |
| F8 | The creation gate fails open: `required && ...` skips the check when `CREATE_CODE` is empty or unset, which opens room creation, LiveKit token minting and minutes to anyone who finds the URL. `ENVIRONMENT` does not exist, so nothing can tell local from deployed. | `index.ts` lines 86 to 89 | High | 17c, design in 6.5 |
| F9 | Unauthenticated Durable Object instantiation by any well formed random id: `GET /v1/rooms/{id}` and the WebSocket route `GET /v1/rooms/{id}/ws` both call `ROOM.get(...)` and reach the object before it answers 404. Bounded only by the approximate IP limiter. | `index.ts` lines 103 to 112 and 126 to 128 | Low to medium | Accepted; mitigated by limits, the `room_info_miss` metric (emitted on both routes), and the quota notification (owner action) |
| F10 | WebSocket origin check accepts every `chrome-extension://` and `moz-extension://` origin. The check only defends against cross site pages; non browser clients can send any `Origin`. | `index.ts` line 145 | Low | Accepted while private (member token still required). Pin by extension id when the distribution channel fixes it |
| F11 | Production CSP `connect-src` allows `ws:`, bare `wss:` and `https:`. Dropping `ws:` alone gains little. `https:` stays (pasted HLS links need any host). | `apps/web/public/_headers` line 6 | Low | 17j2, design in 6.6 |
| F12 | Platform invocation logs record request paths that contain the room id (a bearer invite), and may record client IP. J8 reads only local stdout and cannot see this. | Platform behavior, `wrangler.jsonc` | Medium | Fixed in 17c by `observability.logs.invocation_logs: false` with a config test; verify on the first deploy (owner action) |

#### F1 design (dead socket sweep)

* **State lives in the socket attachment**, not in memory, so it survives hibernation and eviction. `Attachment` gains `lastSeenAt` (epoch ms). Any inbound message from the socket refreshes it, but the attachment is reserialized only when the stored value is older than 15 s, which bounds writes to at most one `serializeAttachment` per socket per 15 s. This is a local call on the socket, not a `storage.put`, so it is not expected to be a billed storage operation (confirmed by the load report's CPU per message in 17i before relying on it).
* **Deadline: 90 s of silence.** Clients ping every 10 s. A hidden tab can have chained timers aligned to once per minute (Chrome intensive throttling after five minutes hidden), so a 60 s alignment plus margin must not trip the sweep; 45 s would. Tabs that play audio or hold a real time connection are reported to be exempt from this throttling; that is not verified here and the deadline does not depend on it. The client's own pong timeout is unchanged.
* **Sweep cadence: one alarm every 60 s while any member socket is open**, added to `armAlarm`'s list of due times (it takes the earliest). On wake the alarm closes every socket whose `lastSeenAt` is older than 90 s with close code 1001 and logs `peer.silent_close` and the metric, after which the existing `onDisconnect` and host grace logic apply. The sweep is also run inline, at most once per 30 s, from message handling, so busy rooms never wait for the alarm. A socket whose attachment predates this change has no `lastSeenAt` and is treated as seen at the time of the wake, never as stale.
* **Worst case detection** is 90 s silence plus up to 60 s until the next alarm, so 150 s, then the host grace (30 s default) before handover.
* **Cost:** 60 alarms per hour per room with open sockets, so 240 per four hour evening. For the 50 room launch assumption that is about 12,000 requests per day at the very most, against 100,000 on the free plan; the current ping traffic of an 8 member room is about 144 billable requests per hour for comparison. The load report (17i) records actual CPU per alarm.
* **Test only variables** `DEAD_PEER_MS` and `SWEEP_INTERVAL_MS`, honored only when `ENVIRONMENT=local` (6.5).

#### F2 design (connection limits that cannot lock others out)

Three limits, checked in the places where they are cheapest:

1. **Pending sockets (no hello yet): 8 per room.** Checked in `fetch` before `acceptWebSocket`. Over the limit the Durable Object returns `503` with `Retry-After: 2` instead of upgrading. A browser sees a failed upgrade and `RoomClient` treats it as a retryable close (code 1006 is not in its terminal set) and backs off. Pending sockets are closed by the existing 5 s hello timeout, so the slot frees quickly. Counting uses the attachments (`memberId === null`).
2. **Sockets per member: 4** (web tab plus extension relay plus overlay, with one spare). Checked in `onHello`: when a member already has 4, the oldest socket of that same member is closed with 4429 (not in the client's terminal set, so it retries with backoff) and the new one proceeds. Only the member who opened too many sockets is affected.
3. **Established sockets per room: 32.** This follows from the first two (8 members x 4) and needs no separate check; the design states it so it is tested rather than assumed.

The existing member cap (`LIMITS.maxMembers`) and lifetime member cap stay as they are. The terminal code 4503 (`full`) is not used for any of this, so a legitimate member reconnecting during an attack is never told the room is full. Tests: pending cap returns 503 and a legitimate hello on an existing socket still succeeds; a member opening a fifth socket loses the oldest, others keep theirs; a reconnecting host succeeds while 8 pending sockets are parked.

---

## 4. Options considered

### 4.1 Chaos mechanism (ADR 0013)

| Option | Pros | Cons |
|---|---|---|
| A. Test only hooks in the Worker and Durable Object ("drop all sockets now", "evict now") | Easy to write | Dangerous code in production artifact; tests the hook, not the platform; violates "build once, no per environment code" |
| B. Mock WebSocket in the client | Fast | Mocks our own code; proves nothing about the real stack |
| **C. A small TCP fault proxy in front of the real stack, plus a managed second `wrangler dev` process that can be killed and restarted with persisted state** | Real sockets, real runtime, no production code changes, covers RST, FIN and silent blackhole, covers restart | Slightly slower, a second process, local only |

Decision: C. Chaos faults sit between the client and the system under test, never inside it.

### 4.2 Metrics source (ADR 0014)

| Option | Pros | Cons |
|---|---|---|
| A. Add the `tel` client message and aggregate drift in the Durable Object | Exact drift histograms and seek counters | Protocol change touching the extension, the client, the Durable Object and sync core; extension releases are slow; scope far beyond a hardening PR |
| **B. Derive everything from signals the server already sees (`status`, `ctl`, closes, waits, HTTP) and write them to Analytics Engine, plus structured logs** | No protocol change, small, covers golden signals and the headline join to in sync metric | No drift histogram while in sync; no client side counters |
| C. Logs only, parse them later | Nothing new | Workers Logs are not a query surface for percentiles; no alerting |

Decision: B now, A later if the data proves insufficient.

### 4.3 Static analysis and secret scanning (ADR 0015)

The repository is private, which removes CodeQL (free only for public repositories). Secret scanning by GitHub itself is also a paid feature on private repositories, so the scan is ours.

| Option | Notes |
|---|---|
| **gitleaks binary** | MIT, run from a release binary with a verified checksum. The vendor GitHub Action needs a license key for organization accounts, so the binary is used directly |
| **Semgrep Community Edition** | LGPL 2.1 engine, runs on private repositories from a container pinned by digest; registry rules carry their own license (internal use allowed). Fails only on findings of severity ERROR (high and critical) |
| CodeQL | Not used on a private repository. If the repository ever becomes public, add one job |
| TruffleHog | Alternative to gitleaks, equivalent; not chosen |

Decision: gitleaks plus Semgrep CE, no npm dependency added.

### 4.4 Alerting and probe hosting (ADR 0016)

| Option | Notes |
|---|---|
| Alert evaluator workflow querying Analytics Engine (previously planned as 17k) | Needs a deployed dataset and a week of data to write SQL that can be checked; costs minutes; about 350 lines. Deferred |
| **Alert definitions as documentation** (`docs/ops/alerts.md`, 17n) with the metrics from 17d collecting data meanwhile | Cheap, keeps intent reviewed, evaluator can be built when there is data |
| **Hourly probe as a plain Node script in a scheduled workflow** | No install step, 1 billed minute per run |
| Cloudflare Cron Trigger probe on a separate tiny Worker, or a free external uptime check on `/health/live` | Fallback if Actions minutes run short; needs the Cloudflare account |

### 4.5 Where the load test runs

A separate load framework (k6, Artillery) would add a tool and a second way to speak our protocol. Decision: a Playwright project that reuses `TestClient` and the real protocol package, not in the default run, executed only by manual dispatch (minutes, section 2.4). A small fan out test (5 rooms of 8, 10 s) stays in the per PR API project. The numbers are a regression gate on the local runtime, not a capacity statement for Cloudflare hardware.

---

## 5. Architecture

### 5.1 New and changed components

| Component | Location | Responsibility |
|---|---|---|
| Logger | `workers/room/src/logger.ts` (new) | Typed field allowlist, `roomHash`, bound context, one JSON line per event, safe error fields; replaces `log` in `util.ts` |
| Environment gate | `workers/room/src/config.ts` | `isLocal(env)` (true only for the exact value `local`), local only overrides, creation gate decision, readiness decision |
| Metrics | `workers/room/src/metrics.ts` (new) | `Metrics` interface with an Analytics Engine implementation, a no op implementation, and an echo wrapper for tests |
| Dead peer sweep, connection limits, error boundaries | `workers/room/src/room.ts`, `index.ts` | Findings F1 to F6 |
| Chaos fixtures | `tests/fixtures/chaos.ts` (17e), `tests/fixtures/worker.ts` (17f) | TCP fault proxy; managed worker process |
| Load fleet | `tests/load/*` (new) | Virtual clients, scenarios, report |
| Probe | `scripts/probe.mjs`, `.github/workflows/probe.yml` | Plain Node script; run against the local stack by a per PR API test and against a deployed URL hourly |
| Extension policy | `scripts/check-extension.mjs`, `scripts/lib/extension-policy.mjs`, `apps/extension/budgets.json`, `apps/web/budgets.json` | Budgets and release manifest policy |
| Release pipeline | `.github/workflows/release-extension.yml`, `scripts/release-version.mjs` | Tag to verified zips to GitHub Release in two jobs |
| Security workflow | `.github/workflows/security.yml`, `.gitleaks.toml`, `.github/dependabot.yml` | Scans and dependency updates |

### 5.2 Data flow

```mermaid
flowchart LR
  subgraph Clients
    B[Browser / extension]
    P[Probe: hourly GitHub run]
  end
  B -->|HTTPS, WSS| W[Worker router]
  P -->|HTTPS, WSS| W
  W --> D[(Room Durable Object)]
  W -->|http event| AE[(Analytics Engine dataset)]
  D -->|domain events| AE
  W -->|JSON logs, roomHash, no invocation logs| WL[Workers Logs]
  D -->|JSON logs, roomHash| WL
  P -->|failure: step name and run link| ISS[GitHub issue labelled probe]
  subgraph CI and release
    C1[ci.yml: budgets, manifest policy]
    C2[security.yml: gitleaks, Semgrep]
    C3[release-extension.yml: build job, then publish job]
  end
```

Chaos test topology (local only):

```mermaid
flowchart LR
  T[Playwright test] --> BR[Browser or TestClient]
  BR --> X[ChaosProxy: pass, sever, blackhole, refuse]
  X --> WD[wrangler dev, test settings]
  T -. controls .-> X
  T -. spawn, kill, restart .-> MW[ManagedWorker with persisted state]
```

### 5.3 Consistency and caching

No new stored state in the product. Analytics Engine is write only, eventually consistent, sampled, and never read by product code. No cache is added except a 10 s per isolate cache of the readiness result (6.5).

---

## 6. Data model, configuration and behavior

### 6.1 Log event schema (runtime allowlist)

Every line: `ts`, `level`, `service` (`room-worker` or `room-do`), `event`, plus any of these allowed keys, enforced by a TypeScript type and stripped at runtime if anything else is passed. Values for `reason`, `where` and similar keys are enums in the logger type, not free strings.

| Key | Meaning |
|---|---|
| `requestId` | Validated request id (Worker and the DO's `ws.open`) |
| `connId` | Random per socket id (already in the attachment) |
| `roomHash` | 16 hex characters, see 6.2 |
| `memberId` | Random per room member id |
| `code`, `role`, `kind`, `reason`, `action`, `status`, `sync`, `keys`, `count`, `revision`, `lead`, `durationMs`, `resumed`, `limit` | Small scalars and enums only |
| `where` | Fixed code naming the handler that failed (`do.message`, `do.alarm`, `worker.route`, `detached.autoPause`, and so on) |
| `errName` | `err.name` only |
| `stack` | Stack frame lines only (see below) |

**The `error` event never logs `err.message`.** Exception messages can quote user input (V8 `JSON.parse` errors quote the input, validation errors can echo values, fetch errors can include URLs). The event carries `where`, `errName` and `stack`, where `stack` is the array of lines matching `^\s+at ` (this also drops any later lines of a multi line message). A unit test feeds an error whose message and stack header contain a chat marker, a URL and a token and asserts none appears in the output.

Never logged: tokens, claim tokens, chat text, display names, URLs, IP addresses, room ids, LiveKit room names, exception messages.

New or changed events: `room.created`, `room.expired`, `room.unclaimed` (all with `roomHash`), `ws.open`, `ws.close` (`code`, `durationMs`), `hello.ok`, `hello.fail` (`reason`), `control.applied`, `wait.start`, `wait.end`, `host.changed`, `kick`, `rate_limited`, `lk.token`, `do.wake` (new, emitted from the constructor), `peer.silent_close` (17j1), `error`.

### 6.2 `roomHash`

`roomHash = hex(HMAC_SHA256(LOG_SALT, doIdString))[0:16]` where `doIdString` is `env.ROOM.idFromName(roomId).toString()` in the Worker and `ctx.id.toString()` in the Durable Object. These are the same string, so both sides produce the same hash without the Durable Object ever knowing the invite id, and without storing anything. This differs from the parent text, which hashes the room id itself; the Durable Object id is itself a one way function of the room id, so the privacy property is the same or better. Recorded in ADR 0014. If `LOG_SALT` is missing or shorter than 32 characters, `roomHash` is omitted from lines, never replaced by an unsalted hash.

### 6.3 Analytics Engine dataset `watchroom_metrics`

Binding `METRICS`. Within the documented limits (20 blobs, 20 doubles, 1 index of at most 96 bytes).

| Column | Use |
|---|---|
| `index1` | `roomHash` (sampling key, so a busy room cannot starve others) or `none` for HTTP events |
| `blob1` | event name |
| `blob2` | primary dimension (see table) |
| `blob3` | secondary dimension |
| `double1` | primary value |
| `double2` | secondary value |

| Event (`blob1`) | `blob2` | `blob3` | `double1` | `double2` |
|---|---|---|---|---|
| `http` | route template (`/v1/rooms`, `/v1/rooms/:id`, `ws`, `health`) | status class (`2xx` to `5xx`) | latency ms | 0 |
| `ws_close` | close code | client kind (`web`, `ext`, `none`) | socket lifetime ms | 0 |
| `hello` | `ok` or `fail:<reason>` | client kind | ms from open to hello handled | online members after |
| `control` | action | none | lead ms (`control_to_effective_ms`) | online members |
| `wait` | `auto`, `user`, `timeout` | none | wait duration ms | members waited for |
| `rate_limited` | message type | none | 1 | 0 |
| `room` | `created`, `expired`, `unclaimed` | none | room age ms | 0 |
| `sync_interval` | sync class | client kind | ms spent in that class | absolute drift at end |
| `join_to_in_sync` | client kind | none | ms from hello to first `ready` plus `in_sync` status | 0 |
| `room_info_miss` | route (`info` or `ws`) | none | 1 | 0 |
| `peer_silent_close` | none | none | silence ms at close | 0 |

All `blob2` and `blob3` values come from enums or validated protocol fields. Queries must weight by `_sample_interval`. Retention is three months.

### 6.4 Repository config files

* `apps/extension/budgets.json`: `{ "content-scripts/player.js": { "gzipKB": 40 }, ... }` and the lazy overlay chunk entry.
* `apps/web/budgets.json`: initial JS entry and total lazy chunks.

### 6.5 Environment and fail closed behavior

* **`ENVIRONMENT` has no code default, and a missing value means production.** `isLocal(env)` is true only for the exact string `local`. Only `.dev.vars.example` sets `ENVIRONMENT=local`, and `playwright.config.ts` passes `--var ENVIRONMENT:local` explicitly so the test server never depends on a copied file. A developer without `.dev.vars` gets a loud 503 on room creation rather than an open gate.
* **Creation gate, enforced in the handler, independent of readiness.** Outside local, `POST /v1/rooms` returns `503` (Problem Details, no detail text) when `CREATE_CODE` is missing or shorter than 16 characters. Otherwise the supplied code must equal `CREATE_CODE` or the optional `PROBE_CODE` (same length rule), compared by hashing both sides as today. In local with an empty `CREATE_CODE` the gate is open as today. `PROBE_CODE` lets the probe use its own credential so a leak or rotation never touches the code friends use.
* **`LOG_SALT`:** outside local, missing or shorter than 32 characters means `roomHash` is omitted and readiness is unavailable.
* **Test only overrides are ignored outside local.** `RATE_LIMIT_SCALE`, `HOST_GRACE_MS`, `IDLE_EXPIRY_MS`, `UNCLAIMED_TTL_MS`, `WAIT_TIMEOUT_MS`, `MAX_MEMBERS_EVER`, `METRICS_ECHO`, `DEAD_PEER_MS`, `SWEEP_INTERVAL_MS` are read through one function that returns the default unless `isLocal`. If any is set outside local, readiness is unavailable and a `warn` names the variable (never its value).
* **Readiness is not an oracle.** The creation gate already fails closed, so a 503 from readiness reveals nothing an attacker can exploit. The body stays `{"status":"unavailable"}` with no reason. The route is behind the existing per IP `info` limiter and its result is cached per isolate for 10 s, so a loop against it does not multiply Durable Object requests.

Configuration table (validated at startup through `config.ts`):

| Name | Kind | Purpose |
|---|---|---|
| `ENVIRONMENT` | var | `local`, `staging`, `production`; missing means production |
| `LOG_SALT` | secret | HMAC key for `roomHash`; 32 or more characters outside local |
| `CREATE_CODE` | secret | creation gate; 16 or more characters outside local |
| `PROBE_CODE` | secret, optional | separate creation credential for the probe |
| `METRICS` | Analytics Engine binding | optional; absent means no op |
| `METRICS_ECHO` | var | test only, also logs each data point |

### 6.6 Web CSP (F11)

`apps/web/public/_headers` becomes a template. `connect-src` becomes `'self' wss://<app origin host> wss://<LiveKit host> https:` with the placeholders substituted at web build time from `APP_ORIGIN` and `LIVEKIT_ORIGIN`. Bare `ws:` and bare `wss:` are removed; `https:` stays because pasted HLS and media links can come from any host (parent 4.7). The explicit app origin entry avoids relying on `'self'` matching same origin `ws:` and `wss:`, which older WebKit versions did not do. The E2E build substitutes the local origins (the test server origin and `ws://127.0.0.1:7880` for the LiveKit dev server). A production build without `LIVEKIT_ORIGIN` or `APP_ORIGIN` fails.

---

## 7. API contracts

No public endpoint is added and no contract breaks. Changes:

### 7.1 `GET /health/ready`

* `200 {"status":"ok"}` when the Durable Object answers a trivial RPC on a fixed object name `health`, and, when not local, `LOG_SALT`, `CREATE_CODE` are valid (6.5) and no test only override is set.
* `503 {"status":"unavailable"}` otherwise. No detail in the body. The reason is logged at most once per minute at `warn` with the setting name only.
* Per IP limited with the `info` limiter and cached 10 s per isolate. Cost: at most one Durable Object request per 10 s per isolate. The probe calls `/health/live` only.

### 7.2 `POST /v1/rooms`

Unchanged shape. New outcome: `503` Problem Details when the gate is misconfigured outside local (6.5). `403` for a wrong code is unchanged. The `code` field accepts the creation code or the probe code.

### 7.3 Internal Worker to Durable Object

The Worker forwards the validated request id to the Durable Object on the upgrade request as `x-request-id`, replacing any client supplied value. It is only used for the `ws.open` log line. When the pending socket cap is hit, the Durable Object answers `503` with `Retry-After: 2`, and the Worker passes it through.

### 7.4 Errors

`app.onError` returns RFC 9457 Problem Details with status 500, title `Something went wrong`, and `requestId`; nothing else. Unchanged for all existing status codes.

### 7.5 Probe contract (`scripts/probe.mjs`)

A dependency free Node script (Node 22 or newer, global `WebSocket` and `fetch`). Inputs by environment variable only: `PROBE_URL` (required), `PROBE_ORIGIN` (sent as `Origin`), `PROBE_CODE` (optional; the probe's own creation code). It hand writes the few protocol messages it needs (the per PR test in 17l proves they match the real server). Steps and assertions, each with a name that is the only thing ever reported on failure:

1. `create`: `POST /v1/rooms` with the code returns 201 within 3 s.
2. `hello_a`: client A connects, `hello` with `claim`, receives `welcome` as host.
3. `hello_b`: client B connects, `hello`, receives `welcome`; A sees a `member` join.
4. `clock`: ping burst of 8 on each; median RTT under 1,500 ms. Each client keeps its server clock estimate (`offset = serverTime - localTime` from the lowest RTT pongs).
5. `load`: A sends `ctl load` with a fixed https media id and title, in the same shape the web app sends for a pasted link (copied from the existing API E2E for https media links when implemented); both receive `state` with that `mediaId`. Without media a `play` is a no op that acknowledges only the sender, so this step must come first.
6. `play`: A sends `ctl play`; B receives `state` with `playing: true` within 2 s. The lead is measured as `state.serverTimeAtPosition` minus B's server clock estimate at the receipt instant (`localReceipt + offset`), since `state` carries no server time of its own. It must be between 80 and 650 ms (the 120 ms default lead plus estimate error).
7. Both close. On a failed run the script retries the whole sequence once after 60 s before reporting, so a single network blip does not open an issue.

The script writes nothing but step names and durations to stdout; it never prints the code, room id or claim token.

### 7.6 Release artifact contract

Tag `ext-v<semver>` produces, on a GitHub Release: `watchroom-<version>-chrome.zip`, `watchroom-<version>-firefox.zip`, `watchroom-<version>-sources.zip` (Firefox review requires sources), and `SHA256SUMS`, which the publish job computes itself. Checksums detect corruption in transit; they are not provenance (section 8.2).

---

## 8. Security

### 8.1 Trust boundaries touched

1. CI to third party tools: scanners run from pinned container digests or checksum verified binaries, with `persist-credentials: false` on every checkout, so a tool cannot read the workflow token from `.git/config`.
2. Scheduled probe to the live service: public protocol, its own creation code as a GitHub secret, `issues: write` only, no artifacts.
3. Release: a read only build job runs all dependency code; a separate publish job holds `contents: write`, installs nothing and runs no repository code (17m).

### 8.2 Threat model update (to be merged into parent section 8 by PR 17j2)

New or sharpened rows:

| Asset | Attacker | Attack | Control |
|---|---|---|---|
| Room creation, LiveKit minutes | Anyone with the URL | Create rooms when the deploy forgot a secret or variable | Fail closed: missing `ENVIRONMENT` is production, handler returns 503 without a valid `CREATE_CODE` (F8) |
| Availability | Vanished client (not hostile) | Half open socket keeps a ghost member online and blocks host handover | F1 sweep with attachment based `lastSeenAt` |
| Availability | Hostile guest or outsider | Open many sockets (pending or with a valid token) to lock others out | Three limits: 8 pending (503 retryable), 4 per member (oldest of that member closed), 32 established; no terminal close code is used (F2) |
| Cost | Hostile | Request random valid room ids on the info or ws routes to instantiate Durable Objects | IP limits, quota notification, `room_info_miss` metric (accepted residual, F9) |
| Cost | Hostile | Brute force the creation code | 16 character minimum generated with a random source, per IP limit, hashed constant time compare, `rate_limited` log |
| Privacy | Log reader | Learn room ids, chat or tokens from logs | Field allowlist, `roomHash`, exceptions logged without messages, invocation logs disabled, hygiene E2E, config test (F12) |
| Configuration | Developer error | Test only overrides left in a deploy disable limits | Overrides ignored outside local, readiness unavailable if set |
| Supply chain | Malicious dependency or action | Code in extension, CI, or a release | Dependabot PRs where supported, SHA pinned actions, scanners, no new npm dependencies in this plan, `persist-credentials: false`, release build and publish split, no cache restore in the release build |
| Release integrity | Compromised dependency or a tag on an unreviewed branch | Ship an extension with broader permissions, or ship from outside main | Manifest policy on the extracted zips, tag must be an ancestor of main, tag ruleset restricting `ext-v*` (owner action), tag name passed only through `env`. Checksums computed in the publish job detect corruption, not compromise; provenance or an offline signature is deferred |
| Probe credential | Anyone with artifact or issue access | Read the code from traces or issue text | Plain script, no Playwright traces, no artifacts, issue body is step name and run link only, separate `PROBE_CODE` |

### 8.3 Sensitive data

Chat text, names, tokens, URLs, IP addresses and exception messages stay out of logs and metrics. `memberId` is random per room, `roomHash` is salted. Metrics hold no names. The probe uses fixed names `probe-a` and `probe-b` and sends no personal data. GDPR posture unchanged (parent 8.3).

### 8.4 Review process

PR 17j2 runs the `security` reviewer on the whole delta and lists assets, attackers, attacks and controls in its description, as required by the security rules. The same reviewer is also run on 17a, 17c, 17j1, 17l and 17m because they touch workflows, configuration gates and integrations.

---

## 9. Observability

This plan builds the pipeline; section 12 lists what only the owner can switch on.

* **Logs:** section 6.1. A `do.wake` line lets operators and tests see hibernation and restarts. Platform invocation logs are disabled in `wrangler.jsonc`.
* **Metrics:** section 6.3. Golden signals: latency (`http`, `control`), traffic (`http`, `hello`, `ws_close`), errors (`http` 5xx, `hello` fail, `ws_close` abnormal codes, `rate_limited`), saturation (members online from `hello`, room count from `room`). Domain quality: `sync_interval`, `join_to_in_sync`, `wait`, `peer_silent_close`.
* **Traces:** `requestId` from Worker to Durable Object (`ws.open`), `connId` per socket afterwards. Distributed tracing beyond that stays deferred.
* **Alerts:** documented intent in `docs/ops/alerts.md` (17n), not automated. The table below is the starting content. Thresholds come from the parent design and are to be adjusted from a week of real data after the first deploy. Automating them (a scheduled evaluator against the Analytics Engine SQL API) is deferred to "public later" (section 15).

| Id | Condition | Window | Min samples |
|---|---|---|---|
| `hello_failure_rate` | failed hellos over 2 percent | 10 min | 20 |
| `control_lead_p95` | p95 `control` lead over 400 ms | 15 min | 30 |
| `http_5xx_rate` | 5xx over 1 percent | 10 min | 50 |
| `abnormal_close_spike` | close codes other than 1000, 1001, 4403, 4404, 4423 over 3 times the previous 24 hour rate | 10 min | 30 |
| `sync_quality` | share of `sync_interval` time outside `in_sync` over 25 percent for `web` clients | 15 min | 50 |
| `join_to_in_sync_p95` | p95 over 2,000 ms | 30 min | 20 |
| `probe_failed` | the hourly probe opens an issue | each run | n/a |

Until an evaluator exists, the owner looks at these queries by hand after an incident, and the probe is the only automated symptom check. Quota notifications (Cloudflare daily request share, LiveKit minutes) are dashboard settings, owner actions.

---

## 10. Testing strategy

Principles follow `testing.md`: E2E first, real stack, no mocks of our code, deterministic, no fixed sleeps. Unit tests only for pure logic. Where a duration is part of the thing measured (soak, load), it is a measurement window, not a synchronization sleep, and is called out as such.

### 10.1 Journeys that prove the hardening

| Journey | Proves | PR |
|---|---|---|
| J1 A guest's sockets are severed while the video plays; the banner appears, the room recovers, playback realigns within the sync budget | R1 | 17e |
| J2 New connections are refused for a period, then allowed; the client backs off and recovers | R1 | 17e |
| J3 The whole worker process is killed and restarted with persisted storage; every client reconnects with its token; host, members, chat, revision, media state intact | R2 | 17f |
| J4 An idle room hibernates (`do.wake` appears again) and wakes on the next message with state intact | R2 | 17f |
| J5 The guest's extension service worker is stopped during playback three times; the video never stops, the room shows the guest online again each time, a host pause still reaches the guest | R3 | 17g |
| J6 A silent blackholed host is closed by the sweep and host passes to another member. Variant J6b: the room hibernates (a second `do.wake` is observed, caused by the sweep alarm) between the host going silent and the deadline, and the ghost host is still removed | F1 | 17j1 |
| J7 100 rooms of 8 under steady load, a join storm and a reconnect storm: no lost fan out, all members back (manual dispatch); 5 rooms of 8 for 10 s on every PR | R4 | 17i |
| J8 Log hygiene: with real traffic containing unique marker names and chat text, no log line contains them, the room id or any token; `roomHash` matches the expected HMAC; `wrangler.jsonc` has invocation logs off | R5 | 17c |
| J9 Metrics: the echoed data points for a scripted session contain the expected events and dimensions | R6 | 17d |
| J10 The probe script passes against the local stack on every PR, and fails with a named step against a broken server | R7 | 17l |
| J11 Fail closed: a worker started with `ENVIRONMENT=production` and no `CREATE_CODE` answers 503 to room creation, not 201; readiness is 503; test only overrides are ignored | R11 | 17f (E2E), 17c (pure unit) |

### 10.2 Unit tests (pure logic only)

Logger allowlist, safe error fields and `roomHash`; `isLocal`, the creation gate decision, the readiness decision and the override filter; sweep deadline calculation; manifest policy and budget comparison; release tag to version parsing; `wrangler.jsonc` observability setting parsed with the TypeScript API already in devDependencies (handles comments and trailing commas). All under `workers/room/test/` or `scripts/test/` (one line addition to `vitest.config.ts` include).

### 10.3 Determinism rules for the new suites

* Wait on observable signals: log lines (polling the captured worker log), UI state through web first assertions, protocol messages. Never `waitForTimeout`.
* The fault proxy is controlled synchronously from the test; its modes are explicit, not time based.
* Chaos and load projects run in serial, in their own Playwright projects, so wall clock sensitive assertions are not distorted by parallel browsers (same reasoning as the existing `perf` project).
* Hibernation timing is not assumed (A1); a test fails with a clear message if no wake line appears within 45 s, which would mean the assumption is wrong and the test needs to change, not be skipped.
* Test only timers for the sweep (`DEAD_PEER_MS`, `SWEEP_INTERVAL_MS`) are set larger than the local hibernation idle time for J6b, so the variant observes a real hibernation.

---

## 11. Delivery plan

Branch type `chore`, `feat`, `fix` or `ci` per PR, each from an up to date main, each reviewed by `reviewer` plus the agents `git.md` selects. Sizes are estimates of changed lines including tests and docs. The identifiers are labels kept stable across drafts; the Order column is authoritative. 17k (alert evaluator) was removed from the plan (section 15), and the identifier is not reused.

| Order | PR | Title | Depends on | Size |
|---|---|---|---|---|
| 1 | 17a | `ci: secret scanning, static analysis, dependency updates` | none | about 170 |
| 2 | 17b | `ci(extension): bundle budgets and release manifest policy` | none | about 380 |
| 3 | 17c | `feat(room): fail closed environment gate, structured logs with roomHash` | none | about 390 |
| 4 | 17d | `feat(room): Analytics Engine metrics derived from server signals` | 17c | about 340 |
| 5 | 17e | `test: chaos harness and connection fault journeys` | 17c | about 380 |
| 6 | 17j1 | `fix(room): close silent sockets (F1)` | 17c, 17e | about 300 |
| 7 | 17f | `test: worker restart, hibernation and production gate journeys` | 17c, 17e | about 320 |
| 8 | 17g | `test(extension): service worker eviction journey` | none | about 200 |
| 9 | 17h | `test: performance traces and budgets` | none | about 300 |
| 10 | 17i | `test: load project and manual workflow` | 17c | about 330 |
| 11 | 17j2 | `fix(room): connection limits, error boundaries, bounded bodies, CSP, threat model` | 17c, 17j1 | about 390 |
| 12 | 17l | `feat(ops): synthetic probe and hourly workflow` | 17c (`PROBE_CODE`) | about 230 |
| 13 | 17m | `ci(extension): release pipeline for extension zips` | 17b | about 330 |
| 14 | 17n | `docs: store preparation, runbooks, alerts, manual verification, owner checklist` | all | about 360, docs only |

Every PR that adds or edits a workflow sets `permissions` to the minimum per job and `persist-credentials: false` on every `actions/checkout`.

### 17a `ci: secret scanning, static analysis, dependency updates`

Scope:
* `.github/workflows/security.yml` with jobs `secrets` (full history checkout with `persist-credentials: false`, gitleaks release binary at a pinned version, checksum verified in the job, `--redact`) and `semgrep` (`persist-credentials: false`, container `semgrep/semgrep` from Docker Hub pinned by digest, metrics off, rule sets for TypeScript and OWASP top ten, `--severity ERROR --error`, so only high and critical findings fail; lower severities are reported but do not fail). No CodeQL job (private repository, ADR 0015; adding one after a switch to public is one job). Triggers: pull request, push to main, weekly schedule.
* `.gitleaks.toml` allowlist limited to exact regexes for documented placeholders: `devkey`, `secret` in `.dev.vars.example`, and the historical `LOG_SALT=change-me` value found in an earlier commit. Each entry is an exact pattern with a comment, never a path wide ignore.
* `.github/dependabot.yml`: `npm` (see A8 for the unverified pnpm 12 support and the fallback) and `github-actions`, weekly, grouped, with a cap on open PRs.
* Add `ci.yml` hardening in the same PR: `persist-credentials: false` on both existing checkouts.
* Add the `security` jobs to the required checks (owner action, section 12).

Acceptance:
* The workflow is green on the PR itself.
* Evidence in the PR description that gitleaks fails on a canary secret in a scratch branch (link, not merged) and that Semgrep fails on a seeded ERROR severity example and does not fail on a WARNING one.
* No existing finding is waived silently: any finding at ERROR severity is either fixed in this PR or listed with an issue.
* Workflow permissions default to read only; every third party action is pinned to a SHA with the version in a comment. The first Dependabot run result for A8 is recorded.

Tests: configuration. Proof is the canary runs and the green run. `actionlint` locally if available (no new dependency; noted if absent).

### 17b `ci(extension): bundle budgets and release manifest policy`

Scope:
* `scripts/lib/extension-policy.mjs` (pure): `checkManifest(manifest, ctx)` and `checkBudgets(sizes, budgets)`.
* `scripts/check-extension.mjs`: reads an unpacked build directory, gzips every JS file with Node's `zlib`, compares to `apps/extension/budgets.json`, applies the manifest policy, scans built JS, prints a table, exits non zero on violation. A second mode checks the web `dist` against `apps/web/budgets.json` (ADR 0005).
* Manifest policy:
  * `permissions` equal `["storage"]`; no `host_permissions`, no `optional_host_permissions`, no `optional_permissions`.
  * No `externally_connectable`, no `update_url`, no `key`.
  * No `web_accessible_resources`, or only entries whose `matches` are limited to the site registry hosts and which set `use_dynamic_url`.
  * Content script matches are `https`, belong to the site registry plus declared app origins (`SITE_MATCHES` from `apps/extension/src/sites.ts` is the single source); no `<all_urls>`, no `*://*/*`, no `http:`.
  * `world: "MAIN"` is allowed only for the single Netflix script entry (today `netflix-main.js`) and never on a script whose matches include the app origin.
  * No `all_frames: true` and no `match_about_blank: true` on the bridge script or on any script not explicitly listed in the policy (the policy file names the entries that may use them, empty today).
  * No `content_security_policy` key that weakens the default.
  * `minimum_chrome_version` at least 116 (added to `wxt.config.ts` as ADR 0007 already requires); version equals `apps/extension/package.json`.
* Bundle scan: no `localhost` or `127.0.0.1`; no remote script loads (`import("https:`, `import("http:`, `importScripts("http`, script elements with remote `src`); no `eval(`; no `new Function(`. An explicit, commented allowlist is expected up front for the extension bundles' `zod` 4 (it contains a `new Function` probe used only to detect whether code generation is allowed, which the MV3 default CSP blocks at runtime so zod takes its non generating path; 17b verifies this in the built output and records the finding). Every allowlist entry names the library and the reason.
* Budgets: first run measures current sizes and sets each budget to measured plus about 10 percent, never above the ADR numbers. If a bundle already exceeds the ADR number, the PR says so and either fixes it or proposes an ADR amendment for Etrit's approval.
* `ci.yml` `checks` job gains: build the store variant with `WXT_APP_ORIGINS=https://watchroom.example`, run the check. Expected added time under 40 s.

Acceptance: a PR that adds `<all_urls>`, a localhost match, `cookies`, `world: "MAIN"` on a new script, `all_frames`, a `web_accessible_resources` entry, `update_url`, or inflates `player.js` past budget fails CI; the current tree passes; the printed table shows each bundle's gzip size against its budget.

Tests: unit table tests for the two pure functions: good manifest accepted; each rule above rejected with a named reason; budget boundary at exactly the limit and one byte over; allowlist entries match only their file. The existing E2E manifest test stays as the runtime check on the E2E build.

### 17c `feat(room): fail closed environment gate, structured logs with roomHash`

Scope:
* `config.ts`: `isLocal`, local only override reader, creation gate decision (including `PROBE_CODE`), readiness decision; `index.ts` create handler returns 503 per 6.5; `/health/ready` per 7.1.
* `logger.ts`, `roomHash`, replace `log` call sites, new events and the `error` rules from 6.1, requestId to the DO, `service` split into `room-worker` and `room-do`, `do.wake`.
* `wrangler.jsonc`: `"observability": { "logs": { "enabled": true, "invocation_logs": false } }` (replaces the shorthand), verified by a unit test that parses the file.
* `.dev.vars.example` gains `LOG_SALT` (placeholder) and `ENVIRONMENT=local`; `playwright.config.ts` passes `--var ENVIRONMENT:local`.
* Test harness: `scripts/serve-test-worker.mjs` wraps `wrangler dev`, writing output to `test-logs/worker.log` (gitignored; not under `test-results`, which Playwright clears), and `playwright.config.ts` `webServer.command` calls it with the same flags as today.

Acceptance: J8 passes: no line in the captured log contains the room id, claim token, member token, a unique chat marker, a unique display name marker or a media URL; each room's lines carry one stable `roomHash` equal to the test's own HMAC; `ws.close` lines carry the close code; the safe error fields unit test passes; `wrangler.jsonc` has invocation logs off. The pure decisions behind J11 pass as unit tests: missing `ENVIRONMENT` is not local; missing or short `CREATE_CODE` outside local gives 503; test overrides are ignored outside local; short `LOG_SALT` omits `roomHash`. The production readiness and creation E2E is added in 17f, where the managed worker exists.

Tests: API E2E `tests/api/logging.spec.ts` (J8) on the default server; unit tests for the logger allowlist, error fields, HMAC, `isLocal`, gate, readiness and override filter, and the `wrangler.jsonc` check.

### 17d `feat(room): Analytics Engine metrics derived from server signals`

Scope: `metrics.ts`, `analytics_engine_datasets` binding in `wrangler.jsonc` (binding `METRICS`, dataset `watchroom_metrics`), emission points for every event in 6.3 (HTTP middleware in `index.ts`, including `room_info_miss` on the info and ws routes; `room.ts` at hello, control, wait, close, status class change, rate limit), `METRICS_ECHO` for tests (local only), documentation of the schema in `docs/ops/metrics.md`.

Acceptance: J9 passes; emission never throws (a missing binding is a no op); the number of data points per Durable Object invocation stays well under 250; no blob carries a name, token, URL or room id.

Tests: API E2E reads echoed data points from the worker log for a scripted session (create, two members, play, buffer wait, chat flood to trigger `rate_limited`, close) and asserts events, dimensions and value ranges. Unit test for the sync class interval accounting (pure).

### 17e `test: chaos harness and connection fault journeys`

Scope: `tests/fixtures/chaos.ts` (`ChaosProxy` on `node:net`: `pass`, `severAll()`, `blackhole(true|false)`, `refuse(true|false)`, connection counters), a Playwright project `chaos` (serial, included in default `pnpm test:e2e`), UI journeys J1 and J2, API journeys for abrupt sever with resume (same `memberId`, state intact, others saw leave then return), and host severed past the grace period (host handover) for FIN and RST closes. Measures the real added CI time (section 2.5) and records it in the PR.

Acceptance: J1 and J2 pass repeatedly (ten consecutive local runs, no retries needed); after recovery inter viewer offset p95 is within the existing sync budget; no new test uses a fixed sleep; measured added `e2e` time is reported.

Tests: the journeys are the deliverable. The blackhole mode is built here but only used from 17j1 (it needs F1).

### 17j1 `fix(room): close silent sockets (F1)`

Scope: the F1 design in 3.4: `lastSeenAt` in the attachment (reserialized at most every 15 s), 90 s deadline, 60 s sweep alarm added to `armAlarm`, inline sweep at most every 30 s, close code 1001, `peer.silent_close` log and metric, test only variables `DEAD_PEER_MS` and `SWEEP_INTERVAL_MS` added to the default test server flags.

Acceptance: J6 and J6b pass; each starts as a failing test (the blackholed host stays host forever) before the fix; a live room with healthy clients sees no `peer.silent_close`; existing host handover and hello timeout tests still pass; the alarm cost arithmetic is checked against the logged alarm count in the test.

Tests: API E2E through the chaos proxy blackhole (J6), and J6b which waits for a second `do.wake` (hibernation caused by idling, woken by the sweep alarm) before the host is removed. Unit test for the pure deadline and sweep selection function.

### 17f `test: worker restart, hibernation and production gate journeys`

Scope: `tests/fixtures/worker.ts` (`ManagedWorker`: spawn `wrangler dev` on a separate port with `--persist-to` in a temp dir and chosen `--var` flags, capture its log, `stop()`, `restart()`, wait for `/health/live`), journeys J3 and J4, alarm survival (an idle expiry configured short still fires after a restart), and J11: a managed worker with `--var ENVIRONMENT:production` and no creation code answers 503 to room creation and to readiness, and ignores a test only override.

Acceptance: J3, J4, J11 pass. If A1 or A2 is false, the PR reports the measured behavior and the tests are changed to what the runtime really guarantees, with the reason, in agreement with Etrit; they are not skipped.

Tests: the journeys. Uses `do.wake` from 17c as the observable signal.

### 17g `test(extension): service worker eviction journey`

Scope: spike for A3 (candidate mechanisms: `ServiceWorker.stopWorker` after enabling the domain and capturing the version id, or `Target.closeTarget` on the worker target). `tests/extension/eviction.spec.ts` implements J5 on the YouTube fixture.

Acceptance: video position advances continuously through each eviction (sampled), the host sees the guest online again within the reconnect budget each time, a later host pause reaches the guest, binding survives (it lives in `storage.session`). The PR states which mechanism worked.

Tests: the journey, three evictions in one run.

### 17h `test: performance traces and budgets`

Scope: `tests/e2e/perf.spec.ts` tagged `@perf` (runs in the serialized project). Two scenarios: web player party of two for the soak window, extension fixture page for the soak window. A `PerformanceObserver` for `longtask` is installed with `addInitScript` before navigation; `Performance.getMetrics` through CDP gives task time deltas; a Chromium trace (`Tracing.start` through a CDP session) is written under `test-results/traces` and uploaded as an artifact on failure. Window defaults to 120 s (a measurement window, not a synchronization sleep); `PERF_SOAK_MS=600000` for the 10 minute release run, started by manual dispatch only.

Acceptance: fewer than 5 long tasks over 50 ms and main thread task time under 1 percent on the extension fixture; the web player scenario records numbers and gates on long tasks only until a baseline exists. Thresholds are set from the first measured run with headroom and written in the test next to the measurement.

### 17i `test: load project and manual workflow`

Scope: `tests/load/fleet.ts` (virtual member built on `TestClient`), `tests/load/scenarios.spec.ts` (steady, join storm, reconnect storm), a `load` project present only when `LOAD=1`, `pnpm test:load`, `.github/workflows/load.yml` (`workflow_dispatch` only, with inputs for rooms and seconds passed through `env`, uploads `load-report.json`), and a small always on fan out test in the API project (5 rooms of 8, 10 s) so a basic regression is caught on every PR. The report holds p50, p95, p99 of `ctl` fan out latency (sender clock to receiver arrival, same machine), lost messages, close codes histogram, rate limit hits, error log line count, and on Linux the workerd process CPU seconds and RSS sampled from `/proc`, plus alarms counted from `do.wake` lines.

Acceptance: zero lost `state` messages, revisions strictly increasing per room at every receiver, every reconnect storm member returns with the same `memberId`, zero `error` log lines, p99 below a first calibration value written in the test (initially 500 ms; replaced by measured value plus margin after the first three manual runs). Result is documented as a regression gate, not capacity. The report records minutes used (section 2.4).

### 17j2 `fix(room): connection limits, error boundaries, bounded bodies, CSP, threat model`

Scope: F2 (design in 3.4), F3, F4, F5, F6, F11 (6.6), each starting with a failing test: pending cap returns 503 and legitimate members still join; fifth socket of a member closes the oldest of that member; oversized and chunked bodies rejected without being read in full; 500 problem shape with `requestId` and a structured `error` line; a forced handler exception does not surface its message in logs; floating promise helper logs; multibyte frame over the byte limit rejected in the Durable Object and in `parseClientFrame`; production CSP has no `ws:` and no bare `wss:`. F7, F9, F10 recorded as accepted with rationale. F8 and F12 were delivered in 17c; this PR only verifies them with one regression test each. Updates parent section 8 threat table with section 8.2 of this document. Runs the `security` reviewer.

Acceptance: each fix has a test that failed before it; threat model table merged; PR description lists assets, attackers, attacks, controls. If the diff exceeds about 400 lines the CSP item (F11) moves to its own PR.

### 17l `feat(ops): synthetic probe and hourly workflow`

Scope: `scripts/probe.mjs` per 7.5 (no install, no dependencies), a per PR API test `tests/api/probe.spec.ts` that runs the script as a child process against the local stack (J10: passes against the real server; fails with the step name `play` against a room whose control is blocked, which is a host only room created by the test harness), and `.github/workflows/probe.yml`:
* `cron: '17 * * * *'` (hourly, off the top of the hour), `workflow_dispatch`, `if: vars.PROBE_URL != ''`.
* `permissions: contents: read` plus `issues: write` on the reporting step only; `actions/checkout` sparse for `scripts/probe.mjs` with `persist-credentials: false`; `actions/setup-node` without cache; no `pnpm install`; no artifact upload.
* Inputs reach the script through `env` only. `PROBE_CODE` is a secret (the probe's own credential, 6.5).
* On failure: find an open issue labelled `probe` created by `github-actions[bot]`; if none, create one whose body is only the failed step name and the run link; if one exists, add a comment of the same form. On success: close any open `probe` issue. The script's one retry after 60 s (7.5) provides the consecutive failure rule inside a single run, so no state is carried between scheduled runs. A `concurrency` group prevents overlap.
* The measured run time replaces the estimate in section 2.4.

Acceptance: J10 passes in CI; the scheduled job is skipped while `PROBE_URL` is unset; a deliberately wrong URL in a manual run fails naming `create`; the code never appears in logs or issue text.

### 17m `ci(extension): release pipeline for extension zips`

Scope: single version source (`wxt.config.ts` reads `package.json`; `player.content.ts` reads `browser.runtime.getManifest().version`), Firefox `data_collection_permissions` (`required: ["none"]`) and a gecko id taken from configuration (placeholder rejected by the policy check on release), `scripts/release-version.mjs` (pure tag parsing and equality check), and `.github/workflows/release-extension.yml` on tags `ext-v*` and a manual dry run, in two jobs:

1. **`build`** (`permissions: contents: read`): `actions/checkout` with `fetch-depth: 0` and `persist-credentials: false`; `setup-node` with no `cache:` input and no cache restore step (caches written by main must not influence a release build); `pnpm install --frozen-lockfile`; verify the tagged commit is an ancestor of `origin/main` (`git merge-base --is-ancestor`); verify the tag equals the package version; require repository variable `APP_ORIGIN`; build the Chromium and Firefox store variants; `wxt zip` for both plus the sources archive; unzip each zip into a fresh directory and run `check-extension` on the extracted files (so the policy applies to what is shipped, not to the build directory); upload the three zips as a workflow artifact. File level reproducibility (two builds, identical per file hashes) is reported in the run summary.
2. **`publish`** (`permissions: contents: write`, `needs: build`, tag runs only): checks out nothing, installs nothing, runs no repository code. Downloads the artifact (first party `actions/download-artifact`, pinned by SHA), computes `SHA256SUMS` itself with `sha256sum`, and creates the release with the preinstalled `gh release create` (no new third party action). A manual dry run skips this job and keeps the artifact.

Rules for both jobs: `github.ref_name` and any `workflow_dispatch` input reach scripts through `env:` and are never interpolated with `${{ }}` inside a `run:` block (tag names can contain shell metacharacters); the tag is validated by `release-version.mjs` against `^ext-v[0-9]+\.[0-9]+\.[0-9]+$` before use.

Acceptance: dry run on the PR produces three zips; the extracted zip contents pass the policy check and equal the unpacked output; a tag that does not match the version, is not on main, or has an unexpected shape fails before any artifact is published; `publish` contains no `run` step that executes repository code; the owner has been told to create the tag ruleset (section 12).

Tests: unit tests for tag parsing and version equality; the dry run is the E2E proof.

### 17n `docs: store preparation, runbooks, alerts, manual verification, owner checklist`

Scope: `docs/release/store_prep.md` (Chrome Web Store and AMO requirements as researched, permission justifications drawn from the manifest policy, listing assets, privacy disclosures, review timing risk), `docs/ops/runbook.md` (probe failure, rollback pointers, what to do per alert), `docs/ops/alerts.md` (the alert table from section 9 with example SQL marked unchecked until real data exists), `docs/manual/site_verification.md` (checklist per site, offset measurement method), `docs/ops/owner_checklist.md` (section 12 in executable form, including how to generate each secret), README links. Final item: update this document's status and the parent plan table.

Acceptance: every owner action has an exact command or console path and the verification step that proves it worked.

---

## 12. Owner action list (needs Etrit)

Do these after the PRs merge. None is needed to merge them.

### 12.1 GitHub

1. The repository is private, so GitHub's own secret scanning and CodeQL are not available without a paid plan; the scans in 17a replace them. If the repository ever becomes public, enable GitHub secret scanning, push protection and private vulnerability reporting (free), and ask for a CodeQL job.
2. Branch protection on main: add the new checks as required (`security / secrets`, `security / semgrep`, and the existing `checks` and `e2e`).
3. **Tag ruleset for `ext-v*`:** Settings, Rules, Rulesets, new tag ruleset targeting `ext-v*`, restrict creation to yourself (and deletion and updates). The release workflow also checks that the tagged commit is on main, but the ruleset is the first line.
4. Repository variables: `PROBE_URL`, `PROBE_ORIGIN`, `APP_ORIGIN` (the final app origin, used by the extension release and the web CSP build).
5. Repository secret: `PROBE_CODE`. Generate each code with `openssl rand -base64 24` (about 32 characters; "at least 16 characters" is a length rule, the randomness comes from the generator). Use a different value from `CREATE_CODE`.
6. Create the label `probe`. Choose where issue notifications go (watch settings or email).
7. Confirm Actions scheduled workflows are enabled. GitHub disables schedules in repositories with no activity for 60 days, so a commit or a manual run every two months is needed (or accept).
8. Watch the Actions minutes meter (Settings, Billing) for the first month. The expected recurring total is about 1,310 minutes against 2,000 (section 2.4). If usage passes 70 percent, change the probe cron to every three hours.

### 12.2 Cloudflare (needs the account)

1. Create or choose the account and plan (parent open question 3). Check that Analytics Engine is available on the chosen plan and its free allowance (not verified here).
2. Create the deploy API token (plan item 5b). A read only Analytics token is needed only when an alert evaluator is built later.
3. Set Worker secrets per environment, each generated with `openssl rand -base64 24` or longer: `LOG_SALT` (32 or more characters, so use `openssl rand -base64 32`), `CREATE_CODE` (16 or more), `PROBE_CODE` (different from `CREATE_CODE`), LiveKit credentials. Set var `ENVIRONMENT` to `staging` or `production`. A deploy missing any of these fails closed (room creation 503, readiness 503), which is the intended signal.
4. After the first deploy, confirm in Workers Logs that no request paths or client addresses are recorded (A4), and run one query against the `watchroom_metrics` dataset to confirm points arrive.
5. Dashboard notification at 70 percent of the daily request quota (parent section 9). Confirm which notification types exist for Workers on the chosen plan.
6. Decide log retention you are comfortable with.

### 12.3 LiveKit

Usage alert at 80 percent of monthly minutes (parent section 9).

### 12.4 Stores and identity

1. Domain decision (parent open question 1), then set the extension gecko id and `APP_ORIGIN`.
2. Chrome Web Store developer registration (one time fee) if unlisted distribution is chosen; AMO developer account for a signed unlisted Firefox build.
3. Host a privacy policy page, supply screenshots (`docs/release/store_prep.md` lists sizes).
4. Run the manual verification checklist with real accounts on each site before telling friends adapters are reliable.

---

## 13. Open questions for Etrit

Resolved in review round 1 and applied above:

* Repository visibility: private. Static analysis is Semgrep CE, no CodeQL job.
* Cost decision (replaces the earlier probe volume and nightly minutes questions): GitHub Actions minutes are the binding cost. The probe runs hourly (720 minutes per month), load and soak runs are manual dispatch only, a small fan out test stays per PR, the alert evaluator is deferred and alerts are documented. Expected recurring total about 1,310 minutes per month against 2,000 included (Free) or 3,000 (Pro); see section 2.4. A faster probe costs proportionally more: every 30 minutes would be 1,440 minutes per month for the probe alone, which does not fit the Free allowance.

Still open:

1. **Metrics without the `tel` message.** Accept server derived sync metrics now (no drift histogram while in sync), and revisit `tel` only if the data proves too coarse? (Recommended yes.)
2. **Firefox smoke test.** Parent section 11 promises a `web-ext` smoke test for Firefox. It needs a new dev dependency (`web-ext`, MPL 2.0, maintained by Mozilla) and Firefox in CI minutes. This plan defers it because of the no new dependency preference and the minute budget. Add it later, or accept manual Firefox coverage only?
3. **Extension origin pinning (F10).** Defer until the distribution channel fixes the extension id, as proposed?
4. **Dependabot and pnpm 12.** If the first Dependabot run fails on the lockfile (A8), accept manual dependency updates for npm packages (only Actions updates automated)?

Decisions already taken by this design that you may want to veto: hashing the Durable Object id instead of the room id for `roomHash`; dead peer closing after 90 s of silence with a 60 s sweep; the three connection limits (8 pending, 4 per member, 32 established); a missing `ENVIRONMENT` meaning production; dropping bare `ws:` and `wss:` from the production CSP.

---

## 14. Failure modes of the hardening work itself

| Failure | Detection | Handling |
|---|---|---|
| `ENVIRONMENT`, `CREATE_CODE` or `LOG_SALT` missing in a deploy | Handler and readiness | Fails closed: room creation 503, readiness 503, `roomHash` omitted. No fail open path |
| Test only override set in a deploy | Readiness | Override ignored, readiness unavailable, `warn` names the variable |
| Analytics Engine binding absent or write throws | Wrapped in try and catch | Metrics no op; one `warn` per minute; product unaffected |
| Metrics volume sampled | AE samples under load | Queries weight by `_sample_interval`; documented alerts use minimum sample counts |
| Probe false positive (runner network) | Single failure | One retry after 60 s inside the run before an issue is opened; recovery closes it |
| Probe leaks its code | Artifacts, issue text | No artifacts, issue body is step name and run link, separate `PROBE_CODE` rotatable alone |
| Probe rooms accumulate | Count in `room` metric | 24 per day, 24 hour idle expiry |
| Actions minutes exhausted | Billing meter, scheduled runs stop | Probe cadence reduced or moved off Actions; CI still protected by branch rules until minutes return |
| Chaos tests flaky because of timing | Failure repeats on rerun | Fix root cause per `testing.md`; assertions poll observable state; no retries added |
| Local runtime differs from Cloudflare (hibernation timing, persisted alarms) | A1, A2 spikes | Tests assert guarantees, not timings; real behavior re checked on staging (section 15) |
| Load numbers mistaken for capacity | Report header | Report labels results as regression gate on a shared runner |
| Budgets too tight and flaky | A PR fails with a small delta | Budgets are byte exact on built output (deterministic); change them in the same PR with a stated reason |
| Scanner false positives | Failing security job | Narrow exact pattern allowlist with comment and reviewer sign off; never a blanket ignore |
| Release built from wrong origin, branch or tag | `APP_ORIGIN` unset, tag not on main, localhost in bundle | Release fails before any artifact is published; policy check scans extracted zips |
| Dependency compromise during release build | Build job has only `contents: read`, no cache | Publish job runs no repository code and recomputes checksums; compromise of build output is still possible, which is why provenance is on the deferred list |
| Dead peer sweep closes a live but heavily throttled tab | Hidden tab timers aligned to about 60 s | 90 s deadline tolerates a 60 s alignment plus margin; client pong timeout unchanged so the client reconnects normally if closed |
| Sweep alarm cost higher than estimated | Alarm count in `do.wake` lines and metrics, load report | Lengthen cadence to 120 s with the deadline at 150 s |
| A member opens many sockets | Per member cap | Oldest socket of that member closed (4429, retryable); other members unaffected |

---

## 15. Deferred

* Staging and production deploy, smoke test workflow, manual approval gate, rollback drill (plan item 5b). The first staging deploy should rerun the load and chaos suites against Cloudflare's runtime and replace the local numbers.
* **Alert evaluator (previously 17k):** a scheduled workflow querying the Analytics Engine SQL API, opening and closing issues, with its stub SQL test. Deferred to "public later" and until a deployed dataset has about a week of data, because the SQL cannot be validated before then and the workflow would cost minutes. The documented definitions in `docs/ops/alerts.md` (17n) are its specification. If built, the token must only ever be sent to `https://api.cloudflare.com`, the test endpoint override must be usable only with `--dry-run` and no token, and issue matching must use label, title and author `github-actions[bot]`.
* Real capacity statement, DO CPU and memory on Cloudflare hardware.
* `tel` client telemetry, drift histograms, seek counters (ADR 0014).
* Workers Rate Limiting binding for per IP limits (F7); pinned extension origins (F10).
* A path filter so documentation only PRs skip the E2E job (saves minutes; changes required check semantics).
* Firefox `web-ext` smoke test (open question 2).
* Build provenance attestations or an offline signature for releases (private repositories need an enterprise plan for attestations).
* Committed `docs/api/openapi.json` generated from Zod (parent 6.1 promises it; not present at 96a4cc5). Not hardening, but noted so it is not forgotten.
* Crash reporting (Sentry), formal SLOs, on call, dashboards, tracing beyond request id.
* Store submission itself, legal review (parent 16).
