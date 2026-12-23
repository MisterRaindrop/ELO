#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

# Enforce English git messages and UTF-8 for tmux/PTY tests across macOS shells.
export LC_ALL="${LC_ALL:-en_US.UTF-8}"
export LANG="${LANG:-en_US.UTF-8}"

if [[ -f "$HOME/.moshi/signing/notarize.env" ]]; then
  # shellcheck disable=SC1090
  source "$HOME/.moshi/signing/notarize.env"
fi

publish_mode="${1:-draft}"
case "$publish_mode" in
  draft|prerelease|always|never) ;;
  *)
    echo "Usage: $0 [draft|prerelease|always|never]" >&2
    exit 1
    ;;
esac

if ! security find-identity -v -p codesigning | grep -q "Developer ID Application:"; then
  echo "Error: No 'Developer ID Application' signing identity found in Keychain." >&2
  echo "Install your Developer ID Application certificate first, then re-run." >&2
  exit 1
fi

has_api_key=0
if [[ -n "${APPLE_API_KEY:-}" && -n "${APPLE_API_KEY_ID:-}" && -n "${APPLE_API_ISSUER:-}" ]]; then
  has_api_key=1
fi
has_apple_id=0
if [[ -n "${APPLE_ID:-}" && -n "${APPLE_APP_SPECIFIC_PASSWORD:-}" && -n "${APPLE_TEAM_ID:-}" ]]; then
  has_apple_id=1
fi
if [[ "$has_api_key" -eq 0 && "$has_apple_id" -eq 0 ]]; then
  echo "Error: Notarization credentials are missing." >&2
  echo "Set APPLE_API_KEY, APPLE_API_KEY_ID, APPLE_API_ISSUER (recommended)" >&2
  echo "or APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD, APPLE_TEAM_ID." >&2
  exit 1
fi

if [[ "$publish_mode" != "never" ]]; then
  if [[ -z "${GH_TOKEN:-}" ]] && command -v gh >/dev/null && gh auth token >/dev/null 2>&1; then
    GH_TOKEN="$(gh auth token)"
    export GH_TOKEN
  fi
  if [[ -z "${GH_TOKEN:-}" ]]; then
    echo "Error: GH_TOKEN is required to upload releases to GitHub." >&2
    exit 1
  fi
  if ! command -v gh >/dev/null; then
    echo "Error: GitHub CLI (gh) is required to upload releases." >&2
    exit 1
  fi
fi

release_type=draft
if [[ "$publish_mode" == "prerelease" ]]; then
  release_type=prerelease
elif [[ "$publish_mode" == "always" ]]; then
  release_type=release
fi
RELEASE_TAG="$(node -p '"v" + require("./package.json").version')"
RELEASE_TYPE="$release_type"
export MOSHI_SIGNED=1 MOSHI_NOTARIZE_AFTER_SIGN=1 ELO_SKIP_UPLINK_BUILD=0 RELEASE_TAG RELEASE_TYPE

if [[ "$publish_mode" != "never" ]]; then
  bash scripts/publish-mac-release.sh --check-notes
fi
npm run audit:clean
npm run check:docs
npm audit --omit=dev --audit-level=high

npm run typecheck
npm test
if [[ ! -d "build/simulator-preview/dist" ]]; then
  npm run prepare:simulator
fi
npm run prepackage:mac
npm run build:app
npm run build:rust-binaries
npm run build:remote-daemon -- --release
node scripts/uplink/build-uplink.mjs
node scripts/prepare-local-voice-runtime.cjs
node scripts/remote-daemon/check-remote-daemon.mjs
node scripts/uplink/check-uplink.mjs

extra_args=()
if [[ -d "node_modules/electron/dist" ]]; then
  extra_args+=("-c.electronDist=node_modules/electron/dist")
fi
if [[ -n "${MOSHI_RELEASE_REPO:-}" ]]; then
  extra_args+=("-c.publish.repo=${MOSHI_RELEASE_REPO}")
fi
if [[ -n "${MOSHI_RELEASE_OWNER:-}" ]]; then
  extra_args+=("-c.publish.owner=${MOSHI_RELEASE_OWNER}")
fi

npx --no-install electron-builder \
  --mac dmg zip \
  --arm64 \
  --publish never \
  -c.forceCodeSigning=true -c.mac.notarize=false \
  "-c.publish.releaseType=${release_type}" \
  ${extra_args[@]+"${extra_args[@]}"}

if [[ "$publish_mode" == "never" ]]; then
  exec bash scripts/publish-mac-release.sh --verify-artifacts
fi
exec bash scripts/publish-mac-release.sh
