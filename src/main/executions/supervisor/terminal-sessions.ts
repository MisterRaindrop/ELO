import type { Language } from "../../../shared/contracts";
import type { ExecutionState } from "../../../shared/execution-contracts";
import { DAEMON_AGENT_RESUME_WAIT_MS, isResumableAgent, type PaneHookState, type ResumableAgent } from "../../../shared/hook-contracts";
import { sessionBackendId, type SessionBackendId } from "../../sessions/session-backend";
import { terminalAgent, type parseChoiceMenu } from "../AgentTerminal";
import { contextRequest, resumeRequest } from "../BotBrain";
import type { SupervisorOptions } from "../BotSupervisor";
import type { StoredExecution } from "../ExecutionStore";

interface TerminalSessionCallbacks {
  now(): number;
  getLanguage(): Language | undefined;
  latestEvent(executionId: string, kind: string): Record<string, unknown> | undefined;
  require(executionId: string): StoredExecution;
  finish(execution: StoredExecution, state: "failed", message: string, options: { from: ExecutionState }): Promise<void>;
  closeDaemonRequests(execution: StoredExecution): void;
  clearPaneSequence(hostId: string, paneId: string): void;
  say(execution: StoredExecution, text: string, meta?: undefined, sender?: "bot" | "system"): void;
}

/** Tracks terminal ownership across hook sequences and daemon restarts. */
export class SupervisorTerminalSessions {
  constructor(private readonly options: Pick<SupervisorOptions, "hosts" | "store" | "terminal">, private readonly callbacks: TerminalSessionCallbacks) {}

  private get language(): Language | undefined {
    return this.callbacks.getLanguage();
  }

  // --------------------------------------------------------------- helpers

  /**
   * The backend keeping a terminal execution's session, from the session's record (undefined once
   * the record is gone). A tmux session and a daemon session may share a name on one host, so the
   * name alone (`execution.target`) does not say which terminal it is.
   */
  executionBackend(execution: Pick<StoredExecution, "hostId" | "sessionId">): SessionBackendId | undefined {
    const session = execution.sessionId ? this.options.hosts.session(execution.hostId, execution.sessionId) : undefined;
    return session ? sessionBackendId(session) : undefined;
  }

  /** Two executions naming the same session: the same target in the same backend. */
  sameTarget(a: StoredExecution, b: StoredExecution): boolean {
    return a.target === b.target && this.executionBackend(a) === this.executionBackend(b);
  }

  /** Hook sequences restart at zero after a restore; only this process's events may match them. */
  paneEvents(executionId: string) {
    const events = this.options.store.events(executionId);
    for (let index = events.length - 1; index >= 0; index -= 1) {
      if (events[index].kind === "daemon_rebound") return events.slice(index + 1);
    }
    return events;
  }

  daemonIdentity(pane: PaneHookState) {
    return pane.daemon ? { lineageId: pane.daemon.lineageId, generation: pane.daemon.generation } : undefined;
  }

  paneIdentity(execution: StoredExecution): Record<string, unknown> | undefined {
    return this.callbacks.latestEvent(execution.id, "daemon_rebound") ?? this.callbacks.latestEvent(execution.id, "takeover");
  }

  private trackedDaemonSession(execution: StoredExecution): unknown {
    const identity = this.paneIdentity(execution);
    const session = this.callbacks.latestEvent(execution.id, "daemon_agent_session");
    return session?.daemonGeneration === identity?.daemonGeneration ? session?.agentSessionId : identity?.agentSessionId;
  }

  trackDaemonSession(execution: StoredExecution, pane: PaneHookState): void {
    if (this.executionBackend(execution) !== "moshi" || !pane.daemon?.agentSession) return;
    if (this.trackedDaemonSession(execution) !== pane.daemon.agentSession.sessionId) {
      this.options.store.event(execution.id, "daemon_agent_session", {
        daemonGeneration: pane.daemon.generation, agentSessionId: pane.daemon.agentSession.sessionId,
      });
    }
  }

  /**
   * Only a daemon terminal's persisted lineage plus a newer exclusive restore claim permits a
   * rebind. A name, reused PID, coldRestored flag or hook option alone proves nothing. While the
   * terminal is absent we may wait, but cannot rebind until the daemon supplies this evidence.
   */
  async daemonRestore(execution: StoredExecution, pane: PaneHookState | undefined): Promise<boolean> {
    const identity = this.paneIdentity(execution);
    if (this.executionBackend(execution) !== "moshi" || typeof identity?.daemonLineageId !== "string"
      || typeof identity.daemonGeneration !== "number") return false;
    if (pane && (pane.daemon?.lineageId !== identity.daemonLineageId
      || pane.daemon.generation <= identity.daemonGeneration)) return false;
    const { store } = this.options;
    const fail = async (reason: string): Promise<boolean> => {
      await this.callbacks.finish(this.callbacks.require(execution.id), "failed", (this.language === "en" ? `The daemon restarted and could not restore the agent to its original conversation (${reason}). Take over the session again to resume.` : `后台进程重启后没能在原对话接上 Agent（${reason}），已停止推进，请重新接管。`), { from: this.callbacks.require(execution.id).state });
      return true;
    };
    // Close old process-owned requests before a click can answer a new process with the same seq.
    this.callbacks.closeDaemonRequests(execution);
    execution = this.callbacks.require(execution.id);
    const resume = pane?.daemon?.resume;
    const tracked = this.trackedDaemonSession(execution);
    if (pane && !resume) return fail((this.language === "en" ? "No agent recovery record was found." : "没有恢复记录"));
    if (resume?.state === "failed") return fail(resume.reason ?? (this.language === "en" ? "Agent recovery failed." : "Agent 恢复失败"));
    if (resume && (!tracked || resume.sessionId !== tracked || resume.agent !== execution.agent)) {
      return fail(!tracked ? (this.language === "en" ? "The supervised agent's conversation ID was not recorded." : "没有记录被监督 Agent 的对话编号") : (this.language === "en" ? "The agent recovered into a different conversation." : "Agent 恢复的对话与原对话不一致"));
    }
    const previous = this.callbacks.latestEvent(execution.id, "daemon_resume_wait");
    const started = previous?.fromGeneration === identity.daemonGeneration && typeof previous.startedAt === "number"
      ? previous.startedAt : this.callbacks.now();
    if (this.callbacks.now() - started >= DAEMON_AGENT_RESUME_WAIT_MS) return fail(pane ? (this.language === "en" ? "Agent recovery timed out." : "Agent 恢复超时") : (this.language === "en" ? "Terminal recovery timed out before the pane appeared." : "终端恢复超时，窗格仍未出现"));
    if (resume?.state === "resumed" && pane?.daemon) {
      const agentSession = pane.daemon.agentSession;
      if (!agentSession || agentSession.sessionId !== tracked || agentSession.agent !== execution.agent) return fail((this.language === "en" ? "The restored agent's conversation did not match after recovery confirmation." : "恢复确认后的 Agent 对话不一致"));
      if (pane.state === "ended") return fail((this.language === "en" ? "The agent exited after recovery." : "Agent 在恢复后退出"));
      // Foreground process facts may still be cached from the restored shell for one poll.
      if (!SHELL_COMMANDS.test(pane.currentCommand) && agentOf(pane) === execution.agent) {
        store.event(execution.id, "daemon_rebound", {
          ...identity, paneId: pane.paneId, panePid: pane.panePid, sessionName: pane.sessionName,
          daemonGeneration: pane.daemon.generation, agentSessionId: tracked,
        });
        store.update(execution.id, {
          awaitingSeq: null, sentAt: null,
          ...(["running", "understanding"].includes(execution.state) ? {
            pendingInstruction: execution.runtime.pendingInstruction ?? (execution.state === "understanding" ? contextRequest(execution.goal, this.language) : resumeRequest(this.language)),
          } : {}),
        });
        this.callbacks.clearPaneSequence(execution.hostId, pane.paneId);
        this.callbacks.say(execution, (this.language === "en" ? "The daemon restarted. The agent recovered into its original conversation and is resuming." : "后台进程重启过，Agent 已在原对话接上，继续推进。"), undefined, "system");
        return true;
      }
    }
    if (previous?.fromGeneration !== identity.daemonGeneration) {
      store.event(execution.id, "daemon_resume_wait", { fromGeneration: identity.daemonGeneration, startedAt: started });
      this.callbacks.say(execution, (this.language === "en" ? "The daemon restarted. Moshi will resume work once the agent recovers its original conversation." : "后台进程重启过，Moshi 正在恢复 Agent，接回原对话后继续推进。"), undefined, "system");
    }
    return true;
  }

  /**
   * True when `pane` is still the pane the execution took over. The pane's
   * process id survives session renames but not tmux restarts. Executions
   * recorded before the process id was kept fall back to the session name.
   */
  samePane(execution: StoredExecution, pane: PaneHookState): boolean {
    const takeover = this.paneIdentity(execution);
    if (typeof takeover?.daemonLineageId === "string" && (!pane.daemon
      || pane.daemon.lineageId !== takeover.daemonLineageId || pane.daemon.generation !== takeover.daemonGeneration)) return false;
    if (typeof takeover?.panePid === "number" && pane.panePid !== undefined) return pane.panePid === takeover.panePid;
    const session = typeof takeover?.sessionName === "string"
      ? takeover.sessionName
      : this.options.terminal.isTerminalId(execution.target) ? undefined : execution.target.split(":")[0];
    return session === undefined || pane.sessionName === session;
  }
}

export const SHELL_COMMANDS = /^-?(?:bash|zsh|sh|fish|dash|ksh|tcsh)$/u;

/** Claude Code's native installer runs `~/.local/share/claude/versions/<x.y.z>`, which tmux reports as the version. */
const CLAUDE_NATIVE = /^\d+\.\d+\.\d+$/u;

/**
 * A menu waiting for an answer near the bottom: a highlighted numbered choice
 * (› / ❯ / >) plus at least one more choice. Numbered prose or test output has
 * no highlight, so it does not count.
 */
export function choiceSignature(menu: NonNullable<ReturnType<typeof parseChoiceMenu>>): string {
  return JSON.stringify({ prompt: menu.prompt, options: menu.options, multiple: menu.multiple });
}

/** How a request answered in the terminal ended: a cancelled turn means no, anything else means yes. */
export function terminalDecision(pane: PaneHookState): "approved" | "denied" {
  // MoshiPromptGone: the prompt left the screen with no hook, which only a cancel does; an answer fires the tool's own hook.
  return pane.event === "Interrupt" || pane.event === "MoshiDenied" || pane.event === "MoshiStalled" || pane.event === "MoshiPromptGone" ? "denied" : "approved";
}

/** The `seq` of the permission request open in the pane, if any (older hooks: the current seq). */
export function openPermission(pane: PaneHookState): number | undefined {
  if (pane.state !== "waiting_permission") return undefined;
  return pane.permissionSeq ?? pane.seq;
}

/** Which Agent a pane runs: its process when that tells, else what its hooks last reported. */
export function agentOf(pane: PaneHookState): ResumableAgent | undefined {
  const active = processAgent(pane.currentCommand);
  if (active) return active;
  // A wrapper can hide agy. Require the daemon's live session to corroborate the hook option.
  if (isResumableAgent(pane.agent) && pane.daemon?.agentSession?.agent === pane.agent) return pane.agent;
  return terminalAgent(pane.agent);
}

export function processAgent(command: string): ResumableAgent | undefined {
  if (/(?:^|\/)(?:agy|antigravity)$/iu.test(command)) return "antigravity";
  if (/codex/iu.test(command)) return "codex";
  if (/claude/iu.test(command) || CLAUDE_NATIVE.test(command)) return "claude";
  return undefined;
}
