import { z } from "zod";
import { botChannels } from "../../shared/bot-contracts";
import type { Language } from "../../shared/contracts";
import { botGlobalSettingsHandlers } from "../ipc/register-bot-global-settings-ipc";
import { parseAttachments, type BotRepository } from "../bots/BotRepository";
import { ConnectorOfferInvalidError, type ConnectorOffer, type ConnectorOfferService } from "../connectors/connector-offer-service";
import type { CoreDatabase } from "../core/database";
import { executionChannels, isAgentBackendId, type CreateExecutionsInput, type ExecutionRecord } from "../../shared/execution-contracts";
import type { BotSupervisor } from "./BotSupervisor";
import { publicExecution as stripRuntime, type ExecutionStore, type StoredExecution } from "./ExecutionStore";
import { executionReport } from "./ExecutionReport";
import { isAbsolute, parse, resolve } from "node:path";

type Handler = (input: unknown) => unknown;

/** Project legacy rows at the IPC boundary only, including the initial workspace snapshot. */
export function publicExecution(execution: StoredExecution): ExecutionRecord {
  const record = stripRuntime(execution);
  // ExecutionStore normalizes every database row. Keep pre-mode payloads intact for legacy IPC clients.
  if (record.runKind !== undefined || record.mode === undefined) return record;
  const runKind: ExecutionRecord["runKind"] = record.mode === "supervised" ? "task" : "chat";
  return { ...record, runKind };
}

const offerId = z.string().min(1).max(300).regex(/^\S+$/u);
const cardRef = z.strictObject({ conversationId: offerId, messageId: offerId, offerId });
const cliConfirmation = cardRef.extend({ hostTrusted: z.boolean().optional() });
const patConfirmation = cliConfirmation.extend({ token: z.string().trim().min(1).max(500).regex(/^[^\s\0]+$/u) });

/** These four handlers are registered only on the trusted native Bot IPC path. */
export function connectorOfferHandlers(
  core: CoreDatabase,
  bots: BotRepository,
  service: ConnectorOfferService,
  supervisor: Pick<BotSupervisor, "submitUserMessage" | "validateUserMessage" | "pausedAll">,
): Record<string, Handler> {
  function card<T extends z.infer<typeof cardRef>>(schema: z.ZodType<T>, input: unknown, state: "open" | "connected") {
    const parsed = schema.safeParse(input);
    // Never surface validation diagnostics containing the submitted credential.
    if (!parsed.success) throw new ConnectorOfferInvalidError();
    const { conversationId, messageId, offerId } = parsed.data;
    const message = bots.findMessage(messageId);
    const meta = message?.meta;
    if (!message || message.conversationId !== conversationId || message.sender !== "bot"
      || !message.senderBotId || !bots.getConversation(conversationId)?.memberIds.includes(message.senderBotId)
      || meta?.kind !== "connector_offer" || meta.offerId !== offerId || meta.state !== state) {
      throw new ConnectorOfferInvalidError();
    }
    // The native owner identity is assigned by BotSupervisor.beginNativeTurn, never by the renderer.
    return { args: parsed.data, meta, botId: message.senderBotId, ref: { offerId, principalId: "owner" } };
  }
  function connected(messageId: string, meta: ConnectorOffer, username: string | null) {
    const updated = { ...meta, state: "connected" as const, connectedUsername: username };
    bots.updateMessageMeta(messageId, updated);
  }
  return {
    [botChannels.connectorOfferAdoptCli]: async (input) => {
      const { args, meta, ref } = card(cliConfirmation, input, "open");
      const result = await service.adoptDetectedCli({ ...ref, hostTrusted: args.hostTrusted });
      connected(args.messageId, meta, result.username);
      return result;
    },
    [botChannels.connectorOfferSavePat]: async (input) => {
      const { args, meta, ref } = card(patConfirmation, input, "open");
      const result = await service.submitGitLabPat({ ...ref, token: args.token, hostTrusted: args.hostTrusted });
      connected(args.messageId, meta, result.username);
      return result;
    },
    [botChannels.connectorOfferDismiss]: (input) => core.transaction(() => {
      const { args, meta, ref } = card(cardRef, input, "open");
      const result = service.dismissOffer(ref);
      bots.updateMessageMeta(args.messageId, { ...meta, state: "dismissed" });
      return result;
    }),
    [botChannels.connectorOfferRetry]: async (input) => {
      const { result, source, messageId } = core.transaction(() => {
        const { args, meta, botId, ref } = card(cardRef, input, "connected");
        const result = service.consumeForRetry(ref);
        const source = bots.findMessage(result.sourceMessageId);
        if (result.botId !== botId || result.conversationId !== args.conversationId || meta.sourceMessageId !== result.sourceMessageId
          || !source || source.conversationId !== args.conversationId || source.sender !== "me") throw new ConnectorOfferInvalidError();
        if (supervisor.pausedAll) throw new Error("请先恢复 Bot 运行。");
        supervisor.validateUserMessage(args.conversationId, undefined, source.text);
        bots.updateMessageMeta(args.messageId, { ...meta, state: "consumed" });
        return { result, source, messageId: args.messageId };
      });
      // Re-enter normal routing and authorization. Never replay a previous turn's grant.
      await supervisor.submitUserMessage({
        conversationId: result.conversationId, clientMessageId: `connector-retry:${result.offerId}`,
        text: source.text, replyToMessageId: messageId,
        ...(source.meta?.kind === "attachments" ? { attachments: source.meta.items } : {}),
      });
      return result;
    },
  };
}

/** Execution handlers, registered through registerBotIpc so they share its sender checks. */
export function executionHandlers(store: ExecutionStore, supervisor: BotSupervisor): Record<string, Handler> {
  return {
    [executionChannels.list]: (input) => {
      const conversationId = typeof (input as { conversationId?: unknown })?.conversationId === "string"
        ? (input as { conversationId: string }).conversationId
        : undefined;
      return store.list({ conversationId }).map(publicExecution);
    },
    [executionChannels.create]: (input) => supervisor.createExecutions(parseCreate(input, supervisor.language)).map(publicExecution),
    [executionChannels.confirmPlan]: (input) => supervisor.confirmPlan(id(input, supervisor.language)),
    [executionChannels.decideApproval]: (input) => {
      const value = record(input, supervisor.language);
      if (typeof value.approve !== "boolean") throw new Error((supervisor.language === "en" ? "Invalid approval decision." : "无效的审批结果"));
      return supervisor.decideApproval(id(value.approvalId, supervisor.language), value.approve, "user", undefined, value.always === true);
    },
    [executionChannels.answerNativeQuestion]: (input) => {
      const value = record(input, supervisor.language);
      const answers = record(value.answers, supervisor.language);
      const parsed: Record<string, string[]> = {};
      for (const [questionId, answer] of Object.entries(answers)) {
        if (!Array.isArray(answer) || answer.length > 20 || !answer.every((item) => typeof item === "string" && item.length <= 2_000)) {
          throw new Error((supervisor.language === "en" ? "Invalid answers." : "无效的问题答案"));
        }
        parsed[id(questionId, supervisor.language)] = answer as string[];
      }
      return supervisor.answerNativeQuestion(id(value.executionId, supervisor.language), parsed);
    },
    [executionChannels.answerChoice]: (input) => {
      const value = record(input, supervisor.language);
      if (!Array.isArray(value.optionIds) || value.optionIds.length > 20) throw new Error((supervisor.language === "en" ? "Invalid selection." : "无效的选项"));
      return supervisor.answerChoice(id(value.executionId, supervisor.language), id(value.choiceId, supervisor.language), value.optionIds.map((optionId) => id(optionId, supervisor.language)));
    },
    [executionChannels.cancel]: (input) => supervisor.cancel(id(input, supervisor.language)),
    [executionChannels.pause]: (input) => supervisor.pause(id(input, supervisor.language)),
    [executionChannels.resume]: (input) => supervisor.resume(id(input, supervisor.language)),
    [executionChannels.approvals]: (input) => store.approvals(id(input, supervisor.language)).map(({ paneSeq: _paneSeq, ...approval }) => approval),
    ...botGlobalSettingsHandlers(store),
    [executionChannels.queueUpdate]: (input) => {
      const value = record(input, supervisor.language);
      if (typeof value.goal !== "string") throw new Error((supervisor.language === "en" ? "Invalid task goal." : "无效的任务内容"));
      return publicExecution(store.updateQueuedGoal(id(value.id, supervisor.language), value.goal));
    },
    [executionChannels.queueMove]: (input) => {
      const value = record(input, supervisor.language);
      const beforeId = value.beforeId === undefined || value.beforeId === null ? undefined : id(value.beforeId, supervisor.language);
      return publicExecution(store.moveQueued(id(value.id, supervisor.language), beforeId));
    },
    [executionChannels.queueRunNext]: (input) => publicExecution(store.runQueuedNext(id(input, supervisor.language))),
    [executionChannels.runtimeEvents]: (input) => store.runtimeEvents(id(input, supervisor.language)),
    [executionChannels.exportReport]: (input) => {
      const value = record(input, supervisor.language);
      const executionId = id(value.id, supervisor.language);
      const execution = store.get(executionId);
      if (!execution) throw new Error((supervisor.language === "en" ? "Execution record not found." : "执行记录不存在"));
      const format = value.format === "json" ? "json" : value.format === "markdown" ? "markdown" : undefined;
      if (!format) throw new Error((supervisor.language === "en" ? "Invalid export format." : "无效的导出格式"));
      return executionReport({
        execution: publicExecution(execution),
        events: store.events(executionId),
        runtimeEvents: store.runtimeEvents(executionId, 2_000),
        approvals: store.approvals(executionId).map(({ paneSeq: _paneSeq, ...approval }) => approval),
      }, format, supervisor.language);
    },
  };
}

export function parseCreate(input: unknown, language?: Language): CreateExecutionsInput {
  const value = record(input, language);
  if (typeof value.goal !== "string" || value.goal.length > 20_000) throw new Error((language === "en" ? "Invalid goal." : "无效的目标"));
  if (!Array.isArray(value.targets) || value.targets.length === 0 || value.targets.length > 50) throw new Error((language === "en" ? "Select between 1 and 50 sessions." : "请选择 1 到 50 个会话"));
  const targets = value.targets.map((target) => {
    const entry = record(target, language);
    const hostId = id(entry.hostId, language);
    const sessionId = id(entry.sessionId, language);
    if (entry.transport === "native") {
      if (!isAgentBackendId(entry.provider)) throw new Error((language === "en" ? "Invalid native agent provider." : "无效的原生 Agent 提供方"));
      const provider = entry.provider;
      if (typeof entry.cwd !== "string" || entry.cwd.length > 4_000 || !isAbsolute(entry.cwd)) throw new Error((language === "en" ? "Invalid native agent working directory." : "无效的原生 Agent 工作目录"));
      const cwd = resolve(entry.cwd);
      if (parse(cwd).root === cwd) throw new Error((language === "en" ? "Select a working directory below the volume root." : "不能把磁盘根目录交给 Agent"));
      return { hostId, sessionId, transport: "native" as const, provider, cwd, ...(entry.worktree === true ? { worktree: true } : {}),
        ...(typeof entry.label === "string" && entry.label.trim() ? { label: entry.label.trim().slice(0, 200) } : {}) };
    }
    if (entry.transport !== undefined && entry.transport !== "tmux") throw new Error((language === "en" ? "Invalid agent connection type." : "无效的 Agent 连接方式"));
    return { hostId, sessionId, ...(entry.transport === "tmux" ? { transport: "tmux" as const } : {}) };
  });
  const taskIds = value.taskIds === undefined ? undefined : Array.isArray(value.taskIds) ? value.taskIds.map((taskId) => id(taskId, language)) : undefined;
  const attachments = parseAttachments(value.attachments);
  if (value.mode !== undefined && value.mode !== "chat" && value.mode !== "supervised") throw new Error((language === "en" ? "Invalid execution mode." : "无效的执行模式"));
  const mode = value.mode as CreateExecutionsInput["mode"];
  return {
    conversationId: id(value.conversationId, language),
    clientMessageId: id(value.clientMessageId, language),
    goal: value.goal,
    targets,
    ...(mode ? { mode } : {}),
    ...(value.botId === undefined ? {} : { botId: id(value.botId, language) }),
    ...(taskIds ? { taskIds } : {}),
    ...(attachments.length ? { attachments } : {}),
  };
}

function record(value: unknown, language?: Language): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error((language === "en" ? "Invalid request." : "无效的请求"));
  return value as Record<string, unknown>;
}

function id(value: unknown, language?: Language): string {
  if (typeof value !== "string" || !value || value.length > 300) throw new Error((language === "en" ? "Invalid ID." : "无效的 ID"));
  return value;
}
