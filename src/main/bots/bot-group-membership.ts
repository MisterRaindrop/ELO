// A group's members and lead, changed from the room's members dialog, and a new thread: a fresh room
// with the same members (Orca's "New thread in …, starts fresh"). A member that leaves stops its work
// in the room first, as Orca revokes a removed member's turns.
import type { BotConversationRecord, ConversationWorkspace } from "../../shared/bot-contracts";
import type { BotRepository } from "./BotRepository";
import { stopBotGroup, type GroupStopDeps } from "./bot-group-stop";

export interface GroupMembershipDeps extends GroupStopDeps {
  bots: GroupStopDeps["bots"] & Pick<BotRepository, "setGroupMembers" | "createGroup" | "setLead" | "setConversationOptions">;
}

export async function changeGroupMembers(deps: GroupMembershipDeps, input: { conversationId: string; memberIds: unknown; leadBotId?: unknown; leadLevel?: unknown }): Promise<BotConversationRecord> {
  const before = deps.bots.getConversation(input.conversationId);
  if (!before) throw new Error("对话不存在");
  const { conversation, added, removed } = deps.bots.setGroupMembers(input.conversationId, input.memberIds, input.leadBotId, input.leadLevel);
  const names = (ids: readonly string[]): string => ids.map((id) => deps.bots.getBot(id)?.name ?? "Bot").join("、");
  // A member that left takes nothing with it that keeps running in the room.
  let stoppedWork = 0;
  for (const botId of removed) {
    const result = await stopBotGroup(deps, conversation.id, botId, { reason: `${deps.bots.getBot(botId)?.name ?? "这个 Bot"} 已移出群聊`, quiet: true }).catch(() => undefined);
    stoppedWork += (result?.stopped ?? 0) + (result?.skipped ?? 0);
  }
  const lines = [
    added.length ? `${names(added)} 加入了群聊` : "",
    removed.length ? `${names(removed)} 已移出群聊${stoppedWork ? "，进行中的工作已停止" : ""}` : "",
    before.leadBotId !== conversation.leadBotId
      ? conversation.leadBotId ? `主管换成了 ${names([conversation.leadBotId])}` : "主管回到你自己"
      : "",
  ].filter(Boolean);
  if (lines.length) deps.bots.appendMessage({ conversationId: conversation.id, sender: "system", text: `${lines.join("；")}。` });
  return deps.bots.getConversation(conversation.id) ?? conversation;
}

/** A fresh room with the group's members, lead, brain and workspace; its history starts empty. */
export function startGroupThread(bots: GroupMembershipDeps["bots"], conversationId: string): BotConversationRecord {
  const source = bots.getConversation(conversationId);
  if (!source) throw new Error("对话不存在");
  const group = source.parentId ? bots.getConversation(source.parentId) : source;
  if (!group || group.kind !== "group") throw new Error("只有群聊可以开新话题");
  const fresh = bots.createGroup({ name: `${group.name} · 新话题`.slice(0, 80), memberIds: group.memberIds });
  if (group.leadBotId) bots.setLead(fresh.id, group.leadBotId, group.leadLevel);
  // The same project, without the old room's own worktree: the new thread gets one of its own when it writes.
  const workspace: ConversationWorkspace | undefined = group.workspace ? (({ worktree: _worktree, ...shared }) => shared)(group.workspace) : undefined;
  bots.setConversationOptions(fresh.id, {
    reasoningEffort: group.reasoningEffort,
    brainProvider: group.brainProvider,
    ...(group.brainModel ? { brainModel: group.brainModel } : {}),
    ...(workspace ? { workspace } : {}),
  });
  bots.appendMessage({ conversationId: fresh.id, sender: "system", text: `从「${group.name}」开的新话题：成员、主管和工作区都一样，之前的对话不带过来。` });
  return bots.getConversation(fresh.id) ?? fresh;
}
