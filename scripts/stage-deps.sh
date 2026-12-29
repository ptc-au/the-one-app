#!/usr/bin/env bash
# Stages the Blood v0.0.26 packages that workspace.blood names into pkg/ (gitignored, replaced whole) from anomalyco/blood.
# Run it again after either changes.
set -euo pipefail
tag=v0.0.26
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
# A package such as `ui` brings the ones in its folder along.
packages=$(grep -o '"pkg/[^/"]*' workspace.blood | tr -d '"' | sort -u)
git -C "$repo" archive "$tag" $packages | tar xf - -C "$stage"
for fix in scripts/pkg-*.patch; do patch -s -d "$stage" -p1 < "$fix"; done
# A sample from Blood's guide, which `blood check` refuses in any workspace where something uses `ui.app`.
rm "$stage/pkg/ui/app/guide_tests.blood"
rm -rf pkg
mv "$stage/pkg" pkg
echo "Staged Blood $tag packages into pkg/"
