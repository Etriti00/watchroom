# ADR 0015: CI secret scanning with the gitleaks binary, Semgrep CE for static analysis, Dependabot

Status: Proposed (2026-12-10), revised after review round 1 (repository confirmed private)

## Context

Parent section 9 requires secret scanning and static analysis in CI. Today CI has only `pnpm audit --prod --audit-level high`. The repository is private. CodeQL is free only for public repositories, and GitHub's own secret scanning and push protection are paid features on private ones, so neither is available. The project prefers no new dependencies, and nothing here enters the pnpm lockfile. GitHub Actions minutes are a binding cost on a private personal repository, so the scans are kept small.

## Decision

A separate workflow `.github/workflows/security.yml`, triggered on pull requests, pushes to main and weekly. Every `actions/checkout` sets `persist-credentials: false` (also applied to the existing `ci.yml`), so third party tools never see the workflow token.

* **Secrets: gitleaks.** The release binary, pinned to a version and verified against its published checksum inside the job, run over full history with redaction. Why: a free, offline secret scan is required and GitHub's is unavailable. License: MIT. Maintenance: actively maintained open source project. The vendor GitHub Action is not used because it requires a license key for organization accounts. `.gitleaks.toml` extends the default rules with no allowlist: a full history scan with gitleaks 8.30.1 found nothing, including the documented placeholders (`devkey`, `secret`, `LOG_SALT=change-me`). Any future allowlist entry is an exact pattern with a comment; never a path wide ignore.
* **Static analysis: Semgrep Community Edition.** Run from the `semgrep/semgrep` image on Docker Hub (published by Semgrep, Inc.), pinned by digest and pulled through Google's mirror `mirror.gcr.io` since anonymous Docker Hub pulls from the runners were refused with 429 (PR #39; the digest still decides what runs), metrics off, TypeScript, JavaScript, Node.js and OWASP top ten rule sets. All severities are reported. Semgrep uses two scales (ERROR, WARNING, INFO and CRITICAL, HIGH, MEDIUM, LOW, INFO), so the gate (`.github/scripts/semgrep_gate.py`) passes only the known low values (INFO, LOW, WARNING, MEDIUM) and fails on ERROR, HIGH, CRITICAL, any unknown value, and any file Semgrep could not scan. A plain `--severity ERROR --error` was rejected because it hides lower severities and misses the newer scale. Registry rule packs are fetched at run time and are deliberately not pinned, so new rules apply without a repository change; the cost is that a run can fail on a new rule unrelated to the diff. Inline suppression comments are disabled (`--disable-nosem`), and a `Scanner suppressions` job rejects scanner ignore files and inline markers for either scanner, so an exception can only enter through reviewed configuration. `.github/CODEOWNERS` assigns CI and scanner configuration to the owner. Why: the only mainstream static analyzer that works on private repositories without a paid plan. License: LGPL 2.1 for the engine; the registry rules carry the Semgrep Rules License, which permits internal use and restricts competing or SaaS redistribution (not our case). Maintenance: actively developed by Semgrep, Inc. (a community fork, Opengrep, exists as a fallback). If the repository ever becomes public, a CodeQL job can be added; nothing else changes.
* **Dependency updates:** `.github/dependabot.yml` for `npm` and `github-actions`, weekly, grouped, with a cap on open PRs. Dependabot is a built in GitHub feature (no dependency to add). Support for the workspace's pinned pnpm 12 lockfile is unverified: a GitHub changelog reports pnpm 12 support but the evidence found was inconsistent. 17a checks the first run; if it fails, the `npm` entry is dropped, only `github-actions` stays, and npm updates are done by hand behind the existing audit gate.

## Alternatives considered

* **CodeQL.** Best integration, but unusable on a private repository without Advanced Security. Dropped from the first draft of this plan (which selected it by visibility).
* **TruffleHog.** Equivalent to gitleaks; gitleaks chosen for MIT license, simple config and a single binary.
* **Renovate.** More configurable, but needs an app or hosting; Dependabot is built in.
* **Semgrep failing on all severities.** Noise on a one person project would train everyone to ignore the job.

## Consequences

* Container digests and the gitleaks version need periodic bumps; Dependabot's `github-actions` ecosystem does not cover them, so they are listed in the runbook for a monthly check.
* Registry rules are fetched at run time by Semgrep, a small supply chain exposure; accepted because the job has no secrets, read only permissions and no persisted credentials.
* The `security` jobs cost about 3 billed minutes per PR push plus a weekly run (design section 2.4).
