import { createSessionThreadSelector } from "./session-threads";
import { withTerminalActivity } from "../../../shared/session-turn-state";
import { describe, expect, it } from "vitest";
import type { HostSnapshot, SessionRecord } from "../../../shared/contracts";
import type { NeedsYouRow } from "../../../shared/needs-you";
import type { BotAccessRequest } from "../../../shared/bot-connectors";
import type { SessionSubagent } from "../../../shared/subagent-roster";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import {
  AUTO_SETTLE_AFTER_MS,
  activityAttentionCount,
  buildActivityThreads,
  filterActivityThreads,
  formatActivityTime,
  groupActivityByShelf,
  groupActivityThreads,
  inboxPriorityRank,
  noActivityMarks,
  sessionActivityState,
  type ActivityMarks,
  type ActivitySources,
} from "./activity-threads";

const host = (id: string, name: string, sessions: SessionRecord[], extra: Partial<HostSnapshot["host"]> = {}): HostSnapshot => ({
  host: { id, displayName: name, address: `${id}.test`, sshPort: 22, username: "me", authKind: "ssh-agent", preferredTransport: "mosh", createdAt: "", updatedAt: "", ...extra },
  runtimeState: "online",
  sessions,
});
const session = (id: string, overrides: Partial<SessionRecord> = {}): SessionRecord => ({
  id, provider: "tmux", hostId: "h1", remoteSessionId: id, displayName: id, cwd: `/work/${id}`, runtimeState: "idle", ...overrides,
});
const hooked = (id: string, state: "idle" | "working" | "waiting_permission", seq: number, event: string, overrides: Partial<SessionRecord> = {}): SessionRecord => session(id, {
  agentType: "claude",
  hookState: { paneId: `%${id}`, state, seq, event },
  runtimeState: state === "working" ? "working" : state === "waiting_permission" ? "waiting" : "idle",
  ...(state === "waiting_permission" ? { attentionType: "permission" as const, pendingTool: "Bash" } : {}),
  lastActivityAt: new Date(Date.UTC(2026, 10, 24, 10, seq)).toISOString(),
  ...overrides,
});
const row = (overrides: Partial<NeedsYouRow>): NeedsYouRow => ({ key: "q1", kind: "question", approval: false, title: "选方案", detail: "用哪个？", at: 5, botName: "小助手", conversationId: "c1", ...overrides });

function sources(overrides: Partial<ActivitySources> = {}): ActivitySources {
  return { hosts: [], botRows: [], unreadCompleted: new Set(), marks: noActivityMarks, language: "zh-CN", now: Date.UTC(2026, 10, 24, 12), ...overrides };
}
const marks = (overrides: Partial<ActivityMarks>): ActivityMarks => ({ ...noActivityMarks, ...overrides });

describe("subagent activity", () => {
  const codex: SessionSubagent = { id: "nested-codex", source: "hook-nested", agent: "codex", state: "working", updatedAtMs: 100 };
  const threadsOf = (parent: SessionRecord, language: ActivitySources["language"] = "zh-CN") =>
    buildActivityThreads(sources({ hosts: [host("h1", "Mac", [parent])], language }));

  it("puts an idle Antigravity parent's working Codex child in the working group", () => {
    const parent = session("parent", { agentType: "antigravity", subagents: [codex] });
    const threads = threadsOf(parent);
    expect(threads[0]).toMatchObject({ status: "working", detail: "Codex 工作中", approval: false, clearable: false });
    expect(groupActivityThreads(threads, "zh-CN")[0].label).toBe("工作中");
    expect(threadsOf(parent, "en")[0].detail).toBe("Codex Working");
  });

  it.each(["idle", "done", "unknown"] as const)("raises a reported %s parent while its Codex child is working", (state) => {
    const parent = session("parent", {
      agentType: state === "unknown" ? "opencode" : "antigravity", subagents: [codex],
      ...(state === "unknown" ? {} : {
        turnStateSource: "program-status" as const,
        programStatus: { app: "antigravity", state, seq: 1, stateSince: 10, observedAt: 10, active: true },
      }),
    });
    expect(threadsOf(parent)[0]).toMatchObject({ status: "working", detail: "Codex 工作中" });
  });

  it("raises a working parent to approval and keeps the nested approval visible through machine filters", () => {
    const parent = hooked("parent", "working", 1, "PreToolUse", {
      subagents: [{ ...codex, state: "waiting", attention: "permission", detail: "git push" }],
    });
    const threads = threadsOf(parent);
    expect(threads[0]).toMatchObject({ status: "waiting", approval: true, waitingKind: "approval", detail: "Codex 等批准", clearable: false });
    expect(groupActivityThreads(threads, "zh-CN")[0].label).toBe("等你处理");
    expect(activityAttentionCount(threads)).toBe(1);
    expect(filterActivityThreads(threads, { query: "", unreadOnly: true, hosts: ["other"] }, "zh-CN")).toHaveLength(1);
  });

  it("summarizes multiple active sources and classifies child questions independently of stale parent attention", () => {
    const parent = session("parent", {
      agentType: "antigravity", attentionType: "permission",
      subagents: [codex, { ...codex, id: "question", source: "program-status", state: "waiting", attention: "question" },
        { ...codex, id: "finished", state: "done" }],
    });
    expect(threadsOf(parent)[0]).toMatchObject({ status: "waiting", approval: false, waitingKind: "question", detail: "2 个子代理等你处理" });
    parent.subagents![1] = { ...parent.subagents![1], state: "working" };
    expect(threadsOf(parent)[0]).toMatchObject({ status: "working", detail: "2 个子代理工作中" });
  });

  it("preserves the parent's own waiting, working, failed and interrupted states", () => {
    const waiting = hooked("parent", "waiting_permission", 1, "PermissionRequest", { subagents: [codex] });
    expect(threadsOf(waiting)[0]).toMatchObject({ status: "waiting", approval: true, detail: "等批准：Bash" });
    const working = hooked("parent", "working", 1, "PreToolUse", { subagents: [codex] });
    expect(threadsOf(working)[0]).toMatchObject({ status: "working", detail: "工作中" });
    const failed = { ...working, runtimeState: "failed" as const };
    expect(threadsOf(failed)[0].status).toBe("failed");
    const interrupted = hooked("parent", "idle", 1, "Interrupt", { subagents: [codex] });
    expect(threadsOf(interrupted)[0].status).toBe("interrupted");
  });

  it("uses child events for unread tracking and returns to the parent's state once children finish", () => {
    const parent = session("parent", { agentType: "antigravity", subagents: [{ ...codex, state: "waiting", attention: "permission" }] });
    const first = sessionActivityState(parent, new Set());
    expect(first.event).toMatch(/^s:/);
    const readMarks = marks({ reads: { "session:parent": first.event! } });
    const readThreads = () => buildActivityThreads(sources({ hosts: [host("h1", "Mac", [parent])], marks: readMarks }));
    expect(readThreads()[0].unread).toBe(false);
    parent.subagents![0] = { ...parent.subagents![0], updatedAtMs: 200 };
    expect(readThreads()[0].unread).toBe(true);
    parent.subagents![0] = { ...parent.subagents![0], state: "done" };
    expect(readThreads()[0]).toMatchObject({ status: "idle", detail: "空闲", approval: false, unread: false });
  });

  it("keeps working children visible when the parent is a plain terminal", () => {
    expect(threadsOf(session("shell", { subagents: [codex] }))[0]).toMatchObject({ status: "working", detail: "Codex 工作中" });
  });

  it("keeps a child's approval visible when the parent already waits for a question", () => {
    const parent = hooked("parent", "working", 1, "PreToolUse", {
      runtimeState: "waiting", attentionType: "question",
      subagents: [{ ...codex, state: "waiting", attention: "permission" }],
    });
    const threads = threadsOf(parent);
    expect(threads[0]).toMatchObject({ status: "waiting", approval: true, waitingKind: "approval" });
    expect(activityAttentionCount(threads)).toBe(1);
    expect(filterActivityThreads(threads, { query: "", unreadOnly: true, hosts: ["other"] }, "zh-CN")).toHaveLength(1);
    const event = threads[0].event;
    parent.subagents![0] = { ...parent.subagents![0], updatedAtMs: 200 };
    expect(threadsOf(parent)[0].event).not.toBe(event);
  });

  it.each(["process-tree", "program-status"] as const)("does not mark unchanged %s evidence unread on every poll", (source) => {
    const parent = session("parent", { agentType: "antigravity", subagents: [{ ...codex, source }] });
    const first = sessionActivityState(parent, new Set());
    const readMarks = marks({ reads: { "session:parent": first.event! } });
    const current = () => buildActivityThreads(sources({ hosts: [host("h1", "Mac", [parent])], marks: readMarks }))[0];
    parent.subagents![0] = { ...parent.subagents![0], updatedAtMs: 200, startedAtMs: 200 };
    expect(current().unread).toBe(false);
    expect(activityAttentionCount([current()])).toBe(0);
    parent.subagents![0] = { ...parent.subagents![0], detail: "A different task" };
    expect(current().unread).toBe(true);
  });
});

describe("activity threads", () => {
  it("moves a plain shell from Working to Inbox even when its completion is already read", () => {
    const threads = (runtimeState: SessionRecord["runtimeState"], completions = 0) => buildActivityThreads(sources({
      hosts: [host("h1", "Mac", [session("shell", { runtimeState })])],
      completions: { shell: completions },
    }));
    expect(threads("idle")).toEqual([]);
    expect(threads("working")).toEqual([expect.objectContaining({ key: "session:shell", shelf: "working", unread: false })]);
    expect(threads("completed", 1)).toEqual([
      expect.objectContaining({ key: "session:shell", status: "done", shelf: "inbox", event: "t:1", unread: false, settleable: true }),
    ]);
  });

  it("uses the same structured chat row for running, waiting, and finished turns", () => {
    const chat: StructuredChatSummary = {
      id: "codex", hostId: "h1", cwd: "/work/repo", agent: "codex", title: "Check build",
      status: "working", createdAt: "2026-11-24T11:00:00Z", updatedAt: "2026-11-24T11:01:00Z",
    };
    const thread = (patch: Partial<StructuredChatSummary> = {}, activityMarks = noActivityMarks) =>
      buildActivityThreads(sources({ chats: [{ ...chat, ...patch }], marks: activityMarks }))[0];
    expect(thread()).toMatchObject({ key: "chat:codex", shelf: "working", status: "working", unread: false, settleable: false });
    expect(thread({ status: "waiting", prompt: { id: "allow", kind: "permission", title: "Allow command?" } }))
      .toMatchObject({ key: "chat:codex", shelf: "inbox", status: "waiting", approval: true, event: "prompt:allow" });
    const lastTurn = { status: "done" as const, endedAt: "2026-11-24T11:02:00Z" };
    expect(thread({
      status: "idle",
      lastTurn,
      runningSummary: { revision: 1, backgroundTaskCount: 1, subagentCount: 0, totalCount: 1 },
    })).toMatchObject({ key: "chat:codex", shelf: "working", status: "working", unread: false, settleable: false });
    const finished = thread({
      status: "idle",
      lastTurn,
      runningSummary: { revision: 2, backgroundTaskCount: 0, subagentCount: 0, totalCount: 1 },
    });
    expect(finished).toMatchObject({ key: "chat:codex", shelf: "inbox", status: "done", unread: true, settleable: true, at: Date.parse(lastTurn.endedAt) });
    expect(thread({ status: "stopped", lastTurn }, marks({
      reads: { "chat:codex": finished.event! }, cleared: { "chat:codex": finished.event! },
    }))).toMatchObject({ shelf: "settled", status: "done", unread: false });
    expect(thread({ status: "idle" }, marks({ reads: { "chat:codex": "" } }))).toMatchObject({ shelf: "inbox", status: "done" });
    expect(thread({ status: "idle" })).toBeUndefined();
    expect(thread({ status: "idle", updatedAt: undefined })).toBeUndefined();
    expect(thread({ status: "stopped" })).toBeUndefined();
    expect(thread({ status: "idle", recovery: { kind: "failed", text: "Turn failed", action: "retry" } }))
      .toMatchObject({ shelf: "inbox", status: "failed", detail: "Turn failed", unread: true });
  });

  it("gives an outstanding daily chat approval its own key alongside a project chat with the same id", () => {
    const daily = { id: "same-id", title: "日常审批", driver: "codex" as const, updatedAt: "2026-12-01T00:00:00Z" };
    const input = {
      chats: [{ id: daily.id, title: "项目审批", hostId: "h1", cwd: "/work/repo", agent: "codex" as const,
        status: "waiting" as const, createdAt: daily.updatedAt }],
      dailyChatNeeds: [daily],
      marks: marks({ reads: { "daily-chat:same-id": `daily-prompt:${daily.updatedAt}` } }),
    };
    const threads = buildActivityThreads(sources(input));
    expect(threads).toContainEqual(expect.objectContaining({
      key: "daily-chat:same-id", kind: "daily-chat", dailyChatId: daily.id, approval: true, status: "waiting", unread: false,
    }));
    expect(threads).toContainEqual(expect.objectContaining({ key: "chat:same-id", kind: "chat" }));
    for (const thread of threads) {
      expect(thread).toMatchObject({ shelf: "inbox", settled: false, settleable: false, autoSettled: false, cleared: false, clearable: false });
    }
    expect(activityAttentionCount(threads)).toBe(2);
    expect(buildActivityThreads(sources({ ...input, dailyChatNeeds: [] })).map(({ key }) => key)).toEqual(["chat:same-id"]);
  });

  it("keeps every waiting access request in the bell until handled, including old and already read requests", () => {
    const request: BotAccessRequest = {
      id: "access-1", botId: "b1", botName: "小助手", source: "slack", host: "T123", login: "U123", name: "Dana",
      place: "#general", url: null, excerpt: "Help", held: 1, state: "waiting", createdAt: 1, decidedAt: null,
    };
    const input = { accessRequests: [request], marks: marks({ reads: { "access:access-1": "a:1" } }) };
    const threads = buildActivityThreads(sources(input));
    expect(threads).toEqual([expect.objectContaining({ key: "access:access-1", kind: "access", status: "waiting", approval: true,
      title: "Dana → 小助手", detail: expect.stringContaining("Slack · T123 · #general"), at: 1, clearable: false, cleared: false,
      shelf: "inbox", settled: false, settleable: false, autoSettled: false, unread: false, request })]);
    expect(activityAttentionCount(threads)).toBe(1);
    for (const state of ["granted", "declined"] as const) {
      expect(buildActivityThreads(sources({ ...input, accessRequests: [{ ...request, state }] }))).toEqual([]);
    }
    expect(filterActivityThreads(threads, { query: "slack", unreadOnly: true, hosts: ["unrelated"] }, "en")).toHaveLength(1);
  });

  it("has one thread per Agent session on every machine, and plain terminals only while they need a look", () => {
    const threads = buildActivityThreads(sources({
      hosts: [
        host("h1", "host-a", [hooked("claude-a", "working", 3, "PreToolUse"), session("shell"), session("quiet")]),
        host("h2", "host-b", [session("codex-b", { agentType: "codex", hostId: "h2" }), session("ringing", { hostId: "h2" })]),
      ],
      unreadCompleted: new Set(["quiet"]),
      notes: { ringing: { bell: true } },
    }));
    expect(threads.map((thread) => thread.key).sort()).toEqual(["session:claude-a", "session:codex-b", "session:quiet", "session:ringing"]);
    const codex = threads.find((thread) => thread.key === "session:codex-b")!;
    expect(codex).toMatchObject({ agent: "codex", hostName: "host-b", directory: "codex-b", status: "idle" });
    expect(threads.find((thread) => thread.key === "session:ringing")).toMatchObject({ bell: true, detail: "终端响过铃" });
  });

  it("names this Mac as 本机 and tells hook states apart as Orca's statuses", () => {
    const threads = buildActivityThreads(sources({
      localUser: "me",
      hosts: [host("local", "Mac", [
        hooked("wait", "waiting_permission", 4, "PermissionRequest", { hostId: "local" }),
        hooked("done", "idle", 5, "Stop", { hostId: "local" }),
        hooked("stopped", "idle", 6, "Interrupt", { hostId: "local", agentType: "codex" }),
        hooked("fresh", "idle", 1, "SessionStart", { hostId: "local" }),
        session("failed", { hostId: "local", agentType: "claude", runtimeState: "failed" }),
      ], { address: "127.0.0.1" })],
    }));
    const byKey = Object.fromEntries(threads.map((thread) => [thread.key.slice(8), thread]));
    expect(byKey.wait).toMatchObject({ status: "waiting", approval: true, detail: "等批准：Bash", hostName: "本机", shelf: "inbox", settleable: false, settled: false, autoSettled: false });
    expect(byKey.done).toMatchObject({ status: "done", clearable: true, shelf: "inbox", settleable: true, settled: false, autoSettled: false });
    expect(byKey.stopped).toMatchObject({ status: "interrupted", clearable: true, shelf: "inbox", settleable: true });
    expect(byKey.fresh).toMatchObject({ status: "idle", clearable: false, shelf: "settled", settleable: false, settled: true, autoSettled: false });
    expect(byKey.fresh.event).toBeUndefined();
    expect(byKey.failed).toMatchObject({ status: "failed", clearable: true, shelf: "inbox", settleable: true });
  });

  it("groups what needs the user first, then failures, running Agents, and finished ones, approvals leading", () => {
    const threads = buildActivityThreads(sources({
      hosts: [host("h1", "host-a", [
        hooked("idle", "idle", 1, "SessionStart"),
        hooked("done", "idle", 9, "Stop"),
        hooked("work", "working", 8, "PreToolUse"),
        hooked("ask", "idle", 2, "Stop", { runtimeState: "waiting", attentionType: "question" }),
        hooked("perm", "waiting_permission", 1, "PermissionRequest"),
      ])],
      botRows: [row({ key: "q-new", at: Date.UTC(2026, 10, 24, 11) }), row({ key: "a-old", approval: true, kind: "approval", title: "推送", at: 1 })],
    }));
    const groups = groupActivityThreads(threads, "zh-CN");
    expect(groups.map((group) => group.label)).toEqual(["等你处理", "工作中", "已完成", "空闲"]);
    // Approvals first (oldest or not), then the newest wait.
    expect(groups[0].threads.map((thread) => thread.key)).toEqual(["session:perm", "bot:a-old", "bot:q-new", "session:ask"]);
  });

  it("groups Inbox by priority and sorts each priority and the other shelves newest first", () => {
    const threads = buildActivityThreads(sources({
      hosts: [host("h1", "host-a", [
        hooked("working-new", "working", 9, "PreToolUse"),
        hooked("working-old", "working", 2, "PreToolUse"),
        hooked("settled-new", "idle", 4, "SessionStart"),
        hooked("settled-old", "idle", 3, "SessionStart"),
        hooked("read", "idle", 9, "Stop"),
        hooked("unread", "idle", 8, "Stop"),
        hooked("failed", "idle", 5, "Stop", { runtimeState: "failed" }),
        hooked("bell", "idle", 7, "SessionStart"),
        hooked("waiting", "idle", 2, "Stop", { runtimeState: "waiting", attentionType: "question" }),
        hooked("approval", "waiting_permission", 1, "PermissionRequest"),
      ])],
      notes: { bell: { bell: true } },
      marks: marks({ reads: { "session:unread": "" } }),
    }));
    const groups = groupActivityByShelf(threads, "en");
    expect(groups.map(({ shelf, label }) => [shelf, label])).toEqual([
      ["inbox", "Inbox"], ["working", "Working"], ["settled", "Settled"],
    ]);
    expect(groups.map(({ threads }) => threads.map(({ key }) => key))).toEqual([
      ["session:approval", "session:waiting", "session:bell", "session:failed", "session:unread", "session:read"],
      ["session:working-new", "session:working-old"],
      ["session:settled-new", "session:settled-old"],
    ]);
    expect(groups[0].threads.map(inboxPriorityRank)).toEqual([0, 1, 2, 2, 3, 4]);
    expect(groups[0].threads[2]).toMatchObject({ status: "idle", shelf: "inbox", settleable: true, clearable: false });
    expect(groups[1].threads[0]).toMatchObject({ status: "working", shelf: "working", settleable: false, settled: false, autoSettled: false });
    expect(groupActivityByShelf(groups[1].threads, "zh-CN").map(({ label }) => label)).toEqual(["工作中"]);
  });

  it("pins the selected thread to the top of its shelf regardless of priority or timestamp updates", () => {
    const threads = buildActivityThreads(sources({
      hosts: [host("h1", "host-a", [
        hooked("working-new", "working", 9, "PreToolUse"),
        hooked("working-old", "working", 2, "PreToolUse"),
        hooked("settled-new", "idle", 4, "SessionStart"),
        hooked("settled-old", "idle", 3, "SessionStart"),
        hooked("read", "idle", 1, "Stop"),
        hooked("unread", "idle", 8, "Stop"),
        hooked("approval", "waiting_permission", 5, "PermissionRequest"),
      ])],
      marks: marks({ reads: { "session:unread": "" } }),
    }));

    const inboxPinned = groupActivityByShelf(threads, "zh-CN", "session:read");
    expect(inboxPinned.find((g) => g.shelf === "inbox")?.threads.map((t) => t.key)).toEqual([
      "session:read", "session:approval", "session:unread",
    ]);

    const workingPinned = groupActivityByShelf(threads, "zh-CN", "session:working-old");
    expect(workingPinned.find((g) => g.shelf === "working")?.threads.map((t) => t.key)).toEqual([
      "session:working-old", "session:working-new",
    ]);

    const settledPinned = groupActivityByShelf(threads, "zh-CN", "session:settled-old");
    expect(settledPinned.find((g) => g.shelf === "settled")?.threads.map((t) => t.key)).toEqual([
      "session:settled-old", "session:settled-new",
    ]);
  });

  it("counts a session seen for the first time as read, and its next finished turn as unread", () => {
    const first = hooked("a", "working", 3, "PreToolUse");
    const unseen = buildActivityThreads(sources({ hosts: [host("h1", "host-a", [hooked("a", "idle", 4, "Stop")])] }));
    expect(unseen[0].unread).toBe(false);
    // Seen working (read mark ""), it finishes: news.
    const seen = marks({ reads: { "session:a": "" } });
    expect(buildActivityThreads(sources({ hosts: [host("h1", "host-a", [first])], marks: seen }))[0].unread).toBe(false);
    const finished = buildActivityThreads(sources({ hosts: [host("h1", "host-a", [hooked("a", "idle", 4, "Stop")])], marks: seen }))[0];
    expect(finished.unread).toBe(true);
    // Read at that event, it stays read until the next one.
    const read = marks({ reads: { "session:a": finished.event! } });
    expect(buildActivityThreads(sources({ hosts: [host("h1", "host-a", [hooked("a", "idle", 4, "Stop")])], marks: read }))[0].unread).toBe(false);
    expect(buildActivityThreads(sources({ hosts: [host("h1", "host-a", [hooked("a", "idle", 7, "Stop")])], marks: read }))[0].unread).toBe(true);
  });

  it("keeps a thread marked unread by hand unread, and follows the window's own finished-unseen guess without hooks", () => {
    const quiet = session("q", { agentType: "claude", runtimeState: "completed" });
    const threads = (unread: Set<string>, extra: Partial<ActivityMarks> = {}) => buildActivityThreads(sources({
      hosts: [host("h1", "host-a", [quiet, hooked("a", "idle", 2, "SessionStart")])],
      unreadCompleted: unread,
      marks: marks({ reads: { "session:a": "", "session:q": "t" }, ...extra }),
    }));
    expect(threads(new Set(["q"])).find((thread) => thread.key === "session:q")).toMatchObject({ status: "done", unread: true });
    expect(threads(new Set()).find((thread) => thread.key === "session:q")).toMatchObject({ status: "done", unread: false });
    expect(threads(new Set(), { unread: { "session:a": "" } }).find((thread) => thread.key === "session:a")!.unread).toBe(true);
  });

  it("treats a Bot's ask not yet read as unread, and the bell counts what waits whether read or not", () => {
    const ask = row({ key: "q1", at: 7 });
    const unread = buildActivityThreads(sources({ botRows: [ask] }));
    expect(unread[0]).toMatchObject({ key: "bot:q1", unread: true, status: "waiting", detail: "等回答 · 用哪个？", hostName: "小助手",
      shelf: "inbox", settled: false, settleable: false, autoSettled: false, cleared: false, clearable: false });
    const read = buildActivityThreads(sources({ botRows: [ask], marks: marks({ reads: { "bot:q1": "b:7" } }) }));
    expect(read[0].unread).toBe(false);
    expect(activityAttentionCount(read)).toBe(1);
  });

  it("keeps a legacy-cleared thread searchable in Settled and wakes it on a new event", () => {
    const done = hooked("d", "idle", 4, "Stop");
    const event = sessionActivityState(done, new Set()).event!;
    const cleared = marks({ reads: { "session:d": event }, cleared: { "session:d": event } });
    const threads = buildActivityThreads(sources({ hosts: [host("h1", "host-a", [done])], marks: cleared }));
    expect(threads[0]).toMatchObject({ shelf: "settled", settled: true, settleable: true, autoSettled: false, cleared: true });
    expect(filterActivityThreads(threads, { query: "", unreadOnly: false, hosts: null }, "zh-CN")).toEqual(threads);
    expect(filterActivityThreads(threads, { query: "已归档", unreadOnly: false, hosts: null }, "zh-CN")).toEqual(threads);
    expect(filterActivityThreads(threads, { query: "settled", unreadOnly: false, hosts: null }, "en")).toEqual(threads);
    expect(activityAttentionCount(threads)).toBe(0);
    expect(filterActivityThreads(threads, { query: "", unreadOnly: true, hosts: null }, "zh-CN")).toEqual([]);
    expect(filterActivityThreads(threads, { query: "", unreadOnly: true, hosts: ["other"], selectedKey: "session:d" }, "zh-CN")).toEqual(threads);
    const next = buildActivityThreads(sources({ hosts: [host("h1", "host-a", [hooked("d", "idle", 9, "Stop")])], marks: cleared }));
    expect(next[0]).toMatchObject({ shelf: "inbox", settled: false, cleared: false, unread: true });
  });

  it("auto-settles at 24 hours from the read time, using event time for legacy reads", () => {
    const done = hooked("d", "idle", 4, "Stop");
    const key = "session:d";
    const event = sessionActivityState(done, new Set()).event!;
    const at = Date.parse(done.lastActivityAt!);
    const readAt = at + 60_000;
    const build = (now: number, overrides: Partial<ActivityMarks> = {}, ringing = false) => buildActivityThreads(sources({
      hosts: [host("h1", "host-a", [done])], now,
      marks: marks({ reads: { [key]: event }, readAt: { [key]: readAt }, ...overrides }),
      notes: ringing ? { d: { bell: true } } : undefined,
    }))[0];

    expect(build(readAt + AUTO_SETTLE_AFTER_MS - 1)).toMatchObject({ shelf: "inbox", settled: false, autoSettled: false });
    expect(build(readAt + AUTO_SETTLE_AFTER_MS)).toMatchObject({ shelf: "settled", settled: true, autoSettled: true, cleared: true });
    expect(build(at + AUTO_SETTLE_AFTER_MS, { readAt: undefined })).toMatchObject({ shelf: "settled", autoSettled: true });
    expect(build(readAt + AUTO_SETTLE_AFTER_MS, { settled: { [key]: event } })).toMatchObject({ shelf: "settled", autoSettled: false });
    expect(build(readAt + AUTO_SETTLE_AFTER_MS, { unread: { [key]: event } })).toMatchObject({ shelf: "inbox", unread: true, autoSettled: false });
    expect(build(readAt + AUTO_SETTLE_AFTER_MS, {}, true)).toMatchObject({ shelf: "inbox", bell: true, autoSettled: false });
  });

  it("filters by machine and unread without ever hiding an approval, and by what was typed", () => {
    const threads = buildActivityThreads(sources({
      hosts: [
        host("h1", "host-a", [hooked("work", "working", 1, "PreToolUse"), hooked("done", "idle", 2, "Stop")]),
        host("h2", "host-b", [hooked("perm", "waiting_permission", 3, "PermissionRequest", { hostId: "h2" }), hooked("idle2", "idle", 4, "SessionStart", { hostId: "h2", cwd: "/srv/example-repo" })]),
      ],
      botRows: [row({ key: "q", title: "部署" })],
    }));
    const keys = (filter: Parameters<typeof filterActivityThreads>[1]) => filterActivityThreads(threads, filter, "zh-CN").map((thread) => thread.key).sort();
    expect(keys({ query: "", unreadOnly: false, hosts: ["h1"] })).toEqual(["bot:q", "session:done", "session:perm", "session:work"]);
    // Unread only keeps what waits and what works (Orca keeps live Agents), drops what was read.
    expect(keys({ query: "", unreadOnly: true, hosts: null })).toEqual(["bot:q", "session:perm", "session:work"]);
    expect(keys({ query: "example-repo", unreadOnly: false, hosts: null })).toEqual(["session:idle2"]);
    expect(keys({ query: "host-b", unreadOnly: false, hosts: null })).toEqual(["session:idle2", "session:perm"]);
    expect(keys({ query: "zzz", unreadOnly: false, hosts: null })).toEqual([]);
  });

  it("says how long ago in a few characters", () => {
    const now = Date.UTC(2026, 10, 24, 12);
    expect(formatActivityTime(0, now, "zh-CN")).toBe("");
    expect(formatActivityTime(now + 5_000, now, "zh-CN")).toBe("刚刚");
    expect(formatActivityTime(now - 3 * 60_000, now, "zh-CN")).toBe("3 分钟");
    expect(formatActivityTime(now - 2 * 3_600_000, now, "en")).toBe("2h");
    expect(formatActivityTime(now - 3 * 86_400_000, now, "en")).toBe("3d");
  });
});


it.each(["opencode", "kiro", "gemini", "amp"])("groups %s under unknown without a guessed needs-you entry or Dock badge", (agentType) => {
  const old = hooked("hookless", "waiting_permission", 4, "PermissionRequest", { agentType });
  const [thread] = buildActivityThreads(sources({ hosts: [host("h1", "host-a", [old])], unreadCompleted: new Set([old.id]) }));
  expect(thread).toMatchObject({ status: "unknown", detail: "状态未知", approval: false, unread: false, clearable: false,
    shelf: "settled", settled: true, settleable: false, autoSettled: false });
  expect(thread.waitingKind).toBeUndefined();
  expect(thread.event).toBeUndefined();
  expect(groupActivityThreads([thread], "en")[0].label).toBe("Status unknown");
  expect(activityAttentionCount([thread])).toBe(0);
});

describe("waitingKind classification", () => {
  it("distinguishes approval, plan, question, choice, bell, and generic waiting sub-states for sessions and bots", () => {
    const planSession = hooked("plan-s", "idle", 2, "Stop", { runtimeState: "waiting", attentionType: "plan" });
    const questionSession = hooked("q-s", "idle", 3, "Stop", { runtimeState: "waiting", attentionType: "question" });
    const choiceSession = hooked("choice-s", "idle", 4, "Stop", {
      runtimeState: "waiting",
      attentionType: "choice" as SessionRecord["attentionType"],
    });
    const bellWaitingSession = hooked("bell-w", "idle", 5, "Stop", { runtimeState: "waiting" });
    const genericWaitingSession = hooked("gen-w", "idle", 6, "Stop", { runtimeState: "waiting" });
    const permissionSession = hooked("perm-s", "waiting_permission", 7, "PermissionRequest");
    const oscPermissionSession = session("osc-perm", {
      agentType: "claude",
      turnStateSource: "program-status",
      programStatus: { app: "claude", state: "blocked", kind: "permission", seq: 1, stateSince: 100, observedAt: 100, active: true },
    });
    const oscQuestionSession = session("osc-q", {
      agentType: "claude",
      turnStateSource: "program-status",
      programStatus: { app: "claude", state: "blocked", kind: "question", seq: 2, stateSince: 200, observedAt: 200, active: true },
    });
    const oscPlanSession = session("osc-plan", {
      agentType: "claude",
      turnStateSource: "program-status",
      programStatus: {
        app: "claude",
        state: "blocked",
        kind: "plan" as NonNullable<SessionRecord["programStatus"]>["kind"],
        seq: 3,
        stateSince: 300,
        observedAt: 300,
        active: true,
      },
    });
    const oscChoiceSession = session("osc-choice", {
      agentType: "claude",
      turnStateSource: "program-status",
      programStatus: {
        app: "claude",
        state: "blocked",
        kind: "choice" as NonNullable<SessionRecord["programStatus"]>["kind"],
        seq: 4,
        stateSince: 400,
        observedAt: 400,
        active: true,
      },
    });
    const ringingIdle = session("ring-idle", { agentType: "claude", runtimeState: "idle" });

    const threads = buildActivityThreads(sources({
      hosts: [host("h1", "host-a", [
        permissionSession, planSession, questionSession, choiceSession,
        bellWaitingSession, genericWaitingSession,
        oscPermissionSession, oscQuestionSession, oscPlanSession, oscChoiceSession,
        ringingIdle,
      ])],
      notes: { "bell-w": { bell: true }, "ring-idle": { bell: true } },
      botRows: [
        row({ key: "b-app", kind: "approval", approval: true, at: 10 }),
        row({ key: "b-plan", kind: "plan", approval: false, at: 11 }),
        row({ key: "b-q", kind: "question", approval: false, at: 12 }),
        row({ key: "b-choice", kind: "choice", approval: false, at: 13 }),
        row({ key: "b-item", kind: "item", approval: false, at: 14 }),
      ],
      accessRequests: [{
        id: "acc-1", botId: "b1", botName: "Bot", source: "slack", host: "T1", login: "U1", name: "Alex",
        place: "#dev", url: null, excerpt: "hi", held: 1, state: "waiting", createdAt: 20, decidedAt: null,
      }],
    }));

    const byKey = new Map(threads.map((thread) => [thread.key, thread]));
    expect(byKey.get("session:perm-s")?.waitingKind).toBe("approval");
    expect(byKey.get("session:plan-s")?.waitingKind).toBe("plan");
    expect(byKey.get("session:q-s")?.waitingKind).toBe("question");
    expect(byKey.get("session:choice-s")?.waitingKind).toBe("choice");
    expect(byKey.get("session:bell-w")?.waitingKind).toBe("bell");
    expect(byKey.get("session:gen-w")?.waitingKind).toBe("generic");
    expect(byKey.get("session:osc-perm")?.waitingKind).toBe("approval");
    expect(byKey.get("session:osc-q")?.waitingKind).toBe("question");
    expect(byKey.get("session:osc-plan")?.waitingKind).toBe("plan");
    expect(byKey.get("session:osc-choice")?.waitingKind).toBe("choice");
    expect(byKey.get("session:ring-idle")?.waitingKind).toBe("bell");
    expect(byKey.get("bot:b-app")?.waitingKind).toBe("approval");
    expect(byKey.get("bot:b-plan")?.waitingKind).toBe("plan");
    expect(byKey.get("bot:b-q")?.waitingKind).toBe("question");
    expect(byKey.get("bot:b-choice")?.waitingKind).toBe("choice");
    expect(byKey.get("bot:b-item")?.waitingKind).toBe("generic");
    expect(byKey.get("access:acc-1")?.waitingKind).toBe("approval");
  });
});

it("incrementally projects session events with the same duplicate titles and tie order as the complete inbox", () => {
  const catalog = sources({ hosts: [host("h1", "Mac", [
    session("a", { displayName: "same" }), session("b", { displayName: "same", agentType: "codex" }),
    hooked("c", "working", 1, "Start"),
  ])] });
  const select = createSessionThreadSelector(catalog);
  const verify = (inputs: Parameters<typeof select>[0]) => {
    const actual = select(inputs);
    const full = buildActivityThreads({
      ...catalog, ...inputs, hosts: catalog.hosts.map(h => ({
        ...h, sessions: h.sessions.map(s => withTerminalActivity(withTerminalActivity(s, inputs.runtimes[s.id]), inputs.reported?.[s.id])),
      })),
    });
    expect(actual).toEqual(full);
    return actual.find(t => t.key === "session:c");
  };
  const idle = { marks: noActivityMarks, unreadCompleted: new Set<string>(), runtimes: {} };
  const stable = verify(idle);
  expect(stable).toBeDefined();
  expect(verify({ ...idle, runtimes: { a: "working" } })).toBe(stable);
  const done = { ...idle, runtimes: { a: "completed" as const }, completions: { a: 123 }, unreadCompleted: new Set(["a"]) };
  expect(verify(done)).toBe(stable);
  expect(verify({ ...done, marks: marks({ reads: { "session:a": "t:123" } }) })).toBe(stable);
  expect(verify({ ...done, reported: { a: "working" }, notes: { b: { bellAt: 900, bell: true } } })).toBe(stable);
  expect(verify(idle)).toBe(stable);
});
