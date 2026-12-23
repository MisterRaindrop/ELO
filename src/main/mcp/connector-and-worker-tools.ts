import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { BotItemStore } from "../bots/BotItemStore";
import type { BotRepository } from "../bots/BotRepository";
import type { BudgetStore } from "../bots/runtime/budget-store";
import type { TurnSecurityContext } from "../bots/runtime/turn-security-context";
import type { WaitEngine, WaitRecord } from "../bots/runtime/wait-engine";
import type { WorkerDispatcher } from "../bots/runtime/worker-dispatcher";
import { ConnectorOfferInvalidError, type ConnectorOfferService, type CreateConnectorOffer } from "../connectors/connector-offer-service";
import type { CoreDatabase } from "../core/database";
import type { McpCaller } from "./MoshiMcpServer";

export const MOSHI_RUNTIME_TOOLS = ["connector_offer", "worker_start", "wait_arm"] as const;
type RuntimeTool = typeof MOSHI_RUNTIME_TOOLS[number];
type RuntimeCaller = McpCaller & Pick<TurnSecurityContext,
  "turnId" | "grantEpoch" | "botId" | "conversationId" | "principalId" | "principalKind" | "source">;

// Pass the strict objects themselves to the SDK. Passing .shape would silently strip unknown keys.
const offerSchema = z.strictObject({
  sourceMessageId: z.string(),
  linkIndex: z.number().int().min(0),
  writeAccess: z.boolean().optional(),
});
const workerSchema = z.strictObject({
  operationId: z.string(),
  repoCwd: z.string(),
  prompt: z.string(),
  hostId: z.string().optional(),
  itemUid: z.string().optional(),
  lockedProvider: z.string().optional(),
  lockedModel: z.string().optional(),
  lockedEffort: z.string().optional(),
});
const waitArmSchema = z.strictObject({
  itemUid: z.string().trim().min(1),
  triggerKind: z.enum(["event", "deadline", "either"]),
  subjectKey: z.string().trim().optional(),
  eventKind: z.string().trim().optional(),
  deadlineMinutes: z.number().int().min(1).max(10_080).optional(),
  prompt: z.string().trim().min(1),
  taskRunId: z.string().trim().optional(),
  scheduleRunId: z.string().trim().optional(),
});

type OfferResult = ReturnType<ConnectorOfferService["createOffer"]>;
type JobResult = ReturnType<WorkerDispatcher["enqueueJob"]>;
export interface McpRuntimeTools {
  createConnectorOffer(caller: RuntimeCaller, args: z.infer<typeof offerSchema>): OfferResult | Promise<OfferResult>;
  enqueueWorkerJob(caller: RuntimeCaller, args: z.infer<typeof workerSchema>): JobResult | Promise<JobResult>;
  armWait?(caller: RuntimeCaller, args: z.infer<typeof waitArmSchema>): WaitRecord | Promise<WaitRecord>;
}

/** The host supplies only cached account hints. Credentials and native confirmation stay outside MCP. */
export function createRuntimeTools({
  core, bots, items, connectorOfferService, connectorHints, budgetStore, workerDispatcher, waitEngine,
}: {
  core: CoreDatabase;
  bots: BotRepository;
  items: BotItemStore;
  connectorOfferService: ConnectorOfferService;
  connectorHints(): Pick<CreateConnectorOffer, "knownHosts" | "detectedCliAccounts">;
  budgetStore: BudgetStore;
  workerDispatcher: WorkerDispatcher;
  waitEngine?: WaitEngine;
}): McpRuntimeTools {
  return {
    createConnectorOffer({ botId, conversationId, principalId, principalKind, source }, args) {
      return core.transaction(() => {
        const nativeOwner = principalKind === "owner" && (source === "app" || source === "mobile");
        const message = bots.findMessage(args.sourceMessageId);
        // External chat markers are system messages. They may prompt escalation, never an owner card.
        if (!message || message.conversationId !== conversationId || (nativeOwner && message.sender !== "me")
          || !bots.getConversation(conversationId)?.memberIds.includes(botId)) throw new ConnectorOfferInvalidError();
        if (nativeOwner && core.db.prepare(`SELECT 1 FROM messages WHERE id = ?
          AND (session_slot LIKE 'ext:%' OR session_slot LIKE 'external-lookup:%')`).get(message.id)) {
          throw new ConnectorOfferInvalidError();
        }
        const offer = connectorOfferService.createOffer({
          ...args, botId, conversationId, principalId, principalKind, source, sourceMessageText: message.text,
          ...(nativeOwner ? connectorHints() : {}),
        });
        if (offer.kind === "connector_offer") {
          bots.appendMessage({
            conversationId, sender: "bot", senderBotId: botId, meta: offer,
            text: "请核对实例地址和申请的权限，接入后可重试原消息。",
          });
        }
        return offer;
      });
    },
    enqueueWorkerJob({ botId, conversationId, turnId }, args) {
      return core.transaction(() => {
        if (!bots.getConversation(conversationId)?.memberIds.includes(botId)) throw new Error("Bot 已离开该对话。");
        if (args.itemUid !== undefined) {
          const item = items.get(args.itemUid);
          if (!item || item.owner.botId !== botId || item.chat.id !== conversationId || item.closedAt !== null) {
            throw new Error("当前对话没有可用的该事项。");
          }
        }
        const budget = budgetStore.ensureBudget(args.itemUid !== undefined
          ? { rootKind: "item", rootId: args.itemUid }
          : { rootKind: "owner_turn", rootId: turnId });
        if (budget.state !== "open") throw new Error("任务预算已关闭或耗尽。");
        return workerDispatcher.enqueueJob({
          ...args, botId, parentConversationId: conversationId, parentTurnId: turnId, budgetId: budget.id,
        });
      });
    },
    armWait({ botId, conversationId, principalKind }, args) {
      if (!waitEngine) throw new Error("当前运行环境未启用等待唤醒引擎。");
      return core.transaction(() => {
        if (!bots.getConversation(conversationId)?.memberIds.includes(botId)) throw new Error("Bot 已离开该对话。");
        const item = items.get(args.itemUid);
        if (!item || item.owner.botId !== botId || item.chat.id !== conversationId || item.closedAt !== null) {
          throw new Error("当前对话没有可用的该事项。");
        }
        const budget = budgetStore.ensureBudget({ rootKind: "item", rootId: args.itemUid });
        if (budget.state !== "open") throw new Error("任务预算已关闭或耗尽。");
        const deadlineAt = args.deadlineMinutes !== undefined ? Date.now() + args.deadlineMinutes * 60_000 : null;
        return waitEngine.arm({
          botId,
          conversationId,
          itemUid: args.itemUid,
          budgetId: budget.id,
          triggerKind: args.triggerKind,
          ...(args.subjectKey ? { subjectKey: args.subjectKey } : {}),
          ...(args.eventKind ? { eventKind: args.eventKind } : {}),
          deadlineAt,
          prompt: args.prompt,
          replyPlace: {
            conversationId,
            ...(args.taskRunId ? { taskRunId: args.taskRunId } : {}),
            ...(args.scheduleRunId ? { scheduleRunId: args.scheduleRunId } : {}),
          },
          standingGrant: principalKind === "owner" ? {
            approvedBy: "owner",
            itemUid: args.itemUid,
            budgetId: budget.id,
            allowedActions: ["worker_start", "wait_arm"],
          } : null,
        });
      });
    },
  };
}

function receipt(data: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}

export function registerConnectorAndWorkerTools(
  server: McpServer,
  tools: McpRuntimeTools,
  callerForCall: (name: RuntimeTool, args: Record<string, unknown>) => RuntimeCaller,
): void {
  server.registerTool("connector_offer", {
    description: "请主人接入当前对话中一条用户消息里的 GitHub PR 或 GitLab MR。linkIndex 从 0 开始。只传消息 ID 和链接序号，切勿传网址或凭据。",
    inputSchema: offerSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, async (args) => {
    const offer = await tools.createConnectorOffer(callerForCall("connector_offer", args), args);
    if (offer.kind === "escalate_needs_you") {
      return receipt({ kind: offer.kind, message: "已升级为需要主人处理，请主人在 Moshi 中接入。" });
    }
    // Account details and the PAT creation link belong only on the native card.
    return receipt({ kind: offer.kind, offerId: offer.offerId, provider: offer.provider, state: offer.state });
  });
  server.registerTool("worker_start", {
    description: "将仓库任务交给后台 Worker，立即返回 jobId。重试同一操作时沿用原 operationId。",
    inputSchema: workerSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (args) => {
    const { job, created } = await tools.enqueueWorkerJob(callerForCall("worker_start", args), args);
    return receipt({ jobId: job.jobId, state: job.state, created });
  });
  server.registerTool("wait_arm", {
    description: "为已创建的事项登记一个持久化等待条件（如 PR/MR 的 CI 结果、评审或超时时间），条件满足后自动唤醒当前任务继续推进。",
    inputSchema: waitArmSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async (args) => {
    if (!tools.armWait) throw new Error("当前运行环境未启用等待唤醒引擎。");
    const wait = await tools.armWait(callerForCall("wait_arm", args), args);
    return receipt({ waitId: wait.id, state: wait.state, triggerKind: wait.triggerKind, subjectKey: wait.subjectKey, eventKind: wait.eventKind });
  });
}
