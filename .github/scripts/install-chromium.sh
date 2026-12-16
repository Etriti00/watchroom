#!/usr/bin/env bash
# Installs Playwright's Chromium for CI, and its system libraries only when they are missing.
#
# `playwright install --with-deps` runs apt on every job, and a slow Ubuntu mirror once made that
# take 13 minutes, starving the E2E job of its time limit (issue #31). The runner image already
# ships most of Chromium's libraries, so apt runs only when a browser binary or one of its bundled
# libraries reports a missing dependency. When nothing can be checked (no binary found, or ldd
# printed nothing) it falls back to the full install.
# Fonts are not checked: no test compares screenshots.
set -euo pipefail

pnpm exec playwright install chromium

cache="${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}"
mapfile -t binaries < <(find "$cache" -type f \( -name chrome -o -name chrome-headless-shell -o -name '*.so' \))
if [ "${#binaries[@]}" -eq 0 ]; then
  echo "No Chromium binary found under $cache; installing all system dependencies."
  pnpm exec playwright install-deps chromium
  exit 0
fi

report=$(ldd "${binaries[@]}" 2>/dev/null || true)
if [ -z "$report" ]; then
  echo 'ldd printed nothing; installing all system dependencies.'
  pnpm exec playwright install-deps chromium
  exit 0
fi
missing=$(grep 'not found' <<<"$report" | sort -u || true)
if [ -n "$missing" ]; then
  printf 'Missing libraries:\n%s\n' "$missing"
  pnpm exec playwright install-deps chromium
else
  echo "All libraries present for ${#binaries[@]} Chromium files; skipping apt."
fi
