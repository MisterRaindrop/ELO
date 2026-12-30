import { createHash, randomUUID } from "node:crypto";
import { terminalAgentLabel, agentOfProcess } from "../../shared/agent-catalog";
import type { BotConversationRecord } from "../../shared/bot-contracts";
import type { AppSnapshot, HostRecord, SessionRecord } from "../../shared/contracts";
import { terminalExecutionStates } from "../../shared/execution-contracts";
import type { BotRepository } from "../bots/BotRepository";
import type { AgentTerminal } from "../executions/AgentTerminal";
import type { BotSupervisor } from "../executions/BotSupervisor";
import type { ExecutionStore, StoredExecution } from "../executions/ExecutionStore";
import { MobileApprovals } from "../mobile/mobile-approvals";
import { CodexCloudInputBlockedError, type GuardTerminalAction } from "../sessions/codex-cloud-auto-reconnect";
import { sessionBackendId, sessionTarget } from "../sessions/session-backend";
import type { BoardStageStore } from "../tasks/BoardStageStore";
import { taskEditRevision, TaskNotFoundError, type TaskStore } from "../tasks/TaskStore";
import {
  ActionBrokerError, type ActionApproval, type ActionBroker, type ActionExecutionResult, type ActionIntent,
  type ActionProposal, type ActionReceipt,
} from "./action-broker";

type BrokerOptions = ConstructorParameters<typeof ActionBroker>[0];
type VerifyApproval = BrokerOptions["verifyApproval"];
type TargetAccess = (sessionId: string, target: ActionIntent["target"]) => boolean;

export interface MoshiActionAdapterOptions {
  boardId: string;
  tasks: Pick<TaskStore, "list" | "createOnce" | "edit">;
  stages: Pick<BoardStageStore, "list">;
  snapshot(): AppSnapshot;
  reloadTasks(): Promise<unknown>;
  bots: Pick<BotRepository, "getConversation" | "getBot" | "appendMessage">;
  executions: Pick<ExecutionStore, "get" | "active" | "events">;
  supervisor: Pick<BotSupervisor, "submitUserMessage" | "validateUserMessage" | "onUserMessage" | "replying">;
  terminal: Pick<AgentTerminal, "panes" | "resolveTarget" | "sendText">;
  guardTerminalAction?: GuardTerminalAction;
  /** Look up current membership and permission for the exact target from the main process. */
  canAccessTarget: TargetAccess;
  /** The approval bridge rechecks the authenticated actor synchronously at the write boundary. */
  verifyApproval(approval: ActionApproval, proposal: ActionProposal): boolean;
  now?: () => number;
}

interface TargetPreview {
  version: string;
  displayName: string;
  agentMode?: string;
  busy?: boolean;
  queueHint?: string;
}

type ResolvedTarget = TargetPreview & { dispatch(proposal: ActionProposal, guard: () => void): Promise<string> };
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const active = (record: StoredExecution) => !terminalExecutionStates.includes(record.state);
const safeTerminalText = (text: string) => Buffer.byteLength(text) <= 32_768 && !/[\x00-\x08\x0b-\x1f\x7f-\x9f]/u.test(text);
const agentMode = (execution: StoredExecution) => `${execution.agent ?? "Agent"} · ${execution.mode === "chat" ? "对话" : "监督执行"} · ${execution.transport === "native" ? "原生 Agent" : "终端接管"}`;

function sessionBinding(host: HostRecord, session: SessionRecord) {
  return [host.id, host.address, host.sshPort, host.username, host.authKind, host.authRef, host.privateKeyPath,
    host.updatedAt, sessionBackendId(session), sessionTarget(session), session.cwd, session.taskId];
}

export function createMoshiActionAdapters(options: MoshiActionAdapterOptions) {
  const { tasks, stages, terminal, bots, executions, supervisor } = options;
  const guardInput: GuardTerminalAction = options.guardTerminalAction ?? ((_id, send) => send());
  const now = options.now ?? Date.now;

  function permitted(intent: ActionIntent, sessionId: string): boolean {
    return options.canAccessTarget(sessionId, intent.target) === true;
  }

  function resolve(intent: ActionIntent, sessionId: string): ResolvedTarget | undefined | Promise<ResolvedTarget | undefined> {
    if (!permitted(intent, sessionId)) return;
    const id = intent.target.id;
    switch (intent.action) {
      case "create_task":
      case "update_task_stage": return (async () => {
        const creating = intent.action === "create_task";
        if (creating && id !== options.boardId) return;
        const stageId = intent.params.stage ?? "plan";
        const stage = (await stages.list()).find((entry) => entry.id === stageId);
        if (!stage) return;
        const task = creating ? undefined : (await tasks.list()).find((item) => item.id === id);
        if (!creating && !task) return;
        const revision = task && taskEditRevision(task);
        const stageVersion = hash(stage);
        const validate = async (guard: () => void) => {
          const current = (await stages.list()).find((entry) => entry.id === stageId);
          if (!current || hash(current) !== stageVersion) throw new ActionBrokerError("target_changed");
          guard();
        };
        return {
          version: hash([stageVersion, revision]), displayName: task ? `${task.title} → ${stage.labelZh}` : stage.labelZh,
          async dispatch(proposal, guard) {
            let taskId: string;
            if (!task || !revision) {
              if (proposal.action !== "create_task") throw new ActionBrokerError("execution_rejected");
              taskId = await tasks.createOnce(proposal.params, hash(proposal.idempotencyKey), () => validate(guard));
            } else {
              guard();
              try {
                const updated = await tasks.edit(task.id, revision, { ...task, description: task.description ?? "",
                  repo: task.repo ?? "", sessionId: task.sessionId ?? "", completed: task.completed ?? false, stage: stageId },
                () => validate(guard));
                taskId = updated.id;
              } catch (error) {
                if (error instanceof ActionBrokerError) throw error;
                const current = (await tasks.list()).find((item) => item.id === id);
                if (error instanceof TaskNotFoundError || !current || taskEditRevision(current) !== revision) {
                  throw new ActionBrokerError("target_changed");
                }
                throw error;
              }
            }
            // The task store has already committed. Refreshing the view cannot change the receipt.
            await options.reloadTasks().catch(() => undefined);
            return taskId;
          },
        };
      })();
      case "send_to_session": return (async () => {
        if (!safeTerminalText(intent.params.text)) return;
        const snapshot = options.snapshot();
        const destination = snapshot.hosts.flatMap(({ host, sessions }) => sessions.filter((session) => session.id === id)
          .map((session) => ({ host, session })));
        if (destination.length !== 1) return;
        const { host, session } = destination[0];
        const backend = sessionBackendId(session);
        if (!backend) return;
        const target = sessionTarget(session);
        const pane = terminal.resolveTarget(await terminal.panes(host), target, backend);
        if (!pane?.agent || !pane.panePid || !pane.state || pane.state === "ended" || pane.hooksUsable === false
          || (backend === "tmux" && agentOfProcess(pane.currentCommand) !== pane.agent)) return;
        if (backend === "moshi" && !pane.daemon) return;
        const binding = sessionBinding(host, session);
        const busy = pane.state !== "idle";
        return {
          version: hash([binding, pane.paneId, pane.panePid, pane.seq, pane.agent, pane.daemon,
            pane.currentCommand, pane.currentPath, pane.state, pane.permissionSeq]),
          displayName: session.displayName ?? session.remoteSessionId,
          agentMode: `${terminalAgentLabel(pane.agent)} · ${backend === "moshi" ? "后台终端" : "tmux"}（权限模式由终端控制）`,
          busy, ...(busy && { queueHint: "此终端正在工作或等待授权，请在空闲后重新发起。" }),
          async dispatch(proposal, guard) {
            if (proposal.action !== "send_to_session" || busy) throw new ActionBrokerError("execution_rejected");
            const { text } = proposal.params;
            const sent = await guardInput(id, () => {
              // Recheck binding and approval at delivery.
              const current = options.snapshot().hosts.flatMap(({ host, sessions }) => sessions
                .filter((session) => session.id === id).map((session) => sessionBinding(host, session)));
              if (current.length !== 1 || hash(current[0]) !== hash(binding)) throw new ActionBrokerError("target_changed");
              guard();
              return terminal.sendText(host, pane.paneId, text, pane.seq, {
                mark: pane.agent === "codex", ...(pane.daemon && { identity: { lineageId: pane.daemon.lineageId, generation: pane.daemon.generation } }),
              });
            }, { submitted: (result) => result === "sent" });
            if (sent !== "sent") throw new ActionBrokerError(sent === "copy_mode" ? "execution_rejected" : "target_changed");
            return id;
          },
        };
      })();
      case "send_to_bot": {
        // The conversation is the destination. A Bot ID alone does not identify its workspace or queue.
        const conversation = bots.getConversation(id);
        if (!conversation?.memberIds.length) return;
        const running = executions.active().filter((execution) => execution.conversationId === id && active(execution));
        const replying = supervisor.replying().filter((reply) => reply.conversationId === id).map(({ botId }) => botId).sort();
        const busy = running.length > 0 || replying.length > 0;
        const modes = [...new Set(running.map(agentMode))];
        const blocked = running.some(({ state }) => state === "waiting_user" || state === "waiting_approval")
          || (busy && conversation.kind === "group");
        const queueHint = blocked ? "请先处理待确认的操作或等待群聊空闲，再重新发起。"
          : busy ? "目标 Bot 正在处理消息，后续消息将按 Bot 的队列规则处理。" : undefined;
        return {
          version: hash([conversationVersion(conversation), running.map(executionVersion), replying]),
          displayName: conversation.name,
          agentMode: `${modes.length ? modes.join("、") : conversation.brainProvider} · ${conversation.kind === "direct" ? conversation.approvalLevel : conversation.leadLevel}`.slice(0, 120),
          busy, queueHint,
          async dispatch(proposal, guard) {
            if (proposal.action !== "send_to_bot") throw new ActionBrokerError("execution_rejected");
            // A generic send must never answer a pending plan or question as a side effect.
            if (blocked) throw new ActionBrokerError("execution_rejected");
            guard();
            const result = await supervisor.submitUserMessage({
              conversationId: id, clientMessageId: proposal.idempotencyKey, text: proposal.params.text, deliveryMode: "queue",
            });
            return "targetExecutionId" in result ? `bot-queue:${result.id}` : result.id;
          },
        };
      }
      case "reply_bot_question": {
        // The execution ID pins the question even when several Bots are waiting in one room.
        const execution = executions.get(id);
        if (execution?.state !== "waiting_user" || execution.waitingFor !== "question" || !execution.question) return;
        const conversation = bots.getConversation(execution.conversationId);
        if (!conversation || !conversation.memberIds.includes(execution.botId)) return;
        const events = executions.events(id);
        const questionIndex = events.map(({ kind }) => kind === "question" || kind === "native_question").lastIndexOf(true);
        const question = events[questionIndex];
        if (!question || events.slice(questionIndex + 1).some(({ kind }) => kind === "question_answered" || kind === "user_answer")) return;
        const structured = question.detail?.[question.kind === "native_question" ? "questions" : "native"];
        if (structured !== undefined && (!Array.isArray(structured) || structured.length !== 1
          || !structured[0] || structured[0].secret === true)) return;
        return {
          version: hash([conversationVersion(conversation), executionVersion(execution), questionIndex, question]),
          displayName: `${conversation.name} / ${bots.getBot(execution.botId)?.name ?? execution.botId}`,
          agentMode: agentMode(execution),
          async dispatch(proposal, guard) {
            if (proposal.action !== "reply_bot_question") throw new ActionBrokerError("execution_rejected");
            try { supervisor.validateUserMessage(conversation.id, id, proposal.params.text); }
            catch { throw new ActionBrokerError("execution_rejected"); }
            guard();
            const { message, created } = bots.appendMessage({ conversationId: conversation.id,
              sender: "me", text: proposal.params.text, clientMessageId: proposal.idempotencyKey });
            if (created) supervisor.onUserMessage(message, id);
            return message.id;
          },
        };
      }
    }
  }

  function conversationVersion(conversation: BotConversationRecord) {
    const { lastMessage: _message, ...config } = conversation;
    return [config, conversation.memberIds.map((id) => bots.getBot(id))];
  }

  async function preview(intent: ActionIntent, sessionId: string): Promise<TargetPreview | undefined> {
    const target = await resolve(intent, sessionId);
    if (!target || !permitted(intent, sessionId)) return;
    const { dispatch: _dispatch, ...preview } = target;
    return preview;
  }

  return {
    preview,
    resolveTarget: preview,
    async execute(proposal: ActionProposal, approval: ActionApproval): Promise<ActionExecutionResult> {
      const guard = () => {
        if (!options.verifyApproval(approval, proposal) || now() >= proposal.expiresAt) throw new ActionBrokerError("permission_revoked");
        if (!permitted(proposal, proposal.sessionId)) throw new ActionBrokerError("target_changed");
      };
      try {
        guard();
        // Bot state and dispatch share a synchronous main-process turn.
        const resolved = resolve(proposal, proposal.sessionId);
        const target = resolved instanceof Promise ? await resolved : resolved;
        if (!target || target.version !== proposal.targetVersion || target.agentMode !== proposal.targetAgentMode) {
          return { status: "rejected", reason: "target_changed" };
        }
        return { status: "executed", resultRef: await target.dispatch(proposal, guard) };
      } catch (error) {
        if (error instanceof CodexCloudInputBlockedError) return { status: "rejected", reason: "execution_rejected" };
        if (error instanceof ActionBrokerError && (error.code === "target_changed"
          || error.code === "permission_revoked" || error.code === "execution_rejected")) return { status: "rejected", reason: error.code };
        return { status: "unknown" };
      }
    },
  } satisfies Pick<BrokerOptions, "resolveTarget" | "execute"> & { preview: typeof preview };
}

function executionVersion(execution: StoredExecution) {
  return [execution.id, execution.botId, execution.mode, execution.agent, execution.transport, execution.state, execution.waitingFor,
    execution.question, execution.hostId, execution.target, execution.paneId, execution.sessionId, execution.nativeSessionId,
    execution.worktree, execution.createdAt, execution.updatedAt];
}

export interface ActionConfirmation {
  readonly actorId: string;
  readonly proposalId: string;
  readonly paramsHash: string;
  readonly allowed: boolean;
}

interface DesktopConfirmation {
  actorId: string;
  confirm(proposal: ActionProposal, signal: AbortSignal): Promise<ActionConfirmation>;
}

interface PendingConfirmation {
  proposal: ActionProposal;
  signal?: AbortSignal;
  approval?: ActionApproval;
}

/** Keep action approvals in a private MobileApprovals queue. The legacy boolean resolver has no access to it. */
export class MoshiActionApprovals {
  private readonly mobile: MobileApprovals;
  private readonly pending = new Map<string, PendingConfirmation>();

  constructor(private readonly access: {
    canApprove(source: ActionApproval["source"], actorId: string, proposal: ActionProposal): boolean;
    isDeviceAuthorized(deviceId: string): boolean;
    now?: () => number;
    timeoutMs?: number;
  }) {
    this.mobile = new MobileApprovals(access.timeoutMs);
  }

  private authorized(source: ActionApproval["source"], actorId: string, pending: PendingConfirmation): boolean {
    return !!actorId && !pending.signal?.aborted && (this.access.now ?? Date.now)() < pending.proposal.expiresAt
      && (source !== "mobile" || this.access.isDeviceAuthorized(actorId) === true)
      && this.access.canApprove(source, actorId, structuredClone(pending.proposal)) === true;
  }

  private confirmation(source: ActionApproval["source"], actorId: string, input: ActionConfirmation, pending: PendingConfirmation): ActionApproval {
    const { proposal } = pending;
    if (!input || input.actorId !== actorId || input.proposalId !== proposal.id || input.paramsHash !== proposal.paramsHash
      || typeof input.allowed !== "boolean" || !this.authorized(source, actorId, pending)) throw new ActionBrokerError("untrusted_approval");
    return Object.freeze({ source, actorId, proposalId: proposal.id, sessionId: proposal.sessionId, paramsHash: proposal.paramsHash,
      decision: "approve_once", confirmationId: randomUUID() });
  }

  readonly verifyApproval = ((approval: ActionApproval, proposal: ActionProposal): boolean => {
    const pending = this.pending.get(proposal.id);
    const trusted = pending?.approval;
    return !!pending && !!trusted && approval.decision === "approve_once" && approval.confirmationId === trusted.confirmationId
      && approval.source === trusted.source && approval.actorId === trusted.actorId && approval.proposalId === trusted.proposalId
      && approval.paramsHash === trusted.paramsHash && approval.sessionId === trusted.sessionId
      && proposal.paramsHash === pending.proposal.paramsHash && proposal.sessionId === pending.proposal.sessionId
      && proposal.targetVersion === pending.proposal.targetVersion && proposal.idempotencyKey === pending.proposal.idempotencyKey
      && proposal.targetAgentMode === pending.proposal.targetAgentMode && proposal.targetDisplayName === pending.proposal.targetDisplayName
      && proposal.tainted === pending.proposal.tainted && hash(proposal.sourceAttribution) === hash(pending.proposal.sourceAttribution)
      && proposal.action === pending.proposal.action && proposal.target.id === pending.proposal.target.id
      && proposal.target.kind === pending.proposal.target.kind && hash(proposal.params) === proposal.paramsHash
      && this.authorized(trusted.source, trusted.actorId, pending);
  }) satisfies VerifyApproval;

  /** deviceId comes from authenticated transport, independently of the confirmation payload. */
  listMobile(deviceId: string): Array<{ id: string; proposal: ActionProposal }> {
    return this.mobile.list().flatMap(({ id, detail }) => {
      const pending = this.pending.get(detail);
      return pending && this.authorized("mobile", deviceId, pending) ? [{ id, proposal: structuredClone(pending.proposal) }] : [];
    });
  }

  resolveMobile(deviceId: string, input: ActionConfirmation & { id: string }): { resolved: true } {
    const entry = this.mobile.list().find(({ id }) => id === input?.id);
    const pending = entry && this.pending.get(entry.detail);
    if (!pending || pending.approval) throw new ActionBrokerError("untrusted_approval");
    const approval = this.confirmation("mobile", deviceId, input, pending);
    const result = this.mobile.resolve({ id: input.id, allowed: input.allowed });
    if (input.allowed) pending.approval = approval;
    return result;
  }

  async request(broker: Pick<ActionBroker, "approveAndExecute">, proposal: ActionProposal, desktop?: DesktopConfirmation,
    signal?: AbortSignal): Promise<ActionReceipt | undefined> {
    const stored = structuredClone(proposal);
    const desktopActor = desktop?.actorId;
    if (this.pending.has(stored.id) || hash(stored.params) !== stored.paramsHash) throw new ActionBrokerError("untrusted_approval");
    if (signal?.aborted || (this.access.now ?? Date.now)() >= stored.expiresAt) return;
    const pending: PendingConfirmation = { proposal: stored, signal };
    this.pending.set(stored.id, pending);
    try {
      const allowed = await this.mobile.request({ kind: "permissions", reason: "语音动作审批", detail: stored.id }, async (dialogSignal) => {
        if (!desktop || !desktopActor) return new Promise<boolean>(() => {});
        const input = await desktop.confirm(structuredClone(stored), dialogSignal);
        if (dialogSignal.aborted) return false;
        const approval = this.confirmation("desktop", desktopActor, input, pending);
        if (input.allowed) pending.approval = approval;
        return input.allowed;
      }, signal);
      if (allowed && pending.approval) return await broker.approveAndExecute(pending.approval);
    } finally {
      this.pending.delete(stored.id);
    }
  }

  close(): void {
    this.pending.clear();
    this.mobile.close();
  }
}
