import { vi } from "vitest";
import { BotItemStore } from "../../../../main/bots/BotItemStore";
import { BotItemsService } from "../../../../main/bots/bot-items-service";
import { CoreDatabase } from "../../../../main/core/database";
import { botChannels, type BotChangedEvent, type BotConversationRecord, type BotRecord } from "../../../../shared/bot-contracts";
import { ipcChannels } from "../../../../shared/contracts";
import type { ItemsClient } from "./use-bot-items";

export const itemBot = { kind: "bot" as const, botId: "b1", conversationId: "c1" };

/** Serves the items channels from a real store and service, as the main process does. */
export function itemsWorld() {
  const core = new CoreDatabase(":memory:");
  const tasks = new Map<string, { title: string; completed: boolean }>();
  const store = new BotItemStore(core, {
    botName: (id) => (id === "b1" ? "小助手" : id === "b2" ? "审核员" : null),
    conversation: (id) => (id === "c1" ? { kind: "direct", title: "小助手" } : id === "g1" ? { kind: "group", title: "发布群" } : undefined),
    execution: () => undefined,
    task: (id) => tasks.get(id),
  });
  const wake = vi.fn();
  const markDone = vi.fn(async (id: string) => { tasks.get(id)!.completed = true; });
  const readPr = vi.fn(async () => ({ ok: true as const, pr: { url: "https://github.com/acme/app/pull/41", number: 41, title: "Fix login", state: "merged" as const, checks: "success" as const, review: "approved" as const, checkedAt: 1 } }));
  const service = new BotItemsService({
    store,
    bots: {
      getBot: (id) => ({ id, name: id } as BotRecord),
      getConversation: (id) => ({ id, kind: "direct" } as BotConversationRecord),
      snapshot: () => ({ bots: [] }),
      appendMessage: () => undefined,
    },
    executions: { active: () => [], pendingApproval: () => undefined },
    pullRequests: { read: readPr },
    wake,
    board: { markDone },
  });
  const handlers = service.handlers();
  const listeners = new Set<(event: BotChangedEvent) => void>();
  store.onChange(() => listeners.forEach((listener) => listener({ conversationIds: [] })));
  /** Channels whose next call fails, as an unreachable Core would. */
  const failing = new Set<string>();
  const invoke = vi.fn(async (channel: string, payload?: unknown) => {
    if (failing.delete(channel)) throw new Error("Core 没有响应");
    if (channel === botChannels.image) return null;
    if (channel === ipcChannels.externalOpen) return undefined;
    const handler = handlers[channel];
    if (!handler) throw new Error(`no handler for ${channel}`);
    return handler(payload);
  });
  const client = { invoke, onChanged: (listener: (event: BotChangedEvent) => void) => { listeners.add(listener); return () => listeners.delete(listener); } } as unknown as ItemsClient;
  return { store, client, invoke, wake, readPr, tasks, markDone, failNext: (channel: string) => failing.add(channel) };
}
