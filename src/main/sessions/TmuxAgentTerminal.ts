import type { HostRecord } from "../../shared/contracts";
import type { PaneHookState } from "../../shared/hook-contracts";
import { isLocalHost } from "../../shared/session-keeper";
import { isAbsolute } from "node:path";
import {
  choiceKeys,
  type AgentTerminal,
  type ChoiceKey,
  type ChoicePaneState,
  type PasteResult,
  type SendResult,
  type StartAgentResult,
  type TypeCommandResult,
} from "../executions/AgentTerminal";
import type { BorderBackup } from "../executions/ExecutionStore";
import { currentLocalUser } from "../local-user";
import {
  agentLaunchCommand, prepareSandboxedTerminalLaunch, readAgentSandboxSettings, requireLocalAgentSandbox,
  type AgentSandboxSettingsStore,
} from "./agent-launch";
import { HOOK_STATE_RELATIVE_DIR } from "../hooks/hook-script";
import type { HookStateService } from "../hooks/HookStateService";
import { paneForTarget } from "../hooks/pane-state";
import { remotePathPreamble } from "../remote-environment";
import type { RemoteCommandRunner } from "../remote";
import { isTmuxPaneId, requireTmuxPaneId, tmuxStateKey } from "./tmux-ids";

const SHELLS = "bash|zsh|sh|fish|dash|ksh|tcsh|-bash|-zsh|-sh";
const IN_COPY_MODE = "#{==:#{pane_in_mode},1}";

function blockedKeyResponse(target: string): string {
  return `if-shell -F -t ${target} '${IN_COPY_MODE}' 'display-message -p MOSHI_COPY_MODE' 'display-message -p MOSHI_BUSY'`;
}

/**
 * The Agent-terminal operations on tmux panes: each one a short script run on the host through
 * the SSH runner, checking the pane's state and then acting with tmux in the same script.
 */
export class TmuxAgentTerminal implements AgentTerminal {
  constructor(
    private readonly runner: RemoteCommandRunner,
    private readonly hookStates: HookStateService,
    private readonly options: { sandboxSettingsStore?: AgentSandboxSettingsStore; isLocal?: (host: HostRecord) => boolean } = {},
  ) {}

  panes(host: HostRecord): Promise<PaneHookState[]> {
    return this.hookStates.refresh(host);
  }

  resolveTarget(panes: readonly PaneHookState[], target: string): PaneHookState | undefined {
    return paneForTarget(panes, target);
  }

  isTerminalId(value: string): boolean {
    return isTmuxPaneId(value);
  }

  async capture(host: HostRecord, paneId: string, options: { escapes?: boolean; lines?: number } = {}): Promise<string> {
    const args = ["tmux", "capture-pane", "-p", "-J", "-t", pane(paneId), "-S", `-${options.lines ?? 60}`];
    if (options.escapes) args.splice(3, 0, "-e");
    const result = await this.runner.run(host, ["sh", "-c", `${remotePathPreamble}; exec "$@"`, "sh", ...args]);
    return result.stdout;
  }

  async captureNormalScreen(host: HostRecord, paneId: string, _options?: { lines?: number }): Promise<string | null | undefined> {
    // tmux -a omits scrollback. A blank viewport after clear cannot anchor the history
    // that capture() will include once Codex leaves the alternate screen.
    const script = `${remotePathPreamble};`
      + ` s=$(tmux display-message -p -t "$1" '#{alternate_on}|#{history_size}') || exit 1;`
      + ` [ "\${s%%|*}" = 0 ] && { printf 'MOSHI_INLINE\\n'; exit 0; };`
      + ` [ "\${s%%|*}" = 1 ] || exit 1;`
      // Protect trailing newlines from shell command substitution.
      + ` out=$(tmux capture-pane -p -J -a -q -t "$1" && printf .) || exit 1; out=\${out%.};`
      + ` if [ -z "$(printf '%s' "$out" | tr -d '[:space:]')" ]; then`
      + ` [ "\${s#*|}" = 0 ] || { printf 'MOSHI_UNAVAILABLE\\n'; exit 0; }; out=''; fi;`
      + ` printf 'MOSHI_ALT\\n%s' "$out"`;
    const { stdout, exitCode } = await this.runner.run(host, ["sh", "-c", script, "sh", pane(paneId)]);
    if (exitCode !== 0) return null;
    if (stdout === "MOSHI_INLINE\n") return undefined;
    const marker = "MOSHI_ALT\n";
    return stdout.startsWith(marker) ? stdout.slice(marker.length) : null;
  }

  async sendText(host: HostRecord, paneId: string, text: string, expectSeq: number, options: { mark?: boolean } = {}): Promise<SendResult> {
    // Re-checked on the host right before pasting: the snapshot the supervisor
    // used may be seconds old, and text pasted into a permission menu or a
    // shell would be acted on.
    const script = `${remotePathPreamble};`
      + ` s=$(tmux display-message -p -t "$1" '#{pane_in_mode}|#{@moshi_state}|#{@moshi_seq}|#{pane_current_command}') || exit 1;`
      + ` [ "\${s%%|*}" = 1 ] && { echo MOSHI_COPY_MODE; exit 0; }; s=\${s#*|};`
      + ` st=\${s%%|*}; r=\${s#*|}; sq=\${r%%|*}; cmd=\${r#*|};`
      + ` case "$cmd" in ${SHELLS}) echo MOSHI_SHELL; exit 0;; esac;`
      + ` case "$st" in idle|'') ;; *) echo MOSHI_BUSY; exit 0;; esac;`
      + ` [ "\${sq:-0}" = "$2" ] || { echo MOSHI_BUSY; exit 0; };`
      // The pane keeps one random marker; a new one only when it has none yet.
      + ` m=""; if [ "$3" = mark ]; then m=$(tmux display-message -p -t "$1" '#{@moshi_bind}');`
      + ` case "$m" in ????????????) case "$m" in *[!0-9a-f]*) m="";; esac;; *) m="";; esac;`
      + ` [ -n "$m" ] || { m=$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n'); tmux set-option -p -t "$1" @moshi_bind "$m" || exit 1; }; fi;`
      + ` b="moshi-$$"; { cat; [ -n "$m" ] && printf '\n\n[moshi:%s]' "$m"; } | tmux load-buffer -b "$b" - && tmux paste-buffer -p -d -b "$b" -t "$1" && { sleep 0.4 2>/dev/null || sleep 1; } && tmux send-keys -t "$1" Enter && echo MOSHI_SENT`;
    const result = await this.runner.run(host, ["sh", "-c", script, "sh", pane(paneId), String(expectSeq), options.mark ? "mark" : ""], { stdin: text });
    if (result.stdout.includes("MOSHI_SENT")) return "sent";
    if (result.stdout.includes("MOSHI_SHELL")) return "shell";
    if (result.stdout.includes("MOSHI_BUSY")) return "busy";
    if (result.stdout.includes("MOSHI_COPY_MODE")) return "copy_mode";
    throw new Error("发送指令失败");
  }

  async pasteText(host: HostRecord, paneId: string, text: string): Promise<PasteResult> {
    // Checked on the host right before pasting. tmux turns bracketed paste on for every client,
    // so the desktop terminal cannot tell whether the program in the pane wants it; a shell or a
    // REPL that does not would run each pasted line. Only Claude Code and Codex (which bracket
    // pastes) count: by the pane's command, or, for one run under node, by a claude/codex program
    // among the pane's processes. Hook state alone is not enough: an Agent killed without its
    // end hook leaves it behind for whatever runs in the pane next.
    const script = `${remotePathPreamble};`
      + ` s=$(tmux display-message -p -t "$1" '#{pane_in_mode}|#{pane_pid}|#{pane_current_command}') || exit 1;`
      + ` [ "\${s%%|*}" = 1 ] && { echo MOSHI_COPY_MODE; exit 0; }; s=\${s#*|}; pp=\${s%%|*}; cmd=\${s#*|};`
      + ` case "$cmd" in ${SHELLS}|'') echo MOSHI_NOT_AGENT; exit 0;; esac;`
      + ` case "$cmd" in *[Cc]laude*|*[Cc]odex*|[0-9]*.[0-9]*.[0-9]*) ;;`
      + ` *) ps -A -o pid=,ppid=,args= | awk -v root="$pp" '`
      // Program names only (argv[0] and a script in argv[1]), never paths elsewhere in the line.
      + ` { pid[NR]=$1; par[NR]=$2; n=split($3,a,"/"); m=split($4,b,"/"); name[NR]=a[n] " " b[m] }`
      + ` END { keep[root]=1; more=1; while (more) { more=0; for (i=1;i<=NR;i++) if (keep[par[i]] && !keep[pid[i]]) { keep[pid[i]]=1; more=1 } }`
      + ` for (i=1;i<=NR;i++) if (keep[pid[i]] && name[i] ~ /(^| )(claude|codex)([-.@]|$| )/) { print "AGENT"; exit } }'`
      + ` | grep -q AGENT || { echo MOSHI_NOT_AGENT; exit 0; };; esac;`
      // -p: tmux brackets the paste only when the program asked for it.
      + ` b="moshi-$$"; tmux load-buffer -b "$b" - && tmux paste-buffer -p -d -b "$b" -t "$1" && echo MOSHI_SENT`;
    const safe = text.replace(/\r\n?/gu, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/gu, "");
    const result = await this.runner.run(host, ["sh", "-c", script, "sh", pane(paneId)], { stdin: safe });
    if (result.stdout.includes("MOSHI_SENT")) return "sent";
    if (result.stdout.includes("MOSHI_NOT_AGENT")) return "not_agent";
    if (result.stdout.includes("MOSHI_COPY_MODE")) return "copy_mode";
    throw new Error("填入会话失败");
  }

  async startAgent(host: HostRecord, paneId: string, agent: "codex" | "claude", model?: string): Promise<StartAgentResult> {
    let command = agentLaunchCommand(agent, model ? { model } : {});
    const target = pane(paneId);
    const settings = await readAgentSandboxSettings(this.options.sandboxSettingsStore);
    const local = this.options.isLocal?.(host) ?? isLocalHost(host, currentLocalUser());
    requireLocalAgentSandbox(settings, local);
    let sandboxed: Awaited<ReturnType<typeof prepareSandboxedTerminalLaunch>>;
    if (settings && settings.mode !== "off") {
      const { stdout } = await this.runner.run(host, ["sh", "-c",
        `${remotePathPreamble}; tmux display-message -p -t "$1" '#{pane_current_path}'`, "sh", target]);
      const cwd = stdout.replace(/\r?\n$/u, "");
      if (!isAbsolute(cwd)) throw new Error("Cannot determine the tmux pane's workspace for the required OS sandbox");
      sandboxed = await prepareSandboxedTerminalLaunch(command, cwd, settings, local);
      command = sandboxed!.command;
    }
    const script = `${remotePathPreamble};`
      + ` s=$(tmux display-message -p -t "$1" '#{pane_in_mode}|#{pane_current_command}') || exit 1;`
      + ` [ "\${s%%|*}" = 1 ] && { echo MOSHI_COPY_MODE; exit 0; }; cmd=\${s#*|};`
      + ` case "$cmd" in ${SHELLS}) ;; *) echo MOSHI_BUSY; exit 0;; esac;`
      + ` command -v "$2" >/dev/null 2>&1 || { echo MOSHI_UNAVAILABLE; exit 0; };`
      // Cancel any unsubmitted shell line before starting the explicitly selected Agent.
      + ` tmux send-keys -t "$1" C-c || exit 1; sleep 0.1 2>/dev/null || true; tmux send-keys -l -t "$1" "$3" && tmux send-keys -t "$1" Enter && echo MOSHI_STARTED`;
    let accepted = false;
    try {
      const result = await this.runner.run(host, ["sh", "-c", script, "sh", target, agent, command]);
      if (result.stdout.includes("MOSHI_STARTED")) {
        accepted = true;
        return "started";
      }
      if (result.stdout.includes("MOSHI_UNAVAILABLE")) return "unavailable";
      if (result.stdout.includes("MOSHI_COPY_MODE")) return "copy_mode";
      return "busy";
    } finally {
      if (!accepted) await sandboxed?.cleanup();
    }
  }

  /**
   * Pastes one command line into a pane that sits at a shell and presses Enter, for a new
   * session's first command or a reconnect. Check the foreground, copy mode and pane synchronization
   * together on the host before writing. The paste is bracketed when the shell asked for it, so its line
   * editor takes quoted newlines as text and only the Enter after the paste runs the line. Nothing
   * is cancelled first: a new shell may still be reading its startup files, which Ctrl-C would cut short.
   */
  async typeCommand(host: HostRecord, paneId: string, command: string): Promise<TypeCommandResult> {
    if (!command.trim()) throw new Error("没有要运行的命令");
    const script = `${remotePathPreamble};`
      + ` s=$(tmux display-message -p -t "$1" '#{pane_in_mode}|#{pane_synchronized}|#{pane_current_command}') || exit 1;`
      + ` [ "\${s%%|*}" = 1 ] && { echo MOSHI_COPY_MODE; exit 0; }; s=\${s#*|};`
      + ` [ "\${s%%|*}" = 0 ] || { echo MOSHI_BUSY; exit 0; }; cmd=\${s#*|};`
      + ` case "$cmd" in ${SHELLS}) ;; *) echo MOSHI_BUSY; exit 0;; esac;`
      + ` b="moshi-$$"; tmux load-buffer -b "$b" - && tmux paste-buffer -p -d -b "$b" -t "$1"`
      + ` && { sleep 0.2 2>/dev/null || sleep 1; } && tmux send-keys -t "$1" Enter && echo MOSHI_SENT`;
    const result = await this.runner.run(host, ["sh", "-c", script, "sh", pane(paneId)], { stdin: command });
    if (result.stdout.includes("MOSHI_SENT")) return "sent";
    if (result.stdout.includes("MOSHI_COPY_MODE")) return "copy_mode";
    if (result.stdout.includes("MOSHI_BUSY")) return "busy";
    throw new Error("在终端里运行命令失败");
  }

  async sendEof(host: HostRecord, paneId: string, expectedCommand: string): Promise<TypeCommandResult> {
    if (!expectedCommand.trim() || /\p{Cc}/u.test(expectedCommand)) throw new Error("Invalid expected tmux command");
    const target = pane(paneId);
    // The expected command is a literal format operand. Only the validated pane ID enters tmux commands.
    const expected = expectedCommand.replace(/[#},]/gu, "#$&");
    const condition = `#{==:#{pane_in_mode}|#{pane_synchronized}|#{pane_active}|#{window_active}|#{pane_current_command},0|0|1|1|${expected}}`;
    // Keep the foreground check and C-d in the same server operation so a second client can't race a shell return.
    const { stdout, exitCode } = await this.runner.run(host, [
      "sh", "-c", `${remotePathPreamble}; exec "$@"`, "sh",
      "tmux", "if-shell", "-F", "-t", target, condition,
      `send-keys -t ${target} C-d ; display-message -p MOSHI_SENT`,
      blockedKeyResponse(target),
    ]);
    if (exitCode !== 0) throw new Error("Failed to send tmux EOF");
    switch (stdout.trim()) {
      case "MOSHI_SENT": return "sent";
      case "MOSHI_COPY_MODE": return "copy_mode";
      case "MOSHI_BUSY": return "busy";
      default: throw new Error("Missing tmux EOF acknowledgment");
    }
  }

  async sendCancel(host: HostRecord, paneId: string): Promise<"sent" | "copy_mode"> {
    const target = pane(paneId);
    // Recheck mode and synchronization after leaving copy mode, before sending C-c.
    const { stdout, exitCode } = await this.runner.run(host, [
      "sh", "-c", `${remotePathPreamble}; exec "$@"`, "sh",
      "tmux", "if-shell", "-F", "-t", target, IN_COPY_MODE, `send-keys -t ${target} -X cancel`,
      ";",
      "if-shell", "-F", "-t", target, "#{==:#{pane_in_mode}|#{pane_synchronized},0|0}",
      `send-keys -t ${target} C-c ; display-message -p MOSHI_SENT`,
      blockedKeyResponse(target),
    ]);
    if (exitCode !== 0) throw new Error("Failed to cancel tmux input");
    switch (stdout.trim()) {
      case "MOSHI_SENT": return "sent";
      case "MOSHI_COPY_MODE": return "copy_mode";
      default: throw new Error("Failed to cancel tmux input");
    }
  }

  async sendApprovalKey(host: HostRecord, paneId: string, key: string, permissionSeq: string, workingSeq?: number): Promise<"sent" | "stale" | "copy_mode"> {
    if (!/^(?:[a-zA-Z0-9]|Escape|Enter|Right)$/u.test(key)) throw new Error("Unsupported key");
    const script = `${remotePathPreamble};`
      + ` [ "$(tmux display-message -p -t "$1" '#{pane_in_mode}')" = 1 ] && { echo MOSHI_COPY_MODE; exit 0; };`
      + ` if [ -n "$4" ]; then s=$(tmux display-message -p -t "$1" '#{@moshi_state}|#{@moshi_seq}') || exit 1;`
      + ` [ "$s" = "working|$4" ] || { echo MOSHI_STALE; exit 0; };`
      + ` else s=$(tmux display-message -p -t "$1" '#{@moshi_state}|#{@moshi_permseq}') || exit 1;`
      + ` [ "$s" = "waiting_permission|$3" ] || { echo MOSHI_STALE; exit 0; }; fi;`
      + ` tmux send-keys -t "$1" "$2" && echo MOSHI_SENT`;
    const result = await this.runner.run(host, ["sh", "-c", script, "sh", pane(paneId), key, permissionSeq, workingSeq === undefined ? "" : String(workingSeq)]);
    if (result.stdout.includes("MOSHI_SENT")) return "sent";
    return result.stdout.includes("MOSHI_COPY_MODE") ? "copy_mode" : "stale";
  }

  async sendChoiceKeys(host: HostRecord, paneId: string, keys: readonly ChoiceKey[], state: ChoicePaneState, seq: number): Promise<"sent" | "stale" | "copy_mode"> {
    if (keys.length === 0 || keys.length > 200 || keys.some((key) => !choiceKeys.includes(key))) throw new Error("Unsupported choice keys");
    const script = `${remotePathPreamble};`
      + ` [ "$(tmux display-message -p -t "$1" '#{pane_in_mode}')" = 1 ] && { echo MOSHI_COPY_MODE; exit 0; };`
      + ` s=$(tmux display-message -p -t "$1" '#{@moshi_state}|#{@moshi_seq}') || exit 1;`
      + ` [ "$s" = "$2|$3" ] || { echo MOSHI_STALE; exit 0; };`
      + ` p=$1; shift 3; tmux send-keys -t "$p" "$@" && echo MOSHI_SENT`;
    const result = await this.runner.run(host, ["sh", "-c", script, "sh", pane(paneId), state, String(seq), ...keys]);
    if (result.stdout.includes("MOSHI_SENT")) return "sent";
    return result.stdout.includes("MOSHI_COPY_MODE") ? "copy_mode" : "stale";
  }

  /** The base name of the pane's hook state files (`pane-7` for `%7`). */
  stateKey(paneId: string): string {
    return tmuxStateKey(paneId);
  }

  async readPayload(host: HostRecord, paneId: string, kind: "stop" | "permission"): Promise<Record<string, unknown> | undefined> {
    const result = await this.runner.run(host, ["sh", "-c", `cat "$HOME/${HOOK_STATE_RELATIVE_DIR}/$1.$2.json" 2>/dev/null || true`, "sh", this.stateKey(paneId), kind]);
    try {
      const parsed = JSON.parse(result.stdout) as unknown;
      return typeof parsed === "object" && parsed !== null ? parsed as Record<string, unknown> : undefined;
    } catch {
      return undefined;
    }
  }

  async markIdle(host: HostRecord, paneId: string, event: string, expectSeq: number): Promise<boolean> {
    return this.markState(host, paneId, "idle", event, expectSeq);
  }

  async markState(host: HostRecord, paneId: string, state: "idle" | "working", event: string, expectSeq: number): Promise<boolean> {
    // Same lock protocol as the hook (symlink naming its owner, broken when the owner is gone),
    // and only if no hook event arrived meanwhile.
    const script = `${remotePathPreamble}; lock="$HOME/${HOOK_STATE_RELATIVE_DIR}/$4.lock"; mkdir -p "$HOME/${HOOK_STATE_RELATIVE_DIR}" 2>/dev/null;`
      + ` [ -d "$lock" ] && [ ! -L "$lock" ] && rm -rf "$lock";`
      + ` held=0; n=0; while [ "$n" -lt 40 ]; do if ln -s "$$" "$lock" 2>/dev/null; then held=1; break; fi; n=$((n + 1));`
      + ` o=$(readlink "$lock" 2>/dev/null); if [ -n "$o" ] && ! kill -0 "$o" 2>/dev/null; then`
      + ` b=$(readlink "$lock.brk" 2>/dev/null); [ -n "$b" ] && ! kill -0 "$b" 2>/dev/null && rm -f "$lock.brk";`
      + ` if ln -s "$$" "$lock.brk" 2>/dev/null; then [ "$(readlink "$lock" 2>/dev/null)" = "$o" ] && rm -f "$lock"; rm -f "$lock.brk"; fi; continue; fi;`
      + ` sleep 0.02 2>/dev/null || break; done;`
      + ` s=$(tmux display-message -p -t "$1" '#{@moshi_seq}'); case "$s" in ''|*[!0-9]*) s=0;; esac;`
      + ` if [ "$s" = "$3" ]; then tmux set-option -p -t "$1" @moshi_state "$5" \\; set-option -p -t "$1" @moshi_event "$2" \\; set-option -p -t "$1" @moshi_seq "$((s + 1))" \\; set-option -p -t "$1" @moshi_permseq "" \\; set-option -p -t "$1" @moshi_detail "" && echo MOSHI_MARKED; fi;`
      + ` [ "$held" = 1 ] && [ "$(readlink "$lock" 2>/dev/null)" = "$$" ] && rm -f "$lock"; true`;
    const result = await this.runner.run(host, ["sh", "-c", script, "sh", pane(paneId), event, String(expectSeq), this.stateKey(paneId), state]);
    return result.stdout.includes("MOSHI_MARKED");
  }

  async setBorder(host: HostRecord, paneId: string, label: string): Promise<BorderBackup> {
    // pane-border-status is a window option; the format can be set per pane.
    // The label is a tmux format string, so # and % are escaped to stay literal.
    const literal = label.replace(/#/gu, "##").replace(/%/gu, "%%");
    const script = `${remotePathPreamble}; printf '%s\\n' "$(tmux show-options -w -v -t "$1" pane-border-status 2>/dev/null)"; printf '%s\\n' "$(tmux show-options -p -v -t "$1" pane-border-format 2>/dev/null)"; tmux display-message -p -t "$1" '#{window_id}';`
      + ` tmux set-option -w -t "$1" pane-border-status top \\; set-option -p -t "$1" pane-border-format "$2"`;
    const result = await this.runner.run(host, ["sh", "-c", script, "sh", pane(paneId), literal]);
    const [windowStatus = "", paneFormat = "", windowId = ""] = result.stdout.split("\n");
    return { windowStatus, paneFormat, ...(windowId.startsWith("@") ? { windowId } : {}) };
  }

  async restoreBorder(host: HostRecord, paneId: string, backup: BorderBackup, options: { keepWindow?: boolean } = {}): Promise<void> {
    const script = `${remotePathPreamble};`
      + ` if [ "$4" != keep ]; then if [ -n "$2" ]; then tmux set-option -w -t "$1" pane-border-status "$2"; else tmux set-option -w -u -t "$1" pane-border-status; fi; fi;`
      + ` if [ -n "$3" ]; then tmux set-option -p -t "$1" pane-border-format "$3"; else tmux set-option -p -u -t "$1" pane-border-format; fi; true`;
    await this.runner.run(host, ["sh", "-c", script, "sh", pane(paneId), backup.windowStatus, backup.paneFormat, options.keepWindow ? "keep" : "restore"]);
  }
}

const pane = requireTmuxPaneId;
