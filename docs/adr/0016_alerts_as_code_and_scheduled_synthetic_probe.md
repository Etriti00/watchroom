# ADR 0016: Alerts as code evaluated by a scheduled workflow, and a synthetic probe that is the same test as the PR E2E

Status: Proposed (2026-12-10)

## Context

Parent section 10 asks for symptom based alerts and a probe every five minutes that creates a room, drives two scripted clients, asserts propagation and notifies on failure. No Cloudflare account, token or deployment exists, so nothing can be configured in a dashboard now. Cloudflare Notifications cover account and usage conditions, not queries over our own Analytics Engine data.

## Decision

* **Alert definitions live in the repo** (`ops/alerts.json`): SQL, window, comparator, threshold, minimum sample count, runbook anchor. A pure decision function and a small Node script (`scripts/ops/evaluate-alerts.mjs`, built in modules only) post each query to the Analytics Engine SQL API with a read only token, then open, comment on or close a GitHub issue labelled `alert`. The workflow runs every 15 minutes and is skipped while the repository variable `CF_ACCOUNT_ID` is unset. A failing evaluator opens an issue about itself, so silence never means healthy.
* **The probe is a Playwright spec** (`tests/probe/probe.spec.ts`) using the real protocol client. It runs against the local stack in every PR, so it cannot rot, and against `PROBE_URL` from a scheduled workflow (every five minutes, skipped while the variable is unset). Two consecutive failures open an issue; recovery closes it.
* **Platform quota alerts** (Cloudflare daily request share, LiveKit minutes) stay dashboard notifications, listed as owner actions.
* The SQL is written against the documented dataset schema and checked on real data at first deploy; the repo test uses a stub SQL server.

## Alternatives considered

* **Dashboard alerts only.** Cannot express our domain metrics and cannot be versioned or reviewed.
* **Cloudflare Workers Cron Trigger evaluating inside the Worker.** Needs deployment to test, couples monitoring to the thing monitored, and adds production code.
* **External uptime service.** Needs an account, cost, and does not run our protocol.
* **A probe separate from the E2E suite.** Would drift from the protocol and go unnoticed until the first outage.
* **Email or chat notifications.** Need secrets and third party integrations; GitHub issues need none and notify through the owner's existing settings.

## Consequences

* GitHub scheduled workflows are best effort (delays of minutes, disabled after 60 days of repository inactivity). Adequate for a private service with a 99.5 percent target; revisit for a public launch.
* The probe leaves about 288 idle rooms per day for 24 hours; cost is small and the cadence is an owner choice.
* The probe depends on the creation code held as a GitHub secret; rotating `CREATE_CODE` requires updating it.
* Alert evaluation delay is the cron interval plus the dataset's write latency; acceptable for the symptoms listed.
