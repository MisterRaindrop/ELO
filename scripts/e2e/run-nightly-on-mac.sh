#!/bin/bash
# Nightly ELO flywheel runner for the dedicated MacBook (03:00 local time via launchd).
set -euo pipefail

export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.cargo/bin:/usr/bin:/bin:/usr/sbin:/sbin"
root=$(cd "$(dirname "$0")/../.." && pwd -P)
cd "$root"

user=${E2E_MAC_USER:-$(id -un)}
runs=${FC_NUM_RUNS:-200}
reports_dir="$root/reports/nightly"
index_file="$reports_dir/run-index.jsonl"
digest_file="$reports_dir/latest-digest.md"
mkdir -p "$reports_dir"

mac_runner=""
qa_app="$root/release/qa/mac-arm64/ELO QA.app"
if [[ -d "$qa_app" ]]; then
  mac_runner=$(mktemp "${TMPDIR:-/tmp}/elo-mac-track.XXXXXX.sh")
  trap 'rm -f "$mac_runner"' EXIT
  cat > "$mac_runner" <<EOF
#!/bin/bash
set -euo pipefail
exec node "$root/scripts/e2e/qa-package-smoke.mjs" --allow-user "$user" --app "$qa_app"
EOF
  chmod +x "$mac_runner"
fi

args=(scripts/autotest/run-flywheel-cycle.mjs --runs "$runs" --index "$index_file")
if [[ -n "$mac_runner" ]]; then
  args+=(--mac "$mac_runner")
fi
if [[ "${ELO_PUBLISH_PR:-0}" == "1" ]]; then
  args+=(--publish-pr)
fi

output=$(/usr/bin/caffeinate -i node "${args[@]}")
if [[ -n "$output" ]]; then
  printf '%s\n' "$output" > "$digest_file"
  printf '%s\n' "$output"
else
  printf 'All green (no reportable changes) at %s\n' "$(date -u +"%Y-%m-%dT%H:%M:%SZ")" > "$digest_file"
fi
