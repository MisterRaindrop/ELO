// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { agentOfProcess, inferAgentFromSessionName, terminalAgent } from "../../shared/agent-catalog";
import type { HostRecord, SessionRecord } from "../../shared/contracts";
import type { PaneAgentState, PaneHookState } from "../../shared/hook-contracts";
import { remotePathPreamble } from "../remote-environment";
import type { RemoteCommandRunner } from "../remote";
import { withoutGuessedTurnState } from "../../shared/session-turn-state";
import { mergeSessionSubagents, type SessionSubagent } from "../../shared/subagent-roster";
import { isTmuxPaneId } from "../sessions/tmux-ids";
import { programStatusHookYieldEndsAt, reportedTurnState, startsTurnAfterStop, type HookObservation } from "../../shared/program-status/state";

// V3 adds pane_in_mode after V2's pane_pid. The last field is always free text.
// V4 adds a bounded child roster before the free-text detail.
const BEGIN = "__MOSHI_PANES_BEGIN_V4__";
const END = "__MOSHI_PANES_END_V4__";
const BEGIN_V3 = "__MOSHI_PANES_BEGIN_V3__";
const END_V3 = "__MOSHI_PANES_END_V3__";
const BEGIN_V2 = "__MOSHI_PANES_BEGIN_V2__";
const END_V2 = "__MOSHI_PANES_END_V2__";
const BEGIN_V1 = "__MOSHI_PANES_BEGIN_V1__";
const END_V1 = "__MOSHI_PANES_END_V1__";
const FORMAT = [
  "#{pane_id}",
  "#{session_name}",
  "#{window_index}",
  "#{pane_index}",
  "#{pane_active}",
  "#{window_active}",
  "#{pane_current_command}",
  "#{pane_current_path}",
  "#{@moshi_state}",
  "#{@moshi_agent}",
  "#{@moshi_event}",
  "#{@moshi_seq}",
  "#{@moshi_ts}",
  "#{@moshi_permseq}",
  // The pane's process: unlike the pane id or session name, it changes when tmux or the host restarts.
  "#{pane_pid}",
  "#{pane_in_mode}",
  "#{@moshi_children}",
  // Free text goes last so stray separators cannot shift other fields.
  "#{@moshi_detail}",
].join("\t");

export const listPanesCommand = `${remotePathPreamble}; printf '%s\\n' '${BEGIN}'; tmux list-panes -a -F '${FORMAT}' 2>/dev/null || true; printf '%s\\n' '${END}'`;

export async function readPaneStates(runner: RemoteCommandRunner, host: HostRecord, signal?: AbortSignal): Promise<PaneHookState[]> {
  const result = await runner.run(host, ["sh", "-c", listPanesCommand], { retryableRead: true, signal });
  return parsePaneStates(result.stdout);
}

/** Preserve agent selection across windows of a named session, but never enumerate other sessions. */
export async function readInputPane(runner: RemoteCommandRunner, host: HostRecord, target: string): Promise<PaneHookState | undefined> {
  const direct = isTmuxPaneId(target);
  const command = direct ? 'display-message -p -t "$1"' : 'list-panes -s -t "$1" -F';
  const selector = direct ? target : "=" + target.replace(/:\d+(?:\.\d+)?$/u, "");
  const script = `${remotePathPreamble}; printf '%s\\n' '${BEGIN}'; tmux ${command} '${FORMAT}' 2>/dev/null || true; printf '%s\\n' '${END}'`;
  const result = await runner.run(host, ["sh", "-c", script, "moshi-input-pane", selector], { retryableRead: true });
  return paneForTarget(parsePaneStates(result.stdout), target);
}

function tmuxChildren(raw: string): SessionSubagent[] {
  const children: SessionSubagent[] = [];
  for (const record of raw.split(" ", 64)) {
    const match = /^(antigravity|claude|codex):([\w.-]{1,80}):(working|waiting):(\d{1,12})$/u.exec(record);
    if (!match) continue;
    const [, agent, id, state, seconds] = match;
    const updatedAtMs = Number(seconds) * 1000;
    if (Date.now() - updatedAtMs >= 30 * 60_000) continue;
    children.push({ id: 'subagent:' + agent + ':' + id, agent, source: "hook-subagent", updatedAtMs,
      ...(state === "waiting" ? { state: "waiting", attention: "permission" } : { state: "working" }) });
  }
  return children;
}

export function parsePaneStates(stdout: string): PaneHookState[] {
  const v4 = stdout.includes(BEGIN);
  const v3 = stdout.includes(BEGIN_V3);
  const v2 = stdout.includes(BEGIN_V2);
  const [beginMarker, endMarker] = v4 ? [BEGIN, END] : v3 ? [BEGIN_V3, END_V3] : v2 ? [BEGIN_V2, END_V2] : [BEGIN_V1, END_V1];
  const begin = stdout.indexOf(beginMarker);
  const end = stdout.indexOf(endMarker, begin);
  if (begin < 0 || end < 0) throw new Error("tmux returned an incomplete pane list");
  const panes: PaneHookState[] = [];
  const detailAt = v4 ? 17 : v3 ? 16 : v2 ? 15 : 14;
  for (const line of stdout.slice(begin + beginMarker.length, end).split("\n")) {
    const fields = line.replace(/\r$/u, "").split("\t");
    if (fields.length < detailAt + 1 || !fields[0].startsWith("%")) continue;
    const [paneId, sessionName, windowIndex, paneIndex, active, windowActive, currentCommand, currentPath, state, agent, event, seq, ts, permSeq] = fields;
    const panePid = v4 || v3 || v2 ? Number(fields[14]) : 0;
    const subagents = v4 && state !== "ended" ? tmuxChildren(fields[16]) : [];
    const detail = fields.slice(detailAt).join(" ").trim();
    panes.push({
      paneId,
      sessionName,
      windowIndex: Number(windowIndex) || 0,
      paneIndex: Number(paneIndex) || 0,
      active: active === "1",
      windowActive: windowActive === "1",
      ...(subagents.length ? { subagents } : {}),
      ...(v4 || v3 ? { inCopyMode: Number(fields[15]) > 0 } : {}),
      currentCommand,
      currentPath,
      ...(isPaneState(state) ? { state } : {}),
      ...(agent === "codex" || agent === "claude" || agent === "antigravity" ? { agent } : {}),
      ...(event ? { event } : {}),
      seq: Number(seq) || 0,
      ...(Number(ts) > 0 ? { updatedAt: Number(ts) } : {}),
      ...(Number(permSeq) > 0 ? { permissionSeq: Number(permSeq) } : {}),
      ...(panePid > 0 ? { panePid } : {}),
      ...(detail ? { detail } : {}),
    });
  }
  return panes;
}

function isPaneState(value: string): value is PaneAgentState {
  return value === "idle" || value === "working" || value === "waiting_permission" || value === "ended";
}

/**
 * Picks the pane that represents a tmux target such as `name`, `name:1`, or
 * `name:1.0`: the agent pane with hook state, preferring the active one.
 */
export function paneForTarget(panes: readonly PaneHookState[], target: string): PaneHookState | undefined {
  // An explicit pane id such as `%7` names exactly one pane.
  if (isTmuxPaneId(target)) return panes.find((pane) => pane.paneId === target);
  const match = /^(.*?)(?::(\d+)(?:\.(\d+))?)?$/u.exec(target);
  const sessionName = match?.[1] ?? target;
  const windowIndex = match?.[2] === undefined ? undefined : Number(match[2]);
  const paneIndex = match?.[3] === undefined ? undefined : Number(match[3]);
  const candidates = panes.filter((pane) => pane.sessionName === sessionName
    && (windowIndex === undefined || pane.windowIndex === windowIndex)
    && (paneIndex === undefined || pane.paneIndex === paneIndex));
  // pane_active is per window; the pane the user is looking at is active in the active window.
  const focused = (pane: PaneHookState): boolean => pane.active && (windowIndex !== undefined || pane.windowActive);
  const focusedPane = candidates.find(focused);
  const hooked = candidates.filter((pane) => pane.state && pane.state !== "ended");
  if (focusedPane && hooked.includes(focusedPane)) return focusedPane;
  // When the pane the user is actually looking at runs an Agent itself (including Claude Code's
  // native semver executable), keep that pane instead of jumping to an inactive window's Agent.
  if (focusedPane && (agentOfProcess(focusedPane.currentCommand) || /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/u.test(focusedPane.currentCommand.trim()))) {
    return focusedPane;
  }
  return hooked.find((pane) => windowIndex !== undefined || pane.windowActive)
    ?? hooked.find((pane) => pane.active) ?? hooked[0]
    ?? focusedPane ?? candidates.find((pane) => pane.active) ?? candidates[0];
}

/** Overlays hook state onto a tmux session record; sessions without hook state are returned unchanged. */
export function applyPaneState(session: SessionRecord, panes: readonly PaneHookState[] | undefined): SessionRecord {
  if (session.provider !== "tmux" || !panes) return session;
  return applyTerminalState(session, paneForTarget(panes, session.tmuxPane ?? session.remoteSessionId));
}

/**
 * Overlays the hook state of the terminal that stands for `session` (found by its session backend)
 * onto the record; without a terminal, or one whose Agent ended, the old hook state is dropped.
 * A catalog Agent without Moshi hooks in front (Gemini, Goose, …, known by its process name) has
 * needs its own program report: whatever a Claude Code or Codex left in the pane is not its state, so
 * the record shows that Agent with no hook state rather than the earlier Agent's.
 */
export function applyTerminalState(session: SessionRecord, pane: PaneHookState | undefined, now = pane?.observedAtMs ?? Date.now()): SessionRecord {
  // Evidence belongs to this snapshot only; a later program in the pane cannot inherit it.
  const { programStatus: _oldReport, turnStateSource: _oldSource, subagents: _oldSubagents, ...facts } = session;
  session = facts;
  const processAgent = terminalAgent(agentOfProcess(pane?.currentCommand));
  const agentType = processAgent?.id ?? session.agentType ?? pane?.agent
    ?? inferAgentFromSessionName(pane?.sessionName, pane?.currentCommand)
    ?? inferAgentFromSessionName(session.tmuxPane, pane?.currentCommand) ?? inferAgentFromSessionName(session.remoteSessionId, pane?.currentCommand);
  const createdAt = session.createdAt ?? (pane?.createdAtMs && Number.isFinite(pane.createdAtMs) && pane.createdAtMs > 0
    ? new Date(pane.createdAtMs).toISOString()
    : undefined);
  const current: SessionRecord = {
    ...session,
    ...(agentType ? { agentType } : {}),
    ...(createdAt ? { createdAt } : {}),
  };
  // Retained done/error is display-only at the shell prompt. Even the same app in front
  // is a new invocation until it sends its own report; matching its name proves no continuity.
  const atShell = /^-?(?:bash|zsh|sh|fish|dash|ksh|tcsh)$/u.test(pane?.currentCommand.split("/").at(-1) ?? "");
  const report = pane?.programStatus && (pane.programStatus.active || atShell)
    ? pane.programStatus : undefined;
  const subagents = pane && pane.state !== "ended" ? mergeSessionSubagents(pane.subagents, report, undefined, now) : [];
  const subagentFields = subagents.length > 0 ? { subagents } : {};
  if (pane && report) {
    const hookState: HookObservation["state"] = pane.state === "working"
      ? (pane.event === "PreToolUse" && ["AskUserQuestion", "request_user_input", "ask_question"].includes(pane.detail ?? "") ? "waiting" : "working")
      : pane.state === "waiting_permission" ? "waiting" : "done";
    const hook = pane.state && pane.state !== "ended" && pane.hooksUsable !== false && !(processAgent && !processAgent.hooks)
      && !(processAgent && pane.agent && pane.agent !== processAgent.id)
      ? { state: hookState, at: (pane.updatedAt ?? 0) * 1000, agent: pane.agent } : undefined;
    const nextState = reportedTurnState(report);
    // Sequence order is delivery order, not turn order. A delayed Stop must not end Step 2.
    const immediateReport = hook && (startsTurnAfterStop(hook, nextState, report.workingSince)
      || (hook.agent === "antigravity" && nextState === "waiting" && report.observedAt >= hook.at - 1_000));
    const newerHook = !immediateReport && hook && (report.hookSeq !== undefined ? report.hookSeq !== pane.seq : report.observedAt <= hook.at);
    const until = newerHook ? Infinity : programStatusHookYieldEndsAt(hook, { state: reportedTurnState(report), agent: report.app }, report.workingSince);
    if (until === undefined || now >= until) {
      const { hookState: _hook, attentionType: _attention, pendingTool: _pending, ...base } = current;
      return {
        ...base, cwd: pane.currentPath || base.cwd, ...(report.app ? { agentType: report.app } : {}),
        programStatus: report, turnStateSource: "program-status",
        runtimeState: report.state === "working" ? "working" : report.state === "blocked" ? "waiting" : report.state === "done" ? "completed" : report.state === "error" ? "failed" : "idle",
        ...(report.state === "blocked" && (report.kind === "permission" || report.kind === "question") ? { attentionType: report.kind } : {}),
        lastActivityAt: new Date(report.stateSince).toISOString(),
        ...subagentFields,
      };
    }
  }
  const known = withoutGuessedTurnState(current);
  if (known !== current) return { ...known, cwd: pane?.currentPath || known.cwd, ...subagentFields };
  if (current.agentType === "antigravity") {
    const matchingAntigravityHook = Boolean(
      pane?.state && pane.state !== "ended" && pane.agent === "antigravity" && pane.hooksUsable !== false,
    );
    if (!matchingAntigravityHook) {
      const { hookState: _hook, attentionType: _attention, pendingTool: _tool, ...rest } = current;
      const runtimeState = ["connecting", "disconnected", "unavailable"].includes(current.runtimeState)
        ? current.runtimeState : "unknown";
      return { ...rest, cwd: pane?.currentPath || rest.cwd, runtimeState, ...subagentFields };
    }
  }
  if (!pane?.state || pane.state === "ended") {
    const { hookState: _removed, ...rest } = current;
    return { ...rest, cwd: pane?.currentPath || rest.cwd, ...subagentFields };
  }
  const base: SessionRecord = {
    ...current,
    ...subagentFields,
    ...(report ? { programStatus: report } : {}),
    turnStateSource: "hook",
    agentType: pane.agent ?? current.agentType,
    cwd: pane.currentPath || current.cwd,
    hookState: { paneId: pane.paneId, state: pane.state, seq: pane.seq, ...(pane.event ? { event: pane.event } : {}), ...(pane.permissionSeq !== undefined ? { permissionSeq: pane.permissionSeq } : {}) },
    ...(pane.updatedAt ? { lastActivityAt: new Date(pane.updatedAt * 1000).toISOString() } : {}),
  };
  delete base.attentionType;
  delete base.pendingTool;
  if (pane.state === "working" && pane.event === "PreToolUse" && (pane.detail === "AskUserQuestion" || pane.detail === "request_user_input" || pane.detail === "ask_question")) {
    return { ...base, runtimeState: "waiting", attentionType: "question", pendingTool: pane.detail };
  }
  if (pane.state === "working") return { ...base, runtimeState: "working" };
  if (pane.state === "waiting_permission") {
    return { ...base, runtimeState: "waiting", attentionType: "permission", ...(pane.detail ? { pendingTool: pane.detail } : {}) };
  }
  return { ...base, runtimeState: "idle" };
}
