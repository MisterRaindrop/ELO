#!/usr/bin/env bash
set -euo pipefail

if [[ "$(uname -s)" != Darwin ]]; then
  echo "Skipping Apple Keychain preparation on non-macOS hosts"
  exit 0
fi
mode="${1:-}"
if (( $# > 1 )) || [[ -n "$mode" && "$mode" != --ensure && "$mode" != --verify ]]; then
  echo "Usage: $0 [--ensure|--verify]" >&2
  exit 1
fi

cd "$(dirname "${BASH_SOURCE[0]}")/.."
source_file=scripts/mac-icloud-keychain/elo_icloud_keychain.m
output=build/mac-icloud-keychain
binary="$output/elo-icloud-keychain.node"
manifest="$output/manifest.sha256"
arch="$(uname -m)"

digest() {
  {
    echo "$arch"
    shasum -a 256 "$source_file" scripts/prepare-mac-icloud-keychain.sh "$binary"
  } | shasum -a 256 | awk '{print $1}'
}

if [[ -n "$mode" ]]; then
  if [[ -f "$binary" && -f "$manifest" && "$(<"$manifest")" == "$(digest)" ]] &&
     /usr/bin/codesign --verify --strict "$binary" && /usr/bin/lipo "$binary" -verify_arch "$arch"; then
    echo "Apple Keychain addon verified at $binary"
    exit 0
  fi
  if [[ "$mode" == --verify ]]; then
    echo "Apple Keychain addon is missing or stale. Run $0 --ensure" >&2
    exit 1
  fi
fi

# Standard macOS Node distributions install the stable Node-API headers next to bin/.
headers="${NODE_INCLUDE_DIR:-$(node -p "require('node:path').resolve(process.execPath, '../../include/node')")}"
if [[ ! -f "$headers/node_api.h" ]]; then
  echo "Missing node_api.h. Set NODE_INCLUDE_DIR to your Node include/node directory." >&2
  exit 1
fi
mkdir -p "$output"
stage="$(mktemp -d "$output/.build.XXXXXXXX")"
trap 'rm -rf "$stage"' EXIT
clang -arch "$arch" -mmacosx-version-min=12.0 -bundle -undefined dynamic_lookup -fobjc-arc -Os \
  -I"$headers" -framework Foundation -framework Security "$source_file" -o "$stage/elo-icloud-keychain.node"
/usr/bin/codesign --force --sign - --timestamp=none "$stage/elo-icloud-keychain.node"
/usr/bin/codesign --verify --strict "$stage/elo-icloud-keychain.node"
mv "$stage/elo-icloud-keychain.node" "$binary"
digest > "$manifest"
