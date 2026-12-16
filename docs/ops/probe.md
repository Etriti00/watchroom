# Synthetic probe

`scripts/probe.mjs` checks the live service end to end: it creates a party, joins it with two clients, measures the clock, loads a video link and plays it. It has no dependencies (Node 22 or newer). `.github/workflows/probe.yml` runs it at minute 17 of every hour.

## Switching it on (owner)

1. Generate a probe code of at least 16 characters and set it as the Worker secret `PROBE_CODE` (`wrangler secret put PROBE_CODE --env=""`; staging has its own, `docs/ops/owner_checklist.md`, Staging). It is separate from `CREATE_CODE`, so it can be rotated alone.
2. In the GitHub repository settings, set:
   - variable `PROBE_URL`: the service origin, for example `https://watch.example`
   - variable `PROBE_ORIGIN`: the app origin the Worker allows, usually the same value
   - secret `PROBE_CODE`: the same code as the Worker secret
3. Run the workflow once by hand (Actions, Probe, Run workflow) and note its duration for the minutes estimate in hardening spec section 2.4.

Until `PROBE_URL` is set the job is skipped and costs nothing. GitHub disables scheduled workflows after 60 days without repository activity; re-enable it on the Actions page if that happens.

## What happens on failure

The script retries the whole sequence once after 60 s, so a single network blip passes. If the retry also fails, it prints only `FAILED <step>`. The workflow then opens an issue labelled `probe`, or comments on the open one, with only the step name and the run link. The next passing run closes it.

| Step | Means |
|---|---|
| `create` | `POST /v1/rooms` did not return 201 within 3 s: the Worker is down, the code is wrong, or rate limited |
| `hello_a`, `hello_b` | A socket could not join: the Durable Object, origin allowlist or upgrade path is failing |
| `clock` | Median round trip of 1.5 s or more |
| `load`, `play` | Sync is broken: a control was not broadcast, or the play lead is outside its bounds |

Running it by hand: `PROBE_URL=https://watch.example PROBE_CODE=... node scripts/probe.mjs`. `PROBE_RETRIES=0` skips the retry.
