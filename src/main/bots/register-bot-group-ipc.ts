// The group room's actions over IPC (the window) and for the phone: Stop, members and lead, new thread.
import { botChannels } from "../../shared/bot-contracts";
import type { BotSupervisor } from "../executions/BotSupervisor";
import type { ExecutionStore } from "../executions/ExecutionStore";
import type { BotRepository } from "./BotRepository";
import { changeGroupMembers, startGroupThread, type GroupMembershipDeps } from "./bot-group-membership";
import { stopBotGroup } from "./bot-group-stop";

export function groupDeps(bots: BotRepository, store: ExecutionStore, supervisor: Pick<BotSupervisor, "cancel" | "haltReplies">): GroupMembershipDeps {
  return {
    bots,
    store,
    cancel: (executionId) => supervisor.cancel(executionId),
    haltReplies: (conversationIds, botId) => supervisor.haltReplies(conversationIds, botId),
  };
}

/** `{ conversationId, botId? }`, `{ conversationId, memberIds, leadBotId?, leadLevel? }`, `{ conversationId }`. */
export function groupRoomActions(deps: GroupMembershipDeps) {
  return {
    stop: (input: unknown) => {
      const value = record(input);
      return stopBotGroup(deps, id(value.conversationId), value.botId === undefined || value.botId === null ? undefined : id(value.botId));
    },
    members: (input: unknown) => {
      const value = record(input);
      return changeGroupMembers(deps, { conversationId: id(value.conversationId), memberIds: value.memberIds, leadBotId: value.leadBotId, leadLevel: value.leadLevel });
    },
    newThread: (input: unknown) => startGroupThread(deps.bots, id(record(input).conversationId)),
  };
}

export function botGroupHandlers(deps: GroupMembershipDeps): Record<string, (input: unknown) => unknown> {
  const actions = groupRoomActions(deps);
  return {
    [botChannels.groupStop]: actions.stop,
    [botChannels.groupMembers]: actions.members,
    [botChannels.groupNewThread]: actions.newThread,
  };
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("无效的请求");
  return value as Record<string, unknown>;
}

function id(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 200) throw new Error("无效的 ID");
  return value;
}
