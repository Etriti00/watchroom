# Watchroom

Watch together, in sync. Sync mode keeps everyone's own streaming tab (YouTube, Netflix, and more) in step through a browser extension. Broadcast mode plays a pasted link or a shared tab for the whole room. Includes chat, reactions, voice and camera.

## Layout

| Path                 | What                                               |
| -------------------- | -------------------------------------------------- |
| `packages/protocol`  | Zod wire protocol shared by every part             |
| `packages/sync-core` | Pure sync logic: clock, drift, buffering, session  |
| `packages/client`    | Room client and HTML5 player adapter               |
| `workers/room`       | Cloudflare Worker plus one Durable Object per room |
| `apps/web`           | React app (Vite, Tailwind)                         |
| `apps/extension`     | WXT browser extension (Chrome, Edge, Firefox)      |
| `docs`               | Design doc and ADRs                                |

## Setup

1. `pnpm install` (Node 22 or newer, pnpm 12).
2. `cp .dev.vars.example workers/room/.dev.vars`. It sets `ENVIRONMENT=local`; without it the Worker behaves as production and refuses to create rooms (503) until `CREATE_CODE` and `LOG_SALT` are set. An older copy of this file needs the new `ENVIRONMENT` and `LOG_SALT` lines.
3. Voice, camera and tab share need a LiveKit server. Run `livekit-server --dev --bind 127.0.0.1 --node-ip <your LAN IP>`. Chrome skips loopback ICE candidates, so `--node-ip 127.0.0.1` never connects.
4. `pnpm dev` starts the app on http://localhost:5173 and the API on port 8787.

## Extension (sideload)

`pnpm --filter @watchroom/extension build`, then load `apps/extension/.output/chrome-mv3-sideload` as an unpacked extension (`chrome://extensions`, developer mode). Open a party, then open a supported site and click "Watch with your party".

Before a release that touches the extension, run the manual checklist in [`docs/manual/site_verification.md`](docs/manual/site_verification.md) on the real sites.

Store builds need the app's origin: `WXT_APP_ORIGINS=https://your.domain pnpm --filter @watchroom/extension build:store`. Without it the build refuses to run.

## Extension release

1. Set `version` in `apps/extension/package.json`, merge it to `main`.
2. Tag that commit `ext-v<version>` and push the tag. `.github/workflows/release-extension.yml` checks that the tag has the right shape, is on `main` and matches the version, builds the Chrome and Firefox zips plus a sources zip, checks the extracted zips against the release policy in a separate job, and publishes a GitHub release with `SHA256SUMS`.
3. Repository variables: `APP_ORIGIN` (required for a release) and `EXTENSION_GECKO_ID` (the Firefox add-on id; the placeholder fails a release). Anyone who can push a tag can publish a release. A private repository on the free plan cannot have tag rulesets, so keep write access to yourself; [`docs/ops/owner_checklist.md`](docs/ops/owner_checklist.md) has the check and the ruleset to add after an upgrade.
4. Pull requests that touch the extension, and manual runs, are dry runs: they build and check the zips but upload no artifact, so they use no Actions storage.

Store submission (Chrome Web Store, Firefox add-ons) is not set up yet; what it needs is in [`docs/release/store_prep.md`](docs/release/store_prep.md).

## Web build

`pnpm build` writes the app's CSP from two exact origins and fails without them: `APP_ORIGIN=https://your.domain LIVEKIT_ORIGIN=https://your.livekit.host pnpm build`. Both must be bare `https` origins (no path or trailing slash). The E2E build alone sets `WEB_BUILD_TARGET=e2e`, which also allows `http` on loopback. `pnpm dev` needs neither. Known limit: with LiveKit Cloud, the client's fallback to other regional hosts after a failed connection is blocked by the exact origin, so a call that fails on the primary region does not fail over. The wildcard `wss://*.livekit.cloud` is deliberately not allowed, because every LiveKit customer shares that domain.

## Operations

- [`docs/ops/owner_checklist.md`](docs/ops/owner_checklist.md): everything only the owner can switch on, with the command and the check for each
- [`docs/ops/runbook.md`](docs/ops/runbook.md): what to do when the probe or an alert fires, and how to roll back
- [`docs/ops/alerts.md`](docs/ops/alerts.md): alert definitions and their queries
- [`docs/ops/metrics.md`](docs/ops/metrics.md), [`docs/ops/probe.md`](docs/ops/probe.md), [`docs/ops/load.md`](docs/ops/load.md): metrics schema, synthetic probe, load tests

## Checks

- `pnpm check`: format, lint, typecheck, unit tests, build (set the two origins above first)
- `pnpm test:e2e`: API, UI and extension E2E. Playwright starts `wrangler dev` itself; a running server on 8787 is reused without a rebuild.

TypeScript: `tsc` is TypeScript 7 (`@typescript/native`), and `typescript` is aliased to the TS 6 API package because typescript-eslint does not support TS 7 yet.
