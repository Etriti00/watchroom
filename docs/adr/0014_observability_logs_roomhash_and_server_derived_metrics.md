# ADR 0014: Structured logs with a derived roomHash, and Analytics Engine metrics derived from server signals

Status: Proposed (2026-12-10)

## Context

Parent section 10 requires structured JSON logs with `roomHash`, metrics for the golden signals and sync quality, and a client `tel` message feeding drift histograms. At main 96a4cc5 the logger (`workers/room/src/util.ts`) emits `service: "room"` and no correlation fields, there is no metrics code, and `tel` was never added to the protocol. The platform offers Workers Logs and Workers Analytics Engine (write with `writeDataPoint`, up to 20 blobs, 20 doubles and one index of at most 96 bytes per point, 250 points per invocation, three months retention, query through an SQL API with an Account Analytics Read token).

## Decision

**Logs.** A `Logger` with a compile time and runtime allowlist of field names (section 6.1 of the hardening design). Services are named `room-worker` and `room-do`. Correlation uses `requestId` (forwarded to the Durable Object for `ws.open`), `connId`, `memberId` and `roomHash`. Tokens, chat, names, URLs, IP addresses and room ids cannot be logged because the type does not allow the keys and the runtime strips unknown ones.

**`roomHash`** is `hex(HMAC_SHA256(LOG_SALT, doIdString))` truncated to 16 hex characters, where `doIdString` is the Durable Object id string. The Worker obtains it with `idFromName(roomId).toString()` and the Durable Object with `ctx.id.toString()`; both sides compute the same value, no state is stored, and the Durable Object never needs the invite id. This deviates from the parent text (HMAC over the room id) while keeping the property that matters: a log reader cannot recover the invite id, and hashes are not linkable across deployments with different salts.

**Metrics.** A `Metrics` interface with an Analytics Engine implementation, a no op implementation when the binding is absent, and an echo wrapper (`METRICS_ECHO=1`, tests only) that also logs each point so E2E tests can assert on emissions without a Cloudflare account. All metrics derive from signals the server already sees: HTTP status and latency, hello outcome, close codes, control lead, wait durations, rate limit hits, and time per sync class from `status` messages, plus join to in sync time. Index is `roomHash` so sampling is fair per room.

**No `tel` message in this plan.** Drift histograms of in sync clients and client side seek counters are not available. Accepted for the private audience.

## Alternatives considered

* **Add `tel` now.** Exact client data, but a protocol addition touching sync core, client, extension and Durable Object, with the extension's slow release cycle and a new server to client compatibility surface. Disproportionate for hardening; revisit if server derived data cannot explain a real sync complaint.
* **Hash the room id with a plain SHA 256.** The id space is large but the hash would be linkable across environments and not keyed; HMAC with a salt is what the parent specified.
* **Logs only, no Analytics Engine.** Workers Logs cannot compute percentiles or drive alerts.
* **Third party metrics (Datadog, Grafana Cloud).** Cost, an account, and an SDK dependency; not justified for a private tool.
* **Passing the room id to the Durable Object to hash it there.** Needs the id stored or forwarded on every request; the Durable Object id string already identifies the room and is available without storage.

## Consequences

* Without `LOG_SALT` outside local, `/health/ready` fails and `roomHash` is omitted rather than logged unsalted.
* Metric queries must weight by `_sample_interval`; alerts use minimum sample counts because private traffic is small.
* No drift histogram while a client is in sync; the headline "time in sync" and "join to in sync" metrics are still available.
* Local tests cannot read Analytics Engine storage; they rely on the echo path. The first deployed environment must verify the real dataset once (owner action).
* Workers Logs invocation logs may still record request paths containing room ids (assumption A4); verified in PR 17c and documented either way.
