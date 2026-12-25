#!/usr/bin/env bash
# Stages Blood v0.0.22 first-party packages into pkg/ (gitignored, replaced whole) from anomalyco/blood.
set -euo pipefail
tag=v0.0.22
repo=${XDG_CACHE_HOME:-$HOME/.cache}/psychoscript/blood.git
if [ ! -d "$repo" ]; then
    mkdir -p "$(dirname "$repo")"
    git init -q --bare "$repo"
fi
if ! git -C "$repo" rev-parse --verify "refs/tags/$tag" >/dev/null 2>&1; then
    git -C "$repo" fetch -q --depth=1 https://github.com/anomalyco/blood.git "refs/tags/$tag:refs/tags/$tag"
fi
cd "$(dirname "$0")/.."
stage=$(mktemp -d .pkg-stage.XXXXXXXX)
trap 'rm -rf "$stage"' EXIT
git -C "$repo" archive "$tag" \
  pkg/abi pkg/ansi pkg/bsqlite pkg/cache pkg/color pkg/diff pkg/git pkg/gpu pkg/http \
  pkg/image pkg/jsonrpc pkg/log pkg/math pkg/md pkg/motion pkg/objc pkg/pool pkg/pty \
  pkg/regex pkg/schedule pkg/shader pkg/svg pkg/terminal pkg/time pkg/tls pkg/toml \
  pkg/ui pkg/verify pkg/vt pkg/walk | tar xf - -C "$stage"
rm -rf pkg
mv "$stage/pkg" pkg
echo "Staged Blood $tag packages into pkg/"
