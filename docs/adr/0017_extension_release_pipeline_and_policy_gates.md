# ADR 0017: Tag driven extension release with a build and publish split, one version source, and CI policy gates for budgets and manifest

Status: Proposed (2026-12-10), revised after review round 1

## Context

The parent design promises CI built Chromium and Firefox zips on GitHub Releases, a bundle budget, and a release manifest check (no fixture hosts, no broad host permissions). At main 96a4cc5 none of this is enforced: ADR 0007 and ADR 0012 state budgets nobody checks; the sideload manifest trusts `localhost`; the extension version is hard coded in `wxt.config.ts`, `package.json` and `player.content.ts`; `minimum_chrome_version` from ADR 0007 is not set; there is no release workflow. Firefox requires `data_collection_permissions` for new extension submissions (Mozilla, effective 2025-11-03) and Firefox review wants a sources archive.

A release job that both runs dependency code (install, build, zip) and holds a write token is the classic supply chain exposure: a compromised transitive dependency could read the token, rewrite the zips after any check, regenerate checksums, or push tags. The shipped artifact runs on Netflix, YouTube and the app origin bridge.

## Decision

* **Policy as a pure function** (`scripts/lib/extension-policy.mjs`) applied by `scripts/check-extension.mjs` to an unpacked build in PR CI (store variant with a placeholder origin) and, in the release, to the **extracted contents of the final zips**. Rules: permissions exactly `storage`; no host, optional host or optional permissions; no `externally_connectable`, `update_url` or `key`; no `web_accessible_resources` unless limited to site registry hosts with `use_dynamic_url`; content script matches are https and come only from the site registry plus declared app origins; no `<all_urls>`; `world: "MAIN"` only for the Netflix script and never on the app origin; no `all_frames` or `match_about_blank` except for entries named in the policy file (none today); no weakened CSP; `minimum_chrome_version` at least 116; manifest version equals package version; bundles contain no localhost, no `eval(` or `new Function(` beyond a commented library allowlist (expected for zod 4), and no remote script loads; release builds reject placeholder ids and origins.
* **Budgets** are a committed JSON file per app (`apps/extension/budgets.json`, `apps/web/budgets.json`), measured as gzip size of built files with Node's `zlib`, initialized from measurement and capped at the ADR numbers. No dependency is added.
* **Single version source:** `apps/extension/package.json`. `wxt.config.ts` reads it; the content script reads `browser.runtime.getManifest().version`.
* **Release in two jobs.** `release-extension.yml` runs on tags `ext-v<semver>` (shape validated by a regex) and on manual dry run.
  1. `build` (`contents: read`): checkout with `persist-credentials: false` and full history, no cache restore, frozen install, verify the tagged commit is an ancestor of `origin/main`, verify tag equals version, require `APP_ORIGIN`, build the Chromium and Firefox store variants, `wxt zip` for both plus the sources archive, unzip each zip and run the policy check on the extracted files, upload the zips as an artifact. File level reproducibility is reported in the run summary.
  2. `publish` (`contents: write`, tag runs only): checks out nothing, installs nothing, runs no repository code. It downloads the artifact (first party `actions/download-artifact`, pinned by SHA), computes `SHA256SUMS` itself, and creates the release with the preinstalled `gh release create`, so no new third party action is introduced.
  Tag names and dispatch inputs reach scripts only through `env:`, never through `${{ }}` inside `run:`.
* **Tag ruleset (owner action):** creation of `ext-v*` tags is restricted to the owner.
* Distribution to friends stays developer mode sideloading or an unlisted store item (owner decision); publishing to stores is not automated.

## Alternatives considered

* **One job that builds, checks, zips and releases.** Simpler, but exposes the write token to dependency code. Rejected on security review.
* **release please or semantic release for the extension.** Fits the global CI rules for apps with Conventional Commits, but it versions the whole monorepo and adds configuration; the extension is the only thing released this way today. Revisit when the web app and extension release together.
* **`size-limit` or `bundlewatch`.** Good tools, but new dev dependencies for a 100 line script over files we already produce.
* **Manual zips from a developer machine.** Violates the build in CI rule and is not reproducible.
* **Store upload automation (chrome-webstore-upload, web-ext sign).** Needs store credentials that do not exist; deferred until the owner chooses a channel.
* **Check the manifest only in the E2E test (existing).** Tests the E2E build, which intentionally differs from the store build.

## Consequences

* A compromise in the build job can still alter the zips that the publish job then ships (the publish job only isolates the token). Checksums computed in the publish job detect corruption in transit, not compromise. Build provenance or an offline signature is deferred (private repositories need an enterprise plan for GitHub attestations).
* Adding a site means touching the site registry only; the policy follows it automatically, and each addition surfaces as a permission change in the PR diff, as intended.
* A tag with a wrong version, an unexpected shape, a missing `APP_ORIGIN`, or a commit outside main fails before any artifact is published.
* Budgets must be raised deliberately in a PR with a reason; this is the point.
* Zip level hashes may differ between builds because of archive metadata; the reproducibility check therefore compares file contents.
