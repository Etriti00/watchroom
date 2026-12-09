# ADR 0001: pnpm monorepo with a shared pure sync core

Status: Proposed (2026-12-09)

## Context

Watchroom has four deployable or shippable parts: a web app, a browser extension, a Cloudflare Worker with a Durable Object, and (later) possibly more clients. All of them must agree exactly on the wire protocol and on the playback math. If the Durable Object computes "expected position" one way and a client computes it another way, viewers drift and the product fails at its one job.

## Decision

One repository, pnpm workspaces:

* `apps/web`, `apps/extension`, `workers/room` (deployables)
* `packages/protocol` (Zod schemas, inferred types, limits, protocol version; the single source of truth for messages)
* `packages/sync-core` (pure TypeScript, no DOM, no I/O: clock offset estimation, expected position, control reducer, lead time computation, drift controller, buffering policy, and a session orchestrator that talks to injected `Clock`, `Scheduler` and `PlayerAdapter` ports)

The Durable Object imports the same reducer and policy functions that clients use. Dependencies point inward: `sync-core` imports nothing from apps; `protocol` imports only Zod.

## Alternatives considered

* **Separate repositories per app.** Rejected: the protocol would need publishing and version pinning for a team of one, and cross cutting changes could not be a single reviewed PR.
* **Duplicate the math in the server and the clients.** Rejected: violates one source of truth; guaranteed divergence.
* **Turborepo or Nx on top of pnpm.** Deferred: pnpm `--filter` and `-r` are enough for six packages. Revisit if CI time exceeds the 10 minute target.

## Consequences

* The pure core is unit testable with a fake clock and fake players, including multi client simulations, which fits the "unit tests only for pure logic" rule.
* A protocol change touches one package and shows up as a contract change in the PR diff.
* The extension bundle must tree shake `sync-core` carefully so the content script stays small (budget in the design doc).
* Release of the extension is decoupled from the Worker, so protocol compatibility windows are mandatory (see ADR 0004).
