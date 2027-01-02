# For the other install scripts, which source this.

runs() { [ -f "$1" ] && [ -x "$1" ] && "$1" --version > /dev/null 2>&1 < /dev/null; }

# Puts the new program $1 in the place of $2, and keeps the old one as $2.prev. One that doesn't run never stays there.
swap_in() {
    local new="$1" dest="$2"
    if ! runs "$new"; then
        rm -f "$new"
        echo "The new $dest doesn't run, so nothing was changed" >&2
        return 1
    fi
    rm -f "$dest.prev"
    if [ -e "$dest" ]; then cp -p "$dest" "$dest.prev"; fi
    # A running program keeps its old file this way.
    mv -f "$new" "$dest"
    runs "$dest" && return 0
    if [ -e "$dest.prev" ]; then mv -f "$dest.prev" "$dest"; else rm -f "$dest"; fi
    echo "The new $dest doesn't run in its place, so the old one is back" >&2
    return 1
}
