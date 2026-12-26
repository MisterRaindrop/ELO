#!/usr/bin/env bash
set -euo pipefail

if [[ "$(uname -s)" != Darwin ]]; then
    echo "Skipping Mac window capture preparation on non-macOS hosts"
    exit 0
fi

mode="${1:-}"
if (( $# > 1 )) || [[ -n "$mode" && "$mode" != --ensure && "$mode" != --verify ]]; then
    echo "Usage: $0 [--ensure|--verify]" >&2
    exit 1
fi

cd "$(dirname "${BASH_SOURCE[0]}")/.."
package=scripts/mac-window-capture
output=build/mac-window-capture
binary="$output/elo-window-capture"
manifest="$output/manifest.sha256"

# Include Package.swift and source paths, independent of the checkout location
# and filesystem traversal order. Exclude SwiftPM's generated build sources.
digest=$(
    cd "$package" &&
    find . -name .build -prune -o -type f -name '*.swift' -exec shasum -a 256 {} + |
        LC_ALL=C sort | shasum -a 256 | awk '{print $1}'
)

if [[ "$mode" == --ensure || "$mode" == --verify ]]; then
    if [[ -f "$binary" && -x "$binary" && -f "$manifest" ]] && [[ "$(<"$manifest")" == "$digest" ]]; then
        echo "Mac window capture verified at $binary"
        exit 0
    fi
    if [[ "$mode" == --verify ]]; then
        echo "Mac window capture is missing or stale. Run $0 --ensure" >&2
        exit 1
    fi
fi

swift build -c release --package-path "$package" \
    -Xswiftc -file-prefix-map -Xswiftc "$PWD=."
mkdir -p "$output"
cp "$package/.build/release/elo-window-capture" "$binary"
strip -x "$binary"
chmod 755 "$binary"
printf '%s\n' "$digest" > "$manifest"
echo "Mac window capture prepared at $binary"
