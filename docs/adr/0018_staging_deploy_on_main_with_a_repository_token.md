# ADR 0018: Staging deploys itself from main with a scoped repository token; production is deployed by hand

Status: Accepted (2026-12-16)

## Context

Plan item 5b asks for a staging deploy on every merge to `main`, a smoke test and a manual production gate. Three facts shape it:

* The repository is private on GitHub Free. GitHub offers deployment environments, environment secrets and protection rules (required reviewers, wait timers) to private repositories only on Pro or Team: "Users with GitHub Free plans can only configure environments for public repositories" (GitHub Docs, Managing environments for deployment, checked 2026-12-16). So there is no environment scoped secret and no approval gate.
* Cloudflare offers no OIDC federation for Worker deploys, so the deploy needs a long lived API token.
* The owner chose Workers Free (no spending). SQLite Durable Objects, Analytics Engine and Workers Logs (7 days) are on Free; over a daily limit, requests fail until 00:00 UTC rather than being billed (Cloudflare docs, checked 2026-12-16).

## Decision

* **Two Workers in one configuration.** `workers/room/wrangler.jsonc` keeps production at the top level (`watchroom`) and adds `env.staging` (`watchroom-staging`) with its own Durable Object namespace, metrics dataset (`watchroom_metrics_staging`) and secrets. Every wrangler command that targets a Worker names it (`--env=""` or `--env staging`). `ENVIRONMENT` is still passed on the command line, never stored in the file.
* **Staging deploys itself.** `.github/workflows/deploy-staging.yml` runs on every push to `main` (and by hand): build the web app for the staging origin, `wrangler deploy --env staging`, then wait for `/health/live` and `/health/ready` to answer 200, then run `scripts/probe.mjs` end to end against staging. It is skipped until the variable `STAGING_URL` is set, so merging it changes nothing until the owner finishes the checklist.
* **The token is a repository secret,** `CLOUDFLARE_API_TOKEN`, from the "Edit Cloudflare Workers" template limited to the one account. Only this workflow reads it, only on `main`.
* **Production is deployed by hand** with wrangler after staging has passed, which is the gate GitHub Free leaves us. Rollback for both is `wrangler rollback --env ...` (runbook).

## Consequences

* **The token is reachable by any workflow in the repository,** not only by this one. Today only the owner can push, and pull requests from forks and Dependabot receive no secrets. Adding a collaborator or a write capable app widens that, so the owner checklist's GitHub step 1 now also protects the deploy token.
* **Dependency code runs in the job that holds the token.** ADR 0017 keeps the extension's write token away from dependency code by splitting build and publish, but wrangler is itself a dependency and must hold the token to deploy, so a split cannot remove the exposure here. The controls are the frozen lockfile and pnpm's supply chain policies (issue #7: versions at least 7 days old, no git or tarball subdependencies, no trust downgrade), no dependency cache restore in the deploy job, and a token that can only edit Workers on one account. A leaked token can replace the Worker; it cannot reach DNS, billing or other accounts. Rotate it on a schedule (owner checklist).
* **No approval gate for production.** A mistaken production deploy is undone with `wrangler rollback`. If the repository moves to Pro or becomes public, move the token into a `staging` environment secret, add a `production` environment with a required reviewer, and let a production job deploy the same build after approval.
* **Each push to `main` costs about 3 to 4 Actions minutes,** without a dependency cache. The workflow serializes deploys and never cancels one halfway.
* **The first staging deploy is the time to rerun the load and chaos suites against Cloudflare's runtime** (hardening spec section 15), replacing the local numbers.

## Alternatives considered

* **Deploy from the owner's machine only.** No token in GitHub at all, but no automatic deploy or smoke test, so staging drifts from `main`. Rejected by the owner (2026-12-16).
* **A separate Cloudflare account for staging.** Stronger isolation between the two Workers, but a second account to manage and a second token; the per Worker secrets and namespaces already keep their data apart.
* **Call the Cloudflare API with curl instead of wrangler,** to keep dependency code away from the token. Uploading a Worker with static assets is a multi step API; reimplementing it is more risk than the pinned, policy checked wrangler.
