import { homedir } from "node:os";
import { antigravityBrainRoot } from "../../daemon/terminal/antigravity-tasks";
import { nestedAgentsInProcessTree } from "../../daemon/terminal/process-info";
import { isLocalHost } from "../../shared/session-keeper";
import { mergeSessionSubagents } from "../../shared/subagent-roster";
import { currentLocalUser } from "../local-user";
import type { HostRecord } from "../../shared/contracts";
import type { PaneHookState } from "../../shared/hook-contracts";
import type { ChoiceKey, ChoicePaneState, PasteResult, SendResult, StartAgentResult, TypeCommandResult } from "../executions/AgentTerminal";
import type { BorderBackup } from "../executions/ExecutionStore";
import { readInputPane } from "../hooks/pane-state";
import { HookStateService } from "../hooks/HookStateService";
import type { RemoteCommandRunner } from "../remote";
import { buildTmuxAttachCommand } from "../terminal/command";
import type { BackendSessionInfo, CreateBackendSessionInput, SessionBackend, SessionBackendId } from "./session-backend";
import { TmuxAgentTerminal } from "./TmuxAgentTerminal";
import { TmuxService, type TmuxHostProbe } from "./TmuxService";

/**
 * Sessions kept by tmux on the host. The tmux commands themselves stay in TmuxService (sessions,
 * history, sizing), TmuxAgentTerminal (checked writes into a pane) and hooks/pane-state (pane list
 * with hook state); this class is their one face to the rest of Moshi.
 */
export class TmuxBackend implements SessionBackend {
  readonly id = "tmux" as const;
  readonly service: TmuxService;
  readonly hookStates: HookStateService;
  private readonly terminal: TmuxAgentTerminal;
  /** Panes from the combined host probe, kept beside HookStateService's direct-read cache. */
  private readonly probedPanes = new Map<string, PaneHookState[]>();

  constructor(
    private readonly runner: RemoteCommandRunner,
    options: {
      /** New sessions' shells start with Moshi's prompt marks when the host takes them. */
      shellIntegration?: { ensure(host: HostRecord): Promise<boolean> };
      hookStates?: HookStateService;
    } = {},
  ) {
    this.service = new TmuxService(runner, options.shellIntegration);
    this.hookStates = options.hookStates ?? new HookStateService(runner);
    this.terminal = new TmuxAgentTerminal(runner, this.hookStates);
  }

  /** tmux is asked on every host, this Mac included, so its existing sessions stay visible. */
  serves(): boolean { return true; }

  // Sessions
  listSessions(host: HostRecord, signal?: AbortSignal): Promise<BackendSessionInfo[]> { return this.service.list(host, signal); }
  async listSessionsAndPanes(host: HostRecord, signal?: AbortSignal): Promise<TmuxHostProbe> {
    const probe = await this.service.listWithPanes(host, signal);
    if (probe.panes) {
      await this.discoverChildren(host, probe.panes, signal);
      this.probedPanes.set(host.id, probe.panes);
    }
    else this.forgetPanes(host.id);
    return probe;
  }
  createSession(host: HostRecord, input: CreateBackendSessionInput): Promise<BackendSessionInfo> { return this.service.create(host, input); }
  killSession(host: HostRecord, name: string): Promise<void> { return this.service.kill(host, name); }
  sessionName(host: HostRecord, target: string): Promise<string> { return this.service.sessionName(host, target); }

  // Terminals and their hook state
  // Both tmux list paths use the same coalesced local ps snapshot. Never
  // match remote PIDs or hook identities against this machine's processes.
  private async discoverChildren(host: HostRecord, panes: PaneHookState[], signal?: AbortSignal): Promise<void> {
    if (!isLocalHost(host, currentLocalUser())) return;
    const brainRoot = antigravityBrainRoot(process.env);
    await Promise.all(panes.map(async pane => {
      if (pane.state !== "idle" || !pane.agent || !pane.panePid || !this.isTerminalId(pane.paneId)) return;
      const scope = pane.agent === "antigravity" && brainRoot ? {
        homeDir: homedir(), brainRoot, terminalId: pane.paneId, tmux: true, createdAtMs: pane.createdAtMs ?? 0,
      } : undefined;
      const nested = await nestedAgentsInProcessTree(pane.panePid, scope).catch(() => []);
      if (nested.length) pane.subagents = mergeSessionSubagents(pane.subagents, undefined, nested);
    }));
    signal?.throwIfAborted();
  }

  async panes(host: HostRecord, signal?: AbortSignal): Promise<PaneHookState[]> {
    const panes = await this.hookStates.refresh(host, signal);
    await this.discoverChildren(host, panes, signal);
    this.probedPanes.set(host.id, panes);
    return panes;
  }
  inputPane(host: HostRecord, target: string): Promise<PaneHookState | undefined> {
    return readInputPane(this.runner, host, target);
  }
  cachedPanes(hostId: string): PaneHookState[] | undefined {
    return this.probedPanes.get(hostId) ?? this.hookStates.panes(hostId);
  }
  forgetPanes(hostId: string): void {
    this.probedPanes.delete(hostId);
    this.hookStates.forget(hostId);
  }
  resolveTarget(panes: readonly PaneHookState[], target: string, backend?: SessionBackendId): PaneHookState | undefined {
    // Another backend's session is never one of tmux's, whatever its name.
    if (backend !== undefined && backend !== this.id) return undefined;
    return this.terminal.resolveTarget(panes.filter((pane) => this.isTerminalId(pane.paneId)), target);
  }
  isTerminalId(value: string): boolean { return this.terminal.isTerminalId(value); }
  stateKey(paneId: string): string { return this.terminal.stateKey(paneId); }

  // Attach and sizing
  attachCommand(target: string, clientKey?: string): string { return buildTmuxAttachCommand(target, clientKey); }
  setClientSize(host: HostRecord, clientKey: string, claim: boolean): Promise<boolean> { return this.service.setClientSize(host, clientKey, claim); }
  forgetClient(host: HostRecord, clientKey: string): Promise<void> { return this.service.forgetClient(host, clientKey); }

  // Screen and history
  capture(host: HostRecord, paneId: string, options?: { escapes?: boolean; lines?: number }): Promise<string> { return this.terminal.capture(host, paneId, options); }
  captureNormalScreen(host: HostRecord, paneId: string, options?: { lines?: number }): Promise<string | null | undefined> {
    return this.terminal.captureNormalScreen(host, paneId, options);
  }
  captureHistory(host: HostRecord, target: string): Promise<string> { return this.service.captureHistory(host, target); }
  captureContext(host: HostRecord, target: string): Promise<string> { return this.service.captureContext(host, target); }
  captureRecent(host: HostRecord, target: string, lines: number): Promise<string> { return this.service.captureRecent(host, target, lines); }
  needsPageWheel(host: HostRecord, target: string): Promise<boolean> { return this.service.needsPageWheel(host, target); }
  currentProjectPath(host: HostRecord, target: string): Promise<{ cwd: string; projectPath: string }> { return this.service.currentProjectPath(host, target); }

  // Checked writes into an Agent's pane
  sendText(host: HostRecord, paneId: string, text: string, expectSeq: number, options?: { mark?: boolean }): Promise<SendResult> {
    return this.terminal.sendText(host, paneId, text, expectSeq, options);
  }
  startAgent(host: HostRecord, paneId: string, agent: "codex" | "claude", model?: string): Promise<StartAgentResult> {
    return this.terminal.startAgent(host, paneId, agent, model);
  }
  pasteText(host: HostRecord, paneId: string, text: string): Promise<PasteResult> { return this.terminal.pasteText(host, paneId, text); }
  typeCommand(host: HostRecord, paneId: string, command: string): Promise<TypeCommandResult> { return this.terminal.typeCommand(host, paneId, command); }
  sendEof(host: HostRecord, paneId: string, expectedCommand: string): Promise<TypeCommandResult> {
    return this.terminal.sendEof(host, paneId, expectedCommand);
  }
  sendCancel(host: HostRecord, paneId: string): Promise<"sent" | "copy_mode"> {
    return this.terminal.sendCancel(host, paneId);
  }
  sendApprovalKey(host: HostRecord, paneId: string, key: string, permissionSeq: string, workingSeq?: number): Promise<"sent" | "stale" | "copy_mode"> {
    return this.terminal.sendApprovalKey(host, paneId, key, permissionSeq, workingSeq);
  }
  sendChoiceKeys(host: HostRecord, paneId: string, keys: readonly ChoiceKey[], state: ChoicePaneState, seq: number): Promise<"sent" | "stale" | "copy_mode"> {
    return this.terminal.sendChoiceKeys(host, paneId, keys, state, seq);
  }
  readPayload(host: HostRecord, paneId: string, kind: "stop" | "permission"): Promise<Record<string, unknown> | undefined> {
    return this.terminal.readPayload(host, paneId, kind);
  }
  markIdle(host: HostRecord, paneId: string, event: string, expectSeq: number): Promise<boolean> {
    return this.terminal.markIdle(host, paneId, event, expectSeq);
  }
  markState(host: HostRecord, paneId: string, state: "idle" | "working", event: string, expectSeq: number): Promise<boolean> {
    return this.terminal.markState(host, paneId, state, event, expectSeq);
  }
  setBorder(host: HostRecord, paneId: string, label: string): Promise<BorderBackup> { return this.terminal.setBorder(host, paneId, label); }
  restoreBorder(host: HostRecord, paneId: string, backup: BorderBackup, options?: { keepWindow?: boolean }): Promise<void> {
    return this.terminal.restoreBorder(host, paneId, backup, options);
  }
}
