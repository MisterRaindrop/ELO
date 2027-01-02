// The AgentTerminal operations on a Moshi daemon terminal, for the daemon session backend to
// delegate to. Each mirrors its TmuxAgentTerminal counterpart: same arguments (with the host and
// pane replaced by the daemon client and terminal id), same results, same checks. The checks run
// inside the daemon in the same turn as the write (guardedWrite), as tmux's ran in one script on
// the host right before it; a daemon terminal has no copy mode, so "copy_mode" is never returned.
import { isAbsolute } from "node:path";
import type { DaemonTerminalIdentity } from "../../shared/hook-contracts";
import { guardedExpectation, pinArgs, type TerminalPin } from "./terminal-pin";
import type {
  GuardedWriteExpect,
  NotedLaunch,
  ResumableAgent,
  GuardedWriteResponse,
  GuardedWriteStep,
} from "../../daemon/protocol/daemon-protocol";
import {
  choiceKeys,
  type ChoiceKey,
  type ChoicePaneState,
  type PasteResult,
  type SendResult,
  type StartAgentResult,
  type TypeCommandResult,
} from "../executions/AgentTerminal";
import { remoteExecutablePath } from "../remote-environment";
import {
  agentLaunchFlags, isSandboxedLaunchRecipe, newLaunchId, prepareSandboxedTerminalLaunch, readAgentSandboxSettings,
  requireLocalAgentSandbox, sandboxedLaunchRecipe, terminalAgentLaunch, type AgentSandboxSettingsStore,
} from "../sessions/agent-launch";
import { DaemonManager } from "./daemon-manager";

export { daemonStateKey } from "../../daemon/agent/hook-files";

/** What the operations need of the daemon manager, which routes each request by terminal id. */
export type DaemonOpsClient = Pick<DaemonManager, "request" | "findByOption"> &
  Partial<Pick<DaemonManager, "supportsGuardedForegroundCommand" | "terminalIdentity" | "pinTerminal" | "pinKnownTerminal">>;

/** tmux sendText: Enter this long after the paste, so the Agent sees the paste end first. */
export const SUBMIT_DELAY_MS = 400;
/** tmux startAgent: pause between C-c and typing the command. */
export const START_AGENT_DELAY_MS = 100;

function guarded(client: DaemonOpsClient, terminalId: string, expect: GuardedWriteExpect, steps: GuardedWriteStep[], pin?: TerminalPin): Promise<GuardedWriteResponse> {
  const target = pin ?? client.terminalIdentity?.(terminalId);
  return client.request("guardedWrite", {
    id: terminalId, expect: guardedExpectation(expect, target), steps,
  }, ...pinArgs(target));
}

/** A terminal that is not there (any more): the daemon's ENOTERMINAL or the manager not knowing it. */
function isGone(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  return code === "ENOTERMINAL" || (typeof message === "string" && message.startsWith("No daemon terminal"));
}

/**
 * Pastes `text` (with the terminal's "[moshi:…]" marker when `mark`) and presses Enter 0.4 s later,
 * only while the Agent is idle (or has no hook state) at sequence `expectSeq` and the foreground
 * program is not a shell.
 */
export async function guardedSendText(client: DaemonOpsClient, terminalId: string, text: string, expectSeq: number, options: { mark?: boolean; identity?: DaemonTerminalIdentity; terminal?: TerminalPin } = {}): Promise<SendResult> {
  const reply = await guarded(client, terminalId,
    { foreground: "agent", state: ["idle", ""], seq: expectSeq, ...(options.identity ? { identity: options.identity } : {}) },
    [{ paste: text, ...(options.mark ? { mark: true } : {}) }, { delayMs: SUBMIT_DELAY_MS }, { keys: ["Enter"] }], options.terminal);
  switch (reply.result) {
    case "sent": return "sent";
    case "shell": return "shell";
    case "stale":
    case "busy": return "busy";
    default: throw new Error("发送指令失败");
  }
}

/** Pastes without Enter, only while Claude Code or Codex runs in the terminal (never a shell or REPL). */
export async function guardedPaste(client: DaemonOpsClient, terminalId: string, text: string): Promise<PasteResult> {
  const safe = text.replace(/\r\n?/gu, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/gu, "");
  const reply = await guarded(client, terminalId, { agentInTree: true }, [{ paste: safe }]);
  if (reply.result === "sent") return "sent";
  if (reply.result === "not_agent") return "not_agent";
  throw new Error("填入会话失败");
}

/** Send Ctrl+D only while the agent observed by the reconnect probe still owns the foreground. */
export async function sendEof(client: DaemonOpsClient, terminalId: string, expectedCommand: string): Promise<TypeCommandResult> {
  if (!expectedCommand.trim() || /\p{Cc}/u.test(expectedCommand)) throw new Error("Invalid expected command");
  // Older daemons silently ignore unknown guarded-write expectations.
  if (client.supportsGuardedForegroundCommand && !client.supportsGuardedForegroundCommand(terminalId)) return "busy";
  const reply = await guarded(client, terminalId, {
    foreground: "agent", foregroundCommand: expectedCommand,
  }, [{ literal: "\x04" }]);
  switch (reply.result) {
    case "sent": return "sent";
    case "shell":
    case "not_agent":
    case "busy":
    case "gone": return "busy";
    default: throw new Error("发送退出信号失败");
  }
}

/**
 * Presses an approval key only while the same request is open: the permission request numbered
 * `permissionSeq`, or, with `workingSeq`, the working event of that sequence (a tool's own menu).
 */
export async function guardedApprovalKey(client: DaemonOpsClient, terminalId: string, key: string, permissionSeq: string, workingSeq?: number, identity?: DaemonTerminalIdentity): Promise<"sent" | "stale" | "copy_mode"> {
  if (!/^(?:[a-zA-Z0-9]|Escape|Enter|Right)$/u.test(key)) throw new Error("Unsupported key");
  const expect: GuardedWriteExpect = workingSeq === undefined
    ? { state: ["waiting_permission"], permissionSeq }
    : { state: ["working"], seq: String(workingSeq) };
  const reply = await guarded(client, terminalId, { ...expect, ...(identity ? { identity } : {}) }, [{ keys: [key] }]);
  return reply.result === "sent" ? "sent" : "stale";
}

/** Sends menu navigation keys only while the terminal is still in `state` at sequence `seq`. */
export async function guardedChoiceKeys(client: DaemonOpsClient, terminalId: string, keys: readonly ChoiceKey[], state: ChoicePaneState, seq: number, identity?: DaemonTerminalIdentity): Promise<"sent" | "stale" | "copy_mode"> {
  if (keys.length === 0 || keys.length > 200 || keys.some((key) => !choiceKeys.includes(key))) throw new Error("Unsupported choice keys");
  const reply = await guarded(client, terminalId, { state: [state], seq: String(seq), ...(identity ? { identity } : {}) }, [{ keys: [...keys] }]);
  return reply.result === "sent" ? "sent" : "stale";
}

/**
 * Tells the daemon which Agent command Moshi is typing in the terminal (null: it was not typed after
 * all), so cold recovery keeps the complete recipe. Only a required OS sandbox needs an acknowledgement.
 * Cloud launches disable hooks independently, so their placeholder is best effort on older daemons.
 */
export async function noteLaunch(client: DaemonOpsClient, terminalId: string, launch: NotedLaunch | null, pin?: TerminalPin): Promise<void> {
  const sandboxed = isSandboxedLaunchRecipe(launch);
  try {
    if (launch) {
      const { launchId, ...recipe } = launch;
      const result = await client.request("noteAgentLaunch", { id: terminalId, launch: recipe, launchId }, ...pinArgs(pin));
      if (sandboxed && !result.noted) throw new Error("Cannot prevent unsandboxed recovery on this daemon");
    } else {
      await client.request("noteAgentLaunch", { id: terminalId, launch: null }, ...pinArgs(pin));
    }
  } catch (error) {
    if ((error as { code?: string })?.code === "ESTALE") throw error;
    // An older daemon, or one that keeps no resume records.
    if (sandboxed) throw new Error("The daemon cannot record a safe recovery command for the required OS sandbox");
  }
}

/** Starts an Agent in a terminal still at a shell, if the host has the command. */
export async function startAgent(
  client: DaemonOpsClient,
  terminalId: string,
  agent: ResumableAgent,
  model?: string,
  launchOptions: { sandboxSettingsStore?: AgentSandboxSettingsStore; local?: boolean } = {},
): Promise<StartAgentResult> {
  const pin = client.pinTerminal ? await client.pinTerminal(terminalId) : client.terminalIdentity?.(terminalId);
  const options = model ? { model } : {};
  // This launch's id in the Agent's environment: only this Agent keeps the recipe.
  const launchId = newLaunchId();
  const { command, recipe } = terminalAgentLaunch(agent, { ...options, launchId });
  if (!recipe) throw new Error("Missing agent launch recipe");
  const launch = agent === "antigravity" ? { ...recipe, launchId } : { agent, args: agentLaunchFlags(agent, options), env: {}, launchId };
  const executable = agent === "antigravity" ? "agy" : agent;
  const settings = await readAgentSandboxSettings(launchOptions.sandboxSettingsStore);
  const local = launchOptions.local ?? client instanceof DaemonManager;
  requireLocalAgentSandbox(settings, local);
  let sandboxed: Awaited<ReturnType<typeof prepareSandboxedTerminalLaunch>>;
  if (settings && settings.mode !== "off") {
    const { cwd } = await client.request("processInfo", { id: terminalId }, ...pinArgs(pin));
    if (!cwd || !isAbsolute(cwd)) throw new Error("Cannot determine the daemon terminal's workspace for the required OS sandbox");
    sandboxed = await prepareSandboxedTerminalLaunch(command, cwd, settings, local);
  }
  let accepted = false;
  try {
    await noteLaunch(client, terminalId, sandboxed ? sandboxedLaunchRecipe(launch) : launch, pin);
    const reply = await guarded(client, terminalId,
      { foreground: "shell", command: { name: executable, path: remoteExecutablePath } },
      // Cancel any unsubmitted shell line before starting the explicitly selected Agent.
      [{ keys: ["C-c"] }, { delayMs: START_AGENT_DELAY_MS }, { literal: sandboxed?.command ?? command }, { keys: ["Enter"] }], pin);
    if (reply.result === "sent") {
      accepted = true;
      return "started";
    }
    if (reply.result === "unavailable") return "unavailable";
    return "busy";
  } finally {
    if (!accepted) {
      await sandboxed?.cleanup();
      await noteLaunch(client, terminalId, null, pin);
    }
  }
}

/** tmux typeCommand: Enter this long after the paste, so the shell has taken the paste in. */
export const TYPE_COMMAND_DELAY_MS = 200;

/**
 * Pastes one command line (bracketed when the shell asked for it) and presses Enter, only while
 * the terminal's foreground program is a shell. Nothing is cancelled first: a new shell may still
 * be reading its startup files.
 */
export async function typeCommand(client: DaemonOpsClient, terminalId: string, command: string, launch?: NotedLaunch, expected?: TerminalPin): Promise<TypeCommandResult> {
  if (!command.trim()) throw new Error("没有要运行的命令");
  const pin = client.pinTerminal ? await client.pinTerminal(terminalId, ...pinArgs(expected)) : expected ?? client.terminalIdentity?.(terminalId);
  let accepted = false;
  try {
    if (launch) await noteLaunch(client, terminalId, launch, pin);
    const reply = await guarded(client, terminalId, { foreground: "shell" },
      [{ paste: command }, { delayMs: TYPE_COMMAND_DELAY_MS }, { keys: ["Enter"] }], pin);
    if (reply.result === "sent") {
      accepted = true;
      return "sent";
    }
    if (reply.result === "busy") return "busy";
    throw new Error(reply.result === "gone" ? "后台进程会话已经结束" : "在终端里运行命令失败");
  } finally {
    if (launch && !accepted) await noteLaunch(client, terminalId, null, pin);
  }
}

/** Records a state Moshi detected, only if no hook event arrived since `expectSeq`; clears the open request. */
export async function markState(client: DaemonOpsClient, terminalId: string, state: "idle" | "working", event: string, expectSeq: number): Promise<boolean> {
  try {
    return (await client.request("markState", { id: terminalId, state, event, expectSeq })).marked;
  } catch (error) {
    if (isGone(error)) return false;
    throw error;
  }
}

export function markIdle(client: DaemonOpsClient, terminalId: string, event: string, expectSeq: number): Promise<boolean> {
  return markState(client, terminalId, "idle", event, expectSeq);
}

/** The last Stop / PermissionRequest payload of the terminal's Agent. */
export async function readPayload(client: DaemonOpsClient, terminalId: string, kind: "stop" | "permission"): Promise<Record<string, unknown> | undefined> {
  let payload: string | null;
  try {
    payload = (await client.request("readPayload", { id: terminalId, kind })).payload;
  } catch (error) {
    if (isGone(error)) return undefined;
    throw error;
  }
  if (payload === null) return undefined;
  try {
    const parsed = JSON.parse(payload) as unknown;
    return typeof parsed === "object" && parsed !== null ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}
