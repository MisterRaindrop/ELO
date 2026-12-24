#!/bin/bash
# Log in graphically as a standard elo-qa user. Connect a powered Mac and
# HDMI dummy plug, disable screen saver/auto-lock in this test account, and
# grant the terminal and CU client Accessibility and Screen Recording access.
# Run --setup from that desktop terminal once. SSH can then use --check.
set -euo pipefail
fail() { echo "incomplete: env:$1" >&2; exit 1; }
mode=${1:---check}
case "$mode" in
  --check|--setup) ;;
  *) echo "Usage: $0 [--check|--setup]" >&2; exit 2 ;;
esac
[[ $(uname) == Darwin ]] || fail unsupported-platform
[[ $(id -un) == elo-qa && $HOME == /Users/elo-qa && -O $HOME && ! -L $HOME ]] || fail unsafe-home
[[ " $(id -Gn) " != *" admin "* ]] || fail admin-account
[[ $(stat -f %Su /dev/console) == elo-qa ]] || fail no-aqua
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
command -v tmux >/dev/null || fail missing-tmux

# Check active external display modes. A dummy adapter appears as a monitor.
system_profiler SPDisplaysDataType -json | /usr/bin/osascript -l JavaScript -e '
  ObjC.import("Foundation")
  const input = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile
  const data = JSON.parse(ObjC.unwrap($.NSString.alloc.initWithDataEncoding(input, 4)))
  const displays = data.SPDisplaysDataType.flatMap(g => g.spdisplays_ndrvs || [])
  if (!displays.some(d => d.spdisplays_online === "spdisplays_yes" &&
      !/internal/i.test(d.spdisplays_connection_type || "") &&
      /^(1920 x 1080|1440 x 900)\b/.test(d._spdisplays_resolution || d.spdisplays_resolution || "")))
    throw Error("Set the external display to 1920 x 1080 or 1440 x 900")
' || fail dummy-display

session='=e2e'
if [[ $mode == --setup ]]; then
  [[ -z ${SSH_CONNECTION:-} && -z ${SSH_TTY:-} && -z ${TMUX:-} && -t 0 ]] || fail use-desktop-terminal
  [[ $(launchctl managername) == Aqua ]] || fail no-aqua
  if ! tmux has-session -t "$session" 2>/dev/null; then
    # Verify the server context from inside a new pane before marking it usable.
    tmux new-session -d -s e2e
    tmux new-window -d -t e2e: -n verify-aqua 'test "$(launchctl managername)" = Aqua && tmux set-option -t =e2e @elo_aqua yes'
    for attempt in {1..20}; do
      if [[ $(tmux show-options -qv -t "$session" @elo_aqua) == yes ]]; then break; fi
      sleep 0.1
    done
  fi
fi
tmux has-session -t "$session" 2>/dev/null || fail missing-tmux-session
[[ $(tmux show-options -qv -t "$session" @elo_aqua) == yes ]] || fail unverified-aqua-session
has_caffeinate() {
  tmux list-panes -s -t "$session" -F '#{pane_pid}' | while read -r pid; do
    ps -p "$pid" -o command= || true
  done | grep -Eq '^(/usr/bin/)?caffeinate -d -i -m$'
}
if ! has_caffeinate; then
  [[ $mode == --setup ]] || fail missing-caffeinate
  tmux new-window -d -t e2e: -n awake 'exec /usr/bin/caffeinate -d -i -m'
  for attempt in {1..10}; do
    if has_caffeinate; then break; fi
    sleep 0.1
  done
  has_caffeinate || fail missing-caffeinate
fi
echo 'ready: elo-qa display, Aqua tmux e2e and caffeinate'
