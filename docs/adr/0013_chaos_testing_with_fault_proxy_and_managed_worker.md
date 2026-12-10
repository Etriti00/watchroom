# ADR 0013: Chaos testing with a TCP fault proxy and a managed, restartable worker process

Status: Proposed (2026-12-10)

## Context

The parent design (section 7) lists failure behavior for socket drops, Durable Object restarts and extension service worker eviction, but the MVP suite has no test that causes any of them. We need repeatable tests that cause real faults against the real stack, without adding code to the production artifact that exists only to be attacked by tests. Testing rules forbid mocking our own code.

## Decision

Faults are injected between the client and the system, or by controlling the process, never inside the Worker or Durable Object:

* **`ChaosProxy`** (`tests/fixtures/chaos.ts`): a small `node:net` TCP proxy in front of `wrangler dev`. Browsers and `TestClient` connect to the proxy. Modes: pass through, sever all connections (abrupt close), blackhole (keep connections open, forward nothing, simulating a vanished peer), refuse new connections. It forwards bytes unchanged, so `Host` and `Origin` checks behave as in production.
* **`ManagedWorker`** (`tests/fixtures/worker.ts`): spawns a second `wrangler dev` on its own port with `--persist-to` in a temporary directory and the standard test settings, captures its log, and can stop and restart it. A restart reproduces a Durable Object eviction with a real storage reload, and exercises alarm persistence.
* **Hibernation** is observed, not forced: the Durable Object constructor logs `do.wake`; the test idles the room and polls for a second `do.wake` for the same `roomHash`. No fixed sleep.
* **Extension service worker eviction** uses a CDP session from Playwright to stop the extension's worker (mechanism confirmed by a spike in PR 17g).
* Chaos journeys run in their own serial Playwright project.

## Alternatives considered

* **Test only hooks in the Worker or Durable Object** (for example an endpoint that drops all sockets). Rejected: dead code in the production artifact, tests the hook rather than the platform, and a misconfigured environment could expose it.
* **Mocking WebSocket in the client.** Rejected: proves nothing about the real server, runtime or relay.
* **A chaos tool (Toxiproxy, Pumba) in containers.** Rejected for now: a new tool and container dependency for fault types a 100 line proxy covers; revisit if latency shaping or bandwidth limits become necessary.
* **Chaos only on a deployed staging environment.** Rejected as the only layer: no account exists, and PR time feedback is the goal. Staging reruns are listed as a follow up after the first deploy.

## Consequences

* No production code changes are needed for chaos testing itself.
* The local runtime is not Cloudflare's. Hibernation timing and alarm persistence are assumptions (A1, A2 in the design) checked by spikes; tests assert guarantees, not timings.
* Tests that need the blackhole mode depend on the dead peer fix (finding F1) and land with it.
* A second wrangler process increases local test time by its start up (a few seconds) for the restart journeys only.
