#!/usr/bin/env bash
# Usage: bash swap-symlink.sh <target> <link>
set -euo pipefail

target="$1"
link="$2"
tmp="${link}.tmp"

# Serialize shell swaps in this directory so a retry can clear a stale temp
# link without removing the staging link of another swap in progress.
exec 9< "$(dirname -- "$link")"
flock -x 9
rm -f -- "$tmp"
trap 'rm -f -- "$tmp"' EXIT
ln -s -- "$target" "$tmp"
# Same-directory rename keeps the original link reachable until replacement.
mv -Tf -- "$tmp" "$link"
