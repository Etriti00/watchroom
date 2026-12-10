# ADR 0016: Hourly synthetic probe as a dependency free script, alert definitions as documentation

Status: Proposed (2026-12-10), revised after review round 2 (supersedes the first draft, which also built an alert evaluator)

## Context

Parent section 10 asks for symptom based alerts and a probe every five minutes that creates a room, drives two scripted clients, asserts propagation and notifies on failure. No Cloudflare account, token or deployment exists, so nothing can be configured in a dashboard now. The repository is private on a personal account, which includes 2,000 (Free) or 3,000 (Pro) Actions minutes per month, each job billed rounded up to a whole minute. A probe every five minutes with an install step would cost at least 8,640 minutes per month, and an evaluator every 15 minutes would add about 2,880, so the first draft did not fit the allowance.

## Decision

* **The probe is a plain Node script** (`scripts/probe.mjs`, Node 22 global `WebSocket` and `fetch`, no dependencies, no install step) run **hourly** by a scheduled workflow, about 15 to 30 s and one billed minute per run, 720 minutes per month once configured. The job is skipped, and costs nothing, while the repository variable `PROBE_URL` is unset. It creates a room with its own creation code (`PROBE_CODE`, a separate Worker secret so rotation or leakage never touches the code friends use; it must be at least 16 characters, an empty value never matches), connects two clients, loads a fixed https media id (a `play` without media is a no op), plays, and checks the lead as seen by the second client.
* **The lead check asserts what it can actually measure.** The probe measures `serverTimeAtPosition` minus its own server clock estimate at the receipt instant. That equals the lead (120 ms, since the probe sends no `status` and the server's minimum lead applies) minus the server to client one way delay, plus or minus the estimate error. So it asserts the value is greater than 0 (the command arrived before it takes effect) and at most 500 ms plus the estimate error (500 is the cap on the lead), and prints the value. There is no lower bound near 80 ms, which a runner with a 40 ms one way delay would violate by chance.
* **The probe cannot rot:** a per PR API test runs the same script as a child process against the local stack. Failure paths come from things the test controls: a wrong code gives `FAILED create`, and running the probe through the chaos proxy switched to refuse mode once `create` succeeded (with `PROBE_RETRIES=0`) gives `FAILED hello_a`.
* **Failure reporting leaks nothing:** no Playwright traces, no artifacts, the issue body is the failed step name and the run link only, the script never prints the code, room id or claim token. One open issue labelled `probe`, found by label and author `github-actions[bot]`; recovery closes it. Inputs reach the script through `env`, never interpolated into a shell command.
* **One job with `contents: read` and `issues: write` at job level.** Permissions cannot be scoped to a step. A second reporting job would have to run every time (it must also close the issue on success) and would double the billed minutes to 1,440, which breaks the Free allowance. The exposure of job level `issues: write` is small: the job installs nothing, does a sparse checkout of the one script, and runs only that script.
* **The retry** (one repeat of the whole sequence after 60 s, configurable by `PROBE_RETRIES` and `PROBE_RETRY_DELAY_MS` so tests can use zero) provides the consecutive failure rule inside a single run, so no state is carried between scheduled runs.
* **Alerts are documentation for now.** `docs/ops/alerts.md` (PR 17n) holds the symptom definitions, thresholds and sample size rules from the parent design, with example queries marked unchecked. The metrics (ADR 0014) collect data in the meantime. An automated evaluator is deferred until there is a deployed dataset with about a week of data, so its SQL can be validated, and until minutes allow it.
* **Platform quota alerts** (Cloudflare daily request share, LiveKit minutes) are dashboard notifications, owner actions.

## Alternatives considered

* **A five minute probe and a 15 minute alert evaluator as workflows.** Exceeds the Actions allowance, and the evaluator's SQL could not be tested before a deploy. Rejected.
* **Playwright based probe spec.** Reuses the typed protocol client but needs `pnpm install` on every run (about double the minutes) and Playwright traces would record the creation code. Rejected for the scheduled run; the hand written messages are covered by the per PR test.
* **Separate probe and report jobs.** Gives `issues: write` to a job that runs no network code, but doubles the minutes. Rejected (see above).
* **Cloudflare Cron Trigger on a tiny separate Worker, or a free external uptime check on `/health/live`.** No Actions minutes, but needs the account and adds production code or a third party. Kept as the fallback if minutes run short.
* **Dashboard alerts only.** Cannot express domain metrics; kept for platform quotas.
* **Email or chat notifications.** Need secrets and third party integrations; GitHub issues need none.

## Consequences

* An outage is noticed within about an hour plus the retry, not five minutes. Adequate for a private service at a 99.5 percent monthly target and a single owner.
* GitHub scheduled workflows are best effort (delays of minutes, disabled after 60 days of repository inactivity).
* The probe leaves 24 idle rooms per day for 24 hours; cost is negligible.
* Rotating `PROBE_CODE` means updating one GitHub secret and one Worker secret.
* The script duplicates a few protocol message shapes by hand; the per PR test is what keeps them correct.
* A runner whose one way delay to the edge exceeds the 120 ms lead would see the value drop to zero or below and open an issue; that would point at the runner location, not the service, and the answer is to change the cadence or region, not the assertion.
