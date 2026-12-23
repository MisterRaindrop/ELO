import type { SessionRecord } from "../../../shared/contracts";
import type { StructuredChatSummary } from "../../../shared/structured-chat";

/** Explicit entries first; newly discovered entries retain their relative order at the end. */
export function orderByKeys<T>(items: readonly T[], key: (item: T) => string, order?: readonly string[]): T[] {
  if (!order?.length) return [...items];
  const ranks = new Map<string, number>();
  for (const id of order) if (!ranks.has(id)) ranks.set(id, ranks.size);
  return [...items].sort((a, b) => (ranks.get(key(a)) ?? ranks.size) - (ranks.get(key(b)) ?? ranks.size));
}

export type SidebarItem = { key: string } & (
  | { kind: "session"; session: SessionRecord }
  | { kind: "chat"; chat: StructuredChatSummary }
);

/** One display order across terminal sessions and structured chats. */
export function sidebarItems(sessions: readonly SessionRecord[], chats: readonly StructuredChatSummary[], order?: readonly string[]): SidebarItem[] {
  return orderByKeys<SidebarItem>([
    ...sessions.map((session) => ({ key: `session:${session.id}`, kind: "session" as const, session })),
    ...chats.map((chat) => ({ key: `chat:${chat.id}`, kind: "chat" as const, chat })),
  ], (item) => item.key, order);
}

export function orderContainer<T extends { sessions: SessionRecord[]; chats: StructuredChatSummary[] }>(container: T, order?: readonly string[]): T {
  if (!order?.length) return container;
  return {
    ...container,
    sessions: orderByKeys(container.sessions, (session) => `session:${session.id}`, order),
    chats: orderByKeys(container.chats, (chat) => `chat:${chat.id}`, order),
  };
}

/** Places an existing (or newly filed) key next to a peer without disturbing the other keys. */
export function moveKey(order: readonly string[], moving: string, target: string, edge: "before" | "after"): string[] {
  const next = order.filter((key) => key !== moving);
  const at = next.indexOf(target);
  if (at < 0 || moving === target) return [...order];
  next.splice(at + (edge === "after" ? 1 : 0), 0, moving);
  return next;
}
