# Owner checklist

Things only the owner can do (hardening spec section 12), each with its exact command or console path and a check that proves it worked. None is needed to merge PRs. Generate every secret with `openssl` (Git Bash on Windows includes it) and never reuse one value for two purposes.

Commands with `wrangler` run from the repository root as `pnpm --filter @watchroom/room exec wrangler ...`. Separate staging and production environments arrive with plan item 5b. Until then there is one Worker, and the `--env` flag is left out.

## GitHub

The repository is private on the free plan. GitHub refuses branch protection, required status checks and rulesets for it ("Upgrade to GitHub Pro or make this repository public"; checked 2026-12-16). So:

1. **Keep write access to yourself.** With no tag ruleset, the control against a hostile `ext-v*` tag is that only your account can push. Verify: `gh api repos/Etriti00/watchroom/collaborators --jq '.[].login'` prints only your login, and `gh api repos/Etriti00/watchroom/keys --jq length` prints `0`. Anyone you add later can push a tag that publishes a release. Before adding someone, upgrade to Pro (or go public) and create the ruleset in step 2.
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
   printf %s "$code" | pnpm --filter @watchroom/room exec wrangler secret put PROBE_CODE
   unset code
   ```
   Verify: `gh secret list` shows `PROBE_CODE`. Actions, Probe, Run workflow passes, and its log ends with `ok probe`.
5. **Probe issues.** The workflow creates the `probe` label itself on the first failure. Choose how you hear about it: Watch, Custom, Issues on the repository page, or your email notification settings. Verify: after the first failing run, you get the notification.
6. **Scheduled workflows.** GitHub disables schedules after 60 days without repository activity. Check that Actions, Probe shows no "disabled" banner. If it does, click Enable workflow.
7. **Minutes and storage.** Settings, Billing and plans, Usage. The expectation is about 1,150 Actions minutes a month with the probe on, against 2,000 included. Over 70 percent: change the cron in `.github/workflows/probe.yml` to every three hours. Artifact storage is nearly unused by design: dry runs upload nothing, and failure traces expire after 3 days.

## Cloudflare (needs the account)

1. **Account and plan.** Choose the plan (parent design open question 3). Check that Workers Analytics Engine is listed under Workers & Pages for that plan.
2. **Login.** `pnpm --filter @watchroom/room exec wrangler login`, then verify with `wrangler whoami`.
3. **Worker secrets.** Each command prompts for the value, or reads it from a pipe as in GitHub step 4:
   * `LOG_SALT`: `openssl rand -base64 32`.
   * `CREATE_CODE`: `openssl rand -base64 24`. Share it only with people allowed to create parties.
   * `PROBE_CODE`: GitHub step 4. Different from `CREATE_CODE`.
   * `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`: from the LiveKit project (below).
   * Set the variables `ENVIRONMENT=production` and `APP_ORIGINS=https://<app domain>` in the dashboard (Workers & Pages, `watchroom`, Settings, Variables), never in `workers/room/wrangler.jsonc`.
   * Verify: `wrangler secret list` shows the six secrets, and `curl -s -o /dev/null -w '%{http_code}' https://<app domain>/health/ready` prints `200`. A missing value prints `503`, by design.
4. **After the first deploy:** in Workers Logs, open a few `ws.open` and `http` lines and confirm they contain no request paths with room ids and no client addresses. Run the `http_5xx_rate` query from `docs/ops/alerts.md` and confirm it returns a row, which proves metrics arrive.
5. **Quota notification.** Notifications, Add, Workers. Choose the usage or quota type your plan offers, at 70 percent of daily requests. Verify that the notification appears in the list.
6. **Analytics token** (only when the alert queries are run by hand or automated): My Profile, API Tokens, Create token, permission Account Analytics Read, this account only. Store it in your password manager, not in the repository.
7. **Log retention.** Decide how long Workers Logs are kept, under the `watchroom` Worker's Logs settings.

## LiveKit

1. Create a project in the LiveKit Cloud dashboard. Copy its URL, API key and secret into the Worker secrets (Cloudflare step 3).
2. Settings, Usage or Billing: add an alert at 80 percent of monthly minutes.
3. Verify: two people in a party can start voice, and the dashboard shows the session.

## Stores and identity

1. **Domain.** Pick it (parent design open question 1). Then set `APP_ORIGIN`, `PROBE_URL`, `PROBE_ORIGIN` and `EXTENSION_GECKO_ID` (GitHub step 3).
2. **Distribution.** Chrome Web Store unlisted needs a developer account with a one time fee and 2 step verification. Firefox needs a Mozilla account and a self distributed (unlisted) submission, because release Firefox installs only signed add-ons. Requirements and assets are in `docs/release/store_prep.md`.
3. **Privacy policy page.** It must match the declared data (`docs/release/store_prep.md`, Privacy).
4. **Real site check.** Run `docs/manual/site_verification.md` with real accounts before telling friends the adapters are reliable.
