#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

# Enforce English git messages and UTF-8 for tmux/PTY tests across macOS shells.
export LC_ALL="${LC_ALL:-en_US.UTF-8}"
export LANG="${LANG:-en_US.UTF-8}"

publish_mode=""
for arg in "$@"; do
  case "$arg" in
    --install) export ELO_INSTALL_AFTER_VERIFY=1 ;;
    local|draft|prerelease|always|never)
      if [[ -n "$publish_mode" ]]; then echo "Specify only one release mode." >&2; exit 1; fi
      publish_mode="$arg"
      ;;
    *) echo "Usage: $0 [local|draft|prerelease|always|never] [--install]" >&2; exit 1 ;;
  esac
done
publish_mode="${publish_mode:-draft}"

if [[ "$publish_mode" != local && -f "$HOME/.moshi/signing/notarize.env" ]]; then
  # shellcheck disable=SC1090
  source "$HOME/.moshi/signing/notarize.env"
fi

# Only this signed release entry point auto-discovers a local Developer ID profile.
if [[ -z "${MAC_PROVISIONING_PROFILE+x}" && -f "$HOME/.moshi/signing/elo-mac.provisionprofile" ]]; then
  MAC_PROVISIONING_PROFILE="$HOME/.moshi/signing/elo-mac.provisionprofile"
fi
if [[ -n "${MAC_PROVISIONING_PROFILE:-}" ]]; then
  if [[ ! -f "$MAC_PROVISIONING_PROFILE" || ! -r "$MAC_PROVISIONING_PROFILE" ]]; then
    echo "Error: MAC_PROVISIONING_PROFILE must name a readable Mac provisioning profile." >&2
    exit 1
  fi
  export MAC_PROVISIONING_PROFILE
fi

if ! security find-identity -v -p codesigning | grep -F "Developer ID Application:" >/dev/null; then
  echo "Error: No 'Developer ID Application' signing identity found in Keychain." >&2
  echo "Install your Developer ID Application certificate first, then re-run." >&2
  exit 1
fi

upload=0
if [[ "$publish_mode" != local ]]; then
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
  if [[ "$publish_mode" != never ]]; then
    upload=1
  fi
fi

if [[ "$upload" == 1 ]]; then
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
export MOSHI_SIGNED=1 ELO_SKIP_UPLINK_BUILD=0 RELEASE_TAG RELEASE_TYPE
if [[ "$publish_mode" == local ]]; then
  export MOSHI_NOTARIZE_AFTER_SIGN=0
else
  export MOSHI_NOTARIZE_AFTER_SIGN=1
fi

if [[ "$upload" == 1 ]]; then
  bash scripts/publish-mac-release.sh --check-notes
fi

# macOS ships Bash 3.2. Track each PID explicitly so a successful last job
# cannot mask earlier failures, and drain all writers before leaving a phase.
log_dir="$(mktemp -d "${TMPDIR:-/tmp}/release-mac.XXXXXXXX")"
trap 'rm -rf "$log_dir"' EXIT
pids=()
names=()
phase_start=$SECONDS

report_phase() {
  echo "[release-mac] phase $1 finished in $((SECONDS - phase_start))s"
  phase_start=$SECONDS
}

start_job() {
  local name="$1"
  shift
  echo "[release-mac] starting $name"
  "$@" >"$log_dir/$name.log" 2>&1 &
  pids+=("$!")
  names+=("$name")
}

finish_phase() {
  local i status failed=0
  for ((i = 0; i < ${#pids[@]}; i++)); do
    if wait "${pids[$i]}"; then
      echo "[release-mac] ${names[$i]} passed"
    else
      status=$?
      echo "[release-mac] ${names[$i]} failed (exit $status)" >&2
      cat "$log_dir/${names[$i]}.log" >&2
      failed=1
    fi
  done
  pids=()
  names=()
  report_phase "$1"
  return "$failed"
}

prepare_mac() {
  if [[ ! -d "build/simulator-preview/dist" ]]; then
    npm run prepare:simulator || return $?
  fi
  npm run prepackage:mac
}

start_job audit-clean npm run audit:clean
start_job docs npm run check:docs
if [[ "$publish_mode" != local ]]; then
  start_job npm-audit npm audit --omit=dev --audit-level=high
fi
start_job typecheck npm run typecheck
start_job prepackage prepare_mac
finish_phase A

if [[ "${ELO_SKIP_TESTS:-0}" != 1 && ( "$publish_mode" != local || "${ELO_RUN_TESTS:-0}" == 1 ) ]]; then
  npm test
  report_phase tests
fi

# Vite writes out/{main,preload,renderer}. The daemon bundles in a private
# work dir and publishes out/remote-daemon. Voice staging leaves runtime/bin alone.
start_job app npm run build:app
start_job voice node scripts/prepare-local-voice-runtime.cjs
# One Cargo invocation supplies both the app and the two independent archive signers.
# Keep the handoff private to this release and wait for it before either consumer starts.
native_dir="$log_dir/darwin"
if ! ELO_DARWIN_PREBUILT_DIR="$native_dir" npm run build:rust-binaries; then
  finish_phase B || true
  exit 1
fi
start_job remote-daemon env ELO_DARWIN_PREBUILT_DIR="$native_dir" npm run build:remote-daemon -- --release --darwin
start_job uplink env ELO_DARWIN_PREBUILT_DIR="$native_dir" node scripts/uplink/build-uplink.mjs --darwin
finish_phase B

start_job check-remote-daemon node scripts/remote-daemon/check-remote-daemon.mjs
start_job check-uplink node scripts/uplink/check-uplink.mjs
finish_phase C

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

if [[ "$publish_mode" == local ]]; then
  # electron-builder's PublishManager only writes app-update.yml for dmg/zip.
  # Run the same config resolver before signing so after-sign can verify dir builds.
  cat > "$log_dir/local-after-pack.cjs" <<'JS'
const { writeFile } = require("node:fs/promises");
const { join } = require("node:path");
module.exports = async (context) => {
  const { packager, appOutDir, arch } = context;
  const fromProject = require("node:module").createRequire(join(packager.projectDir, "package.json"));
  const { getAppUpdatePublishConfiguration } = fromProject("app-builder-lib/out/publish/PublishManager.js");
  const config = await getAppUpdatePublishConfiguration(packager, null, arch, false);
  if (!config) throw new Error("Missing macOS updater configuration");
  const { serializeToYaml } = fromProject("builder-util");
  await writeFile(join(packager.getResourcesDir(appOutDir), "app-update.yml"), serializeToYaml(config));
  await fromProject("./scripts/after-pack.cjs")(context);
};
JS
  targets=(dir)
  extra_args+=("-c.afterPack=$log_dir/local-after-pack.cjs")
else
  targets=(dmg zip)
fi

# Bash 3.2 treats an empty extra_args array as unset under set -u.
npx --no-install electron-builder \
  --mac "${targets[@]}" \
  --arm64 \
  --publish never \
  -c.forceCodeSigning=true -c.mac.notarize=false \
  "-c.publish.releaseType=${release_type}" \
  ${extra_args[@]+"${extra_args[@]}"}
report_phase packaging

if [[ "$publish_mode" == local ]]; then
  codesign --verify --deep --strict --verbose=2 release/mac-arm64/ELO.app
  node scripts/audit-package.cjs --app release/mac-arm64/ELO.app
elif [[ "$publish_mode" == never ]]; then
  bash scripts/publish-mac-release.sh --verify-artifacts
else
  # Publishing verifies and, when requested, installs before starting uploads.
  bash scripts/publish-mac-release.sh
fi
if [[ "$upload" == 0 && "${ELO_INSTALL_AFTER_VERIFY:-0}" == 1 ]]; then
  bash scripts/install-macos.sh
fi
report_phase verification-and-publish
echo "[release-mac] $publish_mode finished in ${SECONDS}s total"
