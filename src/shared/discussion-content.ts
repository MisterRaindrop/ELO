import type { VoiceDiscussion, VoiceMessage, VoiceQueuedMessage } from "./voice";

export interface DiscussionContent { messages: VoiceMessage[]; draft: string; queue: VoiceQueuedMessage[] }
export function discussionContent(value: Pick<VoiceDiscussion, "messages" | "draft" | "queue">): DiscussionContent {
  return structuredClone({ messages: value.messages, draft: value.draft, queue: value.queue ?? [] });
}
const equal = (left: unknown, right: unknown): boolean => JSON.stringify(left) === JSON.stringify(right);
const conflict = (): never => { throw new Error("讨论已在其他窗口更新，存在冲突；未覆盖已保存内容，请保留当前文字并重新打开讨论。"); };

/** Missing history entries are never deletions. Delete the discussion explicitly. */
export function mergeDiscussionContent(current: DiscussionContent, incoming: DiscussionContent, base: DiscussionContent): DiscussionContent {
  const messages = structuredClone(current.messages);
  const positions = new Map(messages.map((message, index) => [message.id, index]));
  const previous = new Map(base.messages.map((message) => [message.id, message]));
  for (const message of incoming.messages) {
    const index = positions.get(message.id);
    if (index === undefined) { positions.set(message.id, messages.length); messages.push(structuredClone(message)); continue; }
    if (equal(message, messages[index]) || equal(message, previous.get(message.id))) continue;
    if (!equal(messages[index], previous.get(message.id))) conflict();
    messages[index] = structuredClone(message);
  }
  const field = <T>(stored: T, next: T, original: T): T => {
    if (equal(next, original) || equal(next, stored)) return stored;
    if (!equal(stored, original)) conflict();
    return next;
  };
  return structuredClone({ messages, draft: field(current.draft, incoming.draft, base.draft), queue: field(current.queue, incoming.queue, base.queue) });
}
