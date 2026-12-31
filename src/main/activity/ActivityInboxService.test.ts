import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostSnapshot, Language, SessionRecord } from "../../shared/contracts";
import type { StructuredChatSummary } from "../../shared/structured-chat";
import { AUTO_SETTLE_AFTER_MS } from "../../shared/activity-inbox";
import { ActivityInboxService } from "./ActivityInboxService";

const now = Date.parse("2026-12-10T00:00:00.000Z");
const iso = new Date(now).toISOString();
const session = (id: string, extras: Partial<SessionRecord> = {}): SessionRecord => ({
  id, provider: "tmux", hostId: "mac", remoteSessionId: id, agentType: "claude", runtimeState: "idle", ...extras,
});
const host = (...sessions: SessionRecord[]): HostSnapshot => ({
  host: {
    id: "mac", displayName: "Mac", address: "127.0.0.1", username: "me", sshPort: 22,
    authKind: "ssh-agent", preferredTransport: "ssh", createdAt: iso, updatedAt: iso,
  },
  runtimeState: "online",
  sessions,
});

describe("authoritative Inbox", () => {
  let dataDirectory: string;
  beforeEach(async () => { dataDirectory = await mkdtemp(join(tmpdir(), "moshi-inbox-")); });
  afterEach(async () => { await rm(dataDirectory, { recursive: true, force: true }); });

  it("maps phone edits to Desktop events without letting a fresh baseline or a stale phone undo a user action", async () => {
    const changed = vi.fn();
    const options = {
      dataDirectory, publish: vi.fn(), now: () => now + 5000, onSessionMarksChanged: changed,
      sources: () => ({
        hosts: [host(session("one", { runtimeState: "failed", lastActivityAt: iso }))], language: "en" as const, botRows: [],
      }),
    };
    const service = new ActivityInboxService(options);
    expect((await service.hostSessionMarks("mac")).get("one")?.marks).toBeUndefined();
    const edit = new Map([["one", { archived: true, archivedAt: iso, readAt: iso, readEventId: "phone-event", updatedAt: iso }]]);
    await service.importHostMarks("mac", edit);
    const item = (await service.snapshot()).items[0];
    expect(item).toMatchObject({ unread: false, archived: true, eventId: `f:${iso}` });
    expect((await service.hostSessionMarks("mac")).get("one")?.marks).toMatchObject({ readEventId: "phone-event" });
    expect(changed).not.toHaveBeenCalled();
    const ref = { threadKey: item.threadKey, eventId: item.eventId };
    await service.desktopAction({ action: "unarchive", items: [ref] });
    expect(changed).toHaveBeenCalledExactlyOnceWith("mac");
    const restarted = new ActivityInboxService(options);
    await restarted.importHostMarks("mac", edit);
    expect((await restarted.snapshot()).items[0].archived).toBe(false);
    expect((await restarted.hostSessionMarks("mac")).get("one")?.marks).toMatchObject({
      archived: false, archivedAt: null, readAt: iso, updatedAt: new Date(now + 5000).toISOString(),
    });
    await restarted.action({ action: "archive", ...ref });
    expect((await restarted.hostSessionMarks("mac")).get("one")?.marks).toMatchObject({
      archived: true, archivedAt: new Date(now + 5000).toISOString(), readEventId: item.eventId,
    });
    const updatedAt = new Date(now + 10_000).toISOString();
    await restarted.importHostMarks("mac", new Map([["one", { archived: false, archivedAt: null, readAt: null, readEventId: null, updatedAt }]]));
    expect((await restarted.snapshot()).items[0]).toMatchObject({ archived: false, unread: true });
  });

  it("reads all sources once per action even when reconciliation commits marks", async () => {
    const sources = vi.fn(() => ({
      hosts: [host(session("one", { runtimeState: "failed", lastActivityAt: iso }))],
      botRows: [], language: "en" as const,
    }));
    const service = new ActivityInboxService({ dataDirectory, sources, now: () => now, publish: vi.fn() });
    await service.action({ action: "markAllRead" });
    expect(sources).toHaveBeenCalledTimes(1);
  });

  it("uses the current source language for search text on snapshots and actions", async () => {
    let language: Language = "zh-CN";
    const service = new ActivityInboxService({
      sources: () => ({
        hosts: [host(session("one", { runtimeState: "failed", lastActivityAt: iso }))],
        botRows: [], language,
      }),
      dataDirectory, now: () => now, publish: vi.fn(),
    });
    const snapshot = await service.snapshot();
    expect(snapshot.items[0].searchText).toContain("收件箱");
    expect(snapshot).not.toHaveProperty("aiSummaryEnabled");
    expect(snapshot.items[0]).not.toHaveProperty("summarySource");

    language = "en";
    const { items } = await service.action({ action: "markAllRead" });
    expect(items[0].searchText).toContain("inbox");
    expect(items[0].searchText).toContain("failed");
    expect(items[0].searchText).not.toMatch(/\p{Script=Han}/u);
  });

  it("enriches snapshots and action responses with cached summaries for the current event and language", async () => {
    let language: Language = "en";
    let enabled = true;
    const peekAiSummary = vi.fn(({ sessionId }: { sessionId: string }) => sessionId === "one"
      ? { title: "Retry Integration", summary: "Ready for Review", progress: "3/4" }
      : undefined);
    const service = new ActivityInboxService({
      sources: () => ({
        hosts: [host(session("one", { runtimeState: "failed", lastActivityAt: iso }), session("idle"))],
        botRows: [], language,
      }),
      dataDirectory, now: () => now, publish: vi.fn(), peekAiSummary, isAiSummaryEnabled: () => enabled,
    });
    const snapshot = await service.snapshot();
    const item = snapshot.items.find(({ sessionId }) => sessionId === "one");
    expect(snapshot.aiSummaryEnabled).toBe(true);
    expect(item).toMatchObject({
      title: "one", eventId: `f:${iso}`,
      summaryTitle: "Retry Integration", summaryText: "Ready for Review", summaryProgress: "3/4", summarySource: "llm",
    });
    expect(item?.searchText).toContain("retry integration ready for review");
    expect(peekAiSummary).toHaveBeenCalledWith({ sessionId: "one", language, eventId: item?.eventId });
    expect(peekAiSummary).not.toHaveBeenCalledWith(expect.objectContaining({ sessionId: "idle" }));
    expect(snapshot.items.find(({ sessionId }) => sessionId === "idle")).not.toHaveProperty("summarySource");

    language = "zh-CN";
    const updated = await service.action({ action: "markAllRead" });
    expect(updated.items.find(({ sessionId }) => sessionId === "one")?.summaryTitle).toBe("Retry Integration");
    expect(peekAiSummary).toHaveBeenCalledWith({ sessionId: "one", language, eventId: item?.eventId });

    enabled = false;
    peekAiSummary.mockClear();
    const disabled = await service.snapshot();
    expect(disabled.aiSummaryEnabled).toBe(false);
    expect(disabled.items.find(({ sessionId }) => sessionId === "one")?.searchText).not.toContain("retry integration");
    expect(peekAiSummary).not.toHaveBeenCalled();
  });

  it("uses sidebar titles for sessions and structured chats while keeping AI summaries and title fallbacks", async () => {
    const titles = new Map([
      ["done", "  Native session  "], ["chat:done", "Custom chat"],
      ["live", "Native live session"], ["chat:live", "Custom live chat"],
    ]);
    const chat = { hostId: "mac", cwd: "/repo", agent: "codex", title: "Raw chat", createdAt: iso } as const;
    let enabled = true;
    const service = new ActivityInboxService({
      dataDirectory, now: () => now, publish: vi.fn(), isAiSummaryEnabled: () => enabled,
      sources: () => ({
        hosts: [host(session("done", { runtimeState: "failed", lastActivityAt: iso }),
          session("live", { runtimeState: "working", lastActivityAt: iso }))],
        chats: [
          { ...chat, id: "done", status: "idle", lastTurn: { status: "done", endedAt: iso } },
          { ...chat, id: "live", status: "waiting" },
        ],
        botRows: [], language: "en",
      }),
      peekSessionTitle: (id) => titles.get(id),
      peekAiSummary: ({ sessionId }) => ({ title: `AI ${sessionId}`, summary: "Ready for review", progress: "3/4" }),
      peekAiTitle: ({ sessionId }) => `Locked ${sessionId}`,
    });
    const snapshot = async () => new Map((await service.snapshot()).items.map((item) => [item.threadKey, item]));
    const items = await snapshot();
    const fields = { summaryText: "Ready for review", summaryProgress: "3/4", summarySource: "llm" };
    expect(items.get("session:done")).toMatchObject({ ...fields, summaryTitle: "Native session" });
    expect(items.get("chat:done")).toMatchObject({ ...fields, summaryTitle: "Custom chat" });
    expect(items.get("session:done")?.searchText).toContain("native session");
    expect(items.get("chat:done")?.searchText).toContain("custom chat");
    expect(items.get("chat:done")?.searchText).toContain("ai chat:done");
    expect(items.get("session:live")?.summaryTitle).toBe("Native live session");
    expect(items.get("chat:live")?.summaryTitle).toBe("Custom live chat");
    expect(items.get("chat:live")).not.toHaveProperty("summarySource");

    enabled = false;
    const disabled = await snapshot();
    expect(disabled.get("session:done")?.summaryTitle).toBe("Native session");
    expect(disabled.get("chat:done")?.summaryTitle).toBe("Custom chat");
    expect(disabled.get("session:done")).not.toHaveProperty("summarySource");
    expect(disabled.get("chat:done")).not.toHaveProperty("summaryText");

    enabled = true;
    titles.clear();
    const fallback = await snapshot();
    expect(fallback.get("session:done")?.summaryTitle).toBe("AI done");
    expect(fallback.get("chat:done")?.summaryTitle).toBe("AI chat:done");
    expect(fallback.get("session:live")?.summaryTitle).toBe("Locked live");
    expect(fallback.get("chat:live")?.summaryTitle).toBe("Locked chat:live");
  });

  it("pre-warms uncached inbox finished sessions once when AI summary is enabled", async () => {
    const warmAiSummary = vi.fn(async () => ({ available: true, summarySource: "llm" }));
    const cached = new Set<string>();
    const service = new ActivityInboxService({
      sources: () => ({
        hosts: [host(
          session("failed-new", { runtimeState: "failed", lastActivityAt: iso }),
          session("failed-cached", { runtimeState: "failed", lastActivityAt: iso }),
          session("working", { runtimeState: "working", lastActivityAt: iso }),
        )],
        botRows: [],
        language: "zh-CN",
      }),
      dataDirectory,
      now: () => now,
      publish: vi.fn(),
      isAiSummaryEnabled: () => true,
      peekAiSummary: ({ sessionId }) => (cached.has(sessionId) ? { title: "Cached" } : undefined),
      warmAiSummary,
    });
    cached.add("failed-cached");

    await service.snapshot();
    await service.snapshot();
    await vi.waitFor(() => expect(warmAiSummary).toHaveBeenCalledTimes(1));
    expect(warmAiSummary).toHaveBeenCalledWith({
      hostId: "mac",
      sessionId: "failed-new",
      eventId: `f:${iso}`,
      language: "zh-CN",
    });
  });

  it("sorts pre-warm candidates past already-cached items, retries failed warms after cooldown, and keeps locked titles while working", async () => {
    let clock = now;
    const cached = new Set<string>(Array.from({ length: 8 }, (_, idx) => `cached-${idx}`));
    const warmAiSummary = vi.fn()
      .mockResolvedValueOnce({ available: true }) // transient rule fallback, not llm
      .mockResolvedValueOnce({ available: true, summarySource: "llm" });
    const service = new ActivityInboxService({
      sources: () => ({
        hosts: [host(
          ...Array.from({ length: 8 }, (_, idx) => session(`cached-${idx}`, {
            runtimeState: "failed",
            lastActivityAt: new Date(now - idx * 1_000).toISOString(),
          })),
          session("uncached-ninth", {
            runtimeState: "failed",
            lastActivityAt: new Date(now - 20_000).toISOString(),
          }),
          session("working-locked", { runtimeState: "working", lastActivityAt: iso }),
        )],
        botRows: [],
        language: "zh-CN",
      }),
      dataDirectory,
      now: () => clock,
      publish: vi.fn(),
      isAiSummaryEnabled: () => true,
      peekAiSummary: ({ sessionId }) => (cached.has(sessionId) ? { title: "Cached" } : undefined),
      peekAiTitle: ({ sessionId }) => (sessionId === "working-locked" ? "锁定工作标题" : undefined),
      warmAiSummary,
    });

    const first = await service.snapshot();
    expect(first.items.find(({ sessionId }) => sessionId === "working-locked")).toMatchObject({
      summaryTitle: "锁定工作标题",
    });
    expect(first.items.find(({ sessionId }) => sessionId === "working-locked")).not.toHaveProperty("summarySource");
    // Even with 8 cached items ahead of it, the 9th uncached session is still warmed.
    await vi.waitFor(() => expect(warmAiSummary).toHaveBeenCalledTimes(1));
    expect(warmAiSummary).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: "uncached-ninth" }));

    // Within cooldown, it does not spam retries.
    await service.snapshot();
    expect(warmAiSummary).toHaveBeenCalledTimes(1);

    // After cooldown expires, the failed/non-LLM warm is retried and permanently cached once llm succeeds.
    clock += 60_000;
    await service.snapshot();
    await vi.waitFor(() => expect(warmAiSummary).toHaveBeenCalledTimes(2));

    clock += 120_000;
    await service.snapshot();
    expect(warmAiSummary).toHaveBeenCalledTimes(2);
  });

  it("includes reported model and branch metadata and requires a session directory for diff review", async () => {
    const reported = { app: "claude", active: true, seq: 1, state: "working", stateSince: now, observedAt: now } as const;
    const worktree = { path: "/repo/worktree", repo: "/repo", branch: "feature/inbox" };
    const working = { ...session("working", { runtimeState: "working", cwd: worktree.path, worktree }), model: "claude-opus" };
    const waiting = {
      ...session("waiting", { runtimeState: "waiting", cwd: "/repo", worktree }),
      turnStateSource: "program-status" as const,
      programStatus: { ...reported, state: "blocked" as const, model: "claude-sonnet" },
      gitBranch: "feature/reported",
    };
    const done = {
      ...session("done", { cwd: "/repo", lastActivityAt: iso }),
      hookState: { paneId: "%1", seq: 1, state: "idle" as const, event: "Stop", model: "claude-haiku" },
    };
    const service = new ActivityInboxService({
      sources: () => ({
        hosts: [host(working, waiting, done,
          session("idle", { cwd: "/repo" }),
          session("failed", { runtimeState: "failed", cwd: "/repo" }),
          session("no-directory", { runtimeState: "failed" }))],
        dailyChatNeeds: [{ id: "daily", title: "Daily", driver: "codex", updatedAt: iso }],
        botRows: [], language: "en",
      }),
      dataDirectory, now: () => now, publish: vi.fn(),
    });
    const { items } = await service.snapshot();
    const item = (id: string) => items.find(({ sessionId }) => sessionId === id);
    expect(item("working")).toMatchObject({ model: "claude-opus", gitBranch: "feature/inbox", canReviewDiff: true });
    expect(item("waiting")).toMatchObject({ state: "waiting", model: "claude-sonnet", gitBranch: "feature/reported", canReviewDiff: true });
    expect(item("done")).toMatchObject({ state: "completed", model: "claude-haiku", canReviewDiff: true });
    expect(item("failed")).toMatchObject({ canReviewDiff: true });
    expect(item("failed")).not.toHaveProperty("model");
    expect(item("no-directory")).toMatchObject({ canReviewDiff: false });
    expect(item("idle")).toMatchObject({ canReviewDiff: false });
    expect(items.find(({ source }) => source === "daily_chat")).toMatchObject({ canReviewDiff: false });
  });

  it("aggregates five live sources, ranks buckets and approvals, and shares the desktop badge rules", async () => {
    const sources = () => ({
      hosts: [host(session("failed", { runtimeState: "failed", lastActivityAt: iso }), session("working", { runtimeState: "working" }))],
      chats: [{ id: "chat", hostId: "mac", title: "Structured", cwd: "/repo", agent: "codex",
        createdAt: iso, status: "waiting", prompt: { id: "prompt", kind: "question", title: "Continue?", options: [] },
      } as StructuredChatSummary],
      dailyChatNeeds: [{ id: "daily", title: "Daily", driver: "codex" as const, updatedAt: iso }],
      accessRequests: [{ id: "access", botId: "bot", botName: "Bot", source: "slack" as const, host: "ws", login: "me", name: null,
        place: "#general", url: null, excerpt: "approval", held: 1, state: "waiting" as const, createdAt: now, decidedAt: null }],
      botRows: [{ key: "ask", kind: "question" as const, approval: false, title: "Bot asks", detail: "Which one?", at: now, conversationId: "bot-chat" }],
      language: "zh-CN" as const,
    });
    const service = new ActivityInboxService({
      sources, dataDirectory, now: () => now, publish: vi.fn(),
      botDirectConversationId: (botId) => (botId === "bot" ? "bot-direct-conv" : undefined),
    });
    const snapshot = await service.snapshot();
    expect(snapshot.items.map(({ source, priority, bucket }) => [source, priority, bucket])).toEqual([
      ["daily_chat", 0, "inbox"], ["connector_access", 0, "inbox"], ["structured_chat", 1, "inbox"],
      ["bot", 1, "inbox"], ["session", 2, "inbox"], ["session", 0, "working"],
    ]);
    expect(snapshot.items.find(({ source }) => source === "connector_access")?.botConversationId).toBe("bot-direct-conv");
    expect(snapshot.badgeCount).toBe(4);
    const read = await service.action({ action: "markAllRead", hostId: "other" });
    expect(read.items.find(({ source }) => source === "structured_chat")?.unread).toBe(true);
    expect(read.items.find(({ source }) => source === "connector_access")?.unread).toBe(false);
    expect(read.badgeCount).toBe(4);
  });

  it("migrates marks once, persists phone changes and rejects an old event even after restart", async () => {
    let seq = 1, clock = now;
    const sources = () => ({
      hosts: [host(session("one", { hookState: { seq, paneId: "%1", state: "idle", event: "Stop" }, lastActivityAt: iso }))],
      botRows: [], language: "en" as const,
    });
    const publish = vi.fn();
    const options = { sources, dataDirectory, publish, now: () => clock };
    let service = new ActivityInboxService(options);
    const firstEvent = `h:%1:1:${iso}`;
    await service.desktopMarks({ reads: { "session:one": firstEvent }, readAt: { "session:one": now }, cleared: { "session:one": firstEvent } });
    expect((await service.snapshot()).items[0]).toMatchObject({ eventId: firstEvent, archived: true });
    const ref = { threadKey: "session:one", eventId: firstEvent };
    const unread = await service.action({ action: "markUnread", ...ref });
    expect(unread.items[0]).toMatchObject({ bucket: "inbox", unread: true });
    expect(publish.mock.lastCall?.[0].marks.unread).toEqual({ "session:one": firstEvent });

    service = new ActivityInboxService(options);
    await service.desktopMarks({ cleared: { "session:one": firstEvent } });
    expect((await service.snapshot()).badgeCount).toBe(1);
    const read = await service.desktopAction({ action: "markRead", items: [ref] });
    expect(read.marks.unread).toEqual({});
    clock += AUTO_SETTLE_AFTER_MS - 1;
    expect((await service.snapshot()).items[0]?.bucket).toBe("inbox");
    clock += 1;
    expect((await service.snapshot()).items[0]?.bucket).toBe("settled");
    seq += 1;
    for (const action of ["archive", "markRead", "markUnread", "unarchive"]) {
      await expect(service.action({ action, ...ref })).rejects.toThrow("Inbox event has changed");
    }
    await expect(service.action({ action: "archiveAll", items: [ref] })).rejects.toThrow("Inbox event has changed");
    expect((await service.snapshot()).items[0]).toMatchObject({ bucket: "inbox", unread: true, archived: false });
  });

  it("imports desktop marks over headless baselines without undoing phone edits", async () => {
    const sources = () => ({
      hosts: [host(...["a", "b"].map((id) => session(id, {
        hookState: { seq: 1, paneId: "%1", state: "idle", event: "Stop" }, lastActivityAt: iso,
      })))],
      botRows: [], language: "en" as const,
    });
    const options = { sources, dataDirectory, publish: vi.fn(), now: () => now };
    const service = new ActivityInboxService(options);
    const baseline = await service.snapshot();
    expect(baseline.items.every(({ archived }) => archived)).toBe(true);
    const eventId = baseline.items[0].eventId;
    await service.action({ action: "unarchive", threadKey: "session:a", eventId });
    const restarted = new ActivityInboxService(options);
    await restarted.desktopMarks({ cleared: { "session:a": eventId }, unread: { "session:b": eventId } });
    const migrated = await restarted.snapshot();
    expect(migrated.items.find((item) => item.threadKey === "session:a")).toMatchObject({ unread: false, archived: false });
    expect(migrated.items.find((item) => item.threadKey === "session:b")).toMatchObject({ unread: true, archived: false });
  });

  it("exposes headless terminal bells and completion signals and acknowledges them by event", async () => {
    let clock = now;
    const service = new ActivityInboxService({
      sources: () => ({ hosts: [host(session("one", { agentType: undefined }))], language: "en", botRows: [] }),
      dataDirectory, publish: vi.fn(), now: () => clock,
    });
    service.terminalBell("one");
    const first = (await service.snapshot()).items[0]!;
    expect(first).toMatchObject({ bucket: "inbox", bell: true, waitingKind: "bell" });
    expect((await service.action({ action: "markRead", threadKey: first.threadKey, eventId: first.eventId })).badgeCount).toBe(0);
    clock += 10;
    service.terminalState("one", "working");
    service.terminalState("one", "completed");
    const done = await service.snapshot();
    expect(done.items[0]).toMatchObject({ state: "completed", unread: true, bell: false });
    expect(done.badgeCount).toBe(1);
  });

  it("ignores stale or missing threads during desktop optimistic actions without throwing", async () => {
    const service = new ActivityInboxService({
      sources: () => ({ hosts: [host(session("one"))], language: "en", botRows: [] }),
      dataDirectory, now: () => now, publish: vi.fn(),
    });
    for (const action of ["acknowledge", "markRead"] as const) {
      const update = await service.desktopAction({
        action,
        items: [{ threadKey: "session:missing", eventId: "" }],
      });
      expect(update).toHaveProperty("revision");
      expect(update).toHaveProperty("marks");
    }
  });
});
