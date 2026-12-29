#!/bin/bash

set -euo pipefail

project_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source_app="$project_dir/release/mac-arm64/ELO.app"
install_dir="${MOSHI_HUB_INSTALL_DIR:-/Applications}"
target_app="$install_dir/ELO.app"
legacy_app="$install_dir/Moshi Hub.app"
staging_app="$install_dir/.ELO.installing.$$"
timestamp="$(date +%Y%m%d-%H%M%S)"
backup_app="$install_dir/.ELO.backup.$timestamp.$$"
legacy_backup_app="$install_dir/.Moshi Hub.backup.$timestamp.$$"

if [[ $# -gt 1 || ( $# -eq 1 && "$1" != "--rebuild" ) ]]; then
  echo "Usage: $0 [--rebuild]" >&2
  exit 1
fi

if [[ "${1:-}" == "--rebuild" ]]; then
  npm --prefix "$project_dir" run package:mac:local
elif [[ ! -d "$source_app" ]]; then
  if security find-identity -v -p codesigning | grep -F 'Developer ID Application:' >/dev/null; then
    npm --prefix "$project_dir" run package:mac:local
  else
    npm --prefix "$project_dir" run package:mac
  fi
fi

if [[ ! -d "$install_dir" ]]; then
  echo "Install directory does not exist: $install_dir" >&2
  exit 1
fi

if [[ ! -w "$install_dir" ]]; then
  echo "Install directory is not writable: $install_dir" >&2
  echo "Run this script from an administrator account or set MOSHI_HUB_INSTALL_DIR." >&2
  exit 1
fi

case "$target_app" in
  */ELO.app) ;;
  *)
    echo "Refusing to replace an unexpected path: $target_app" >&2
    exit 1
    ;;
esac

is_moshi_gui_running() {
  local target_bin="$target_app/Contents/MacOS/ELO"
  local legacy_bin="$legacy_app/Contents/MacOS/Moshi Hub"
  local suffix="/ELO.app/Contents/MacOS/ELO"
  local legacy_suffix="/Moshi Hub.app/Contents/MacOS/Moshi Hub"
  ps -Ao args= | \
    TARGET_BIN="$target_bin" LEGACY_BIN="$legacy_bin" \
    SUFFIX="$suffix" LEGACY_SUFFIX="$legacy_suffix" awk '
    function matches_exact(line, bin, bin_len) {
      return substr(line, 1, bin_len) == bin &&
        (length(line) == bin_len || substr(line, bin_len + 1, 1) == " ")
    }
    function matches_suffix(line, sfx, sfx_len, pos, after) {
      pos = index(line, sfx)
      if (pos > 0 && substr(line, 1, 1) == "/") {
        after = pos + sfx_len
        if (after > length(line) || substr(line, after, 1) == " ") {
          return 1
        }
      }
      return 0
    }
    BEGIN {
      target = ENVIRON["TARGET_BIN"]
      legacy = ENVIRON["LEGACY_BIN"]
      suffix = ENVIRON["SUFFIX"]
      legacy_suffix = ENVIRON["LEGACY_SUFFIX"]
      target_len = length(target)
      legacy_len = length(legacy)
      suffix_len = length(suffix)
      legacy_suffix_len = length(legacy_suffix)
      found = 0
    }
    {
      if (index($0, "daemon-entry.js") > 0) next
      if (index($0, "Moshi Hub Daemon") > 0) next

      if (matches_exact($0, target, target_len) || matches_exact($0, legacy, legacy_len)) {
        found = 1
        next
      }

      if (matches_suffix($0, suffix, suffix_len) || matches_suffix($0, legacy_suffix, legacy_suffix_len)) {
        found = 1
      }
    }
    END { exit(found ? 0 : 1) }
  '
}

if is_moshi_gui_running; then
  osascript -e 'tell application id "com.misterraindrop.moshihub" to quit' \
    >/dev/null 2>&1 || true

  for _attempt in {1..20}; do
    if ! is_moshi_gui_running; then
      break
    fi
    sleep 0.25
  done

  if is_moshi_gui_running; then
    echo "ELO (or previous Moshi Hub) is still running. Quit it and run the installer again." >&2
    exit 1
  fi
fi

rm -rf "$staging_app"
ditto "$source_app" "$staging_app"

if [[ -e "$target_app" ]]; then
  mv "$target_app" "$backup_app"
fi

if [[ -e "$legacy_app" ]]; then
  mv "$legacy_app" "$legacy_backup_app"
fi

if ! mv "$staging_app" "$target_app"; then
  if [[ -e "$backup_app" ]]; then mv "$backup_app" "$target_app"; fi
  if [[ -e "$legacy_backup_app" ]]; then mv "$legacy_backup_app" "$legacy_app"; fi
  exit 1
fi
xattr -dr com.apple.quarantine "$target_app" 2>/dev/null || true
open "$target_app"

echo "Installed and opened $target_app"
if [[ -e "$backup_app" ]]; then echo "Previous app saved at $backup_app"; fi
if [[ -e "$legacy_backup_app" ]]; then echo "Previous legacy app saved at $legacy_backup_app"; fi
