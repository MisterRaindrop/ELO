// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { MOSHI_HOME_RELATIVE } from "../../shared/moshi-paths";

/** Bumped whenever the script body changes so status checks can offer an update. */
export const HOOK_SCRIPT_VERSION = 21;

export const HOOK_RELATIVE_PATH = MOSHI_HOME_RELATIVE.hookScript;
export const HOOK_STATE_RELATIVE_DIR = MOSHI_HOME_RELATIVE.state;

/** Where each running Moshi daemon names its moshi-pane tool (src/daemon/daemon-hook-registry.ts). */
export const HOOK_DAEMONS_RELATIVE_DIR = MOSHI_HOME_RELATIVE.daemons;

/**
 * The Moshi daemon parts of the script, each inserted at one place of the tmux hook. A tmux pane
 * runs them without effect unless Moshi daemons run on the host (their entries in
 * ~/.moshi/daemons) or a session is bound to a daemon terminal: without both, the script does
 * exactly what the v11 tmux hook did (hook-script.test.ts strips these and compares).
 *
 * MOSHI_PANE_BRANCH, right after the arguments are read: the helper that runs a daemon's
 * moshi-pane, and the hand-off of an event in a daemon terminal (no $TMUX_PANE) to moshi-pane.
 * moshi-pane answers 3 for a Codex session that a shared app-server serves elsewhere; the event
 * then goes on, with its input kept, to the session binding below.
 */
export const MOSHI_PANE_BRANCH = String.raw`moshi_in=""
moshi_name=""
# Runs the moshi-pane tool of the Moshi daemon named $1 in ~/${HOOK_DAEMONS_RELATIVE_DIR}.
moshi_tool() {
  case "$1" in ''|.*|*[!A-Za-z0-9._+-]*) return 1 ;; esac
  moshi_entry="$HOME/${HOOK_DAEMONS_RELATIVE_DIR}/$1"
  shift
  [ -f "$moshi_entry" ] || return 1
  { read -r moshi_node; read -r moshi_js; read -r moshi_sock; read -r moshi_token; } < "$moshi_entry"
  [ -n "$moshi_node" ] && [ -f "$moshi_js" ] || return 1
  # A daemon-originated shared server may only use its own runtime.
  # Use token parents because long Unix socket paths can be relocated.
  if [ -n "$moshi_in" ]; then
    [ -n "$MOSHI_DAEMON_TOKEN_FILE" ] && [ -n "$moshi_token" ] &&
      [ "$(dirname "$MOSHI_DAEMON_TOKEN_FILE")" = "$(dirname "$moshi_token")" ] || return 1
  fi
  MOSHI_DAEMON="$moshi_sock" MOSHI_DAEMON_TOKEN_FILE="$moshi_token" ELECTRON_RUN_AS_NODE=1 "$moshi_node" "$moshi_js" "$@"
}
# A Moshi daemon terminal (no tmux pane): its moshi-pane tool records the event in the daemon.
if [ -z "$TMUX_PANE" ] && [ -n "$MOSHI_PANE" ] && [ -n "$MOSHI_DAEMON" ]; then
  if [ -n "$MOSHI_NODE" ] && [ -f "$MOSHI_PANE_TOOL" ]; then
    umask 077
    mkdir -p "$HOME/${HOOK_STATE_RELATIVE_DIR}" 2>/dev/null
    moshi_in="$HOME/${HOOK_STATE_RELATIVE_DIR}/in.$$.tmp"
    cat > "$moshi_in" 2>/dev/null || : > "$moshi_in"
    ELECTRON_RUN_AS_NODE=1 "$MOSHI_NODE" "$MOSHI_PANE_TOOL" hook "$agent" "$event" "$PPID" < "$moshi_in" >/dev/null 2>&1
    # 3: served by a shared app-server for a session elsewhere; placed by its binding below.
    if [ $? != 3 ]; then rm -f "$moshi_in"; exit 0; fi
  else
    cat >/dev/null 2>&1
    exit 0
  fi
fi
`;

/** Before the input is read: a daemon terminal's event handed back by moshi-pane was read already. */
export const DAEMON_INPUT_KEPT = String.raw`[ -n "$moshi_in" ] || `;

/** After the tmux lookup of a Moshi marker: no pane has it, so ask each Moshi daemon. */
export const DAEMON_MARK_LOOKUP = String.raw`            # No tmux pane has the marker: a Moshi daemon terminal may ("moshi <daemon> <terminal id> <root pid>").
            if [ -z "$target" ]; then
              for moshi_entry in "$HOME/${HOOK_DAEMONS_RELATIVE_DIR}/"*; do
                [ -f "$moshi_entry" ] || continue
                moshi_n=$(basename "$moshi_entry")
                moshi_found=$(moshi_tool "$moshi_n" find-bind "$mark" </dev/null 2>/dev/null)
                case "$moshi_found" in *' '*) target="moshi $moshi_n $moshi_found"; break ;; esac
              done
            fi
`;

/** A shared server inherits its daemon's token path even after handover.
 * Keep reads, updates and expiry in that runtime, including bindings to tmux. */
export const DAEMON_BINDING_DIR = String.raw`        binddir="$dir"
        if [ -n "$moshi_in" ]; then
          case "$MOSHI_DAEMON_TOKEN_FILE" in /*/*) ;; *) rm -f "$tmp"; exit 0 ;; esac
          binddir="$(dirname "$MOSHI_DAEMON_TOKEN_FILE")/hook-bindings"
          [ ! -L "$binddir" ] && { [ -d "$binddir" ] || mkdir -m 700 "$binddir" 2>/dev/null || [ -d "$binddir" ]; } ||
            { rm -f "$tmp"; exit 0; }
        fi
`;

/** Reading the binding: one to a Moshi daemon terminal is checked by that daemon, not by tmux. */
export const DAEMON_BINDING = String.raw`          [ "$bpane" = moshi ] && read -r bpane moshi_name moshi_term moshi_pid < "$bind" && bpid=""
`;

/** Before the end for events placed nowhere in tmux: a session bound to a daemon terminal. */
export const DAEMON_HANDOFF = String.raw`# A session bound to a Moshi daemon terminal: that daemon's moshi-pane records the event.
[ -z "$TMUX_PANE" ] && [ -n "$moshi_name" ] && moshi_tool "$moshi_name" hook "$agent" "$event" "$PPID" --bound "$moshi_term" "$moshi_pid" < "$tmp" >/dev/null 2>&1
`;

/** Antigravity CLI expects a JSON response on stdout for non-PreToolUse hooks, even outside Moshi. */
export const ANTIGRAVITY_HOOK_STDOUT = String.raw`if [ "$agent" = antigravity ]; then
  case "$event" in
    Stop) printf '{"decision":""}\n' ;;
    PreToolUse) ;;
    *) printf '{}\n' ;;
  esac
fi
`;

/** Antigravity lifecycle events mapped to working alongside UserPromptSubmit / tool events. */
export const ANTIGRAVITY_WORKING_EVENTS = "|PreInvocation|PostInvocation";

/** Antigravity events carrying the pane's transcript identity. */
export const ANTIGRAVITY_TRANSCRIPT_EVENTS = "|antigravity:SessionStart|antigravity:PreInvocation|antigravity:Stop";

/** Antigravity toolCall.name fallback for tmux hook detail extraction. */
export const ANTIGRAVITY_TOOL_DETAIL = String.raw`
    [ -n "$detail" ] || detail=$(tr '\n' ' ' < "$tmp" | sed -n 's/.*"toolCall"[[:space:]]*:[[:space:]]*{[^}]*"name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | cut -c1-120)`;

/** Child conversations share the terminal environment but never own its turn. */
export const HOOK_SUBAGENT_FILTER = String.raw`moshi_child=$(awk '
  function child(field,    key, value) {
    if (field ~ /^[[:space:]]*"subagent"[[:space:]]*:[[:space:]]*true[[:space:]]*$/) return 1
    if (field !~ /^[[:space:]]*"(agent_id|subagent_id|conversationId|rootConversationId)"[[:space:]]*:[[:space:]]*"[^"]+"[[:space:]]*$/) return 0
    split(field, parts, "\"")
    key = parts[2]; value = parts[4]
    gsub(/^[[:space:]]+|[[:space:]]+$/, "", value)
    if (key == "conversationId") conversation = value
    else if (key == "rootConversationId") root = value
    else if (value != "") {
      if (!id || key == "agent_id") id = value
      return 1
    }
    return 0
  }
  { text = text $0 "\n" }
  END {
    depth = quoted = escaped = found = 0; field = ""
    for (i = 1; i <= length(text); i++) {
      c = substr(text, i, 1)
      if (quoted) {
        field = field c
        if (escaped) escaped = 0
        else if (c == "\\") escaped = 1
        else if (c == "\"") quoted = 0
        continue
      }
      if (c == "\"") { quoted = 1; field = field c; continue }
      if (c == "{" || c == "[") { depth++; if (depth > 1) field = field c; continue }
      if (c == "}" || c == "]") {
        if (depth == 1) { if (child(field)) found = 1; break }
        depth--; field = field c; continue
      }
      if (c == "," && depth == 1) { if (child(field)) found = 1; field = ""; continue }
      if (depth >= 1) field = field c
    }
    if (conversation != "" && root != "" && conversation != root) {
      found = 1
      if (id == "") id = conversation
    }
    if (found) print (id ~ /^[[:alnum:]_.-]+$/ && length(id) <= 80 ? id : "!")
  }
' "$tmp") || { rm -f "$tmp"; exit 0; }
case "$event" in SubagentStart|SubagentStop) [ -n "$moshi_child" ] || moshi_child="!" ;; esac
if [ -n "$moshi_child" ] && { [ -z "$TMUX_PANE" ] || [ "$moshi_child" = "!" ]; }; then
  rm -f "$tmp"; exit 0
fi
`;

/** Inspect argv[0]/argv[1], allowing adjacent native/npm wrappers for one invocation. */
export const HOOK_NESTED_AGENT_FILTER = String.raw`    moshi_command=$(ps -ww -o command= -p "$p" 2>/dev/null)
    moshi_kind=$(printf '%s\n' "$moshi_command" | awk '{for(i=1;i<=(( $1 ~ /(^|\/)(node|nodejs|bun|deno|npm|npx|sh|bash|zsh|dash|ksh|fish)$/ ) ? 2 : 1);i++){v=$i;sub(/^.*\//,"",v);if(v=="agy"||v=="antigravity") {print "antigravity";exit} if(v=="claude"||$i~/claude-code\/cli/||$i~/(^|\/)claude\/versions\/[0-9]+\.[0-9]+\.[0-9]+$/) {print "claude";exit} if(v=="codex"||v=="codex.js"||$i~/@openai\/codex\//) {print "codex";exit}}}')
    case "$moshi_command" in node\ *|*/node\ *|nodejs\ *|*/nodejs\ *|bun\ *|*/bun\ *|deno\ *|*/deno\ *|npm\ *|*/npm\ *|npx\ *|*/npx\ *) moshi_wrapper=1 ;; *) moshi_wrapper=0 ;; esac
    if [ -n "$moshi_kind" ]; then
      if [ -n "$moshi_seen" ] && { [ "$moshi_kind" != "$moshi_seen" ] || [ "$moshi_previous" != "$moshi_kind" ] || [ "$moshi_wrapper" != 1 ]; }; then
        rm -f "$tmp"; exit 0
      fi
      moshi_seen=$moshi_kind
    fi
    moshi_previous=$moshi_kind
`;

/** A shell wrapper may pass the hook event before app-server, even when the script has another name. */
export const HOOK_SHARED_CODEX_FILTER = String.raw`    case "$moshi_command" in *" app-server"*)
      if printf '%s\n' "$moshi_command" | awk -v kind="$moshi_kind" '
        {
          script = ($1 ~ /(^|\/)(sh|bash|zsh|dash|ksh|fish)$/ && $2 !~ /^-/)
          if (kind != "codex" && !(script && kind == "")) exit 1
          for (i=2; i<=NF; i++) if ($i == "--stdio") exit 1
          i = ($1 ~ /(^|\/)(codex|codex\.js)$/ ? 2 : 3)
          if (script && $i ~ /^(SessionStart|UserPromptSubmit|PreInvocation|PostInvocation|PreToolUse|PostToolUse|PostToolUseFailure|PermissionRequest|Stop|Interrupt|SessionEnd)$/) i++
          for (; i<=NF; i++) {
            if ($i ~ /^(-c|--config|-p|--profile|-C|--cd|-m|--model|-s|--sandbox|-a|--ask-for-approval|--enable|--disable)$/) { i++; continue }
            if ($i ~ /^-/) continue
            exit ($i != "app-server")
          }
          exit 1
        }'; then served=1; p=""; fi ;;
    esac
`;

export const HOOK_ROOT_AGENT_FILTER = String.raw`  if [ -n "$panepid" ] && [ "$p" = "$panepid" ]; then
${HOOK_NESTED_AGENT_FILTER}${HOOK_SHARED_CODEX_FILTER}
  fi
`;

/** Only the child identity, state and timestamp cross tmux. Never increment the parent turn sequence. */
export const TMUX_CHILD_UPDATE = String.raw`if [ -n "$moshi_child" ]; then
  [ "$held" = 1 ] || exit 0
  case "$event" in
    Stop|Interrupt|SessionEnd|SubagentStop) child_state="" ;;
    PermissionRequest) child_state=waiting ;;
    *) child_state=working ;;
  esac
  children=$(tmux display-message -p -t "$TMUX_PANE" '#{@moshi_children}' 2>/dev/null |
    awk -v key="$agent:$moshi_child" -v state="$child_state" -v now="$now" '
      BEGIN { if (state != "") { printf "%s:%s:%s ", key, state, now; n++ } }
      { for (i=1; i<=NF && n<64; i++) {
          split($i, v, ":")
          if (v[1] ":" v[2] != key && v[4]+1800 > now) { printf "%s ", $i; n++ }
      } }')
  tmux set-option -p -t "$TMUX_PANE" @moshi_children "$children" >/dev/null 2>&1
  [ "$(readlink "$lock" 2>/dev/null)" = "$$" ] && rm -f "$lock" 2>/dev/null
  exit 0
fi
case "$event" in SessionStart|SessionEnd) tmux set-option -pu -t "$TMUX_PANE" @moshi_children >/dev/null 2>&1 ;; esac
`;

/**
 * Agent hook installed on each host. Codex, Claude, and Antigravity run it as a child process,
 * so it inherits `$TMUX_PANE` and records the agent state as tmux pane options.
 * It prints nothing (both agents interpret hook stdout) and always exits 0 so a
 * Moshi problem can never block the agent.
 *
 * Pane options:
 *   @moshi_state    idle | working | waiting_permission | ended
 *   @moshi_agent    codex | claude
 *   @moshi_event    last hook event name
 *   @moshi_seq      per-pane counter, incremented on every event
 *   @moshi_permseq  @moshi_seq of the permission request still open, else empty
 *   @moshi_ts       epoch seconds on the host
 *   @moshi_detail   permission command / tool name (single line, truncated)
 * The raw payloads of Stop and PermissionRequest are kept in ~/.moshi/state so
 * Moshi can read the last assistant message and the full command.
 *
 * Codex 0.16x may run a TUI session in a shared app-server daemon; its hooks
 * then run there, with whatever pane the daemon was started from. Such an
 * event counts only for the pane its session is bound to: Moshi ends what it
 * pastes into a Codex pane with "[moshi:<@moshi_bind of that pane>]", and the
 * UserPromptSubmit carrying that marker binds the session id to the pane
 * (~/.moshi/state/session-<id> holds "<pane id> <pane pid>"); a prompt
 * without it ends the binding after marking that pane busy, and the session
 * starting again (resumed, maybe elsewhere) ends it at once.
 *
 * A per-pane lock (a symlink naming its owner pid) serialises concurrent hook runs, e.g.
 * parallel tool calls, so the counter never loses increments. A lock whose
 * owner is gone is broken at once, and waiting is capped well below Codex's
 * 2 s hook timeout; only the holder removes the lock. While a permission request is
 * open, tool events for other commands keep the state at waiting_permission;
 * the open request ends with its own command's tool event, Stop, Interrupt, a
 * new prompt, or a session change.
 *
 * A Moshi daemon terminal has no tmux pane: the daemon sets MOSHI_PANE (terminal id),
 * MOSHI_DAEMON (its socket), MOSHI_DAEMON_TOKEN_FILE, and MOSHI_NODE / MOSHI_PANE_TOOL (its
 * own binary and the moshi-pane tool beside its entry). Without $TMUX_PANE the hook hands the
 * event to moshi-pane (src/daemon/moshi-pane.ts), which applies the same rules and keeps the
 * state in the daemon and the payloads in ~/.moshi/state/moshi-<terminal id>.*.
 *
 * Codex's shared app-server serves sessions across both: one started in a daemon terminal may
 * serve a tmux pane's session, one started in a tmux pane a daemon terminal's. So the session
 * binding is one, whatever environment the app-server has: moshi-pane hands such events back,
 * a marker no tmux pane has is looked up in every running daemon (~/.moshi/daemons), and
 * session-<id> holds either "<pane id> <pane pid>" (tmux, as before) or
 * "moshi <daemon> <terminal id> <root pid>", whose events that daemon's moshi-pane records.
 * Without Moshi daemons on the host the tmux hook behaves as in v11 (the daemon parts above).
 */
export const HOOK_SCRIPT = String.raw`#!/bin/sh
# Moshi Hub agent hook v${HOOK_SCRIPT_VERSION}. Usage: moshi-hook <codex|claude|antigravity> <Event>
# Installed and removed by Moshi Hub. Safe to delete; agents keep working without it.
agent=$1
event=$2
${ANTIGRAVITY_HOOK_STDOUT}${MOSHI_PANE_BRANCH}# Only a daemon-served Codex may run outside any pane; its pane comes from the session binding.
if [ -z "$TMUX_PANE" ] && [ "$agent" != codex ]; then cat >/dev/null 2>&1; exit 0; fi
case "$event" in
  SessionStart) state=idle ;;
  UserPromptSubmit${ANTIGRAVITY_WORKING_EVENTS}|PreToolUse|PostToolUse|PostToolUseFailure) state=working ;;
  PermissionRequest) state=waiting_permission ;;
  Stop|Interrupt) state=idle ;;
  SessionEnd) state=ended ;;
  SubagentStart|SubagentStop) state=child ;;
  *) cat >/dev/null 2>&1; exit 0 ;;
esac
PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
umask 077
dir="$HOME/${HOOK_STATE_RELATIVE_DIR}"
mkdir -p "$dir" 2>/dev/null
tmp="$dir/in.$$.tmp"
${DAEMON_INPUT_KEPT}cat > "$tmp" 2>/dev/null || : > "$tmp"
${HOOK_SUBAGENT_FILTER}# $TMUX_PANE is only trustworthy if this hook really runs inside that pane. A
# shared background process (Codex's app-server daemon) keeps the pane it was
# started from, may even still descend from it, and serves sessions in other
# panes: such events count only for the pane their session is bound to.
if [ "$MOSHI_HOOK_ANY_PROCESS" != 1 ]; then
  panepid=""
  [ -n "$TMUX_PANE" ] && panepid=$(tmux display-message -p -t "$TMUX_PANE" '#{pane_pid}' 2>/dev/null)
  served=0
  p=$PPID
  n=0
  while [ -n "$p" ] && [ "$p" != "$panepid" ] && [ "$p" -gt 1 ] 2>/dev/null && [ "$n" -lt 30 ]; do
${HOOK_NESTED_AGENT_FILTER}${HOOK_SHARED_CODEX_FILTER}    [ "$served" = 1 ] && break
    p=$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' ')
    n=$((n + 1))
  done
${HOOK_ROOT_AGENT_FILTER}  if [ -z "$panepid" ] || [ "$p" != "$panepid" ]; then
    TMUX_PANE=""
    [ -z "$moshi_child" ] || { rm -f "$tmp"; exit 0; }
    if [ "$served" = 1 ] && [ "$agent" = codex ]; then
      sid=$(tr '\n' ' ' < "$tmp" | grep -o '"session_id"[[:space:]]*:[[:space:]]*"[A-Za-z0-9_-]*"' | head -n 1 | sed 's/.*"\([A-Za-z0-9_-]*\)"$/\1/')
      if [ -n "$sid" ]; then
${DAEMON_BINDING_DIR}        bind="$binddir/session-$sid"
        mark=""
        if [ "$event" = UserPromptSubmit ]; then
          mark=$(grep -o '\[moshi:[0-9a-f]\{12\}\]' "$tmp" | tail -n 1 | sed 's/^\[moshi:\([0-9a-f]*\)\]$/\1/')
          if [ -n "$mark" ]; then
            target=$(tmux list-panes -a -F '#{@moshi_bind} #{pane_id} #{pane_pid}' 2>/dev/null | grep "^$mark " | head -n 1 | cut -d ' ' -f 2-)
${DAEMON_MARK_LOOKUP}            if [ -n "$target" ]; then
              printf '%s\n' "$target" > "$bind" 2>/dev/null
              find "$binddir" -name 'session-*' -mtime +14 -exec rm -f {} + 2>/dev/null
            else
              # Marked for a pane that is gone: whatever the session was bound to before is not where it runs now.
              rm -f "$bind"
            fi
          fi
        fi
        # A bound session starting again (resumed, maybe in another pane) is not known to be where it was.
        [ "$event" = SessionStart ] && rm -f "$bind"
        if [ -f "$bind" ]; then
          read -r bpane bpid < "$bind"
${DAEMON_BINDING}          # A pane id reused after a tmux restart has another pid: the binding is gone with the old pane.
          [ -n "$bpid" ] && [ "$(tmux display-message -p -t "$bpane" '#{pane_pid}' 2>/dev/null)" = "$bpid" ] && TMUX_PANE=$bpane
          # A prompt without the marker may come from the session resumed in another pane: it still
          # marks the bound pane busy (never paste into a busy Agent), but ends the binding until
          # Moshi's next marked instruction proves where the session is.
          [ "$event" = UserPromptSubmit ] && [ -z "$mark" ] && rm -f "$bind"
        fi
      fi
    fi
  fi
fi
${DAEMON_HANDOFF}if [ -z "$TMUX_PANE" ]; then rm -f "$tmp"; exit 0; fi
pane=$(printf '%s' "$TMUX_PANE" | tr -cd '0-9')
base="$dir/pane-$pane"
if [ -z "$moshi_child" ]; then
# Keep the native transcript identity with the pane process that produced it.
# Atomic rename means the reader never observes half a hook payload. A reused
# tmux pane id cannot inherit the previous process's transcript.
case "$agent:$event" in
  claude:SessionStart|claude:UserPromptSubmit|claude:Stop|codex:SessionStart|codex:UserPromptSubmit|codex:Stop${ANTIGRAVITY_TRANSCRIPT_EVENTS})
    identitypid=$(tmux display-message -p -t "$TMUX_PANE" '#{pane_pid}' 2>/dev/null)
    case "$identitypid" in ''|*[!0-9]*) ;;
      *) { printf '{"panePid":%s,"agent":"%s","payload":' "$identitypid" "$agent"; cat "$tmp"; printf '}\n'; } > "$base.transcript.$$.tmp"
         mv -f "$base.transcript.$$.tmp" "$base.transcript.json" 2>/dev/null ;;
    esac ;;
esac
detail=""
case "$event" in
  PermissionRequest|PreToolUse|PostToolUse|PostToolUseFailure)
    detail=$(tr '\n' ' ' < "$tmp" | sed -n 's/.*"command"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | cut -c1-300)
    [ -n "$detail" ] || detail=$(tr '\n' ' ' < "$tmp" | sed -n 's/.*"tool_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | cut -c1-120)${ANTIGRAVITY_TOOL_DETAIL} ;;
esac
# tmux reads a trailing ";" in an argument as a command separator.
case "$detail" in *';') detail="$detail " ;; esac
case "$event" in
  Stop) mv -f "$tmp" "$base.stop.json" 2>/dev/null ;;
  PermissionRequest) mv -f "$tmp" "$base.permission.json" 2>/dev/null ;;
  SessionStart) mv -f "$tmp" "$base.start.json" 2>/dev/null ;;
  *) rm -f "$tmp" ;;
esac
else
  rm -f "$tmp"
fi
now=$(date +%s)
# Only the read-modify-write of the counter runs under the lock; keep it short.
lock="$base.lock"
# Older versions used a directory here; a symlink lock would land inside it.
[ -d "$lock" ] && [ ! -L "$lock" ] && rm -rf "$lock" 2>/dev/null
held=0
tries=0
# About 40 x 33 ms: well inside Codex's 2 s hook timeout even when the lock never frees.
while [ "$tries" -lt 40 ]; do
  # The symlink names its owner atomically, so nobody can see a lock without an owner.
  if ln -s "$$" "$lock" 2>/dev/null; then held=1; break; fi
  tries=$((tries + 1))
  owner=$(readlink "$lock" 2>/dev/null)
  # The owner was killed (e.g. by an agent's hook timeout): break its lock, one breaker
  # at a time and only if that dead owner still holds it, so a live lock is never removed.
  if [ -n "$owner" ] && ! kill -0 "$owner" 2>/dev/null; then
    breaker=$(readlink "$lock.brk" 2>/dev/null)
    [ -n "$breaker" ] && ! kill -0 "$breaker" 2>/dev/null && rm -f "$lock.brk" 2>/dev/null
    if ln -s "$$" "$lock.brk" 2>/dev/null; then
      [ "$(readlink "$lock" 2>/dev/null)" = "$owner" ] && rm -f "$lock" 2>/dev/null
      rm -f "$lock.brk" 2>/dev/null
    fi
    continue
  fi
  sleep 0.02 2>/dev/null || break
done
${TMUX_CHILD_UPDATE}current=$(tmux display-message -p -t "$TMUX_PANE" '#{@moshi_seq}|#{@moshi_permseq}|#{@moshi_detail}' 2>/dev/null)
seq=$${''}{current%%|*}
rest=$${''}{current#*|}
permseq=$${''}{rest%%|*}
permdetail=$${''}{rest#*|}
case "$seq" in ''|*[!0-9]*) seq=0 ;; esac
seq=$((seq + 1))
case "$event" in
  PermissionRequest) permseq=$seq ;;
  PreToolUse|PostToolUse|PostToolUseFailure)
    # Another tool finishing while a permission prompt is open does not answer it.
    if [ -n "$permseq" ] && [ "$detail" != "$permdetail" ]; then state=waiting_permission; detail=$permdetail; else permseq=""; fi ;;
  *) permseq="" ;;
esac
tmux set-option -p -t "$TMUX_PANE" @moshi_state "$state" \; \
  set-option -p -t "$TMUX_PANE" @moshi_agent "$agent" \; \
  set-option -p -t "$TMUX_PANE" @moshi_event "$event" \; \
  set-option -p -t "$TMUX_PANE" @moshi_seq "$seq" \; \
  set-option -p -t "$TMUX_PANE" @moshi_permseq "$permseq" \; \
  set-option -p -t "$TMUX_PANE" @moshi_ts "$now" \; \
  set-option -p -t "$TMUX_PANE" @moshi_detail "$detail" >/dev/null 2>&1
[ "$held" = 1 ] && [ "$(readlink "$lock" 2>/dev/null)" = "$$" ] && rm -f "$lock" 2>/dev/null
exit 0
`;

export type HookAgent = "codex" | "claude" | "antigravity";

export const hookEvents: Record<HookAgent, readonly string[]> = {
  // PostToolUseFailure: an approved tool that fails fires no PostToolUse.
  claude: ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionRequest", "SubagentStart", "SubagentStop", "Stop", "SessionEnd"],
  // Codex fires Interrupt (not Stop) when a turn is cancelled, e.g. a permission denied with Esc.
  codex: ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PermissionRequest", "Stop", "Interrupt"],
  // Antigravity CLI (~/.gemini/config/hooks.json): PreInvocation/PostInvocation bracket model turns.
  antigravity: ["SessionStart", "PreInvocation", "PostInvocation", "PreToolUse", "PostToolUse", "Stop"],
};

export function hookCommand(home: string, agent: HookAgent, event: string): string {
  const path = `${home.replace(/\/+$/u, "")}/${HOOK_RELATIVE_PATH}`;
  // Agents run hook commands through a shell; quote only when needed so
  // existing installs keep the exact command Codex trusted.
  const quoted = /^[\w./-]+$/u.test(path) ? path : `'${path.replaceAll("'", `'"'"'`)}'`;
  return `${quoted} ${agent} ${event}`;
}

/** Whole generated commands only; legacy installs also quoted paths without spaces. */
export function isMoshiHookCommand(command: unknown, agent: HookAgent, event: string, home?: string): boolean {
  if (typeof command !== "string" || !hookEvents[agent].includes(event)) return false;
  const suffix = ` ${agent} ${event}`;
  if (!command.endsWith(suffix)) return false;
  const token = command.slice(0, -suffix.length);
  const path = token.startsWith("'") && token.endsWith("'")
    ? token.slice(1, -1).replaceAll(`'"'"'`, "'") : token;
  const ending = `/${HOOK_RELATIVE_PATH}`;
  if (!path.startsWith("/") || !path.endsWith(ending) || /[\r\n\0]/u.test(path)) return false;
  const commandHome = path.slice(0, -ending.length) || "/";
  if (home !== undefined && commandHome.replace(/\/+$/u, "") !== home.replace(/\/+$/u, "")) return false;
  return command === hookCommand(commandHome, agent, event)
    || command === `'${path.replaceAll("'", `'"'"'`)}'${suffix}`;
}
