// A group room's Stop: every member's running work in the room ends at once (Orca's room Stop).
// Executions are cancelled, handoffs that have not started are called off, queued chat replies are
// dropped and replies being written hand nothing off when they land. With `botId`, only that member.
import type { BotHandoffRecord, GroupStopResult } from "../../shared/bot-contracts";
import type { ExecutionRecord } from "../../shared/execution-contracts";
import type { BotRepository } from "./BotRepository";

export interface GroupStopDeps {
  bots: Pick<BotRepository, "getConversation" | "getBot" | "threads" | "appendMessage">;
  store: {
    active(): Array<Pick<ExecutionRecord, "id" | "conversationId" | "botId">>;
    handoffs(filter: { conversationId?: string; states?: readonly BotHandoffRecord["state"][]; limit?: number }): BotHandoffRecord[];
    updateHandoff(id: string, from: readonly BotHandoffRecord["state"][], patch: { state: BotHandoffRecord["state"]; reason?: string }): BotHandoffRecord | undefined;
  };
  cancel(executionId: string): Promise<void>;
  /** Drops queued chat replies of these rooms and keeps replies in flight from handing work off; how many. */
  haltReplies(conversationIds: readonly string[], botId?: string): number;
}

/** The room and its task threads: what one Stop reaches. */
export function roomConversationIds(bots: Pick<BotRepository, "threads">, conversationId: string): string[] {
  return [conversationId, ...bots.threads(conversationId).map((thread) => thread.id)];
}

export async function stopBotGroup(deps: GroupStopDeps, conversationId: string, botId?: string, options: { reason?: string; quiet?: boolean } = {}): Promise<GroupStopResult> {
  const conversation = deps.bots.getConversation(conversationId);
  if (!conversation) throw new Error("对话不存在");
  if (conversation.kind !== "group") throw new Error("只有群聊可以全部停止");
  // A thread's Stop is its room's: the room and every thread stop together.
  const room = conversation.parentId ?? conversation.id;
  const ids = roomConversationIds(deps.bots, room);
  const reason = options.reason ?? "你在群里停止了这项工作";
  const stopping = (candidate: string): boolean => !botId || candidate === botId;
  // Called off before anything can start them or report on them: one not started, one being replied
  // to, and one whose execution is cancelled below (so its end starts no lead summary either).
  let skipped = 0;
  for (const id of ids) {
    for (const handoff of deps.store.handoffs({ conversationId: id, states: ["waiting", "pending", "dispatched"], limit: 1_000 })) {
      if (!stopping(handoff.toBotId)) continue;
      if (deps.store.updateHandoff(handoff.id, [handoff.state], { state: "skipped", reason }) && !handoff.executionId) skipped += 1;
    }
  }
  const halted = deps.haltReplies(ids, botId);
  const executions = deps.store.active().filter((execution) => ids.includes(execution.conversationId) && stopping(execution.botId));
  const failed: GroupStopResult["failed"] = [];
  let stopped = 0;
  for (const execution of executions) {
    try {
      await deps.cancel(execution.id);
      stopped += 1;
    } catch (error) {
      failed.push({ executionId: execution.id, message: error instanceof Error ? error.message : String(error) });
    }
  }
  if (!options.quiet && (stopped || skipped || halted)) {
    const who = botId ? deps.bots.getBot(botId)?.name ?? "这个成员" : "群里";
    const parts = [stopped ? `${stopped} 项工作` : "", skipped ? `${skipped} 个还没开始的接力` : "", halted ? `${halted} 条正在写的回复不再接力` : ""].filter(Boolean);
    deps.bots.appendMessage({ conversationId: room, sender: "system", text: `已停止${who}的工作：${parts.join("，")}。` });
  }
  return { stopped, skipped: skipped + halted, failed };
}
