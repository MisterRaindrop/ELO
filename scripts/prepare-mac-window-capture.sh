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

# ELO_WEBRTC_FRAMEWORK can select the macOS slice inside an xcframework.
# Optional shasum -a 256 lock (logical filenames, two spaces after hash):
# <hex>  WebRTC.framework/WebRTC
# <hex>  Package.resolved    (required when present)
lock="${ELO_WEBRTC_SHA256_LOCK:-$package/WebRTC.sha256}"
framework="${ELO_WEBRTC_FRAMEWORK:-$package/WebRTC.framework}"
release="$package/.build/release"
if [[ -z "${ELO_WEBRTC_FRAMEWORK:-}" && ! -d "$framework" ]]; then
    framework="$release/WebRTC.framework"
fi
if [[ -n "${ELO_WEBRTC_SHA256_LOCK:-}" && ! -f "$lock" ]] ||
   [[ -n "${ELO_WEBRTC_FRAMEWORK:-}" && ! -f "$framework/WebRTC" ]]; then
    echo "Missing configured WebRTC lock or framework" >&2
    exit 1
fi

sha() { shasum -a 256 < "$1" | awk '{print $1}'; }

check_lock() {
    local source="${1:-$framework}"
    if [[ ( -d "$source" || -f "$lock" ) && ! -f "$source/WebRTC" ]]; then
        echo "Missing WebRTC framework binary: $source/WebRTC" >&2
        exit 1
    fi
    [[ -f "$lock" ]] || return 0
    local expected
    expected="$(sha "$source/WebRTC")  WebRTC.framework/WebRTC"
    if [[ -f "$package/Package.resolved" ]]; then
        expected+=$'\n'"$(sha "$package/Package.resolved")  Package.resolved"
    fi
    if [[ "$(printf '%s\n' "$expected" | LC_ALL=C sort)" != "$(LC_ALL=C sort "$lock")" ]]; then
        echo "WebRTC or Package.resolved SHA-256 lock mismatch" >&2
        exit 1
    fi
}

tree_digest() (
    cd "$1"
    find . -type f -exec shasum -a 256 {} + | LC_ALL=C sort
    find . -type l -exec sh -c 'for link do echo "$link -> $(readlink "$link")"; done' sh {} + | LC_ALL=C sort
)

# Bind both the upstream bytes and the stripped, relocated, ad-hoc signed
# output. SwiftPM can materialize Package.resolved and WebRTC during build.
digest() {
    {
        shasum -a 256 scripts/prepare-mac-window-capture.sh scripts/after-sign.cjs build/entitlements.mac.window-capture.plist
        (cd "$package" && find . -name .build -prune -o -type f \( -name '*.swift' -o -name Package.resolved \) -exec shasum -a 256 {} + | LC_ALL=C sort)
        if [[ -f "$lock" ]]; then sha "$lock"; fi
        if [[ -d "$framework" ]]; then tree_digest "$framework"; fi
        sha "$binary"
        if [[ -d "$output/Frameworks" ]]; then tree_digest "$output/Frameworks"; fi
    } | shasum -a 256 | awk '{print $1}'
}

if [[ -d "$framework" ]]; then
    check_lock
elif [[ -f "$lock" && -f "$package/Package.resolved" ]]; then
    grep -Fxq "$(sha "$package/Package.resolved")  Package.resolved" "$lock" || {
        echo "Package.resolved SHA-256 lock mismatch" >&2
        exit 1
    }
fi
if [[ "$mode" == --ensure || "$mode" == --verify ]]; then
    if [[ -x "$binary" && -f "$manifest" && ( ! -f "$lock" || -d "$framework" ) ]]; then
        current=$(digest)
        if [[ "$(<"$manifest")" == "$current" ]] && node scripts/after-sign.cjs --verify-adhoc "$output"; then
            echo "Mac window capture verified at $binary"
            exit 0
        fi
    fi
    if [[ "$mode" == --verify ]]; then
        echo "Mac window capture is missing or stale. Run $0 --ensure" >&2
        exit 1
    fi
fi

swift build -c release --package-path "$package" \
    -Xswiftc -file-prefix-map -Xswiftc "$PWD=."
check_lock
mkdir -p "$output"
rm -f "$manifest"
rm -rf "$output/Frameworks/WebRTC.framework"
cp "$release/elo-window-capture" "$binary"
strip -x "$binary"
chmod 755 "$binary"
deps=$(otool -L "$binary")
if [[ -d "$framework" ]]; then
    mkdir -p "$output/Frameworks"
    ditto "$framework" "$output/Frameworks/WebRTC.framework"
    check_lock "$output/Frameworks/WebRTC.framework"
    dep=$(printf '%s\n' "$deps" | sed -nE 's/^[[:space:]]*(.*WebRTC\.framework\/.*WebRTC) \(compatibility.*$/\1/p' | sort -u)
    if [[ -n "$dep" && "$dep" != @rpath/* ]]; then
        install_name_tool -change "$dep" "@rpath/WebRTC.framework/${dep##*WebRTC.framework/}" "$binary"
    fi
    paths=$(otool -l "$binary")
    if ! grep -Fq 'path @executable_path/Frameworks (offset' <<< "$paths"; then
        install_name_tool -add_rpath @executable_path/Frameworks "$binary"
    fi
elif [[ "$deps" == *WebRTC.framework/* ]]; then
    echo "Missing linked WebRTC.framework" >&2
    exit 1
fi
# Local package:mac uses identity=null. Smoke-test the packaged helper with
# --list on a Mac with Screen Recording access. Releases re-sign before sealing.
node scripts/after-sign.cjs --prepare-adhoc "$output"
digest > "$manifest"
echo "Mac window capture prepared at $binary"
