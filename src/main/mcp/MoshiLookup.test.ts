import { expect, it, vi } from "vitest";
import type { AppSnapshot, HostRecord, SessionRecord } from "../../shared/contracts";
import { BotRepository } from "../bots/BotRepository";
import { CoreDatabase } from "../core/database";
import { ExecutionStore } from "../executions/ExecutionStore";
import { MoshiLookup } from "./MoshiLookup";

it.each(["codex", "agy", "unknown"] as const)("skips local lookups for %s cloud sessions, including task overviews", async (provider) => {
  const core = new CoreDatabase(":memory:");
  try {
    const host = { id: "mac", displayName: "Mac" } as HostRecord;
    const session: SessionRecord = {
      id: "s", hostId: host.id, provider: "moshi", remoteSessionId: "s", runtimeState: "idle",
      agentType: provider === "agy" ? "antigravity" : "codex", cloud: { provider },
    };
    const capture = vi.fn(async () => "local screen");
    const agentChat = vi.fn(async () => ({ available: false as const, reason: "local record" }));
    const lookup = new MoshiLookup({
      bots: new BotRepository(core), store: new ExecutionStore(core), capture, agentChat,
      snapshot: () => ({
        language: "en", stages: [],
        hosts: [{ host, runtimeState: "online", sessions: [session] }],
        tasks: [{ id: "t", title: "Task", sessionId: session.id, checklist: [], stage: "todo", priority: "low", createdAt: "", updatedAt: "" }],
      }),
    });
    const reason = "Cloud sessions do not have local transcript files";
    expect(lookup.listSessions()).toContain(reason);
    await expect(lookup.readAgentChat({ sessionId: session.id, query: "abc", before: `1.${"a".repeat(64)}` })).resolves.toContain(reason);
    await expect(lookup.readSession({ sessionId: session.id })).resolves.toContain(reason);
    await expect(lookup.tasksOverview({ tasks: ["t"] })).resolves.toContain(reason);
    expect(agentChat).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
  } finally {
    core.close();
  }
});

it("checks all supplied scope fields before reading messages or opening session data", async () => {
  const core = new CoreDatabase(":memory:");
  try {
    const bots = new BotRepository(core);
    const store = new ExecutionStore(core);
    const create = (name: string) => bots.createBot({ name, avatar: "🤖", avatarKind: "emoji", responsibility: "test", environment: "local" });
    const projectA = create("Project A");
    const projectB = create("Project B");
    const local = { id: "local", displayName: "local" } as HostRecord;
    const remote = { id: "remote", displayName: "remote" } as HostRecord;
    const session = (id: string, hostId: string, cwd?: string): SessionRecord => ({
      id, hostId, cwd, provider: "tmux", remoteSessionId: id, runtimeState: "idle", agentType: "codex",
    });
    const sessions = [
      session("a", local.id, "/projects/a/src"),
      session("b", local.id, "/projects/ab"),
      session("unlinked", local.id, "/projects/a"),
      session("unknown-cwd", local.id),
      session("r", remote.id, "/projects/a"),
    ];
    bots.setConversationOptions(projectA.conversation.id, {
      workspace: { kind: "project", hostId: local.id, path: "/projects/a" },
      linkedTargets: sessions.filter(({ id }) => id !== "unlinked").map(({ id, hostId }) => ({ hostId, sessionId: id })),
    });
    bots.setConversationOptions(projectB.conversation.id, { workspace: { kind: "project", hostId: local.id, path: "/projects/ab" } });
    bots.appendMessage({ conversationId: projectA.conversation.id, sender: "me", text: "needle in project A" });
    bots.appendMessage({ conversationId: projectB.conversation.id, sender: "me", text: "needle in project B" });
    const capture = vi.fn(async () => "screen content");
    const agentChat = vi.fn(async () => ({ available: false as const, reason: "test" }));
    const lookup = new MoshiLookup({
      bots, store, capture, agentChat,
      snapshot: (): AppSnapshot => ({
        language: "en", tasks: [], stages: [],
        hosts: [local, remote].map((host) => ({ host, runtimeState: "online", sessions: sessions.filter((entry) => entry.hostId === host.id) })),
      }),
    });
    const scope = { conversationId: projectA.conversation.id, botId: projectA.bot.id, workspacePath: "/projects/a", hostId: local.id };

    expect(lookup.readConversation({ conversationId: projectA.conversation.id }, scope)).toContain("needle in project A");
    expect(lookup.readConversation({ conversationId: projectA.conversation.id }, { ...scope, botId: projectB.bot.id })).toContain("没有对话");
    expect(lookup.readConversation({ conversationId: projectB.conversation.id }, scope)).toContain("没有对话");
    expect(lookup.readConversation({ conversationId: projectB.conversation.id }, { workspacePath: scope.workspacePath })).toContain("没有对话");
    expect(lookup.searchMessages({ query: "needle", limit: 1 }, scope)).toContain("needle in project A");
    expect(lookup.searchMessages({ query: "needle" }, scope)).not.toContain("needle in project B");
    expect(lookup.listSessions(scope)).toContain("[a]");
    for (const id of ["b", "r", "unlinked", "unknown-cwd"]) {
      expect(lookup.listSessions(scope)).not.toContain(`[${id}]`);
      await expect(lookup.readSession({ sessionId: id }, scope)).resolves.toContain("没有会话");
      await expect(lookup.readAgentChat({ sessionId: id }, scope)).resolves.toContain("没有会话");
    }
    expect(capture).not.toHaveBeenCalled();
    expect(agentChat).not.toHaveBeenCalled();
    await expect(lookup.readSession({ sessionId: "a" }, scope)).resolves.toContain("screen content");
    await lookup.readAgentChat({ sessionId: "a" }, scope);
    expect(capture).toHaveBeenCalledExactlyOnceWith(local, sessions[0], 80);
    expect(agentChat).toHaveBeenCalledExactlyOnceWith(local, sessions[0], {});
  } finally {
    core.close();
  }
});
