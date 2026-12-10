# Watchroom: Hardening (delivery plan item 17)

Status: Proposed, awaiting Etrit's approval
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

### 1.2 Goals

1. Prove, with repeatable tests, that the failure modes in parent section 7 behave as written: socket drops, Durable Object restart and hibernation, extension service worker eviction.
2. Measure load behavior (100 rooms of 8, join storm, reconnect storm) and keep a regression gate on it.
3. Make production behavior observable: structured logs with `roomHash`, a metrics dataset, alert definitions as code, a synthetic probe, all inert until configured.
4. Close the CI gaps from parent section 9: secret scanning, static analysis, dependency updates, extension bundle budget, release manifest policy.
5. Review the code as an attacker would, fix what is found, and update the threat model.
6. Produce the extension release pipeline (zips, checksums, GitHub Release) and the store preparation notes.

### 1.3 Non goals

* Deploying to staging or production (plan item 5b), Cloudflare dashboard configuration, real capacity numbers on Cloudflare hardware.
* Publishing to any store, writing the privacy policy text for a public audience.
* New product features, new site adapters, accounts.
* Client side telemetry (`tel` message) and drift histograms; see section 3.3 and ADR 0014.

---

## 2. Requirements and assumptions

### 2.1 Requirements

| Id | Requirement | Source |
|---|---|---|
| R1 | A dropped socket (RST, FIN, silent blackhole) recovers without user action; playback stays within the sync budget after recovery | Parent 7 |
| R2 | A Durable Object restart or hibernation loses no state (members, host, playback, chat, alarms) | Parent 5, 7 |
| R3 | An extension service worker eviction during playback causes no playback interruption and the room reconnects | ADR 0007 |
| R4 | A room of 8 does not degrade under a fleet of 100 such rooms; no lost control fan out; reconnect storm fully recovers | Parent 7 (10x load) |
| R5 | Logs are structured JSON with `service`, `requestId` or `connId`, `roomHash`, `memberId`, `event`; never tokens, chat, names, media URLs, room ids | Parent 10, 8.3 |
| R6 | Metrics for the golden signals and the sync quality headline (time in sync, join to in sync) | Parent 10 |
| R7 | Alert definitions and a synthetic probe exist as code and run on a schedule once configured | Parent 10 |
| R8 | CI scans for secrets and runs static analysis; dependencies update through reviewed PRs | Parent 9, cicd rules |
| R9 | CI fails when an extension bundle exceeds its budget or the release manifest is broader than policy | Parent 4.5, 9 |
| R10 | A tag produces verified extension zips and checksums as a GitHub Release without any manual build | Parent 9 |

### 2.2 Numbers used for design

| Item | Value | Basis |
|---|---|---|
| Load test fleet | 100 rooms, 8 members each, 800 sockets | Parent 7, 10x of the 50 room launch assumption is 500; 100 is the agreed hardening step |
| Steady load per room | 1 ctl per 2 s, 1 chat per member per 5 s, 1 ping per member per 10 s, status on change | Parent 2.2 (chat and ping rates), deliberately above typical |
| Join storm | 800 hellos in 10 s | About 4x the burst a real evening produces |
| Reconnect storm | all 800 sockets closed at once, jittered reconnect per `RoomClient` backoff | Parent 7 |
| Probe cadence | every 5 minutes, about 288 rooms per day | Parent 10 |
| Probe cost per run | 1 HTTP request, 2 upgrades, about 30 messages (billed 20 to 1) | About 6 billable requests, under 2,000 per day against a 100,000 per day free allowance |
| Analytics Engine limits | 20 blobs, 20 doubles, 1 index of at most 96 bytes, 250 data points per invocation, 16 KB blobs per point, 3 months retention | Cloudflare documentation fetched 2026-12-10 |
| Extension budgets | base content script 40 KB gzip, overlay chunk 250 KB gzip | ADR 0007, ADR 0012 |
| Web initial JS | under 200 KB gzip excluding lazy `livekit-client` and `hls.js` | ADR 0005 |
| Extension CPU | main thread under 1 percent, fewer than 5 long tasks over 50 ms in a 2 minute session | Parent 4.5 |

### 2.3 Assumptions (each checked in the PR named)

* A1 (17f): wrangler dev local Durable Objects hibernate when idle. Cloudflare documents that local hibernation exists since wrangler 3.13.2. The idle time is not documented, so the test waits for an observable `do.wake` log line instead of a fixed time.
* A2 (17f): `wrangler dev --persist-to <dir>` restores Durable Object storage and alarms across process restarts.
* A3 (17g): an extension service worker can be stopped from Playwright through a CDP session (`ServiceWorker.stopWorker` or `Target.closeTarget`). Spike first; outcome recorded in the PR.
* A4 (17c): Workers Logs invocation logs record the request path, which for the WebSocket route contains the room id. Whether this can be switched off in `wrangler.jsonc` was not found in the documentation read; PR 17c verifies and otherwise records an accepted risk (section 8).
* A5 (17d): Analytics Engine `writeDataPoint` is callable in `wrangler dev` (documented as supported locally with wrangler; the behavior of writes is not documented). The design does not rely on local storage of the points; tests use the echo path described in ADR 0014.
* A6 (17e): wrangler dev passes a raw TCP proxied WebSocket upgrade through unchanged, and the Worker's origin check passes because the proxy preserves the `Host` and `Origin` headers.
* A7 (17a): repository visibility is unknown. CodeQL is free on public repositories only; private repositories need GitHub Advanced Security. See section 13.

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
| Client reconnect with jittered backoff, pong timeout, resume with token | `packages/client/src/room-client.ts` lines 172 to 203, 319 to 329 |
| MV3 relay designed for eviction (one socket per content script port, port reconnect) | `apps/extension/entrypoints/background.ts` lines 69 to 115, `apps/extension/src/port-socket.ts` |
| Web app security headers and CSP | `apps/web/public/_headers` |
| Workers Logs enabled | `workers/room/wrangler.jsonc` line 15 |

### 3.2 Missing or different from the spec (work planned)

| Gap | Evidence | Planned in |
|---|---|---|
| No `roomHash`, `requestId`, `connId` or `memberId` in logs; `service` is `room`, spec says `room-worker` and `room-do`; no `ws.open`, `ws.close`, `hello.fail`, `error` events | `util.ts` lines 33 to 39; only `room.created` and `ws.origin_rejected` log in the Worker | 17c |
| No log salt secret, no environment variable to tell local from deployed | `.dev.vars.example`, `wrangler.jsonc` | 17c |
| `/health/ready` only checks that the binding exists; spec says trivial RPC and required secrets | `index.ts` lines 64 to 66 | 17c |
| No Analytics Engine binding, no metrics anywhere | `wrangler.jsonc`; grep for `writeDataPoint` is empty | 17d |
| `tel` client message does not exist in the protocol or the Durable Object, so spec drift histograms cannot be fed | `packages/protocol/src/index.ts` lines 128 to 178, `room.ts` switch lines 243 to 274 | Replaced by server derived metrics (17d, ADR 0014); `tel` deferred |
| No bundle size budget, no release manifest check | `ci.yml`, no script; ADR 0007, 0012, 0005 state budgets that nothing enforces | 17b |
| The sideload manifest trusts `localhost`; nothing verifies the store build does not | `.output/chrome-mv3-sideload/manifest.json` bridge matches | 17b |
| `minimum_chrome_version` (ADR 0007) not set; Firefox `data_collection_permissions` missing; gecko id is a placeholder | `wxt.config.ts` lines 17 to 24 | 17b, 17m |
| Extension version in three places | `wxt.config.ts` line 20, `package.json` line 3, `player.content.ts` line 9 | 17m |
| No secret scanning, no CodeQL or Semgrep, no Dependabot or Renovate | `.github/` contains only `ci.yml` | 17a |
| No tests for abrupt socket loss, UI reconnect banner, Durable Object restart, hibernation, service worker eviction | grep of `tests/` for reconnect banner, restart, `serviceWorker` finds only a manifest read | 17e to 17g |
| No performance trace or long task measurement | `tests/` | 17h |
| No load test | `tests/` | 17i |
| No release workflow, no checksums, no GitHub Release | `.github/workflows` | 17m |
| No alert definitions, no probe | none | 17k, 17l |
| No `docs/manual/site_verification.md` (parent 11) | `docs/` | 17n |

### 3.3 Decision on `tel`

The parent design relies on a client `tel` message for drift histograms and seek counters. It was never built. The `status` message already carries `sync`, `d` (drift) and `rtt`, and the Durable Object sees every change. Time spent per sync class, join to in sync time, and wait durations can all be derived server side without a protocol change. Drift histograms of an in sync client are not available this way, because `status` is sent on change only. This is accepted for private use; ADR 0014 records it and the later `tel` addition is listed in section 11.

### 3.4 Findings from reading the code (feed 17j)

These are defects or weaknesses found during this design pass. Each has a test first fix in PR 17j unless marked accepted.

| Id | Finding | Where | Severity | Action |
|---|---|---|---|---|
| F1 | No dead peer detection. The server never closes a socket whose client vanished without a FIN (laptop lid, Wi Fi gone). The member stays online forever; if it is the host, host handover never starts because the host "has a socket". | `room.ts` `armAlarm` and `onDisconnect` only react to close events | High (resilience) | Track last message time in memory per connection; the alarm closes connections silent for more than 45 s (clients ping every 10 s); then existing disconnect logic applies. Chaos test with the blackhole proxy fails first. |
| F2 | No cap on total sockets per room, including sockets that never say hello. Hello only limits members, after the fact. | `room.ts` `fetch` lines 187 to 211 | Medium | Cap 32 connections per parent 2.2, close with 4503. |
| F3 | Request body is fully read before the 2 KB check. | `index.ts` lines 77 to 78 | Low | Reject on `Content-Length` over 2048 and read through a bounded reader. |
| F4 | No central error handling. The Worker has no `app.onError`, so an unexpected error returns the framework default instead of Problem Details and is not logged. The Durable Object's `webSocketMessage` has no try and catch. | `index.ts`, `room.ts` line 213 | Medium | `app.onError` returns a generic 500 problem with `requestId` and logs `error`; the message handler catches, logs with `roomHash` and `connId`, replies `unavailable`. |
| F5 | Floating promises hidden behind `void`: storage write in `onStatus`, `autoPause`, `resumeFromWait`. A rejection is unhandled. | `room.ts` lines 453, 580, 581 | Low | A `runDetached(promise, event)` helper that logs failures. |
| F6 | Frame limit compares UTF 16 code units, not bytes. A 4,096 character frame can be about 12 KB. | `room.ts` line 216 | Low | Compare byte length. |
| F7 | `/v1/rooms` creation limit is 10 per minute (code), spec says 3 per minute and 10 per hour. The limiter is per isolate and approximate. | `index.ts` line 71 | Low | Accepted while `CREATE_CODE` is the real gate; align the documented numbers. Real limiter via the Workers Rate Limiting binding deferred until a deploy can verify it (period is 10 or 60 seconds only). |
| F8 | `CREATE_CODE` strength is not validated; an empty value silently disables the gate. | `index.ts` lines 86 to 89 | Medium | `/health/ready` fails outside local when `CREATE_CODE` is shorter than 16 characters; documented in owner actions. |
| F9 | `GET /v1/rooms/{id}` on any well formed random id instantiates a Durable Object. Unauthenticated cost amplification, bounded only by the approximate IP limiter. | `index.ts` lines 103 to 112 | Low to medium | Accepted; mitigated by limits, a metric on `room.info_miss`, and the DO request quota alert. |
| F10 | WebSocket origin check accepts every `chrome-extension://` and `moz-extension://` origin. | `index.ts` line 145 | Low | Accepted while private (member token still required). Pin by extension id once the distribution channel fixes the id. |
| F11 | Production CSP has `connect-src ... ws:`; plain `ws:` is only needed for the local LiveKit dev server. | `apps/web/public/_headers` line 6 | Low | Drop `ws:` (same origin sockets are covered by `'self'`, LiveKit uses `wss:`). Verify the E2E LiveKit tests still pass because they use `ws://127.0.0.1:7880`; if they fail, generate the headers file per build mode. |
| F12 | Workers Logs invocation logs record request paths that contain the room id (assumption A4). | Platform behavior | Low | Verify in 17c; otherwise accept, since only the account owner reads logs, and document. |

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

| Option | Notes |
|---|---|
| CodeQL | GitHub native, free for public repositories, needs Advanced Security for private ones |
| Semgrep Community Edition | LGPL 2.1 engine, works on private repositories, runs from a pinned container, registry rules have their own license limiting competing or SaaS use (fine for internal use) |
| gitleaks binary | MIT, run from a release binary with a verified checksum. The vendor GitHub Action needs a license key for organization accounts, so the binary is used directly |
| GitHub native secret scanning with push protection | Free on public repositories; paid on private. Recommended in addition; owner action |

Decision: gitleaks binary always; CodeQL when the repository is public, Semgrep CE when private, selected by `github.event.repository.private`. No npm dependency is added.

### 4.4 Alerting (ADR 0016)

Cloudflare Notifications cover account level conditions but not queries against our own Analytics Engine data. Options: (A) dashboard alerts only, (B) alert definitions as SQL in the repo, evaluated by a scheduled GitHub Action that opens or closes a GitHub issue, (C) a paid external monitor. Decision: B for symptoms in our own metrics, A for platform quotas (owner action), C rejected on cost and for needing an account.

### 4.5 Where the load test runs

A separate load framework (k6, Artillery) would add a tool and a second way to speak our protocol. Decision: a Playwright project that reuses `TestClient` and the real protocol package, not part of the default run, executed by a nightly and manual workflow. The numbers are a regression gate on the local runtime, not a capacity statement for Cloudflare hardware.

---

## 5. Architecture

### 5.1 New and changed components

| Component | Location | Responsibility |
|---|---|---|
| Logger | `workers/room/src/logger.ts` (new) | Typed field allowlist, `roomHash`, bound context, one JSON line per event; replaces `log` in `util.ts` |
| Metrics | `workers/room/src/metrics.ts` (new) | `Metrics` interface with an Analytics Engine implementation, a no op implementation, and an echo wrapper for tests |
| Dead peer sweep, connection cap, error boundaries | `workers/room/src/room.ts`, `index.ts` | Findings F1 to F6 |
| Chaos fixtures | `tests/fixtures/chaos.ts`, `tests/fixtures/worker.ts` (new) | TCP fault proxy; managed worker process |
| Load fleet | `tests/load/*` (new) | Virtual clients, scenarios, report |
| Probe | `tests/probe/probe.spec.ts` (new), `.github/workflows/probe.yml` | Same spec runs against the local stack every PR and against a deployed URL on a schedule |
| Alert evaluator | `ops/alerts.json`, `scripts/ops/evaluate-alerts.mjs`, `.github/workflows/alerts.yml` | Queries Analytics Engine SQL, opens or closes issues |
| Extension policy | `scripts/check-extension.mjs`, `scripts/lib/extension-policy.mjs`, `apps/extension/budgets.json`, `apps/web/budgets.json` | Budgets and release manifest policy |
| Release pipeline | `.github/workflows/release-extension.yml`, `scripts/release-version.mjs` | Tag to verified zips to GitHub Release |
| Security workflow | `.github/workflows/security.yml`, `.gitleaks.toml`, `.github/dependabot.yml` | Scans and dependency updates |

### 5.2 Data flow

```mermaid
flowchart LR
  subgraph Clients
    B[Browser / extension]
    P[Probe: GitHub scheduled run]
  end
  B -->|HTTPS, WSS| W[Worker router]
  P -->|HTTPS, WSS| W
  W --> D[(Room Durable Object)]
  W -->|http event| AE[(Analytics Engine dataset)]
  D -->|domain events| AE
  W -->|JSON logs, roomHash| WL[Workers Logs]
  D -->|JSON logs, roomHash| WL
  GH[alerts.yml scheduled run] -->|SQL API, read token| AE
  GH -->|open or close issue| ISS[GitHub issue labelled alert]
  P -->|failure| ISS
  subgraph CI and release
    C1[ci.yml: budgets, manifest policy]
    C2[security.yml: gitleaks, CodeQL or Semgrep]
    C3[release-extension.yml: tag to zips]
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
  X -. second instance for restart tests .-> MW
```

### 5.3 Consistency and caching

No new stored state in the product. Analytics Engine is write only, eventually consistent, sampled, and never read by product code. No cache is added.

---

## 6. Data model

### 6.1 Log event schema (runtime allowlist)

Every line: `ts`, `level`, `service` (`room-worker` or `room-do`), `event`, plus any of these allowed keys, enforced by a TypeScript type and stripped at runtime if anything else is passed:

| Key | Meaning |
|---|---|
| `requestId` | Validated request id (Worker and the DO's `ws.open`) |
| `connId` | Random per socket id (already in the attachment) |
| `roomHash` | 16 hex characters, see 6.2 |
| `memberId` | Random per room member id |
| `code`, `role`, `kind`, `reason`, `action`, `status`, `sync`, `keys`, `count`, `revision`, `lead`, `durationMs`, `resumed`, `limit` | Small scalars and enums only |

Never logged: tokens, claim tokens, chat text, display names, URLs, IP addresses, room ids, LiveKit room names.

New or changed events: `room.created`, `room.expired`, `room.unclaimed` (all with `roomHash`), `ws.open`, `ws.close` (`code`, `durationMs`), `hello.ok`, `hello.fail` (`reason`), `control.applied`, `wait.start`, `wait.end`, `host.changed`, `kick`, `rate_limited`, `lk.token`, `do.wake` (new, emitted from the constructor), `peer.silent_close` (17j), `error`.

### 6.2 `roomHash`

`roomHash = hex(HMAC_SHA256(LOG_SALT, doIdString))[0:16]` where `doIdString` is `env.ROOM.idFromName(roomId).toString()` in the Worker and `ctx.id.toString()` in the Durable Object. These are the same string, so both sides produce the same hash without the Durable Object ever knowing the invite id, and without storing anything. This differs from the parent text, which hashes the room id itself; the Durable Object id is itself a one way function of the room id, so the privacy property is the same or better. Recorded in ADR 0014.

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
| `http` | route template (`/v1/rooms`, `/v1/rooms/:id`, `ws`, `health`) | status class (`2xx` ... `5xx`) | latency ms | 0 |
| `ws_close` | close code | client kind (`web`, `ext`, `none`) | socket lifetime ms | 0 |
| `hello` | `ok` or `fail:<reason>` | client kind | ms from open to hello handled | online members after |
| `control` | action | none | lead ms (`control_to_effective_ms`) | online members |
| `wait` | `auto`, `user`, `timeout` | none | wait duration ms | members waited for |
| `rate_limited` | message type | none | 1 | 0 |
| `room` | `created`, `expired`, `unclaimed` | none | room age ms | 0 |
| `sync_interval` | sync class | client kind | ms spent in that class | absolute drift at end |
| `join_to_in_sync` | client kind | none | ms from hello to first `ready` plus `in_sync` status | 0 |
| `room_info_miss` | none | none | 1 | 0 |

Queries must weight by `_sample_interval`. Retention is three months (documented limit).

### 6.4 Repository config files

* `ops/alerts.json`: array of `{ id, summary, sql, windowMinutes, comparator, threshold, minSamples, runbook }`.
* `apps/extension/budgets.json`: `{ "content-scripts/player.js": { "gzipKB": 40 }, ... }` and the lazy overlay chunk entry.
* `apps/web/budgets.json`: initial JS entry and total lazy chunks.

New Worker configuration (all validated at startup through `config.ts`):

| Name | Kind | Purpose |
|---|---|---|
| `LOG_SALT` | secret | HMAC key for `roomHash`; at least 32 characters outside local |
| `ENVIRONMENT` | var | `local` (default), `staging`, `production` |
| `METRICS` | Analytics Engine binding | optional; absent means no op |
| `METRICS_ECHO` | var | test only, also logs each data point |

---

## 7. API contracts

No public endpoint is added and no contract breaks. Changes:

### 7.1 `GET /health/ready`

* `200 {"status":"ok"}` when the Durable Object answers a trivial RPC on a fixed object name `health` and, when `ENVIRONMENT` is not `local`, `LOG_SALT` (32 or more characters) and `CREATE_CODE` (16 or more characters) are set.
* `503 {"status":"unavailable"}` otherwise. No detail in the body. The reason is logged once per minute at `warn` with the missing setting name (never the value).
* Cost: one Durable Object request per call. The probe calls `/health/live` only; readiness is for deploy smoke tests.

### 7.2 Internal Worker to Durable Object

The Worker forwards the validated request id to the Durable Object on the upgrade request as `x-request-id`, replacing any client supplied value. It is only used for the `ws.open` log line.

### 7.3 Errors

`app.onError` returns RFC 9457 Problem Details with status 500, title `Something went wrong`, and `requestId`; nothing else. Unchanged for all existing status codes.

### 7.4 Probe contract (`tests/probe/probe.spec.ts`)

Inputs (environment): `PROBE_URL` (required), `PROBE_ORIGIN` (the app origin, sent as the `Origin` header), `PROBE_CREATE_CODE` (optional). Steps and assertions:

1. `POST /v1/rooms` returns 201 within 3 s.
2. Client A connects, `hello` with `claim`, receives `welcome` as host.
3. Client B connects, `hello`, receives `welcome`; A sees `member join`.
4. Ping burst of 8 on each; median RTT recorded and asserted under 1,500 ms.
5. A sends `ctl play`; B receives `state` with `playing: true` and `serverTimeAtPosition - serverNow` between 100 and 600 ms, within 2 s of sending.
6. Both close. A failing step raises an error naming the step.

### 7.5 Release artifact contract

Tag `ext-v<semver>` produces, on a GitHub Release: `watchroom-<version>-chrome.zip`, `watchroom-<version>-firefox.zip`, `watchroom-<version>-sources.zip` (Firefox review requires sources), and `SHA256SUMS`.

---

## 8. Security

### 8.1 Trust boundaries touched

1. CI to third party tools: scanners run from pinned container digests or checksum verified binaries; no secret is exposed to them.
2. Scheduled workflows to the live service: the probe uses the public protocol with the creation code as a GitHub secret; the alert evaluator uses a read only Cloudflare token as a GitHub secret. Neither can change production state beyond creating probe rooms.
3. Release workflow: the only place `contents: write` is granted, and only on tag pushes.

### 8.2 Threat model update (to be merged into parent section 8 by PR 17j)

New or sharpened rows:

| Asset | Attacker | Attack | Control |
|---|---|---|---|
| Availability | Vanished client (not hostile) | Half open socket keeps a ghost member online and blocks host handover | F1 sweep |
| Availability | Hostile | Open many sockets without hello | F2 cap, hello timeout, IP limits |
| Cost | Hostile | Request random valid room ids to instantiate Durable Objects | IP limits, quota alert, `room_info_miss` metric (accepted residual) |
| Cost | Hostile | Brute force `CREATE_CODE` | 16 character minimum, per IP limit, log `rate_limited`, rotate on suspicion |
| Privacy | Log reader | Learn room ids or chat from logs | Field allowlist, `roomHash`, hygiene E2E test, A4 verification |
| Supply chain | Malicious dependency or action | Code in extension or CI | Dependabot PRs, SHA pinned actions, scanners, no new dependencies in this plan, release checksums |
| Release integrity | Compromised release | Ship an extension with broader permissions | Manifest policy check in CI and again in the release workflow, tag to version equality |
| Alert channel | Anyone | Spoof or flood alert issues | Issues created by Actions with `GITHUB_TOKEN` only; evaluator deduplicates by alert id |

### 8.3 Sensitive data

Chat text, names, tokens, URLs and IP addresses stay out of logs and metrics. `memberId` is random per room, `roomHash` is salted. Metrics hold no names. The probe uses fixed names `probe-a` and `probe-b` and sends no personal data. GDPR posture unchanged (parent 8.3).

### 8.4 Review process

PR 17j runs the `security` reviewer on the whole delta and lists assets, attackers, attacks and controls in its description, as required by the security rules. The same reviewer is also run on 17a, 17k, 17l and 17m because they touch workflows and integrations.

---

## 9. Observability

This plan builds the pipeline; section 12 lists what only the owner can switch on.

* **Logs:** section 6.1. A `do.wake` line lets operators and tests see hibernation and restarts.
* **Metrics:** section 6.3. Golden signals: latency (`http`, `control`), traffic (`http`, `hello`, `ws_close`), errors (`http` 5xx, `hello` fail, `ws_close` abnormal codes, `rate_limited`), saturation (members online from `hello`, room count from `room`). Domain quality: `sync_interval`, `join_to_in_sync`, `wait`.
* **Traces:** `requestId` from Worker to Durable Object (`ws.open`), `connId` per socket afterwards. Distributed tracing beyond that stays deferred.
* **Alerts (`ops/alerts.json`), symptom based, owner Etrit:**

| Id | Condition | Window | Min samples |
|---|---|---|---|
| `hello_failure_rate` | failed hellos over 2 percent | 10 min | 20 |
| `control_lead_p95` | p95 `control` lead over 400 ms | 15 min | 30 |
| `http_5xx_rate` | 5xx over 1 percent | 10 min | 50 |
| `abnormal_close_spike` | close codes other than 1000, 1001, 4403, 4404, 4423 over 3 times the previous 24 hour rate | 10 min | 30 |
| `sync_quality` | share of `sync_interval` time outside `in_sync` over 25 percent for HTML5 style clients (`web`) | 15 min | 50 |
| `join_to_in_sync_p95` | p95 over 2,000 ms | 30 min | 20 |
| `probe_failed` | the probe workflow fails (opened by the probe itself) | each run | n/a |

  The exact SQL (ClickHouse flavored Analytics Engine dialect, weighted by `_sample_interval`) is written and checked against the live dataset in the first owner session; the repo ships the definitions and a stubbed test. Quota alerts (Cloudflare daily request share, LiveKit minutes) are dashboard notifications, owner actions.
* **Dashboards:** none built. The SQL in `ops/alerts.json` is the starting point.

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
| J6 A silent blackholed host is removed after the sweep deadline and host passes to another member | F1 | 17j |
| J7 100 rooms of 8 under steady load, a join storm and a reconnect storm: no lost fan out, all members back | R4 | 17i |
| J8 Log hygiene: with real traffic containing unique marker names and chat text, no log line contains them, the room id or any token; `roomHash` matches the expected HMAC | R5 | 17c |
| J9 Metrics: the echoed data points for a scripted session contain the expected events and dimensions | R6 | 17d |
| J10 The probe passes against the local stack on every PR | R7 | 17l |
| J11 Alert evaluator against a stub SQL API: breach opens, recovery closes, low sample count is silent, API failure raises its own alert | R7 | 17k |

### 10.2 Unit tests (pure logic only)

Logger field allowlist and `roomHash`; sweep deadline calculation; manifest policy and budget comparison; alert decision function; release tag to version parsing. All under `workers/room/test/` or `scripts/test/` (one line addition to `vitest.config.ts` include).

### 10.3 Determinism rules for the new suites

* Wait on observable signals: log lines (polling the captured worker log), UI state through web first assertions, protocol messages. Never `waitForTimeout`.
* The fault proxy is controlled synchronously from the test; its modes are explicit, not time based.
* Chaos and load projects run in serial, in their own Playwright projects, so wall clock sensitive assertions are not distorted by parallel browsers (same reasoning as the existing `perf` project).
* Hibernation timing is not assumed (A1); the test fails with a clear message if no wake line appears within 45 s, which would mean the assumption is wrong and the test needs to change, not be skipped.

---

## 11. Delivery plan

Branch type `chore`, `feat` or `ci` per PR, each from an up to date main, each reviewed by `reviewer` plus the agents `git.md` selects. Sizes are estimates of changed lines including tests and docs. Order matters only where a dependency is stated.

| PR | Title | Depends on | Size |
|---|---|---|---|
| 17a | `ci: secret scanning, static analysis, dependency updates` | none | about 150 |
| 17b | `ci(extension): bundle budgets and release manifest policy` | none | about 330 |
| 17c | `feat(room): structured logs with roomHash and ready checks` | none | about 380 |
| 17d | `feat(room): Analytics Engine metrics derived from server signals` | 17c | about 340 |
| 17e | `test: chaos harness and connection fault journeys` | 17c (worker log capture) | about 380 |
| 17f | `test: worker restart and hibernation journeys` | 17c, 17e | about 300 |
| 17g | `test(extension): service worker eviction journey` | none | about 200 |
| 17h | `test: performance traces and budgets` | none | about 300 |
| 17i | `test: load project and nightly workflow` | 17c | about 380 |
| 17j | `fix(room): security review findings and threat model update` | 17e, 17f, 17i | about 390 |
| 17k | `feat(ops): alerts as code and evaluator workflow` | 17d | about 350 |
| 17l | `feat(ops): synthetic probe and scheduled workflow` | none | about 260 |
| 17m | `ci(extension): release pipeline for extension zips` | 17b | about 280 |
| 17n | `docs: store preparation, runbooks, manual verification, owner checklist` | all | about 350, docs only |

### 17a `ci: secret scanning, static analysis, dependency updates`

Scope:
* `.github/workflows/security.yml` with jobs `secrets` (full history checkout, gitleaks release binary at a pinned version, checksum verified in the job, `--redact`), `codeql` (`if: github.event.repository.private == false`, JavaScript and TypeScript, pinned action SHA, `security-events: write` on that job only), `semgrep` (`if: github.event.repository.private == true`, container pinned by digest, `--error`, metrics off, registry rule sets for TypeScript and OWASP top ten). Triggers: pull request, push to main, weekly schedule.
* `.gitleaks.toml` allowlist limited to the placeholder values in `.dev.vars.example` (`devkey`, `secret`) by path and exact regex, nothing broader.
* `.github/dependabot.yml`: `npm` (covers the pnpm workspace and lockfile) and `github-actions`, weekly, grouped, with a limit on open PRs.
* Add `security` jobs to the list of required checks (owner action, section 12).

Acceptance:
* The workflow is green on the PR itself.
* Evidence in the PR description that gitleaks fails on a canary secret in a scratch branch (link, not merged).
* No existing finding is waived silently: any finding at high or critical is either fixed in this PR or listed with an issue.
* Workflow permissions default to read only; every third party action is pinned to a SHA with the version in a comment.

Tests: this is configuration. Proof is the canary run, the green run, and `actionlint` passing locally if available (no new dependency; skipped if absent and noted).

### 17b `ci(extension): bundle budgets and release manifest policy`

Scope:
* `scripts/lib/extension-policy.mjs` (pure): `checkManifest(manifest, ctx)` and `checkBudgets(sizes, budgets)`.
* `scripts/check-extension.mjs`: reads an unpacked build directory, gzips every JS file with Node's `zlib`, compares to `apps/extension/budgets.json`, applies the manifest policy, scans built JS for `localhost`, `127.0.0.1`, `eval(` and `new Function(` (with an explicit measured allowlist if a library legitimately contains one, each entry commented), prints a table, exits non zero on violation. A second mode checks the web `dist` against `apps/web/budgets.json` (ADR 0005).
* Manifest policy: `permissions` equal `["storage"]`; no `host_permissions`, no `optional_host_permissions`, no `externally_connectable`; every content script match is `https` and belongs to the site registry plus the declared app origins (`SITE_MATCHES` from `apps/extension/src/sites.ts` is the single source); no `<all_urls>`, no `*://*/*`, no `http:`; no custom `content_security_policy` weakening; `minimum_chrome_version` at least 116 (added to `wxt.config.ts` as ADR 0007 already requires); version equals `apps/extension/package.json`.
* Budgets: first run measures current sizes and sets each budget to measured plus about 10 percent, never above the ADR numbers. If a bundle already exceeds the ADR number, the PR says so and either fixes it or proposes an ADR amendment for Etrit's approval.
* `ci.yml` `checks` job gains: build the store variant with `WXT_APP_ORIGINS=https://watchroom.example`, run the check. Expected added time under 40 s.

Acceptance: a PR that adds `<all_urls>`, a localhost match, `cookies`, or inflates `player.js` past budget fails CI; the current tree passes; the printed table shows each bundle's gzip size against its budget.

Tests: unit table tests for the two pure functions (good manifest accepted; each violation rejected with a named reason; budget boundary at exactly the limit and one byte over). The existing E2E manifest test stays as the runtime check on the E2E build.

### 17c `feat(room): structured logs with roomHash and ready checks`

Scope:
* `logger.ts`, `roomHash`, replace `log` call sites, new events from 6.1 including `do.wake`, requestId to the DO, `service` split into `room-worker` and `room-do`.
* `config.ts`: `ENVIRONMENT`, `LOG_SALT` validation helpers; `/health/ready` per 7.1.
* `.dev.vars.example` gains `LOG_SALT` (placeholder) and `ENVIRONMENT=local`.
* Test harness: `scripts/serve-test-worker.mjs` wraps `wrangler dev`, writing output to `test-logs/worker.log` (gitignored; not under `test-results`, which Playwright clears), and `playwright.config.ts` `webServer.command` calls it with the same flags as today.
* Verify assumption A4 and record the outcome (disable invocation logs if the platform allows, else document).

Acceptance: J8 passes; no line in the captured log contains the room id, claim token, member token, a unique chat marker, a unique display name marker or a media URL; each room's lines carry one stable `roomHash` equal to the test's own HMAC; `ws.close` lines carry the close code; readiness returns 503 with `ENVIRONMENT=production` and a short `CREATE_CODE`.

Tests: API E2E `tests/api/logging.spec.ts` (J8), API E2E for readiness variants through the managed worker fixture introduced in 17e if merged first, otherwise through a unit test of the pure readiness decision function and one E2E on the default server; unit tests for the allowlist and HMAC.

### 17d `feat(room): Analytics Engine metrics derived from server signals`

Scope: `metrics.ts`, `analytics_engine_datasets` binding in `wrangler.jsonc` (binding `METRICS`, dataset `watchroom_metrics`), emission points for every event in 6.3 (HTTP middleware in `index.ts`; `room.ts` at hello, control, wait, close, status class change, rate limit), `METRICS_ECHO` for tests, documentation of the schema in `docs/ops/metrics.md`.

Acceptance: J9 passes; emission never throws (a missing binding is a no op); the number of data points per Durable Object invocation stays well under 250; no blob carries a name, token, URL or room id.

Tests: API E2E reads echoed data points from the worker log for a scripted session (create, two members, play, buffer wait, chat flood to trigger `rate_limited`, close) and asserts events, dimensions and value ranges. Unit test for the sync class interval accounting (pure).

### 17e `test: chaos harness and connection fault journeys`

Scope: `tests/fixtures/chaos.ts` (`ChaosProxy` on `node:net`: `pass`, `severAll()`, `blackhole(true|false)`, `refuse(true|false)`, connection counters), a Playwright project `chaos` (serial, own projects entry, included in default `pnpm test:e2e`), UI journeys J1 and J2, API journeys for abrupt sever with resume (same `memberId`, state intact, others saw leave then return), and host severed past the grace period (host handover) for FIN and RST closes.

Acceptance: J1 and J2 pass repeatedly (ten consecutive local runs, no retries needed); after recovery inter viewer offset p95 is within the existing sync budget; no new test uses a fixed sleep.

Tests: the journeys are the deliverable. The blackhole variant is intentionally excluded here (it needs F1 and lands with 17j).

### 17f `test: worker restart and hibernation journeys`

Scope: `tests/fixtures/worker.ts` (`ManagedWorker`: spawn `wrangler dev` on a separate port with `--persist-to` in a temp dir and the standard test vars, capture its log, `stop()`, `restart()`, wait for `/health/live`), journeys J3 and J4, plus alarm survival (an idle expiry configured short still fires after a restart).

Acceptance: J3 and J4 pass. If A1 or A2 is false, the PR reports the measured behavior and the tests are changed to what the runtime really guarantees, with the reason, in agreement with Etrit; they are not skipped.

Tests: the journeys. Uses `do.wake` from 17c as the observable signal.

### 17g `test(extension): service worker eviction journey`

Scope: spike for A3 (candidate mechanisms: `ServiceWorker.stopWorker` after enabling the domain and capturing the version id, or `Target.closeTarget` on the worker target). `tests/extension/eviction.spec.ts` implements J5 on the YouTube fixture.

Acceptance: video position advances continuously through each eviction (sampled), the host sees the guest online again within the reconnect budget each time, a later host pause reaches the guest, binding survives (it lives in `storage.session`). The PR states which mechanism worked.

Tests: the journey, three evictions in one run.

### 17h `test: performance traces and budgets`

Scope: `tests/e2e/perf.spec.ts` tagged `@perf` (runs in the serialized project). Two scenarios: web player party of two for the soak window, extension fixture page for the soak window. A `PerformanceObserver` for `longtask` is installed with `addInitScript` before navigation; `Performance.getMetrics` through CDP gives task time deltas; a Chromium trace (`Tracing.start` through a CDP session) is written under `test-results/traces` and uploaded as an artifact. Window defaults to 120 s, `PERF_SOAK_MS=600000` for the 10 minute release run (manual `workflow_dispatch` input).

Acceptance: fewer than 5 long tasks over 50 ms and main thread task time under 1 percent on the extension fixture; the web player scenario records numbers and gates on long tasks only until a baseline exists. Thresholds are set from the first measured run with headroom and written in the test next to the measurement.

### 17i `test: load project and nightly workflow`

Scope: `tests/load/fleet.ts` (virtual member built on `TestClient`), `tests/load/scenarios.spec.ts` (steady, join storm, reconnect storm), a `load` project present only when `LOAD=1`, `pnpm test:load`, `.github/workflows/load.yml` (nightly and manual, uploads `load-report.json`), and a small always on fan out test in the API project (5 rooms of 8, 10 s) so a basic regression is caught on every PR. The report holds p50, p95, p99 of `ctl` fan out latency (sender clock to receiver arrival, same machine), lost messages, close codes histogram, rate limit hits, error log line count, and on Linux the workerd process CPU seconds and RSS sampled from `/proc`.

Acceptance: zero lost `state` messages, revisions strictly increasing per room at every receiver, every reconnect storm member returns with the same `memberId`, zero `error` log lines, p99 below a first calibration value written in the test (initially 500 ms; replaced by measured value plus margin after the first three nightly runs). Result is documented as a regression gate, not capacity.

### 17j `fix(room): security review findings and threat model update`

Scope: findings F1 to F6 and F8, F11, F12 handling, each starting with a failing test: blackhole host handover (J6), connection cap, oversized body, 500 problem shape and logging, floating promise helper, byte length frame limit, readiness with short `CREATE_CODE`, CSP. F7, F9, F10 recorded as accepted with rationale. Updates parent section 8 threat table with section 8.2 of this document. Runs the `security` reviewer.

Acceptance: J6 passes; each fix has a test that failed before it; threat model table merged; PR description lists assets, attackers, attacks, controls.

### 17k `feat(ops): alerts as code and evaluator workflow`

Scope: `ops/alerts.json`, `scripts/lib/alerts.mjs` (pure decision function), `scripts/ops/evaluate-alerts.mjs` (reads definitions, POSTs SQL to the Analytics Engine SQL API at `https://api.cloudflare.com/client/v4/accounts/<account_id>/analytics_engine/sql` with a bearer token, applies min samples, opens or comments or closes an issue labelled `alert` through `gh`), `.github/workflows/alerts.yml` (cron every 15 minutes, `if: vars.CF_ACCOUNT_ID != ''`, `issues: write` only), `--dry-run` and `--endpoint` flags for tests, `docs/ops/alerts.md` runbook entries.

Acceptance: J11 passes; the workflow is skipped while `CF_ACCOUNT_ID` is unset; an API failure or a malformed answer produces an `alert` issue titled for the evaluator itself (fail loudly, not silently green).

Tests: unit tests for the decision function (breach, recovery, insufficient samples, dedupe); API E2E against a local stub SQL server (third party boundary mock, allowed by `testing.md`) running the real script in dry run mode.

### 17l `feat(ops): synthetic probe and scheduled workflow`

Scope: `tests/probe/probe.spec.ts` per 7.4, a `probe` Playwright project that runs against the local stack in every PR (J10) and against `PROBE_URL` when set, `playwright.probe.config.ts` without a web server for the scheduled run, `.github/workflows/probe.yml` (cron every 5 minutes, `if: vars.PROBE_URL != ''`, `issues: write`, opens one issue per outage and closes it on recovery).

Acceptance: J10 passes in CI; the scheduled job is skipped while `PROBE_URL` is unset; a deliberately wrong URL in a manual run produces a failure naming the failed step; creation code is read from a secret and never printed.

### 17m `ci(extension): release pipeline for extension zips`

Scope: single version source (`wxt.config.ts` reads `package.json`; `player.content.ts` reads `browser.runtime.getManifest().version`), Firefox `data_collection_permissions` and a gecko id taken from configuration (placeholder rejected by the policy check on release), `scripts/release-version.mjs` (pure tag parsing and equality check), `.github/workflows/release-extension.yml` on tags `ext-v*` and manual dry run: verify tag equals version, require repository variable `APP_ORIGIN`, build Chromium and Firefox store variants, run `check-extension`, `wxt zip` for both plus sources, `SHA256SUMS`, then create the release (`contents: write` on that job only). The dry run uploads artifacts instead. Optional provenance attestation noted but off (private repositories need an enterprise plan).

Acceptance: dry run on the PR produces three zips and checksums; zip contents equal the unpacked output; a tag that does not match the version fails before building; the build is reproducible at file level (two builds give identical file hashes, reported in the dry run summary).

### 17n `docs: store preparation, runbooks, manual verification, owner checklist`

Scope: `docs/release/store_prep.md` (Chrome Web Store and AMO requirements as researched, permission justifications drawn from the manifest policy, listing assets, privacy disclosures, review timing risk), `docs/ops/runbook.md` (each alert, probe failure, rollback pointers), `docs/manual/site_verification.md` (checklist per site, offset measurement method), `docs/ops/owner_checklist.md` (section 12 in executable form), README links. Final item: update this document's status and the parent plan table.

Acceptance: every owner action has an exact command or console path and the verification step that proves it worked.

---

## 12. Owner action list (needs Etrit)

Do these after the PRs merge. None is needed to merge them.

### 12.1 GitHub

1. Decide repository visibility (section 13, Q1). If public, enable GitHub secret scanning and push protection and private vulnerability reporting (all free). If private, note they require Advanced Security.
2. Branch protection on main: add the new checks as required (`security / secrets`, `security / codeql` or `security / semgrep`, and the existing `checks` and `e2e`).
3. Repository variables: `PROBE_URL`, `PROBE_ORIGIN`, `CF_ACCOUNT_ID`, `APP_ORIGIN` (the final app origin, used by the extension release).
4. Repository secrets: `PROBE_CREATE_CODE`, `CF_ANALYTICS_TOKEN` (Account Analytics Read only).
5. Create the label `alert`. Choose where issue notifications go (watch settings or email).
6. Confirm Actions scheduled workflows are enabled. GitHub disables schedules in repositories with no activity for 60 days; the probe's own issue activity does not prevent that, so a commit or a manual run every two months is needed (or accept).

### 12.2 Cloudflare (needs the account)

1. Create or choose the account and plan (parent open question 3). Check that Analytics Engine is available on the chosen plan and its free allowance (not verified here).
2. Create two API tokens: deploy (plan item 5b) and read only analytics (item 4 above).
3. Set Worker secrets per environment: `LOG_SALT` (32 or more random characters), `CREATE_CODE` (16 or more random characters), LiveKit credentials. Set var `ENVIRONMENT`.
4. After the first deploy, run the SQL in `ops/alerts.json` against real data once and correct dialect errors; set thresholds from a week of observed values.
5. Dashboard notifications for platform usage at 70 percent of the daily request quota (parent section 9). Confirm which notification types exist for Workers on the chosen plan.
6. Check whether Workers Logs can omit invocation request paths (assumption A4); set it if possible.
7. Decide log retention you are comfortable with.

### 12.3 LiveKit

Usage alert at 80 percent of monthly minutes (parent section 9).

### 12.4 Stores and identity

1. Domain decision (parent open question 1), then set the extension gecko id and `APP_ORIGIN`.
2. Chrome Web Store developer registration (one time fee) if unlisted distribution is chosen; AMO developer account for a signed unlisted Firefox build.
3. Host a privacy policy page, supply screenshots (`docs/release/store_prep.md` lists sizes).
4. Run the manual verification checklist with real accounts on each site before telling friends adapters are reliable.

---

## 13. Open questions for Etrit

1. **Is the repository public or private?** Resolved 2026-12-10: the repository is private (`gh repo view`), so Semgrep CE runs and GitHub secret scanning is not free; gitleaks covers it. The run time switch stays, so making the repository public later needs no change.
2. **Probe volume.** A probe every 5 minutes leaves about 288 idle rooms per day that expire after 24 hours. Cost is small but not zero. Acceptable, or prefer every 15 minutes?
3. **Metrics without the `tel` message.** Accept server derived sync metrics now (no drift histogram while in sync), and revisit `tel` only if the data proves too coarse? (Recommended yes.)
4. **Firefox smoke test.** Parent section 11 promises a `web-ext` smoke test for Firefox. It needs a new dev dependency (`web-ext`, MPL 2.0, maintained by Mozilla) and Firefox in CI. This plan defers it because of the no new dependency preference. Add it as a later PR, or accept manual Firefox coverage only?
5. **Nightly CI minutes.** The load and soak workflows run nightly. Fine for your Actions quota, or manual dispatch only?
6. **Extension origin pinning (F10).** Defer until the distribution channel fixes the extension id, as proposed?

Decisions already taken by this design that you may want to veto: hashing the Durable Object id instead of the room id for `roomHash`; dead peer closing after 45 s of silence; connection cap of 32 per room; dropping `ws:` from the production CSP.

---

## 14. Failure modes of the hardening work itself

| Failure | Detection | Handling |
|---|---|---|
| `LOG_SALT` missing or short outside local | Startup validation and `/health/ready` 503 | Deploy smoke test fails; logs omit `roomHash` rather than log an unsalted value |
| Analytics Engine binding absent or write throws | Wrapped in try and catch | Metrics no op; one `warn` per minute; product unaffected |
| Metrics volume sampled | AE samples under load | Queries weight by `_sample_interval`; alerts use `minSamples` |
| Alert evaluator broken (token expired, SQL error) | Non 200 or unparsable answer | Opens an issue about the evaluator itself, so silence never means healthy |
| Probe false positive (runner network) | Single failure | Issue opened only after two consecutive failures; recovery closes it |
| Probe rooms accumulate | Count in `room` metric | 24 hour idle expiry; cadence is an owner choice |
| Chaos tests flaky because of timing | Failure repeats on rerun | Fix root cause per `testing.md`; assertions poll observable state; no retries added |
| Local runtime differs from Cloudflare (hibernation timing, persisted alarms) | A1, A2 spikes | Tests assert guarantees, not timings; real behavior re checked on staging (section 15) |
| Load numbers mistaken for capacity | Report header | Report labels results as regression gate on a shared runner |
| Budgets too tight and flaky | A PR fails with a small delta | Budgets are byte exact on built output (deterministic); change them in the same PR with a stated reason |
| Scanner false positives | Failing security job | Narrow allowlist with comment and reviewer sign off; never a blanket ignore |
| Release built from wrong origin | `APP_ORIGIN` unset or localhost in bundle | Release fails before zipping; policy check scans bundles |
| Dead peer sweep closes a live but throttled tab | Background tab timers throttled to one per minute | Deadline is 45 s only for connections that sent nothing, and clients keep pinging every 10 s through the extension relay and web client (audible or not, WebSocket activity wakes timers within the throttle limit); measured in the chaos suite with a hidden tab case before merge; if a hidden tab misses the deadline the deadline rises to 90 s |

---

## 15. Deferred

* Staging and production deploy, smoke test workflow, manual approval gate, rollback drill (plan item 5b). The first staging deploy should rerun the load and chaos suites against Cloudflare's runtime and replace the local numbers.
* Real capacity statement, DO CPU and memory on Cloudflare hardware.
* `tel` client telemetry, drift histograms, seek counters (ADR 0014).
* Workers Rate Limiting binding for per IP limits (F7), pinned extension origins (F10).
* Firefox `web-ext` smoke test (question 4).
* Committed `docs/api/openapi.json` generated from Zod (parent 6.1 promises it; not present at 96a4cc5). Not hardening, but noted so it is not forgotten.
* Crash reporting (Sentry), formal SLOs, on call, dashboards, tracing beyond request id.
* Build provenance attestations for releases.
* Store submission itself, legal review (parent 16).
