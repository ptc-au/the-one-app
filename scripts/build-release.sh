#!/usr/bin/env bash
# Builds the small release binaries: one-v2, one-shell and one-browser-sidecar.
#
#   scripts/build-release.sh [--out-dir DIR] [--strip-locations]
#
#   --out-dir DIR       Where to put them (default: bin/). Nothing there changes unless all three build.
#   --strip-locations   About 11% smaller, but a crash then says "in ? (expr -1)" instead of "at main.blood:5".
set -euo pipefail

repo=$(cd "$(dirname "$0")/.." && pwd)
out="$repo/bin"
extra=()
while [ $# -gt 0 ]; do
    case "$1" in
        --out-dir) out=${2:?--out-dir needs a folder}; shift 2 ;;
        --strip-locations) extra+=(--strip-blame); shift ;;
        -h|--help) sed -n '2,7s/^# \{0,1\}//p' "$0"; exit 0 ;;
        *) echo "build-release.sh: unknown option $1" >&2; exit 2 ;;
    esac
done
mkdir -p "$out"
out=$(cd "$out" && pwd)
# First, since an older system clang can't build the shell: its C uses #embed, which came with clang 19.
export PATH="/usr/lib/llvm-20/bin:$HOME/.blood/bin:$PATH"

stage=$(mktemp -d "$out/.build-release.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT

# Blood links with the system linker, which can't fold identical functions or merge the ends of strings. lld can.
# Only the link gets the extra flags, so compiled objects are the same as any other build's.
if [ "$(uname -s)" = Linux ]; then
    ONE_CLANG=$(command -v "${BLOOD_CC:-clang}") || { echo "build-release.sh: clang is missing" >&2; exit 1; }
    "$ONE_CLANG" -fuse-ld=lld -Wl,--version >/dev/null 2>&1 || { echo "build-release.sh: lld is missing" >&2; exit 1; }
    cat > "$stage/cc" <<'CC'
#!/usr/bin/env bash
case "${1:-}" in
    @*) exec "$ONE_CLANG" "$@" -fuse-ld=lld -Wl,--icf=safe -Wl,-O2 ;;
    *) exec "$ONE_CLANG" "$@" ;;
esac
CC
    chmod +x "$stage/cc"
    export ONE_CLANG BLOOD_CC="$stage/cc"
fi

cd "$repo"
build() { # NAME PACKAGE OPT
    blood build "$2" --release --opt="$3" ${extra[@]+"${extra[@]}"} -o "$stage/$1"
}
# The server runs plugins and SQL, which -Os makes about 20% slower. The other two mostly wait.
build one-v2 cli 2
build one-shell shell s
build one-browser-sidecar browser-sidecar s

for name in one-v2 one-shell one-browser-sidecar; do
    mv -f "$stage/$name" "$out/$name"
    printf '%-20s %9d bytes, %9d gzipped\n' "$name" "$(wc -c < "$out/$name")" "$(gzip -9c "$out/$name" | wc -c)"
done
