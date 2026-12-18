# Runbook

What to do when something breaks. Every step names its command or console path, and the check that shows it worked. Alert definitions and queries are in `docs/ops/alerts.md`.

## First five minutes

1. Is the service up? `curl -s https://<app origin>/health/live` returns `{"status":"ok"}`. `curl -s -o /dev/null -w '%{http_code}' https://<app origin>/health/ready` returns `200`. A `503` from ready means a required secret or variable is missing (hardening spec section 14), a test only override is set, or the Durable Object cannot be reached. The Workers Logs line `ready.unavailable` names the setting when it is configuration.
2. Did something just change? `pnpm --filter @watchroom/room exec wrangler deployments list --env=""` (production; `--env staging` for staging) shows the last 10 deployments with their times. A deploy shortly before the symptom is the first suspect. Roll it back (below), then investigate.
3. Errors: Cloudflare dashboard, Workers & Pages, `watchroom` (`watchroom-staging` for staging), Logs (Workers Logs). Filter on `level = "error"`. Lines carry `roomHash`, `requestId` and `connId`, never names, tokens or room ids.

## Probe failed (issue labelled `probe`)

The issue names the step that failed and links the run. The probe already retried once after 60 s, so this is not a single blip.

| Step | Check | Likely fix |
|---|---|---|
| `create` | The probe prints only the step name, so reproduce it: `curl -s -i -X POST https://<app origin>/v1/rooms -H 'content-type: application/json' -H 'origin: https://<app origin>' -d '{"code":"<PROBE_CODE>"}'` | `201`: the failure was transient. `403` "Creation code required": the GitHub secret and the Worker secret `PROBE_CODE` differ, so set both again from one value (owner checklist, GitHub step 4). `503` with a `create.misconfigured` log line: a required secret is missing. `429`: rate limited. |
| `hello_a`, `hello_b` | Workers Logs around the run time: `ws.origin_rejected`, `hello.fail` | `ws.origin_rejected`: `PROBE_ORIGIN` must be the Worker's own origin or listed in `APP_ORIGINS`. `hello.fail` names its reason (below). Otherwise a Durable Object error: roll back. |
| `clock` | Rerun the workflow (Actions, Probe, Run workflow) | Runner network trouble if the rerun passes. If it fails again, check the Cloudflare status page. |
| `load`, `play` | Run the probe by hand with `PROBE_RETRIES=0` (`docs/ops/probe.md`) and compare | Sync broken by a deploy: roll back. |
| `config` | The repository variables (`gh variable list`) | `PROBE_URL` is not a valid URL and `PROBE_ORIGIN` is empty. A wrong `PROBE_ORIGIN` shows up as a `hello_a` failure with `ws.origin_rejected` instead. |
| `probe` | The run log | An error outside any named step, usually a bug in the probe script. Fix it in a PR. |
| `unknown` | The run log | The job printed no `FAILED` line at all: it timed out or failed during setup, before the probe ran. Rerun it; if it repeats, read the failing setup step. |

Recovery is automatic: the next passing run closes the issue. If the probe is wrong rather than the service, fix the probe in a PR. Never just disable it.

## Per alert

* `hello_failure_rate`: group the hello query by `blob2`. The reasons are set in `helloFail` calls in `workers/room/src/room.ts`. `fail:not_found`, `fail:locked`, `fail:full`, `fail:banned`, `fail:too_many` and `fail:duplicate` are people meeting the room's rules (expired links, locked or full rooms), not faults, unless one suddenly dominates. `fail:invalid_token` in bulk means clients hold tokens the room no longer knows, for example after its storage was lost. `fail:version` means an old extension build is still in use, so publish the current zips. `fail:hello_timeout` or `fail:hello_required` in bulk means clients connect but never finish joining: roll back the last deploy.
* `control_lead_p95`: high lead means controls reach members late. Compare with `http` latency. If both are high, the platform is slow (status page); if only controls are, roll back the last deploy.
* `http_5xx_rate`: group by route. The metric only records the class `5xx`, so read Workers Logs for the cause: `create.misconfigured` means a missing secret (ready is `503` too), and `worker.route` errors carry a `requestId`. Roll back if a deploy is involved.
* `abnormal_close_spike`: group by close code. `4429` (abuse) or `4408` (hello timeout, pending eviction) in bulk suggests a flood. Limits already absorb it (hardening 17j2), so watch the request quota. `1006` or `1011` in bulk: platform or Worker crashes, so roll back.
* `sync_quality` and `join_to_in_sync_p95`: playback is out of sync for web clients. Check that the last deploy did not touch `packages/sync-core`. If it did, roll back; if not, run the sync latency E2E suite locally against `main`.
* `probe_failed`: see above.
* Quota notifications (Cloudflare requests, LiveKit minutes): see the cost notes in the hardening spec, section 2.4. Without a paid plan the service stops at the quota until it resets. Tell friends, or lower the probe cadence if the probe is a large share.

## Deploy token leaked

When `CLOUDFLARE_API_TOKEN` may be exposed: a supply chain advisory for a package the deploy job installs (esbuild, workerd, wrangler, Vite and their dependencies), an unexpected Deploy staging run, or a deployment nobody made. The token can edit every Worker in the staging account and read their secrets and logs; it cannot reach production, which lives in another account (ADR 0018).

1. Revoke first: in the staging account, My Profile, API Tokens, roll or delete the token. Store a new one with `gh secret set CLOUDFLARE_API_TOKEN` (read from a pipe, never as an argument).
2. Check staging: `pnpm --filter @watchroom/room exec wrangler deployments list --env staging` (logged in to the staging account). Roll back any version nobody recognises (Rollback, below). Production needs no check unless its own credentials were also exposed.
3. Rotate the staging Worker's secrets, as in the owner checklist, Staging steps 4 and 5: `LOG_SALT`, `CREATE_CODE`, `PROBE_CODE` (and `STAGING_PROBE_CODE` to match), and its LiveKit key and secret (in the `watchroom-staging` LiveKit project, which production never uses).
4. Review Workers Logs from the time of exposure for `room.created` and `ws.open` volumes that do not match your own use.

## Rollback

**Worker and web app.** The web app is served as the Worker's static assets, so one rollback covers both.

Production uses `--env=""`, staging `--env staging`, on every command below.

1. `pnpm --filter @watchroom/room exec wrangler deployments list --env=""` and pick the version id before the bad one.
2. `pnpm --filter @watchroom/room exec wrangler rollback <version-id> --env=""`.
3. Verify: `wrangler deployments status --env=""` shows that version at 100 percent, the ready endpoint returns `200`, and Actions, Probe, Run workflow passes.

Rollback does not undo Durable Object storage or Durable Object migrations. A release that changes stored room state must be compatible with the previous code (expand and contract), or rolling back can break live rooms. Rooms expire 24 hours after going idle, which bounds how long old state can linger.

Staging deploys itself on every push to `main` (`.github/workflows/deploy-staging.yml`, plan item 5b) and fails its run when health or the probe fails; roll staging back with the steps above and `--env staging`. Production has no approval gate, because GitHub Free offers none for a private repository: production deploys and rollbacks are run by hand with wrangler, after staging has passed.

**Extension.** A store item cannot be rolled back. Publish a new version with a higher number that reverts the change: revert on `main`, bump `apps/extension/package.json`, tag `ext-v<version>` (README, Extension release). Sideloaded users can install the previous zip from its GitHub release.

**LiveKit (voice and camera).** LiveKit is a separate service, and the watch party keeps working without it. If calls fail, check LiveKit's status page and the project's usage limits in the LiveKit dashboard.
