import { tmpdir } from "node:os";
import { join } from "node:path";
import { CoreDatabase } from "../../../main/core/database";
import { BotMemoryStore } from "../../../main/bots/BotMemory";
import { BotRepository } from "../../../main/bots/BotRepository";
import { createBotCore } from "../../../main/bots/bot-core";
import { botCoreHandlers } from "../../../main/bots/register-bot-core-ipc";
import { resolveReplyTo } from "../../../main/bots/bot-group-reply";
import { botGroupHandlers } from "../../../main/bots/register-bot-group-ipc";
import { botChannels, type BotChangedEvent, type ThreadSummary } from "../../../shared/bot-contracts";
import type { BotClient } from "./bot-client";

/** A BotClient backed by a real in-memory Core repository, for renderer tests. */
export function localBotClient(
  repository = new BotRepository(new CoreDatabase(":memory:")),
  handlers: Record<string, (payload: unknown) => unknown> = {},
  decorate: (snapshot: ReturnType<BotRepository["snapshot"]>) => ReturnType<BotRepository["snapshot"]> = (snapshot) => snapshot,
  /** Board task titles, which Core reads from the board when linking. */
  titles: Record<string, string> = {},
): BotClient & { repository: BotRepository; emit(conversationIds: string[]): void } {
  const listeners = new Set<(event: BotChangedEvent) => void>();
  const emit = (conversationIds: string[]): void => {
    const botIds = [...new Set(conversationIds.flatMap((id) => repository.botIdsForConversation(id)))];
    for (const listener of listeners) listener({ conversationIds, botIds });
  };
  repository.onChange(emit);
  const later = <T>(work: () => T): Promise<T> => Promise.resolve().then(work);
  // Task threads as Core lists them, without executions: waiting, idle or closed.
  const threads = (conversationId: string): ThreadSummary[] => repository.threads(conversationId).map((row): ThreadSummary => {
    const status = row.reviewState === "closed" ? "closed" : row.reviewState === "queued" ? "waiting" : "idle";
    return {
      id: row.id, taskId: row.taskId, title: row.title, status, updatedAt: row.updatedAt,
      ...(status === "waiting" && row.queuedAt ? { queuedAt: row.queuedAt } : {}),
      unread: status === "waiting" && (!row.readAt || (row.queuedAt !== undefined && row.readAt < row.queuedAt)),
    };
  }).sort((a, b) => Number(b.status === "waiting") - Number(a.status === "waiting") || (a.queuedAt ?? "").localeCompare(b.queuedAt ?? ""));
  // A Bot's soul, memory topics, journal, skills and the new-Bot flow, served as main serves them
  // (no brain: suggestions are drafted locally; skills go to a folder of their own under tmp).
  const core = (repository as unknown as { core: CoreDatabase }).core;
  const botCore = createBotCore({ core, repository, memory: new BotMemoryStore(core), skillsRoot: join(tmpdir(), `moshi-test-bot-skills-${Math.random().toString(36).slice(2)}`) });
  // Channels the main process serves from the same repository.
  const defaults: Record<string, (payload: unknown) => unknown> = {
    ...botCoreHandlers(botCore),
    // Group rooms as main serves them, with no executions running.
    ...botGroupHandlers({ bots: repository, store: { active: () => [], handoffs: () => [], updateHandoff: () => undefined }, cancel: async () => undefined, haltReplies: () => 0 }),
    [botChannels.threads]: (payload) => threads((payload as { conversationId: string }).conversationId),
    [botChannels.linkTasks]: (payload) => {
      const { conversationId, taskIds } = payload as { conversationId: string; taskIds: string[] };
      for (const id of taskIds) {
        const { thread, created } = repository.createThread(conversationId, { id, title: titles[id] ?? id });
        if (created) repository.appendMessage({ conversationId: thread.id, sender: "system", clientMessageId: `task:${id}`, text: `已关联看板任务「${titles[id] ?? id}」。在这里说要做什么，Bot 会按这个任务来做。` });
      }
      return threads(conversationId);
    },
    [botChannels.threadReview]: (payload) => {
      const { threadId, action } = payload as { threadId: string; action: "read" | "skip" | "close" | "reopen" };
      return threads(repository.reviewThread(threadId, action).parentId);
    },
    [botChannels.unlinkThread]: (payload) => {
      const { threadId } = payload as { threadId: string };
      const parentId = repository.thread(threadId)?.parentId;
      repository.removeThread(threadId);
      return parentId ? threads(parentId) : [];
    },
    [botChannels.threadParent]: (payload) => repository.thread((payload as { threadId: string }).threadId)?.parentId ?? null,
    [botChannels.setConversationOptions]: (payload) => {
      const { id, ...options } = payload as { id: string };
      return repository.setConversationOptions(id, options);
    },
    // An empty notebook unless a test serves its own.
    [botChannels.memoryList]: () => ({ entries: [], omittedIds: [] }),
    [botChannels.effortOptions]: () => ["low", "medium", "high", "xhigh"],
    [botChannels.modelLabel]: () => "GPT-6 Sol",
    [botChannels.modelOptions]: () => [
      { provider: "codex", id: "gpt-6-sol", label: "GPT-6 Sol", isDefault: true, supportedEfforts: ["low", "medium", "high", "xhigh"] },
      { provider: "claude", id: "sonnet", label: "Claude Sonnet", isDefault: true, supportedEfforts: ["low", "medium", "high", "xhigh"] },
    ],
  };
  return {
    repository,
    emit,
    snapshot: () => later(() => decorate(repository.snapshot())),
    messages: (input) => later(() => repository.messages(input.conversationId, input)),
    createBot: (draft) => later(() => repository.createBot(draft)),
    updateBot: (id, draft) => later(() => repository.updateBot(id, draft)),
    deleteBot: (id) => later(() => repository.deleteBot(id)),
    openDirect: (botId) => later(() => repository.openDirect(botId)),
    createGroup: (name, memberIds) => later(() => repository.createGroup({ name, memberIds })),
    renameConversation: (id, name) => later(() => repository.renameConversation(id, name)),
    deleteConversation: (id) => later(() => repository.deleteConversation(id)),
    setLead: (id, leadBotId, leadLevel) => later(() => repository.setLead(id, leadBotId, leadLevel)),
    sendMessage: ({ attachments, replyToExecutionId: _replyTo, replyToMessageId, ...input }) => later(() => repository.appendMessage({
      ...input,
      sender: "me",
      ...(attachments?.length ? { meta: { kind: "attachments", items: attachments } } : {}),
      ...(replyToMessageId ? { replyTo: resolveReplyTo(repository, input.conversationId, replyToMessageId) } : {}),
    }).message),
    addSystemNote: (input) => later(() => repository.appendMessage({ ...input, sender: "system" }).message),
    importLegacy: (legacy) => later(() => repository.initialize(legacy)),
    invoke: <T>(channel: string, payload?: unknown) => {
      const handler = handlers[channel] ?? defaults[channel];
      return handler ? later(() => handler(payload) as T) : Promise.reject(new Error(`not available in tests: ${channel}`));
    },
    onChanged: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
