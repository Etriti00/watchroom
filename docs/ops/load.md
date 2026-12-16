# Load scenarios

A regression gate, not a capacity claim: one machine runs the server and every virtual member, so the numbers say whether a change made fan out slower or lossy, not how many parties production can hold.

## Running

* Locally: `pnpm test:load`, with `LOAD_ROOMS` (default 100 in CI, 30 locally: `wrangler dev` on one Windows machine refuses connections from about 350 simultaneous joins on), `LOAD_MEMBERS` (default 8, host included) and `LOAD_SECONDS` (default 60) in the environment.
* In CI: the Load workflow (Actions, Run workflow) takes the same three values as inputs and uploads `load-report.json`.
* Every PR runs a small slice in the API project: 5 rooms of 8 for 10 s (`tests/api/fanout.spec.ts`).

Each scenario starts its own `wrangler dev` (`ManagedWorker`) with the per address rate limits raised, because every member connects from one address. The per connection limits stay as in production and the members stay under them.

## Scenarios

* **steady:** every host alternates play and pause once a second, and every guest reports its status every 2 s and pings every 10 s.
* **joinStorm:** every room is already playing and changing state when every guest of every room connects at once; traffic continues for up to 20 s.
* **reconnectStorm:** traffic runs throughout while every guest closes its connection and all of them resume at once with their tokens.

## Report (`load-report.json`)

Per scenario:

* `latency`: p50, p95, p99 and max fan out latency in ms, measured from the host sending a control to each other member receiving its state, on one clock.
* `lost`: states a member should have received while connected and did not.
* `regressions`: states that did not raise a member's revision.
* `unacked`: controls the host never saw acknowledged.
* `connectRetries`: connections refused before opening and retried with the real client's jittered backoff (up to 8 attempts). A high number means the listener, not the room, was the bottleneck.
* `closeCodes`, `errors`, `rateLimitHits`, `connectFailures`.
* `errorLogLines`, `doWakes`, `alarmRuns`: counted from the worker's log.
* `workerdCpuSeconds`, `workerdMaxRssMb`: the runtime process, from `/proc` on Linux; `null` elsewhere.
* `minutesUsed`: minutes from the start of the job (or of `pnpm test:load`) to the last scenario, setup included (spec section 2.4).

The run fails on any unacknowledged control, error reply, unexpected close, lost state, revision out of order, failed join, error log line, a reconnect storm member that comes back as someone else, or p99 at or above the calibration value.

## Calibration

Local runs at the default 30 rooms have measured p99 between 327 and 476 ms on a Windows laptop, close to the 500 ms starting budget, so a busy machine can fail them; the Linux runs are the reference.

The p99 budget starts at 500 ms (`P99_BUDGET_MS` in `tests/load/scenarios.spec.ts`). After the first three manual runs on the default inputs, replace it with the highest measured p99 plus a margin, and note the runs here. Each Load run writes its p50, p95, p99 and max per scenario to the run summary, which stays with the run; the `load-report` artifact itself expires after 7 days.
