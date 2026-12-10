# ADR 0017: Tag driven extension release, one version source, and CI policy gates for budgets and manifest

Status: Proposed (2026-12-10)

## Context

The parent design promises CI built Chromium and Firefox zips on GitHub Releases, a bundle budget, and a release manifest check (no fixture hosts, no broad host permissions). At main 96a4cc5 none of this is enforced: ADR 0007 and ADR 0012 state budgets nobody checks; the sideload manifest trusts `localhost`; the extension version is hard coded in `wxt.config.ts`, `package.json` and `player.content.ts`; `minimum_chrome_version` from ADR 0007 is not set; there is no release workflow. Firefox requires `data_collection_permissions` for new extension submissions (Mozilla, effective 2025-11-03) and Firefox review wants a sources archive.

## Decision

* **Policy as a pure function** (`scripts/lib/extension-policy.mjs`) applied by `scripts/check-extension.mjs` to an unpacked build, in PR CI (store variant with a placeholder origin) and again inside the release workflow. Rules: permissions exactly `storage`; no host permissions, no `externally_connectable`; content script matches are https and come only from the site registry plus declared app origins; no `<all_urls>`; no localhost or `eval` in bundles; `minimum_chrome_version` at least 116; manifest version equals package version; release builds reject placeholder ids and origins.
* **Budgets** are a committed JSON file per app (`apps/extension/budgets.json`, `apps/web/budgets.json`), measured as gzip size of built files with Node's `zlib`, initialized from measurement and capped at the ADR numbers. No dependency is added.
* **Single version source:** `apps/extension/package.json`. `wxt.config.ts` reads it; the content script reads `browser.runtime.getManifest().version`.
* **Release:** pushing a tag `ext-v<semver>` runs `release-extension.yml`: verify tag equals version, require `APP_ORIGIN`, build Chromium and Firefox store variants, run the policy check, `wxt zip` for both plus the sources archive, write `SHA256SUMS`, create a GitHub Release. `contents: write` is granted to that job only. A manual dry run uploads artifacts instead. File level reproducibility (two builds, identical per file hashes) is reported in the run summary.
* Distribution to friends stays developer mode sideloading or an unlisted store item (owner decision); publishing to stores is not automated.

## Alternatives considered

* **release please or semantic release for the extension.** Fits the global CI rules for apps with Conventional Commits, but it versions the whole monorepo and adds configuration; the extension is the only thing released this way today. Revisit when the web app and extension release together.
* **`size-limit` or `bundlewatch`.** Good tools, but new dev dependencies for a 100 line script over files we already produce.
* **Manual zips from a developer machine.** Violates the build in CI rule and is not reproducible.
* **Store upload automation (chrome-webstore-upload, web-ext sign).** Needs store credentials that do not exist; deferred until the owner chooses a channel.
* **Check the manifest only in the E2E test (existing).** Tests the E2E build, which intentionally differs from the store build.

## Consequences

* Adding a site means touching the site registry only; the policy follows it automatically, but each addition surfaces as a permission change in the PR diff, as intended.
* A tag with a wrong version or a missing `APP_ORIGIN` fails before any artifact exists.
* Budgets must be raised deliberately in a PR with a reason; this is the point.
* Zip level hashes may differ between builds because of archive metadata; the reproducibility check therefore compares file contents.
* Provenance attestation is not enabled (private repositories need an enterprise plan); it can be added later without changing the pipeline shape.
