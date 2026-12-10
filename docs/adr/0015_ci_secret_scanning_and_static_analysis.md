# ADR 0015: CI secret scanning with the gitleaks binary, CodeQL or Semgrep CE by repository visibility, Dependabot

Status: Proposed (2026-12-10)

## Context

Parent section 9 requires secret scanning and static analysis in CI. Today CI has only `pnpm audit --prod --audit-level high`. The repository's visibility is not known. CodeQL is free for public repositories and needs GitHub Advanced Security for private ones. The project prefers no new dependencies, and nothing here needs to enter the pnpm lockfile.

## Decision

A separate workflow `.github/workflows/security.yml`, triggered on pull requests, pushes to main and weekly:

* **Secrets:** the gitleaks release binary (MIT license, actively maintained), pinned to a version and verified against its published checksum inside the job, run over full history with redaction. A `.gitleaks.toml` allowlist covers only the documented placeholders in `.dev.vars.example`. The vendor GitHub Action is not used because it requires a license key for organization accounts.
* **Static analysis:** two jobs guarded by `github.event.repository.private`. CodeQL (JavaScript and TypeScript, actions pinned by SHA) runs on public repositories. Semgrep Community Edition (LGPL 2.1 engine, run from a container pinned by digest, metrics off, `--error`) runs on private ones. Semgrep registry rules carry their own license, which allows internal use.
* **Dependency updates:** `.github/dependabot.yml` for `npm` (handles the pnpm workspace) and `github-actions` (keeps SHA pins current), weekly, grouped, with a cap on open PRs. Each update passes the full pipeline before merge.
* Findings at high or critical severity fail the job. Waivers are narrow, commented, and reviewed.

## Alternatives considered

* **CodeQL only.** Best integration, but unusable on a private repository without paid features.
* **Semgrep only.** Works everywhere, but forgoes the free, deeper GitHub native analysis when the repository is public.
* **TruffleHog.** Also good; gitleaks chosen for MIT license, simple config and single binary. Either satisfies the requirement.
* **Renovate.** More configurable, but requires hosting or installing an app; Dependabot is built in.
* **Wait for the owner's visibility decision.** Rejected: the dual job design removes the dependency on the answer.

## Consequences

* Two of the three scan jobs are skipped on any given repository; required status checks must be configured to tolerate the skipped one (owner action).
* Container digests and the gitleaks version need periodic bumps; Dependabot's `github-actions` ecosystem does not cover them, so they are listed in the runbook for the weekly review.
* Registry rules are fetched at run time for Semgrep, a small supply chain exposure; accepted because the job has no secrets and read only permissions.
