# ADR 0013: Chaos testing with a TCP fault proxy and a managed, restartable worker process

Status: Proposed (2026-12-10), revised after review round 2

## Context

The parent design (section 7) lists failure behavior for socket drops, Durable Object restarts and extension service worker eviction, but the MVP suite has no test that causes any of them. We need repeatable tests that cause real faults against the real stack, without adding code to the production artifact that exists only to be attacked by tests. Testing rules forbid mocking our own code.

## Decision

Faults are injected between the client and the system, or by controlling the process, never inside the Worker or Durable Object:

* **`ChaosProxy`** (`tests/fixtures/chaos.ts`, PR 17e): a small `node:net` TCP proxy in front of `wrangler dev`. Browsers, `TestClient` and the probe script connect to the proxy. Modes: pass through, sever all connections (abrupt close), blackhole (keep connections open, forward nothing, simulating a vanished peer), refuse new connections. It forwards bytes unchanged, so `Host` and `Origin` checks behave as in production. The blackhole mode is built in 17e and first used by the dead peer fix (17j1), because a silent peer is only a meaningful test once the server can detect it. The refuse mode is also used by the probe failure test (17l) and the connection limit refill test (17j2).
* **`ManagedWorker`** (`tests/fixtures/worker.ts`, PR 17f): spawns a second `wrangler dev` on its own port with `--persist-to` in a temporary directory and chosen `--var` flags, captures its log, and can stop and restart it. A restart reproduces a Durable Object eviction with a real storage reload, and exercises alarm persistence. It is also how the production environment gate is tested end to end (`--var ENVIRONMENT:production`), since the default test server always runs as local.
* **Hibernation** is observed, not forced: the Durable Object constructor logs `do.wake`; tests idle the room and poll for a further `do.wake` for the same `roomHash`. No fixed sleep. The dead peer test (J6b) keeps its surviving client's ping cadence below the test's silence deadline and above the locally measured hibernation idle time, and accepts any wake in the window, whether caused by a ping or by the sweep alarm. The local idle time is measured by a spike at the start of 17j1.
* **Extension service worker eviction** uses a CDP session from Playwright to stop the extension's worker (mechanism confirmed by a spike in PR 17g).
* Chaos journeys run in their own serial Playwright project. Estimated added CI time is 4 to 4.5 minutes on the `e2e` job; 17e measures it, and if the job then passes 15 minutes the project moves to a parallel job.

## Alternatives considered

* **Test only hooks in the Worker or Durable Object** (for example an endpoint that drops all sockets). Rejected: dead code in the production artifact, tests the hook rather than the platform, and a misconfigured environment could expose it.
* **Mocking WebSocket in the client.** Rejected: proves nothing about the real server, runtime or relay.
* **A chaos tool (Toxiproxy, Pumba) in containers.** Rejected for now: a new tool and container dependency for fault types a 100 line proxy covers; revisit if latency shaping or bandwidth limits become necessary.
* **Chaos only on a deployed staging environment.** Rejected as the only layer: no account exists, and PR time feedback is the goal. Staging reruns are listed as a follow up after the first deploy.

## Consequences

* No production code changes are needed for chaos testing itself; the only runtime additions are the `do.wake` log line and local only timer overrides that are ignored outside local (design section 6.5).
* The local runtime is not Cloudflare's. Hibernation timing and alarm persistence are assumptions (A1, A2 in the design) checked by spikes; tests assert guarantees, not timings.
* A second wrangler process increases local test time by its start up (a few seconds per start) for the restart journeys only.
* Actions minutes are a real cost on a private repository; the chaos project is included in the default run only because its measured cost is small (design section 2.4 and 2.5).
