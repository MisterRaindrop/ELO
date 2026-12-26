#!/bin/bash
# Sync into a fixed QA-only folder. --run starts a detached window after sync.
set -euo pipefail
host=${E2E_MAC_HOST:-e2e-mac}
user=${E2E_MAC_USER:-elo-qa}
[[ $user =~ ^[a-zA-Z0-9._-]+$ ]] || { echo 'Invalid E2E_MAC_USER' >&2; exit 2; }
[[ $host =~ ^([a-zA-Z0-9._-]+@)?[a-zA-Z0-9][a-zA-Z0-9._-]*$ ]] || { echo 'Invalid E2E_MAC_HOST' >&2; exit 2; }
dry=false
job=''
while (($#)); do
  case "$1" in
    --dry-run) dry=true ;;
    --run)
      [[ $# -ge 2 && -n $2 ]] || exit 2
      job=$2
      shift ;;
    *) echo "Usage: $0 [--dry-run] [--run <cmd>]" >&2; exit 2 ;;
  esac
  shift
done
root=$(cd "$(dirname "$0")/../.." && pwd -P)
dest=${E2E_MAC_DEST:-/Users/$user/elo-e2e}
guard="test \"\$(id -un)\" = '$user' && test \"\$HOME\" = '/Users/$user' && test ! -L \"\$HOME\" && test ! -L '$dest'"
args=(-az --safe-links --exclude=.git --exclude=node_modules
      --exclude=target --exclude=out --exclude=release --exclude=.vite-cache
      --exclude=reports --exclude='.env' --exclude='.env.*' --exclude='.DS_Store')
if $dry; then
  args+=(--dry-run)
  printf '%q ' rsync "${args[@]}" "$root/" "$host:$dest/"
  printf '\n'
  if [[ -n $job ]]; then printf 'Aqua tmux e2e would run %q\n' "$job"; fi
  exit 0
fi
ssh -o BatchMode=yes "$host" "$guard && mkdir -p '$dest' && test -O '$dest'"
rsync "${args[@]}" -e 'ssh -o BatchMode=yes' "$root/" "$host:$dest/"
if [[ -n $job ]]; then
  # Pass the job as a single shell argument through SSH, without evaluating it locally.
  quoted=${job//\'/\'\\\'\'}
  ssh -o BatchMode=yes "$host" "$guard && cd '$dest' && bash scripts/e2e/mac-runner-setup.sh --check && PATH=/opt/homebrew/bin:/usr/local/bin:\$PATH tmux new-window -d -t e2e: -c '$dest' -- '$quoted'"
fi
