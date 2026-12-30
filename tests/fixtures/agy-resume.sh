#!/bin/sh
# Installed as "agy" in the two daemon integration tests' private PATH.
set -eu
root=d576e891-51ed-44ea-a600-59309fcd4303
child=5eb280f2-7bdb-4fb0-983a-f6e2227ee6a7
hook() {
  printf '{"conversationId":"%s","rootConversationId":"%s","cwd":"%s","transcriptPath":"%s/transcript_full.jsonl","hookEventName":"%s"}' \
    "$2" "$root" "$PWD" "$PWD" "$1" | "$MOSHI_NODE" "$MOSHI_PANE_TOOL" hook antigravity "$1" "$$"
}

case "$*" in
  "--model test --prompt-interactive first" | "--model test --resume $root") ;;
  *) exit 1 ;;
esac
hook SessionStart "$root"
hook PreInvocation "$root"
hook Stop "$root"
# A child of the same PID must leave all of the parent's files and state intact.
hook SessionStart "$child"
hook PreInvocation "$child"
hook Stop "$child"
printf '%s %s\n' "$MOSHI_LAUNCH_ID" "$*" >> "$HOME/$MOSHI_PANE.launches"
# Exiting normally produces no SessionEnd. The daemon must observe process exit.
read -r line
