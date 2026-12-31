// The window's list of structured chats (Claude Code / Codex that Moshi runs with no terminal):
// read from the main process, kept current from the patches it pushes, and the feeds of the
// chats open as tabs. See src/main/structured-chat.
import { useCallback, useEffect, useRef, useState } from "react";
import { terminalAgent } from "../../../shared/agent-catalog";
import type { Language } from "../../../shared/contracts";
import { hasActiveRunningItems, type ChatRunningSummary, type ChatSnapshot, type ChatStatus, type QueuedChatMessage, type StructuredChatPatch, type StructuredChatSummary } from "../../../shared/structured-chat";
import { closeStructuredChat, listStructuredChats, readStructuredChatQueue, StructuredChatFeed, subscribeStructuredChat, type StructuredChatBridge } from "./structured-chat-feed";
import { forgetChatDraft, structuredDraftKey } from "./chat-draft";

function bridgeOrUndefined(): StructuredChatBridge | undefined {
  return (globalThis as { window?: { moshi?: StructuredChatBridge } }).window?.moshi;
}

export interface StructuredChats {
  /** Newest first. */
  chats: StructuredChatSummary[];
  /** Reads the list again (after a chat was made elsewhere). */
  refresh(): void;
  /** Puts a chat just made at the top without waiting for the list. */
  add(chat: StructuredChatSummary): void;
  /** 结束: the Agent stops; the chat stays and a message continues it. */
  end(chatId: string): Promise<void>;
  /** 删除: the Agent stops and the chat leaves the list (its record stays with the Agent). */
  remove(chatId: string): Promise<void>;
}

type SummaryUpdate = Pick<StructuredChatPatch, "head" | "record">;

function mergeRecordPatch(
  prior: StructuredChatPatch["record"],
  incoming: StructuredChatPatch["record"],
): StructuredChatPatch["record"] {
  if (!prior) return incoming;
  if (!incoming) return prior;
  const merged = { ...prior, ...incoming };
  if (incoming.agentSessionId) delete merged.clearAgentSessionId;
  if (incoming.clearAgentSessionId) delete merged.agentSessionId;
  if (incoming.effort) delete merged.clearEffort;
  if (incoming.clearEffort) delete merged.effort;
  return merged;
}

function sameRunningSummary(a?: ChatRunningSummary, b?: ChatRunningSummary): boolean {
  return a?.revision === b?.revision
    && a?.totalCount === b?.totalCount
    && a?.backgroundTaskCount === b?.backgroundTaskCount
    && a?.subagentCount === b?.subagentCount;
}

function applySummaryPatch(chat: StructuredChatSummary, patch: SummaryUpdate): StructuredChatSummary {
  const { status, reason, prompt, lastTurn, recovery, permission, effort, runningSummary } = patch.head;
  const nextPermission = patch.record?.permission ?? permission ?? chat.permission;
  const headEffort = effort && effort !== "auto" ? effort : undefined;
  const nextEffort = patch.record?.clearEffort ? undefined : (patch.record?.effort ?? headEffort ?? chat.effort);
  if (!patch.record && chat.status === status && chat.reason === reason && chat.permission === nextPermission
    && chat.effort === nextEffort
    && chat.prompt?.id === prompt?.id
    && chat.prompt?.title === prompt?.title && chat.prompt?.kind === prompt?.kind
    && chat.lastTurn?.status === lastTurn?.status && chat.lastTurn?.endedAt === lastTurn?.endedAt
    && chat.recovery?.kind === recovery?.kind && chat.recovery?.text === recovery?.text
    && chat.recovery?.action === recovery?.action && chat.recovery?.continueAt === recovery?.continueAt
    && sameRunningSummary(chat.runningSummary, runningSummary)) return chat;
  const { clearAgentSessionId, clearEffort, ...recordFields } = patch.record ?? {};
  const next: StructuredChatSummary = {
    ...chat,
    ...recordFields,
    ...(nextPermission ? { permission: nextPermission } : {}),
    ...(nextEffort ? { effort: nextEffort } : {}),
    status,
    reason,
    lastTurn,
    recovery,
    prompt: prompt && { id: prompt.id, kind: prompt.kind, title: prompt.title },
    ...(runningSummary ? { runningSummary } : {}),
  };
  if (clearAgentSessionId) delete next.agentSessionId;
  if (clearEffort || !nextEffort) delete next.effort;
  if (!runningSummary) delete next.runningSummary;
  return next;
}

/** The structured chats, with each one's status following the patches main pushes. */
export function useStructuredChats(bridge: StructuredChatBridge | undefined = bridgeOrUndefined()): StructuredChats {
  const [chats, setChats] = useState<StructuredChatSummary[]>([]);
  const known = useRef(new Set<string>());
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const generation = useRef(0);
  const updatesDuringRead = useRef<Map<string, SummaryUpdate> | undefined>(undefined);
  const refresh = useCallback((): void => {
    if (!bridge) return;
    const asked = ++generation.current;
    const updates = new Map<string, SummaryUpdate>();
    updatesDuringRead.current = updates;
    void listStructuredChats(bridge).then((list) => {
      if (asked !== generation.current) return;
      updatesDuringRead.current = undefined;
      const chats = (Array.isArray(list) ? list : []).map((chat) => {
        const update = updates.get(chat.id);
        return update ? applySummaryPatch(chat, update) : chat;
      });
      known.current = new Set(chats.map((chat) => chat.id));
      setChats(chats);
    }, () => { if (asked === generation.current) updatesDuringRead.current = undefined; });
  }, [bridge]);
  useEffect(() => {
    refresh();
    if (!bridge) return;
    const stop = subscribeStructuredChat(bridge, (patch) => {
      if (patch.removed) {
        forgetChatDraft(structuredDraftKey(patch.chatId));
        known.current.delete(patch.chatId);
        setChats((current) => current.filter((chat) => chat.id !== patch.chatId));
        // A read already on its way may still list it: only a read made after the removal counts.
        refresh();
        return;
      }
      const updates = updatesDuringRead.current;
      if (updates) {
        const prior = updates.get(patch.chatId)?.record;
        updates.set(patch.chatId, { head: patch.head, record: mergeRecordPatch(prior, patch.record) });
      }
      if (!known.current.has(patch.chatId)) {
        // A chat this window has not listed (made just now, here or by another window): read the list again, once.
        if (!refreshTimer.current) refreshTimer.current = setTimeout(() => { refreshTimer.current = undefined; refresh(); }, 150);
        return;
      }
      setChats((current) => {
        const chat = current.find((entry) => entry.id === patch.chatId);
        if (!chat) return current;
        const next = applySummaryPatch(chat, patch);
        return next === chat ? current : current.map((entry) => entry.id === next.id ? next : entry);
      });
    });
    return () => {
      stop();
      if (refreshTimer.current) clearTimeout(refreshTimer.current);
      refreshTimer.current = undefined;
    };
  }, [bridge, refresh]);
  const add = useCallback((chat: StructuredChatSummary): void => {
    known.current.add(chat.id);
    setChats((current) => [chat, ...current.filter((candidate) => candidate.id !== chat.id)]);
    // A list read before the chat was made must not take it away again: the read that counts starts now.
    refresh();
  }, [refresh]);
  const end = useCallback(async (chatId: string): Promise<void> => {
    if (bridge) await closeStructuredChat(chatId, {}, bridge);
  }, [bridge]);
  const remove = useCallback(async (chatId: string): Promise<void> => {
    if (!bridge) return;
    await closeStructuredChat(chatId, { forget: true }, bridge);
    forgetChatDraft(structuredDraftKey(chatId));
    known.current.delete(chatId);
    setChats((current) => current.filter((chat) => chat.id !== chatId));
    refresh();
  }, [bridge, refresh]);
  return { chats, refresh, add, end, remove };
}

/** Keep feeds for mounted tabs and outstanding startup confirmations. Agents run independently. */
export class StructuredChatFeeds {
  private readonly feeds = new Map<string, StructuredChatFeed>();
  private mounted = new Set<string>();
  private readonly pendingStarts = new Map<string, () => void>();
  private readonly handoffs = new Map<string, () => void>();

  constructor(private readonly bridge?: StructuredChatBridge) {}

  feed(chat: Pick<StructuredChatSummary, "id" | "agent">): StructuredChatFeed {
    let feed = this.feeds.get(chat.id);
    if (!feed) {
      feed = new StructuredChatFeed(chat.id, { agent: chat.agent, ...(this.bridge ? { bridge: this.bridge } : {}) });
      this.feeds.set(chat.id, feed);
    }
    return feed;
  }

  queuedMessages(chatId: string): readonly QueuedChatMessage[] | Promise<readonly QueuedChatMessage[]> {
    return this.feeds.get(chatId)?.getSyncedQueue() ?? readStructuredChatQueue(chatId, this.bridge);
  }

  cancelStartup(chatId: string): void {
    this.pendingStarts.get(chatId)?.();
  }

  cancelHandoff(sessionId: string): void {
    this.handoffs.get(sessionId)?.();
  }

  /** Eviction leaves a handoff alive. Closing its tab or reusing its source revokes it. */
  watchStartup(chat: StructuredChatSummary, settled: (snapshot: ChatSnapshot) => void, sourceId?: string): void {
    const { id } = chat;
    this.cancelStartup(id);
    if (sourceId) this.cancelHandoff(sourceId);
    const feed = this.feed(chat);
    let unsubscribe: (() => void) | undefined;
    const cancel = (): void => {
      if (this.pendingStarts.get(id) !== cancel) return;
      clearTimeout(timer);
      this.pendingStarts.delete(id);
      if (sourceId) this.handoffs.delete(sourceId);
      unsubscribe?.();
      this.releaseIfUnused(id);
    };
    const timer = setTimeout(cancel, 30_000);
    this.pendingStarts.set(id, cancel);
    if (sourceId) this.handoffs.set(sourceId, cancel);
    unsubscribe = feed.subscribe((snapshot) => {
      if (snapshot.status === "starting" || this.pendingStarts.get(id) !== cancel) return;
      cancel();
      settled(snapshot);
    });
    // subscribe delivers the cached state synchronously.
    if (this.pendingStarts.get(id) !== cancel) unsubscribe();
  }

  private releaseIfUnused(id: string): void {
    if (this.mounted.has(id) || this.pendingStarts.has(id)) return;
    this.feeds.get(id)?.dispose();
    this.feeds.delete(id);
  }

  keep(open: Iterable<string>): void {
    this.mounted = new Set(open);
    for (const id of this.feeds.keys()) this.releaseIfUnused(id);
  }

  dispose(): void {
    for (const cancel of this.pendingStarts.values()) cancel();
    this.keep([]);
  }
}

/** A structured chat's state as the sidebar shows a session's: the dot's class and its label. */
export function chatRowState(status: ChatStatus, language: Language, runningSummary?: ChatRunningSummary): { state: string; label: string } {
  const zh = language === "zh-CN";
  switch (status) {
    case "working": return { state: "working", label: zh ? "工作中" : "Working" };
    case "waiting": return { state: "waiting", label: zh ? "等你回答" : "Waiting" };
    case "starting": return { state: "connecting", label: zh ? "启动中" : "Starting" };
    case "idle": return hasActiveRunningItems(runningSummary)
      ? { state: "working", label: zh ? "后台运行中" : "Running in background" }
      : { state: "connected", label: zh ? "空闲" : "Idle" };
    case "unavailable": return { state: "unavailable", label: zh ? "不可用" : "Unavailable" };
    default: return { state: "disconnected", label: zh ? "已停止" : "Stopped" };
  }
}

/**
 * The command that continues a copy of a structured chat's conversation in a terminal (Orca's
 * 「Continue with Terminal Agent」): `claude --resume <id> --fork-session` or `codex fork <id>`. A copy,
 * so two Agents never write one conversation. Undefined before the Agent named it.
 */
export function terminalResumeCommand(
  chat: Pick<StructuredChatSummary, "agent" | "agentSessionId" | "permission">,
): string | undefined {
  const id = chat.agentSessionId;
  if (!id || !/^[A-Za-z0-9_-]{8,160}$/u.test(id)) return undefined;
  const perm = chat.permission && chat.permission !== "default" ? chat.permission : undefined;
  const flags = perm && (chat.agent === "claude" || chat.agent === "codex")
    ? terminalAgent(chat.agent).permissions[perm]
    : undefined;
  const suffix = flags?.length ? ` ${flags.join(" ")}` : "";
  if (chat.agent === "claude") return `claude --resume ${id} --fork-session${suffix}`;
  if (chat.agent === "codex") return `codex fork ${id}${suffix}`;
  return undefined;
}
