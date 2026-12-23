// A small world for connector tests: an in-memory Core database, two Bots with their direct chats,
// Bot items, and fakes for gh, the Keychain, fetch and the supervisor. Nothing here touches a network,
// gh, glab, the Keychain or a real Agent.
import { vi } from "vitest";
import type { BotConversationRecord, BotMessageRecord, BotRecord, BotWorkspaceSnapshot } from "../../shared/bot-contracts";
import { CoreDatabase } from "../core/database";
import { BotItemStore } from "../bots/BotItemStore";
import type { HostCommandResult } from "../workbench/git-actions/host-command";

export const BOTS: BotRecord[] = [
  { id: "b1", name: "小助手", avatar: "", avatarKind: "emoji", responsibility: "", environment: "", createdAt: "", updatedAt: "" },
  { id: "b2", name: "审稿员", avatar: "", avatarKind: "emoji", responsibility: "", environment: "", createdAt: "", updatedAt: "" },
];

export function conversation(id: string, botId: string, kind: "direct" | "group" = "direct"): BotConversationRecord {
  return {
    id, kind, name: id, memberIds: [botId], leadLevel: "readonly", reasoningEffort: "auto", brainProvider: "codex", approvalLevel: "readonly",
    linkedTargets: [], createdAt: "", updatedAt: "", messageCount: 0,
  };
}

export function connectorWorld() {
  const clock = { now: Date.parse("2026-11-24T08:00:00Z") };
  const core = new CoreDatabase(":memory:");
  const conversations = new Map<string, BotConversationRecord>([["d1", conversation("d1", "b1")], ["d2", conversation("d2", "b2")], ["work", conversation("work", "b1")]]);
  const messages: BotMessageRecord[] = [];
  let seq = 0;
  const bots = {
    list: [...BOTS],
    getBot: (id: string) => bots.list.find((bot) => bot.id === id),
    getConversation: (id: string) => conversations.get(id),
    openDirect: (botId: string) => [...conversations.values()].find((entry) => entry.kind === "direct" && entry.memberIds.includes(botId))!,
    snapshot: (): BotWorkspaceSnapshot => ({ bots: bots.list, conversations: [...conversations.values()] }),
    messages: (conversationId: string, options: { limit?: number } = {}) => messages.filter((message) => message.conversationId === conversationId).slice(-(options.limit ?? 50)),
    appendMessage: (input: { conversationId: string; sender: "me" | "bot" | "system"; text: string; senderBotId?: string; meta?: BotMessageRecord["meta"] }) => {
      const message: BotMessageRecord = { id: `m${++seq}`, conversationId: input.conversationId, sender: input.sender, text: input.text, createdAt: "",
        ...(input.senderBotId ? { senderBotId: input.senderBotId } : {}), ...(input.meta ? { meta: input.meta } : {}) };
      messages.push(message);
      return { message, created: true };
    },
  };
  const items = new BotItemStore(core, {
    botName: (id) => bots.getBot(id)?.name ?? null,
    conversation: (id) => conversations.has(id) ? { kind: "direct", title: id } : undefined,
    execution: () => undefined,
    task: () => undefined,
  }, () => clock.now);
  const wakes: Array<{ conversationId: string; botId: string; onReply?: (message: BotMessageRecord | null, failure?: string) => void }> = [];
  const supervisor = {
    wakeForItem: vi.fn((conversationId: string, botId: string, _note?: string, _from?: string, onReply?: (message: BotMessageRecord | null, failure?: string) => void, _allowed?: () => boolean) => {
      wakes.push({ conversationId, botId, ...(onReply ? { onReply } : {}) });
    }),
    /** The oldest woken turn of this Bot in this chat fails with `error`. */
    fail(conversationId: string, botId: string, error: string) {
      const index = wakes.findIndex((wake) => wake.conversationId === conversationId && wake.botId === botId);
      const [wake] = index === -1 ? [] : wakes.splice(index, 1);
      wake?.onReply?.(null, error);
    },
    /** The oldest woken turn of this Bot in this chat ends, having posted `text` (null: no reply). */
    finish(conversationId: string, botId: string, text: string | null, meta?: BotMessageRecord["meta"]) {
      const index = wakes.findIndex((wake) => wake.conversationId === conversationId && wake.botId === botId);
      const [wake] = index === -1 ? [] : wakes.splice(index, 1);
      const message = text === null ? null : bots.appendMessage({ conversationId, sender: "bot", senderBotId: botId, text, ...(meta ? { meta } : {}) }).message;
      wake?.onReply?.(message);
    },
  };
  const secrets = new Map<string, string>();
  const keychain = {
    setSecret: vi.fn(async (reference: string, secret: string) => { secrets.set(reference, secret); }),
    getSecret: vi.fn(async (reference: string) => secrets.get(reference) ?? null),
    deleteSecret: vi.fn(async (reference: string) => secrets.delete(reference)),
    referenceForConnector: (kind: "gitlab" | "slack" | "discord" | "linear" | "webhook", id: string) => `keychain://test/${encodeURIComponent(`connector:${kind}:${id}`)}`,
  };
  return { clock, core, conversations, messages, bots, items, supervisor, secrets, keychain };
}

export function ok(stdout: string): HostCommandResult {
  return { exitCode: 0, stdout, stderr: "", truncated: false };
}

export function failed(stderr: string, exitCode = 1): HostCommandResult {
  return { exitCode, stdout: "", stderr, truncated: false };
}

/** A fetch that answers from `routes` (by method and path after /api/v4) and records every call. */
export function fakeFetch(routes: Record<string, (init: RequestInit) => { status?: number; body: unknown }>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetcher = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ url, init });
    const path = url.replace(/^https:\/\/[^/]+(?:\/[^/]+)*?\/api\/v4/u, "");
    const route = routes[`${init.method ?? "GET"} ${path}`];
    if (!route) return new Response(JSON.stringify({ message: "404 Not Found" }), { status: 404 });
    const answer = route(init);
    return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200, headers: { "content-type": "application/json" } });
  });
  return { fetcher: fetcher as unknown as typeof fetch, calls };
}
