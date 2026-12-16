#!/usr/bin/env bash
# Unzips the Chrome and Firefox release zips into fresh directories and checks the extracted files
# against the release policy (hardening 7.6, 17m). Used by the release workflow: in the build job
# for a dry run, and in the separate verify job for a tag release.
#
# usage: scripts/verify-extension-zips.sh <zip dir> <version> <work dir> [--release]
set -euo pipefail

zips=$1 version=$2 work=$3 release=${4:-}
case "$version" in *[!0-9.]* | '') echo '::error::bad version' >&2; exit 1 ;; esac
if [ -n "$release" ] && [ "$release" != --release ]; then
  echo "::error::unknown flag $release" >&2
  exit 2
fi

here=$(cd "$(dirname "$0")" && pwd)
for browser in chrome firefox; do
  dir="$work/unpacked-$browser"
  mkdir "$dir"
  unzip -q "$zips/watchroom-$version-$browser.zip" -d "$dir"
  node "$here/check-extension.ts" extension "$dir" ${release:+"$release"}
done
