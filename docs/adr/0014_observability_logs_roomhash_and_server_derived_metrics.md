# ADR 0014: Structured logs with a derived roomHash, and Analytics Engine metrics derived from server signals

Status: Proposed (2026-12-10), revised after review round 2

## Context

Parent section 10 requires structured JSON logs with `roomHash`, metrics for the golden signals and sync quality, and a client `tel` message feeding drift histograms. At main 96a4cc5 the logger (`workers/room/src/util.ts`) emits `service: "room"` and no correlation fields, there is no metrics code, and `tel` was never added to the protocol. The platform offers Workers Logs and Workers Analytics Engine (write with `writeDataPoint`, up to 20 blobs, 20 doubles and one index of at most 96 bytes per point, 250 points per invocation, three months retention, query through an SQL API with an Account Analytics Read token). Workers Logs also records invocation logs, which include the request URL; for the WebSocket route that URL contains the room id, a bearer invite.

## Decision

**Logs.** A `Logger` with a compile time and runtime allowlist of field names (design section 6.1). Services are named `room-worker` and `room-do`. Correlation uses `requestId` (forwarded to the Durable Object for `ws.open`), `connId`, `memberId` and `roomHash`. Tokens, chat, names, URLs, IP addresses (raw or as the hashed source key) and room ids cannot be logged because the type does not allow the keys and the runtime strips unknown ones. Enumerated fields (`reason`, `where`) are enums, not free strings.

**Errors are logged without their message.** The `error` event carries a fixed `where` code, `err.name`, and stack frame lines only. The stack is built by first removing the exact `String(err)` prefix from `err.stack` (which holds the name, the message and any extra lines of a multi line message), then keeping only the remaining lines that start with `at`; a stack that does not start with `String(err)` is dropped entirely. Exception messages can quote user input (JSON parse errors quote the input, validation errors echo values, fetch errors include URLs), and filtering lines by pattern alone would still let a message line shaped like a stack frame through.

**Platform invocation logs are disabled** (`observability.logs.invocation_logs: false` in `wrangler.jsonc`, field present in the installed wrangler schema), with a unit test that parses the config and also asserts that no `vars` block sets `ENVIRONMENT`. The first deploy verifies the effect on real logs.

**`roomHash`** is `hex(HMAC_SHA256(LOG_SALT, doIdString))` truncated to 16 hex characters, where `doIdString` is the Durable Object id string. The Worker obtains it with `idFromName(roomId).toString()` and the Durable Object with `ctx.id.toString()`; both sides compute the same value, no state is stored, and the Durable Object never needs the invite id. This deviates from the parent text (HMAC over the room id) while keeping the property that matters: a log reader cannot recover the invite id, and hashes are not linkable across deployments with different salts. If `LOG_SALT` is missing or short, `roomHash` is omitted, never replaced by an unsalted hash.

**Metrics.** A `Metrics` interface with an Analytics Engine implementation, a no op implementation when the binding is absent, and an echo wrapper (`METRICS_ECHO=1`, honored only in a local environment) that also logs each point so E2E tests can assert on emissions without a Cloudflare account. All metrics derive from signals the server already sees: HTTP status and latency, hello outcome, close codes, control lead, wait durations, rate limit hits, silent peer closes, pending socket evictions, per member rejections, info and ws misses, and time per sync class from `status` messages, plus join to in sync time. Index is `roomHash` so sampling is fair per room. Dimension values come from enums or validated protocol fields.

**No `tel` message in this plan.** Drift histograms of in sync clients and client side seek counters are not available. Accepted for the private audience.

## Alternatives considered

* **Add `tel` now.** Exact client data, but a protocol addition touching sync core, client, extension and Durable Object, with the extension's slow release cycle and a new compatibility surface. Disproportionate for hardening; revisit if server derived data cannot explain a real sync complaint.
* **Hash the room id with a plain SHA 256.** Linkable across environments and not keyed; HMAC with a salt is what the parent specified.
* **Logs only, no Analytics Engine.** Workers Logs cannot compute percentiles.
* **Third party metrics (Datadog, Grafana Cloud).** Cost, an account, and an SDK dependency; not justified for a private tool.
* **Accept room ids in invocation logs because only the owner reads them.** Rejected: the id is a bearer credential and the setting is available.
* **Log `err.message` truncated, or keep every line that looks like a stack frame.** Rejected: truncation still leaks the first characters of user input, and a multi line message can imitate a frame line.

## Consequences

* Without `LOG_SALT` outside local, readiness is unavailable and `roomHash` is omitted.
* Metric queries must weight by `_sample_interval`.
* No drift histogram while a client is in sync; the headline "time in sync" and "join to in sync" metrics are still available.
* Local tests cannot read Analytics Engine storage; they rely on the echo path. The first deployed environment must verify the real dataset once (owner action).
* Alerting on these metrics is documented, not automated (ADR 0016); the data accumulates meanwhile so that thresholds can be set from observation.
