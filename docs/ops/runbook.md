# Runbook

What to do when something breaks. Every step names its command or console path, and the check that shows it worked. Alert definitions and queries are in `docs/ops/alerts.md`.

## First five minutes

1. Is the service up? `curl -s https://<app origin>/health/live` returns `{"status":"ok"}`. `curl -s -o /dev/null -w '%{http_code}' https://<app origin>/health/ready` returns `200`. A `503` from ready means a required secret or variable is missing (hardening spec section 14), so the Worker refuses to create rooms on purpose.
2. Did something just change? `pnpm --filter @watchroom/room exec wrangler deployments list` shows the last 10 deployments with their times. A deploy shortly before the symptom is the first suspect. Roll it back (below), then investigate.
3. Errors: Cloudflare dashboard, Workers & Pages, `watchroom`, Logs (Workers Logs). Filter on `level = "error"`. Lines carry `roomHash`, `requestId` and `connId`, never names, tokens or room ids.

## Probe failed (issue labelled `probe`)

The issue names the step that failed and links the run. The probe already retried once after 60 s, so this is not a single blip.

| Step | Check | Likely fix |
|---|---|---|
| `create` | `curl` the ready endpoint (above) | `503`: set the missing secret (owner checklist). `401` in the run log: the GitHub secret `PROBE_CODE` and the Worker secret differ; set both again from one generated value. `429`: the probe hit a rate limit. |
| `hello_a`, `hello_b` | Workers Logs around the run time, `ws.open` and `hello` lines | Origin not allowed: `PROBE_ORIGIN` must be in the Worker's `APP_ORIGINS`. Otherwise a Durable Object error: roll back. |
| `clock` | Rerun the workflow (Actions, Probe, Run workflow) | Runner network trouble if the rerun passes. If it fails again, look at the Cloudflare status page. |
| `load`, `play` | Run the probe by hand with `PROBE_RETRIES=0` (`docs/ops/probe.md`) and compare | Sync broken by a deploy: roll back. |

Recovery is automatic: the next passing run closes the issue. If the probe is wrong rather than the service, fix the probe in a PR. Never just disable it.

## Per alert

* `hello_failure_rate`: group the hello query by `blob2`. The reasons are set in `helloFail` calls in `workers/room/src/room.ts`. `fail:not_found`, `fail:locked`, `fail:full`, `fail:banned` and `fail:too_many` are people meeting the room's rules (expired links, locked or full rooms), not faults, unless one suddenly dominates. `fail:invalid_token` in bulk means clients hold tokens the room no longer knows, for example after its storage was lost. `fail:version` means an old extension build is still in use, so publish the current zips. `fail:hello_timeout` or `fail:hello_required` in bulk means clients connect but never finish joining: roll back the last deploy.
* `control_lead_p95`: high lead means controls reach members late. Compare with `http` latency. If both are high, the platform is slow (status page); if only controls are, roll back the last deploy.
* `http_5xx_rate`: group by route. Errors on `/v1/rooms` with a `503` while ready is also `503`: a missing secret. Otherwise read the error lines in Workers Logs by `requestId`, then roll back if a deploy is involved.
* `abnormal_close_spike`: group by close code. `4429` (abuse) or `4408` (hello timeout, pending eviction) in bulk suggests a flood. Limits already absorb it (hardening 17j2), so watch the request quota. `1006` or `1011` in bulk: platform or Worker crashes, so roll back.
* `sync_quality` and `join_to_in_sync_p95`: playback is out of sync for web clients. Check that the last deploy did not touch `packages/sync-core`. If it did, roll back; if not, run the sync latency E2E suite locally against `main`.
* `probe_failed`: see above.
* Quota notifications (Cloudflare requests, LiveKit minutes): see the cost notes in the hardening spec, section 2.4. Without a paid plan the service stops at the quota until it resets. Tell friends, or lower the probe cadence if the probe is a large share.

## Rollback

**Worker and web app.** The web app is served as the Worker's static assets, so one rollback covers both.

1. `pnpm --filter @watchroom/room exec wrangler deployments list` and pick the version id before the bad one.
2. `pnpm --filter @watchroom/room exec wrangler rollback <version-id>`.
3. Verify: `wrangler deployments status` shows that version at 100 percent, the ready endpoint returns `200`, and Actions, Probe, Run workflow passes.

Rollback does not undo Durable Object storage or Durable Object migrations. A release that changes stored room state must be compatible with the previous code (expand and contract), or rolling back can break live rooms. Rooms expire 24 hours after going idle, which bounds how long old state can linger.

The staging deploy with an approval gate (plan item 5b) does not exist yet. Until it does, deploys and rollbacks are run by hand with wrangler as above.

**Extension.** A store item cannot be rolled back. Publish a new version with a higher number that reverts the change: revert on `main`, bump `apps/extension/package.json`, tag `ext-v<version>` (README, Extension release). Sideloaded users can install the previous zip from its GitHub release.

**LiveKit (voice and camera).** LiveKit is a separate service, and the watch party keeps working without it. If calls fail, check LiveKit's status page and the project's usage limits in the LiveKit dashboard.
