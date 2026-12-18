# Owner checklist

Things only the owner can do (hardening spec section 12), each with its exact command or console path and a check that proves it worked. None is needed to merge PRs. Generate every secret with `openssl` (Git Bash on Windows includes it) and never reuse one value for two purposes.

Commands with `wrangler` run from the repository root as `pnpm --filter @watchroom/room exec wrangler ...`. There are two Workers: `watchroom` (production, the top level of `workers/room/wrangler.jsonc`) and `watchroom-staging`. Every command that targets one names it: `--env=""` for production and `--env staging` for staging. Without the flag wrangler warns and picks production.

## GitHub

The repository is private on the free plan. GitHub refuses branch protection, required status checks and rulesets for it ("Upgrade to GitHub Pro or make this repository public"; checked 2026-12-16). So:

1. **Keep write access to yourself.** With no tag ruleset, the control against a hostile `ext-v*` tag is that nothing but you can push. "You" includes every token that acts with write access: GitHub Apps installed on the repository, personal access tokens, and tools holding your `gh` login (including coding agents). Any of them can push a tag that publishes a release, and any workflow can read the staging deploy token (ADR 0018). Verify:
   * `gh api repos/Etriti00/watchroom/collaborators --jq '.[].login'` prints only your login.
   * `gh api repos/Etriti00/watchroom/keys --jq length` prints `0`.
   * Settings, GitHub Apps (under Integrations) lists only apps you trust. For each one, Configure shows its repository permissions. Remove any that has Contents write without needing it. A review bot such as CodeRabbit needs read access to code, not write.
   * github.com/settings/tokens and github.com/settings/personal-access-tokens: delete tokens you no longer use. Prefer fine grained tokens limited to the repositories they need.

   Before adding a collaborator, upgrade to Pro (or go public) and create the ruleset in step 2.
2. **Only after upgrading or going public:** Settings, Rules, Rulesets, New tag ruleset. Target `ext-v*`, restrict creations, updates and deletions to yourself, and set it to Active. Then Settings, Branches, add a rule for `main` that requires these checks: `Format, lint, typecheck, unit tests, build`, `E2E (API, UI, extension, sync latency)`, `Secret scan (gitleaks)`, `Static analysis (Semgrep)`, `Scanner suppressions`. Verify: `gh api repos/Etriti00/watchroom/rulesets --jq '.[].name'` lists the ruleset. If the repository goes public, also turn on secret scanning, push protection and private vulnerability reporting (Settings, Code security).
3. **Repository variables** (Settings, Secrets and variables, Actions, Variables), set when the domain is chosen:
   * `gh variable set APP_ORIGIN --body https://<app domain>`: an exact origin, no path, no trailing slash.
   * `gh variable set EXTENSION_GECKO_ID --body watchroom@<your domain>`: at most 80 characters, in the form `name@domain`.
   * `gh variable set PROBE_URL --body https://<app domain>` and `gh variable set PROBE_ORIGIN --body https://<app domain>`.
   * Verify: `gh variable list` shows all four.
4. **Probe code**, one value for both GitHub and the Worker, generated once:
   ```sh
   code=$(openssl rand -base64 24)
   printf %s "$code" | gh secret set PROBE_CODE
   printf %s "$code" | pnpm --filter @watchroom/room exec wrangler secret put PROBE_CODE --env=""
   unset code
   ```
   Verify: `gh secret list` shows `PROBE_CODE`. Actions, Probe, Run workflow passes, and its log ends with `ok probe`.
5. **Probe issues.** The workflow creates the `probe` label itself on the first failure. Choose how you hear about it: Watch, Custom, Issues on the repository page, or your email notification settings. Verify: after the first failing run, you get the notification.
6. **Scheduled workflows.** GitHub disables schedules after 60 days without repository activity. Check that Actions, Probe shows no "disabled" banner. If it does, click Enable workflow.
7. **Minutes and storage.** Settings, Billing and plans, Usage. The expectation is about 1,150 Actions minutes a month with the probe on, against 2,000 included. Over 70 percent: change the cron in `.github/workflows/probe.yml` to every three hours. Artifact storage is nearly unused by design: dry runs upload nothing, and failure traces expire after 3 days.

## Cloudflare (needs the account)

1. **Account and plan.** Choose the plan (parent design open question 3). Check that Workers Analytics Engine is listed under Workers & Pages for that plan.
2. **Login.** `pnpm --filter @watchroom/room exec wrangler login`. Verify: `pnpm --filter @watchroom/room exec wrangler whoami` names your account.
3. **Deploy token** (for the staging deploy workflow, plan item 5b, when it is built): My Profile, API Tokens, Create token, template "Edit Cloudflare Workers", limited to this account. Create it in the **staging** account only (Staging, below): the template covers every Worker in its account and cannot be limited to one Worker, so production stays in another account. Store it as the repository secret `CLOUDFLARE_API_TOKEN` (GitHub Free has no environment secrets for a private repository, ADR 0018), never in the repository. Verify without writing the token to shell history: `read -rs CLOUDFLARE_API_TOKEN && export CLOUDFLARE_API_TOKEN` (paste, then Enter), `pnpm --filter @watchroom/room exec wrangler whoami` names the staging account, then `unset CLOUDFLARE_API_TOKEN`. Then rotate it on a schedule, and at once if it may have leaked (runbook, Deploy token leaked).
4. **Worker secrets.** Each command prompts for the value, or reads it from a pipe as in GitHub step 4:
   * `LOG_SALT`: `openssl rand -base64 32`.
   * `CREATE_CODE`: `openssl rand -base64 24`. Share it only with people allowed to create parties.
   * `PROBE_CODE`: GitHub step 4. Different from `CREATE_CODE`.
   * `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`: from the LiveKit project (below).
   * Variables: every `wrangler deploy` replaces the Worker's variables with those in `workers/room/wrangler.jsonc` (no `keep_vars`), so a variable set in the dashboard is wiped on the next deploy. Pass them on each deploy instead: `pnpm --filter @watchroom/room exec wrangler deploy --env="" --var ENVIRONMENT:production`. `APP_ORIGINS` is needed only for app origins other than the Worker's own address, which is always allowed (add `--var APP_ORIGINS:https://<other origin>`). Never put `ENVIRONMENT` in `workers/room/wrangler.jsonc`.
   * Verify: `pnpm --filter @watchroom/room exec wrangler secret list --env=""` shows the six secrets, and `curl -s -o /dev/null -w '%{http_code}' https://<app domain>/health/ready` prints `200`. A missing value prints `503`, by design, and Workers Logs shows `ready.unavailable` naming it.
5. **After the first deploy:** in Workers Logs, open a few `room.created`, `ws.open` and `hello.ok` lines, and confirm they contain no request paths with room ids and no client addresses. Run the `http_5xx_rate` query from `docs/ops/alerts.md` and confirm it returns a row, which proves metrics arrive.
6. **Quota notification.** Notifications, Add, Workers. Choose the usage or quota type your plan offers, at 70 percent of daily requests. Verify that the notification appears in the list.
7. **Analytics token** (only when the alert queries are run by hand or automated): My Profile, API Tokens, Create token, permission Account Analytics Read, this account only. Store it in your password manager, not in the repository.
8. **Log retention.** Workers Logs retention depends on the plan. Check what yours keeps (Workers & Pages, `watchroom`, Logs) and decide whether that is acceptable.

## Staging (plan item 5b)

Staging is its own Worker, `watchroom-staging`, in its own Cloudflare account, with its own rooms, secrets and metrics dataset. The separate account keeps the deploy token away from production (ADR 0018). `.github/workflows/deploy-staging.yml` deploys it on every push to `main`, then checks health and runs the probe against it. The workflow is skipped until step 6 sets `STAGING_URL`. It runs on Workers Free: over a daily limit, requests fail until 00:00 UTC, and nothing is charged.

Do the steps in order. Each secret comes from `openssl` and is used for nothing else.

1. **A separate Cloudflare account,** on the Free plan, with an email address other than production's. Log wrangler in to it only while setting secrets (`wrangler logout` and log in again to production afterwards), or set `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` for the staging account in that shell.
2. **workers.dev address.** Dashboard, Workers & Pages. On a new account, choose your `workers.dev` subdomain when asked. The staging address is `https://watchroom-staging.<subdomain>.workers.dev`. Verify: the subdomain is shown on that page.
3. **LiveKit project for staging:** create a project as in LiveKit steps 1 and 2 below, but name it for staging (`watchroom-staging`) and never use it for production. Note its URL (`wss://<project>.livekit.cloud`), API key and API secret.
4. **Worker secrets.** The first command creates the `watchroom-staging` Worker when wrangler asks; answer yes.
   ```sh
   w() { pnpm --filter @watchroom/room exec wrangler "$@" --env staging; }
   openssl rand -base64 32 | w secret put LOG_SALT
   openssl rand -base64 24 | w secret put CREATE_CODE
   w secret put LIVEKIT_URL         # paste wss://<project>.livekit.cloud
   w secret put LIVEKIT_API_KEY     # paste the key
   w secret put LIVEKIT_API_SECRET  # paste the secret
   ```
   Keep `CREATE_CODE` somewhere safe if you want to create staging parties by hand: `wrangler secret` cannot show it again. Generating a new one is fine. Verify: `w secret list` shows the five names.
5. **Probe code**, one value for the staging Worker and GitHub:
   ```sh
   code=$(openssl rand -base64 24)
   printf %s "$code" | w secret put PROBE_CODE
   printf %s "$code" | gh secret set STAGING_PROBE_CODE
   unset code
   ```
6. **Deploy token and settings in GitHub.** In the staging account, create the token as in Cloudflare step 3 ("Edit Cloudflare Workers", the staging account only, delete the zone policy), then:
   ```sh
   gh secret set CLOUDFLARE_API_TOKEN          # paste the token
   gh variable set CLOUDFLARE_ACCOUNT_ID --body <staging account id from the dashboard's Workers & Pages page>
   gh variable set STAGING_LIVEKIT_ORIGIN --body https://<project>.livekit.cloud
   gh variable set STAGING_URL --body https://watchroom-staging.<subdomain>.workers.dev
   ```
   Set `STAGING_URL` last: it switches the workflow on. Verify: `gh secret list` shows `CLOUDFLARE_API_TOKEN` and `STAGING_PROBE_CODE`, and `gh variable list` shows the three variables.
7. **First deploy.** Actions, Deploy staging, Run workflow (or merge any PR). Verify: the run passes its Health and Probe end to end steps, and `curl -s "$(gh variable get STAGING_URL)/health/ready"` prints a ready status.
8. **Check the logs and a call:** Cloudflare step 5 above, on `watchroom-staging`. Then open `STAGING_URL`, create a party with the staging `CREATE_CODE`, join from a second browser, and start voice. The LiveKit dashboard shows the session.

Staging rollback is the runbook's Rollback with `--env staging`. To pause staging deploys, delete the `STAGING_URL` variable.

## LiveKit

1. Create a project in the LiveKit Cloud dashboard for production only; never reuse the `watchroom-staging` project (Staging, step 3): a LiveKit key controls every call in its project (ADR 0018). Copy its URL, API key and secret into the Worker secrets (Cloudflare step 4).
2. Settings, Usage or Billing: add an alert at 80 percent of monthly minutes. Verify: the alert is listed with its threshold. Where the dashboard offers a test notification, send one.
3. Verify the project: two people in a party can start voice, and the dashboard shows the session.

## Stores and identity

1. **Domain.** Pick it (parent design open question 1). Then set `APP_ORIGIN`, `PROBE_URL`, `PROBE_ORIGIN` and `EXTENSION_GECKO_ID` (GitHub step 3).
2. **Distribution.** Chrome Web Store unlisted needs a developer account with a one time fee and 2 step verification. Firefox needs a Mozilla account and a self distributed (unlisted) submission, because release Firefox installs only signed add-ons. Requirements and assets are in `docs/release/store_prep.md`.
3. **Privacy policy page.** It must match the declared data (`docs/release/store_prep.md`, Privacy).
4. **Real site check.** Run `docs/manual/site_verification.md` with real accounts before telling friends the adapters are reliable.
