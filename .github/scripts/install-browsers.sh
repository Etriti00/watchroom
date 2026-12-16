#!/usr/bin/env bash
# Installs Playwright browsers for CI, and their system libraries only when they are missing.
# Usage: install-browsers.sh <browser>...   (for example: chromium firefox)
#
# `playwright install --with-deps` runs apt on every job, and a slow Ubuntu mirror once made that
# take 13 minutes, starving the E2E job of its time limit (issue #31). The runner image already
# ships most of the browsers' libraries, so apt runs only when a browser binary or one of its
# bundled libraries reports a missing dependency. When nothing can be checked (no binary found,
# or ldd printed nothing) it falls back to the full install.
# Fonts are not checked: no test compares screenshots.
set -euo pipefail

if [ "$#" -eq 0 ]; then
  echo 'usage: install-browsers.sh <browser>...' >&2
  exit 2
fi
browsers=("$@")

pnpm exec playwright install "${browsers[@]}"

install_deps() {
  echo "$1; installing system dependencies for ${browsers[*]}."
  pnpm exec playwright install-deps "${browsers[@]}"
}

cache="${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}"
mapfile -t binaries < <(find "$cache" -type f \( -name chrome -o -name chrome-headless-shell \
  -o -name firefox -o -name '*.so' \))
if [ "${#binaries[@]}" -eq 0 ]; then
  install_deps "No browser binary found under $cache"
  exit 0
fi

# Browsers ship their own libraries (Firefox its NSS and libmozsqlite3, among others), which plain
# ldd does not see, so it reported them missing and ran apt on every job. As Playwright's own check
# does, each file is checked with the browsers' main folders on the library path, plus its own
# folder for files in subfolders.
browser_dirs=$(for f in "${binaries[@]}"; do
  case "$(basename "$f")" in chrome | chrome-headless-shell | firefox) dirname "$f" ;; esac
done | sort -u | paste -sd: -)
report=$(for f in "${binaries[@]}"; do
  LD_LIBRARY_PATH="$(dirname "$f"):${browser_dirs}${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" \
    ldd "$f" 2>/dev/null || true
done)
if [ -z "$report" ]; then
  install_deps 'ldd printed nothing'
  exit 0
fi
missing=$(grep 'not found' <<<"$report" | sort -u || true)
if [ -n "$missing" ]; then
  printf 'Missing libraries:\n%s\n' "$missing"
  install_deps 'Libraries are missing'
else
  echo "All libraries present for ${#binaries[@]} browser files; skipping apt."
fi
