import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AppSnapshot, CreateSessionInput } from "../../shared/contracts";
import type { StructuredChatSummary } from "../../shared/structured-chat";
import { coreHostId } from "../../shared/execution-contracts";
import { BotRepository } from "../bots/BotRepository";
import { CoreDatabase } from "../core/database";
import type { SupervisorOptions } from "../executions/BotSupervisor";
import { ExecutionStore } from "../executions/ExecutionStore";
import type { PluginService } from "../plugins/plugin-service";
import { LocalCommandRunner } from "../remote/local-runner";
import { SessionBackends } from "../sessions/SessionBackends";
import type { SessionBackend } from "../sessions/session-backend";
import { PausableBotSupervisor } from "./mobile-bot-runtime";
import { mobileEnvDoctorBridgeCommand } from "./mobile-env-doctor";
import { createMobileKnowledgeHandlers } from "./mobile-knowledge";
import { knowledgePluginKey, mobileKnowledgeDependencies } from "./mobile-knowledge-runtime";
import { MobileServer, mobileGuestLinkSecretsCommand, type MobileServerOptions } from "./mobile-server";
import { mobileHostServices } from "./mobile-session-chat";
import { MOBILE_PROTOCOL, mobileCommands, mobileProjectScope, mobileReadCommands, mobileSnapshot } from "./protocol";

it("keeps session metadata on protocol v1 reads and compaction on the existing authorized send route", () => {
  expect(MOBILE_PROTOCOL).toBe(1);
  expect(mobileReadCommands.has("mobile:session-chat")).toBe(true);
  expect(mobileCommands.has("mobile:session-chat-send")).toBe(true);
  expect(mobileReadCommands.has("mobile:session-chat-send")).toBe(false);
  expect(mobileCommands.has("mobile:session-chat-compact")).toBe(false);
});

describe("the phone's snapshot of daemon sessions", () => {
  it("projects only visible structured chats with stable IDs, display titles, prompts and state precedence", () => {
    const base: AppSnapshot = { hosts: [], tasks: [], stages: [], language: "zh-CN" };
    const chat: StructuredChatSummary = {
      id: "a", hostId: "linux", agent: "codex", agentSessionId: "thread-123", accountId: "private",
      title: "raw", cwd: "/home/project", status: "waiting", prompt: { id: "p", kind: "permission", title: "Run" },
      createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-12-31T00:00:00Z",
      lastTurn: { status: "failed", endedAt: "2026-01-02T00:00:00Z" },
    };
    const archived = { ...chat, id: "hidden", archived: true };
    const { sessions } = mobileSnapshot(base, {
      structuredChats: [
        chat, archived, ...(["working", "starting", "unavailable", "idle"] as const).map((status) => ({ ...chat, id: status, status })),
        { ...chat, id: "new", title: "", status: "stopped", lastTurn: undefined, updatedAt: undefined, prompt: undefined },
      ],
      chatTitleFor: (id) => id === "a" ? "  终端字体渲染交互实现交接梳理 " : undefined,
    });
    expect(sessions.map((row) => row.state)).toEqual(["waiting", "running", "running", "unavailable", "failed", "done"]);
    expect(sessions[0]).toEqual({
      id: "chat:a", chatID: "a", remoteSessionID: "chat:a", hostID: "linux", name: "raw", title: "终端字体渲染交互实现交接梳理",
      kind: "structured_chat", directory: chat.cwd, state: "waiting", agentType: "codex", agentSessionID: "thread-123",
      attentionType: "permission", pendingTool: "Run", lastActivityAt: chat.updatedAt,
    });
    expect(sessions.at(-1)).toMatchObject({ title: "project", name: "project", lastActivityAt: chat.createdAt });
    expect(mobileSnapshot(base)).toEqual(mobileSnapshot(base, { structuredChats: [] }));
  });

  it("exposes cloud provider and environment or project separately from the Cloud VM and private IDs", () => {
    const session = { provider: "moshi", hostId: "mac", remoteSessionId: "work", runtimeState: "idle" } as const;
    const project = { projectId: "cp_elo", projectName: "ELO", repo: "owner/ELO" };
    const snapshot: AppSnapshot = {
      tasks: [], stages: [], language: "zh-CN",
      hosts: [{
        host: { id: "mac", displayName: "Mac", address: "127.0.0.1", sshPort: 22, username: "me", authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "" },
        runtimeState: "online",
        sessions: [
          { ...session, id: "local" },
          { ...session, id: "codex", accountId: "private", cloud: { provider: "codex", envId: "env", threadId: "thread", ...project } },
          { ...session, id: "agy", cloud: { provider: "agy", requestedProject: "requested", confirmedProject: "confirmed", conversationId: "conversation", ...project } },
          { ...session, id: "pending", cloud: { provider: "agy", requestedProject: "requested" } },
          { ...session, id: "unknown", cloud: { provider: "unknown" } },
        ],
      }],
    };
    const workspace = mobileSnapshot(snapshot);
    expect(workspace).not.toHaveProperty("cloudProjects");
    const { sessions } = workspace;
    const metadata = { cloudProjectId: "cp_elo", cloudProjectName: "ELO", cloudRepo: "owner/ELO" };
    expect(sessions.map((item) => Object.fromEntries(Object.entries(item).filter(([key]) => key.startsWith("cloud"))))).toEqual([
      {}, { cloudProvider: "codex", cloudEnvId: "env", ...metadata }, { cloudProvider: "agy", cloudProject: "confirmed", ...metadata },
      { cloudProvider: "agy", cloudProject: "requested" }, { cloudProvider: "unknown" },
    ]);
    for (const item of sessions) {
      for (const field of ["environmentKind", "accountId", "cloud", "threadId", "conversationId"]) expect(item).not.toHaveProperty(field);
    }
  });

  it("includes the shared cloud project list only when supplied and keeps it out of project-scoped snapshots", () => {
    const snapshot: AppSnapshot = { hosts: [], tasks: [], stages: [], language: "zh-CN" };
    const cloudProjects = [{
      id: "cp_elo", name: "ELO", repo: "owner/ELO", codexEnvId: "env", agyProject: "elo-remote",
      createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    }];
    const workspace = mobileSnapshot(snapshot, { cloudProjects });
    expect(workspace.cloudProjects).toEqual(cloudProjects);
    expect(mobileSnapshot(snapshot, { cloudProjects: [] }).cloudProjects).toEqual([]);
    expect(mobileProjectScope(workspace, []).workspace).not.toHaveProperty("cloudProjects");
  });

  it("reports a daemon (moshi) session as a tmux one, so the iOS app needs no change", () => {
    const snapshot = {
      tasks: [], stages: [], language: "zh-CN",
      hosts: [{
        host: { id: "mac", displayName: "本机", address: "127.0.0.1", sshPort: 22, username: "me", authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "" },
        runtimeState: "online",
        sessions: [
          {
            id: "m", provider: "moshi", hostId: "mac", remoteSessionId: "work", tmuxPane: "work", runtimeState: "waiting",
            agentType: "antigravity", attentionType: "question", pendingTool: "Ask",
            preview: "  Awaiting the next step  ", lastActivityAt: "2026-12-01T10:00:00.000Z",
            programStatus: { state: "blocked", kind: "auth", message: "Sign in", observedAt: 0 },
            subagents: [{ id: "a", state: "working" }, { id: "b", state: "waiting" }, { id: "c", state: "done" }],
            hookState: { event: "Notification" },
          },
          { id: "s", provider: "shell", hostId: "mac", remoteSessionId: "shell:1", runtimeState: "ready" },
        ],
      }],
    } as unknown as AppSnapshot;
    const { hosts, sessions } = mobileSnapshot(snapshot, (host) => host.address === "127.0.0.1");
    expect(hosts[0]?.isLocal).toBe(true);
    expect(sessions.map((item) => [item.id, item.kind, item.pane])).toEqual([["m", "tmux", "work"], ["s", "shell", undefined]]);
    expect(sessions[0]).toMatchObject({
      agentType: "antigravity", attentionType: "question", pendingTool: "Ask", preview: "Awaiting the next step",
      lastActivityAt: "2026-12-01T10:00:00.000Z", subagentCount: 2, programStatusLabel: "Sign in",
      programStatusState: "blocked", programStatusKind: "auth", hookEvent: "Notification",
    });
    expect(JSON.parse(JSON.stringify(sessions[1]))).not.toHaveProperty("agentType");
  });

  it("attaches trimmed semantic titles from sessionTitleFor without overwriting raw session names", () => {
    const snapshot = {
      tasks: [], stages: [], language: "zh-CN",
      hosts: [{
        host: { id: "mac", displayName: "本机", address: "127.0.0.1", sshPort: 22, username: "me", authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "" },
        runtimeState: "online",
        sessions: [
          { id: "m", provider: "moshi", hostId: "mac", remoteSessionId: "ELO-c092361f", displayName: "ELO-c092361f", runtimeState: "idle" },
          { id: "s", provider: "shell", hostId: "mac", remoteSessionId: "shell:1", runtimeState: "ready" },
        ],
      }],
    } as unknown as AppSnapshot;
    const titles = new Map<string, string>([
      ["m", "  修复 iOS 侧边栏会话标题  "],
      ["s", "   "],
    ]);
    const { sessions } = mobileSnapshot(snapshot, () => true, undefined, (id) => titles.get(id));
    expect(sessions[0]).toMatchObject({ id: "m", name: "ELO-c092361f", title: "修复 iOS 侧边栏会话标题" });
    expect(sessions[1]).toMatchObject({ id: "s", name: "shell:1" });
    expect(sessions[1]).not.toHaveProperty("title");
    snapshot.hosts[0].sessions[0].agentType = "agy";
    const projected = mobileSnapshot(snapshot, {
      sessionTitleFor: (id) => titles.get(id),
      sessionConversationIdFor: (id) => id === "m" ? " native-1 " : " ",
    });
    expect(projected.sessions[0]).toMatchObject({ agentType: "antigravity", agentSessionID: "native-1", title: sessions[0].title });
    expect(projected.sessions[1]).not.toHaveProperty("agentSessionID");
  });
});

describe("mobile project scope", () => {
  const snapshot = {
    hosts: [{ id: "local", isLocal: true }, { id: "ssh-host", isLocal: false }],
    sessions: [
      { id: "local-session", hostID: "local", directory: "/srv/app" },
      { id: "ssh-session", hostID: "ssh-host", directory: "/srv/app/sub" },
    ],
  };

  it.each([
    ["ssh-host::/srv/app", "ssh-host", "ssh-session"],
    ["local::/srv/app", "local", "local-session"],
    ["/srv/app", "local", "local-session"],
  ])("binds %s to %s", (id, hostId, sessionId) => {
    const { roots, workspace } = mobileProjectScope(snapshot, [id]);
    expect(roots).toEqual([{ hostId, path: "/srv/app" }]);
    expect(workspace.hosts.map((host) => host.id)).toEqual([hostId]);
    expect(workspace.sessions.map((session) => session.id)).toEqual([sessionId]);
  });

  it.each([
    "unknown::/srv/app", "::/srv/app", "ssh-host::", "ssh-host::srv/app", "ssh-host::/srv/../app",
    "ssh-host::/srv/a\u0000pp", "/srv/../app", "",
  ])("drops invalid ID %j without calling the opaque resolver", (id) => {
    const resolve = vi.fn(() => ({ hostId: "local", path: "/srv/app" }));
    const { roots, workspace } = mobileProjectScope(snapshot, [id], resolve);
    expect(roots).toEqual([]);
    expect(workspace.sessions).toEqual([]);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("uses the resolver only for registered IDs and validates each resolved root", () => {
    const projects = new Map([
      ["registered", { hostId: "ssh-host", path: "/srv/app" }],
      ["removed", { hostId: "gone", path: "/srv/app" }],
      ["malformed", { hostId: "local", path: "/srv/../app" }],
    ]);
    const resolve = vi.fn((id: string) => projects.get(id));
    expect(mobileProjectScope(snapshot, ["registered"], resolve).roots).toEqual([{ hostId: "ssh-host", path: "/srv/app" }]);
    expect(mobileProjectScope(snapshot, ["removed", "malformed", "unknown"], resolve).roots).toEqual([]);
    expect(mobileProjectScope(snapshot, ["registered"]).roots).toEqual([]);
    expect(mobileProjectScope(snapshot, [], resolve).roots).toEqual([]);
  });
});

it("allows the mobile inbox, settings, and tracker commands with the correct read or write access", () => {
  const reads = [
    "mobile:activity-preview", "mobile:ai-settings-get", "mobile:plugin-model-catalog",
    "mobile:agent-defaults-get", "mobile:worktree-cleanup-scan", "mobile:notification-prefs-get",
    "mobile:tracker-sources", "mobile:tracker-items",
  ];
  const writes = [
    "mobile:ai-summary-settings-save", "mobile:plugin-model-save", "mobile:claude-usage-polling-set",
    "mobile:agent-defaults-save", "mobile:worktree-cleanup-delete", "mobile:notification-prefs-save",
  ];
  for (const command of [...reads, ...writes]) {
    expect(mobileCommands.has(command), command).toBe(true);
    expect(mobileReadCommands.has(command), command).toBe(reads.includes(command));
  }
});

it.each([
  ["mobile:bot-control-get", true],
  ["mobile:git-defaults-get", true],
  ["mobile:knowledge-status", true],
  ["mobile:knowledge-pending", true],
  ["mobile:knowledge-search", true],
  ["mobile:knowledge-entry", true],
  ["mobile:plugins-list", true],
  ["mobile:runtime-controls-get", true],
  ["mobile:pr-watch-list", true],
  ["mobile:bot-control-save", false],
  ["mobile:bot-pause-all", false],
  ["mobile:git-defaults-save", false],
  ["mobile:knowledge-review", false],
  ["mobile:knowledge-generate-report", false],
  ["mobile:plugin-restart-worker", false],
  ["mobile:plugin-toggle", false],
  ["mobile:account-failover-set", false],
  ["mobile:session-title-set", false],
  ["mobile:hibernation-policy-save", false],
  ["mobile:cloud-vm-action", false],
  ["cloud-projects:list", true],
  ["cloud-projects:save", false],
  ["cloud-projects:delete", false],
  ["mobile:pr-watch-upsert", false],
  ["mobile:pr-watch-remove", false],
  ["mobile:pr-distill", false],
  ["mobile:session-chat-interrupt", false],
] as const)("allows %s with read-only access set to %s", (command, readOnly) => {
  expect(mobileCommands.has(command)).toBe(true);
  expect(mobileReadCommands.has(command)).toBe(readOnly);
});

it("keeps the Rust mobile firewall and TypeScript read/write classifications in sync", async () => {
  const firewall = await readFile(new URL("../../../crates/elo-mobile/src/firewall.rs", import.meta.url), "utf8");
  const commands = [...firewall.matchAll(/"([^"\n]+)"\s*=>\s*(true|false)/gu)];
  expect(commands.map(([, name]) => name).sort()).toEqual([...mobileCommands].sort());
  expect(commands.filter(([, , read]) => read === "true").map(([, name]) => name).sort()).toEqual([...mobileReadCommands].sort());
});

it("keeps Swift and TypeScript mobile read commands in sync", async () => {
  const macClient = await readFile(new URL("../../../ios/Packages/MoshiCore/Sources/MoshiCore/MacClient.swift", import.meta.url), "utf8");
  const swiftReads = macClient.split("private static let readCommands: Set<String> = [")[1]?.split("\n    ]")[0] ?? "";
  // iOS also asks a direct Core for its chat-host health. This read is
  // registered by the Rust gateway, outside the shared command firewall.
  const gateway = await readFile(new URL("../../../crates/elo-mobile/src/server.rs", import.meta.url), "utf8");
  expect(gateway).toMatch(/\("mobile:server-info",\s*Domain::Environment,\s*true\)/u);
  expect([...swiftReads.matchAll(/"([^"\n]+)"/gu)].map(([, name]) => name).sort())
    .toEqual([...mobileReadCommands, "mobile:server-info"].sort());
});

it("pauses live Bot transitions and resumes only executions paused by the global control", async () => {
  const core = new CoreDatabase(":memory:");
  const bots = new BotRepository(core);
  const store = new ExecutionStore(core);
  const { bot, conversation } = bots.createBot({ name: "Bot", avatar: "fox", avatarKind: "animal", responsibility: "Review", environment: "Mac" });
  const host = vi.fn(() => undefined);
  const options: SupervisorOptions = {
    store, bots, hosts: { host, session: () => undefined },
    // The paused supervisor must never reach the terminal or the brain.
    terminal: {} as SupervisorOptions["terminal"], brain: {} as SupervisorOptions["brain"], checks: { runCheck: vi.fn() },
  };
  let savedPause = false;
  const resumeRustExecution = vi.fn(async (_id: string) => {});
  const openSupervisor = () => new PausableBotSupervisor(options, {
    paused: savedPause,
    save: (paused) => { savedPause = paused; },
    resumeRustExecution,
  });
  const supervisor = openSupervisor();
  const queue = () => store.create({ botId: bot.id, conversationId: conversation.id, hostId: coreHostId, target: "work", goal: "Review changes" });
  const running = queue();
  const manual = queue();
  const queued = queue();
  const rust = queue();
  try {
    store.transition(running.id, "understanding");
    store.transition(manual.id, "understanding");
    supervisor.pause(manual.id);
    store.transition(rust.id, "understanding");
    store.event(rust.id, "state_changed", { to: "understanding" });

    supervisor.setPausedAll(true);
    await supervisor.tick();
    expect(host).not.toHaveBeenCalled();
    expect(store.get(running.id)).toMatchObject({ state: "waiting_user", waitingFor: "paused" });
    expect(store.get(queued.id)?.state).toBe("queued");

    // Model a queued execution becoming runnable after an already-started pass returns.
    store.transition(queued.id, "understanding");
    await Promise.resolve();
    expect(store.get(queued.id)).toMatchObject({ state: "waiting_user", waitingFor: "paused" });

    expect(savedPause).toBe(true);
    await supervisor.stop();
    const restarted = openSupervisor();
    expect(restarted.pausedAll).toBe(true);
    await expect(restarted.confirmPlan(running.id)).rejects.toThrow();
    restarted.setPausedAll(false);
    expect(savedPause).toBe(false);
    expect(store.get(running.id)?.state).toBe("understanding");
    expect(store.get(queued.id)?.state).toBe("understanding");
    expect(store.get(manual.id)).toMatchObject({ state: "waiting_user", waitingFor: "paused" });
    expect(store.get(rust.id)).toMatchObject({ state: "waiting_user", waitingFor: "paused" });
    expect(resumeRustExecution).toHaveBeenCalledExactlyOnceWith(rust.id);
  } finally {
    core.close();
  }
});

it("routes mobile knowledge requests through the bundled worker and handles an unavailable worker", async () => {
  const date = "2026-12-12T04:00:00.000Z";
  const updated = Date.parse(date);
  const report = { title: "Work Report", body: "Completed a backup.", updated };
  const draftId = "b65164df-de30-4ac1-a9a2-71a337ff9b79";
  const draft = { id: draftId, kind: "experience", title: "Backup draft", tags: [], body: "Check the backup.", origin: "mcp",
    createdAt: updated, updatedAt: updated, revision: 7, bodyTruncated: false };
  const plugin = { enabled: true, hasWorker: true, workerState: "stopped" as "stopped" | "running", badge: 1 };
  const executeHostCall = vi.fn<PluginService["executeHostCall"]>(async (_key, _surface, _method, params) => {
    const { name, input } = params as { name: string; input: { kind?: string } };
    plugin.workerState = "running";
    switch (name) {
      case "knowledge.list": return { ok: true, value: input.kind === "report" ? { total: 1, entries: [report] } : { total: 4, entries: [] } };
      case "knowledge.get": return { ok: true, value: { entry: report } };
      case "pending.get": return { ok: true, value: { item: draft } };
      case "search": return { ok: true, value: { knowledge: [
        { id: `draft:${draftId}`, kind: draft.kind, title: draft.title, tags: [], snippet: draft.body, updated, isPending: true },
      ] } };
      case "pending.reject": return { ok: true, value: { ok: true } };
      default: throw new Error(`Unexpected request ${name}`);
    }
  });
  const invokeCommand = vi.fn<PluginService["invokeCommand"]>(async () => ({ id: "reports/daily/2026/2026-12-12" }));
  const knowledge = createMobileKnowledgeHandlers(mobileKnowledgeDependencies(
    { executeHostCall, invokeCommand }, () => plugin, () => [],
  ));
  await expect(knowledge.status()).resolves.toMatchObject({
    available: true, workerRunning: true, pendingCount: 1, entryCount: 4, lastReportAt: date,
  });
  await expect(knowledge.search({ query: "backup", includeDrafts: true, limit: 3 })).resolves.toMatchObject({
    entries: [{ id: `draft:${draftId}`, status: "pending" }],
  });
  expect(executeHostCall).toHaveBeenCalledWith(knowledgePluginKey, "panel", "plugin.request", {
    name: "search", input: { query: "backup", scope: "knowledge", includeDrafts: true, limit: 3 },
  }, expect.any(AbortSignal));
  await expect(knowledge.entry({ id: `draft:${draftId}` })).resolves.toMatchObject({
    id: `draft:${draftId}`, body: draft.body, revision: 7,
  });
  await expect(knowledge.review({ id: "draft:b65164df-de30-4ac1-a9a2-71a337ff9b79", decision: "reject", expectedRevision: 7 })).resolves.toMatchObject({ ok: true, status: "rejected" });
  expect(executeHostCall).toHaveBeenCalledWith(knowledgePluginKey, "panel", "plugin.request", {
    name: "pending.reject", input: { id: "b65164df-de30-4ac1-a9a2-71a337ff9b79", expectedRevision: 7 }, timeoutMs: 100_000,
  }, expect.any(AbortSignal));
  await expect(knowledge.generateReport({ range: "7d" })).resolves.toEqual({
    ok: true, title: report.title, summary: report.body, generatedAt: date,
  });
  expect(invokeCommand).toHaveBeenCalledWith(knowledgePluginKey, "report.generate", { days: 7 });

  plugin.workerState = "stopped";
  executeHostCall.mockResolvedValue({ ok: false, code: "unavailable", error: "Worker stopped" });
  await expect(knowledge.status()).resolves.toMatchObject({ available: false, pluginEnabled: true, workerRunning: false });
  plugin.enabled = false;
  executeHostCall.mockClear();
  await expect(knowledge.status()).resolves.toMatchObject({ available: false, pluginEnabled: false });
  expect(executeHostCall).not.toHaveBeenCalled();
});

it("registers and advertises the Git and workspace commands and keeps mutations in the write path", async () => {
  const reads = [
    "remote-git:branches", "remote-git:pr-list", "remote-files:search", "remote-git:worktrees", "remote-git:issues",
    "remote-git:pr-comments", "remote-mcp:list", "remote-preview:ports", "mobile:diagnostics",
    "mobile:checkpoint-list", "mobile:session-image-thumb",
    "mobile:global-search", "mobile:thread-summary", "mobile:project-scripts",
    "mobile:artifacts-list", "mobile:notes-list", "mobile:cli-status", "mobile:env-doctor",
  ];
  const writes = [
    "remote-git:checkout", "remote-git:stage", "remote-git:discard", "remote-git:pr-merge",
    "remote-git:worktree-create", "remote-git:worktree-remove", "remote-mcp:toggle",
    "mobile:checkpoint-create", "mobile:checkpoint-diff", "mobile:checkpoint-restore", "remote-file:write",
    "mobile:notes-save", "mobile:notes-delete", "mobile:cli-update",
  ];
  const dataDirectory = await mkdtemp(join(tmpdir(), "moshi-mobile-protocol-"));
  const snapshot = () => ({ hosts: [] });
  const commands: MobileServerOptions["commands"] = new Map<string, (input: unknown) => unknown>([
    ["mobile:session-chat", (value) => value === mobileHostServices ? { snapshot, runner: { run: vi.fn() } } : undefined],
    [mobileEnvDoctorBridgeCommand, () => ({ updateCliTool: vi.fn() })],
  ]);
  const server = new MobileServer({ dataDirectory, name: "fixture", version: "test", snapshot, commands,
    terminal: { open: vi.fn(), ready: vi.fn(), write: vi.fn(), resize: vi.fn(), close: vi.fn(),
      onData: () => () => undefined, onExit: () => () => undefined } });
  try {
    await server.start();
    for (const name of [...reads, ...writes]) {
      expect(mobileCommands.has(name)).toBe(true);
      expect(mobileReadCommands.has(name)).toBe(reads.includes(name));
      expect(commands.has(name)).toBe(true);
    }
    expect(commands.get("mobile:diagnostics")?.({})).toMatchObject({
      hubVersion: "test", capabilities: expect.arrayContaining([...reads, ...writes]),
    });
    expect(commands.has("mobile:session-start")).toBe(false);
    expect(commands.has("mobile:session-handoff")).toBe(false);
    expect(commands.has("mobile:issue-thread-launch")).toBe(false);
  } finally {
    await server.stop();
    await rm(dataDirectory, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === "win32")("wires transcript, Git, script discovery, and both new agent launches through the mobile registry", async () => {
  const root = await mkdtemp(join(tmpdir(), "moshi-mobile-threads-"));
  const repo = join(await realpath(root), "project");
  const host = { id: "remote", displayName: "Dev host", address: "remote.example", sshPort: 22,
    username: "dev", authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "" } as const;
  const snapshot: AppSnapshot = { hosts: [{ host, runtimeState: "online", sessions: [
    { id: "source", hostId: host.id, provider: "tmux", remoteSessionId: "source", displayName: "Resolver work",
      cwd: repo, agentType: "claude", runtimeState: "ready" },
    { id: "offline", hostId: host.id, provider: "tmux", remoteSessionId: "offline", runtimeState: "disconnected" },
  ] }], tasks: [], stages: [], language: "zh-CN" };
  const capture = vi.fn(async () => "login shell ready");
  const typeCommand = vi.fn(async () => "sent");
  const backend = { id: "tmux", listSessions: async () => [],
    panes: async () => [{ paneId: "%8", currentCommand: "claude" }],
    resolveTarget: () => ({ paneId: "%8" }), capture, typeCommand,
  } as unknown as SessionBackend;
  const backends = new SessionBackends([backend]);
  const runner = new LocalCommandRunner();
  const readThreadTail = vi.fn((input: { sessionId: string }) => {
    if (input.sessionId === "offline") throw new Error("No agent in pane");
    return { available: true, agent: "claude", identity: "same-transcript", start: 60_000,
      events: [
        { id: "diagram", kind: "assistant", text: "```mermaid\ngraph TD; A-->B\n```" },
        { id: "answer", kind: "assistant", text: "Resolver tests passed" },
      ] };
  });
  const readChat = vi.fn((input: unknown) => {
    if (input === mobileHostServices) return { snapshot: () => snapshot, runner, backends, readThreadTail };
    return { available: true, agent: "claude", identity: "same-transcript", events: [
      { id: "task", kind: "user", text: "Repair the resolver" },
      { id: "old", kind: "assistant", text: "Resolver tests failed" },
    ] };
  });
  const inspect = vi.fn(() => ({ repositoryPath: repo, branch: "main", changes: [{ path: "src/resolver.ts" }] }));
  const createTerminal = vi.fn((input: unknown) => ({ name: (input as { name: string }).name, backend: "tmux" }));
  const saveSession = vi.fn((value: unknown) => {
    const input = value as CreateSessionInput;
    const id = `kept-${snapshot.hosts[0].sessions.length}`;
    snapshot.hosts[0].sessions.push({ id, hostId: input.hostId, provider: input.kind, displayName: input.name,
      remoteSessionId: input.tmuxTarget!, cwd: input.cwd, runtimeState: "ready" });
    return { ...snapshot, createdSessionId: id };
  });
  const commands: MobileServerOptions["commands"] = new Map<string, (value: unknown) => unknown>([
    ["mobile:session-chat", readChat], ["remote-git:inspect", inspect],
    ["tmux:create", createTerminal], ["session:create", saveSession],
  ]);
  const server = new MobileServer({ dataDirectory: root, name: "fixture", version: "test", snapshot: () => snapshot, commands,
    terminal: { open: vi.fn(), ready: vi.fn(), write: vi.fn(), resize: vi.fn(), close: vi.fn(),
      onData: () => () => undefined, onExit: () => () => undefined } });
  try {
    await mkdir(repo);
    await writeFile(join(repo, "package.json"), JSON.stringify({ scripts: { test: "vitest run" } }));
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
    git("init", "-b", "main");
    git("config", "core.hooksPath", "/dev/null");
    git("add", "package.json");
    git("-c", "user.name=Moshi Test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false", "commit", "-m", "Initial commit");
    await server.start();
    const writes = ["mobile:session-start", "mobile:session-handoff", "mobile:issue-thread-launch"];
    expect(commands.get("mobile:diagnostics")!({})).toMatchObject({ capabilities: expect.arrayContaining(writes) });
    for (const name of writes) {
      expect(mobileCommands.has(name)).toBe(true);
      expect(mobileReadCommands.has(name)).toBe(false);
    }
    await expect(commands.get("mobile:global-search")!({ query: "tests passed" })).resolves.toMatchObject({
      hits: [{ kind: "message", sessionId: "source", messageId: "answer", hostId: host.id }],
    });
    expect(readThreadTail).toHaveBeenCalledWith({ hostId: host.id, sessionId: "source" });
    await expect(commands.get("mobile:artifacts-list")!({ sessionId: "source" })).resolves.toMatchObject({
      sessionId: "source", artifacts: [{ kind: "mermaid", messageId: "diagram", content: "graph TD; A-->B" }],
    });
    await expect(commands.get("mobile:thread-summary")!({ sessionId: "source" })).resolves.toMatchObject({
      branch: "main", changedFiles: ["src/resolver.ts"], latestConclusion: "Resolver tests passed",
      summary: expect.stringContaining("## Initial task\nRepair the resolver"),
    });
    expect(readChat).toHaveBeenCalledWith({ hostId: host.id, sessionId: "source" });
    expect(inspect).toHaveBeenCalledWith({ hostId: host.id, directory: repo });
    await expect(commands.get("mobile:thread-summary")!({ sessionId: "offline" })).resolves.toMatchObject({ latestConclusion: "" });
    await expect(commands.get("mobile:project-scripts")!({ hostId: host.id, directory: repo })).resolves.toMatchObject({
      scripts: [{ name: "test", source: "package.json" }],
    });
    await expect(commands.get("mobile:session-handoff")!({ sessionId: "source" })).resolves.toMatchObject({ sessionId: "kept-2" });
    expect(createTerminal).toHaveBeenLastCalledWith(expect.objectContaining({ hostId: host.id, cwd: repo, exclusive: true }));
    expect(saveSession).toHaveBeenLastCalledWith(expect.objectContaining({ name: "Resolver work (handoff)", agentType: "claude" }));
    expect(typeCommand).toHaveBeenLastCalledWith(host, "%8", expect.stringContaining("Resolver tests passed"), expect.anything());
    const worktree = join(repo, "../project-fix-issue-42");
    const issue = { hostId: host.id, directory: repo, kind: "issue", number: 42, title: "Refresh the resolver", createWorktree: true };
    const launchIssue = commands.get("mobile:issue-thread-launch")!;
    await expect(launchIssue({ ...issue, agentType: "shell" })).rejects.toThrow("Unknown terminal agent");
    await expect(launchIssue(issue)).resolves.toMatchObject({ sessionId: "kept-3", directory: worktree, branch: "fix/issue-42" });
    expect(createTerminal).toHaveBeenLastCalledWith(expect.objectContaining({ hostId: host.id, cwd: worktree, exclusive: true }));
    expect(saveSession).toHaveBeenLastCalledWith(expect.objectContaining({ name: "Issue #42", agentType: "codex" }));
    expect(typeCommand).toHaveBeenLastCalledWith(host, "%8", expect.stringContaining("Refresh the resolver"), expect.anything());
    typeCommand.mockResolvedValue("busy");
    await expect(launchIssue(issue)).resolves.toMatchObject({ sessionId: "kept-4", directory: worktree, branch: "fix/issue-42",
      launchError: expect.stringContaining("did not send the first message"),
    });
  } finally {
    await server.stop();
    await rm(root, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === "win32")("dispatches mobile commands and enforces guest and device authorization over HTTPS", async () => {
  const root = await mkdtemp(join(tmpdir(), "moshi-mobile-http-"));
  const certificate = join(root, "cert.pem"), key = join(root, "key.pem");
  let server: MobileServer | undefined;
  function call<T>(url: string, body?: object, token?: string, options?: { method?: string; origin?: string }): Promise<{ status: number; body: T }> {
    return new Promise((resolve, reject) => {
      const req = request(url, { rejectUnauthorized: false, method: options?.method ?? (body ? "POST" : "GET"), headers: {
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...(token ? { Authorization: "Bearer " + token } : {}),
        ...(options?.origin ? { Origin: options.origin } : {}),
      } }, (res) => {
        let data = "";
        res.setEncoding("utf8").on("data", (chunk: string) => { data += chunk; });
        res.on("end", () => resolve({ status: res.statusCode!, body: (data ? JSON.parse(data) : undefined) as T }));
        res.on("error", reject);
      });
      req.on("error", reject);
      req.end(body ? JSON.stringify(body) : undefined);
    });
  }
  try {
    execFileSync("/usr/bin/openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=Moshi Test",
      "-keyout", key, "-out", certificate], { stdio: "ignore" });
    const snapshot = { hosts: [] };
    const guestTarget = { hostId: "mac", sessionId: "guest-session" };
    const guestSession = { id: guestTarget.sessionId, displayName: "Shared session" };
    const guestHost = { host: { id: guestTarget.hostId }, sessions: [guestSession] };
    let guestSessionLive = true;
    let guestTranscript = "live-record";
    const guestProviderSecret = "opaque-test-key-value";
    const readThreadTail = vi.fn(async () => ({ available: true, identity: guestTranscript, events: [
      { id: "u1", kind: "user", text: "hello", at: "2026-12-14T06:00:00.500Z" },
      { id: "a1", kind: "assistant", text: guestProviderSecret },
      { id: "t1", kind: "tool", text: "private tool output" },
    ] }));
    const sendChat = vi.fn(async () => ({ sent: true }));
    const usageStats = vi.fn((input: unknown) => input);
    const trackerSources = vi.fn(() => ({ detectedProvider: null, sources: [] }));
    const trackerItems = vi.fn(() => ({ provider: "linear", sourceLabel: "Linear", items: [] }));
    const tools = [{ id: "codex", name: "Codex", installed: true, updateAvailable: true }];
    const updateCliTool = vi.fn(async (toolId: string) => ({ ok: true, toolId, message: "Updated" }));
    const readFileCommand = async (input: unknown) => {
      const { path } = input as { path: string };
      const bytes = await readFile(path);
      return { kind: "text", path, content: new TextDecoder().decode(bytes), size: bytes.length };
    };
    const commands = new Map<string, (input: unknown) => unknown>([
      ["mobile:usage-stats", usageStats],
      ["mobile:tracker-sources", trackerSources],
      ["mobile:tracker-items", trackerItems],
      [mobileEnvDoctorBridgeCommand, () => ({
        checkCliStatus: async () => tools, updateCliTool, getRelayConnected: async () => true,
      })],
      ["mobile:session-chat", (value) => value === mobileHostServices
        ? { snapshot: () => ({ hosts: guestSessionLive ? [guestHost] : [] }), runner: { run: vi.fn() }, readThreadTail }
        : { available: true, events: [], state: "idle", identity: "live-record", sequence: 4 }],
      ["mobile:session-chat-send", sendChat],
      [mobileGuestLinkSecretsCommand, () => [guestProviderSecret]],
      ["remote-file:read", readFileCommand],
    ]);
    server = new MobileServer({
      dataDirectory: root, address: "127.0.0.1", port: 0, version: "test", name: "Test Mac",
      certificate: await readFile(certificate, "utf8"), privateKey: await readFile(key, "utf8"),
      snapshot: () => snapshot, commands,
      terminal: { open: vi.fn(), ready: vi.fn(), write: vi.fn(), resize: vi.fn(), close: vi.fn(), onData: () => () => {}, onExit: () => () => {} },
    });
    await server.start();
    const url = server.url, code = new URL(server.createPairing()).searchParams.get("code");
    const pair = await call<{ token: string }>(url + "/v1/pair", { code, name: "Test phone" });
    expect(pair.status).toBe(200);
    const token = pair.body.token;
    expect(await call(url + "/v1/command", { command: "mobile:thread-summary", input: { sessionId: "missing" } }, token))
      .toMatchObject({ status: 404, body: { code: "session_missing" } });
    const response = await call<{ capabilities: string[] }>(url + "/v1/snapshot", undefined, token);
    expect(response.body.capabilities).toEqual(expect.arrayContaining(["remote-git:worktrees", "mobile:diagnostics", "mobile:usage-stats", "remote-mcp:toggle"]));
    expect(mobileReadCommands.has("mobile:usage-stats")).toBe(true);
    const statsQuery = { range: "7d", force: true };
    expect(await call(url + "/v1/command", { command: "mobile:usage-stats", input: statsQuery }, token)).toMatchObject({
      status: 200, body: { result: statsQuery },
    });
    expect(usageStats).toHaveBeenCalledWith(statsQuery);
    const diagnostics = await call(url + "/v1/command", { command: "mobile:diagnostics", input: {} }, token);
    expect(diagnostics).toMatchObject({ status: 200, body: {
      result: { hubVersion: "test", capabilities: response.body.capabilities }, workspace: snapshot,
      sync: { instanceID: expect.any(String), revision: expect.any(Number) },
    } });
    expect(response.body.capabilities).toEqual(expect.arrayContaining([
      "mobile:artifacts-list", "mobile:notes-list", "mobile:notes-save", "mobile:notes-delete",
      "mobile:cli-status", "mobile:cli-update", "mobile:env-doctor",
    ]));
    expect(response.body.capabilities).not.toContain(mobileEnvDoctorBridgeCommand);
    expect(await call(url + "/v1/command", { command: mobileEnvDoctorBridgeCommand }, token)).toMatchObject({ status: 404 });
    expect(await call(url + "/v1/command", { command: "mobile:cli-status" }, token)).toMatchObject({
      status: 200, body: { result: { tools, checkedAt: expect.any(Number) } },
    });
    const update = { command: "mobile:cli-update", input: { toolId: "codex" } };
    expect(await call(url + "/v1/command", update, token)).toMatchObject({ status: 400 });
    expect(await call(url + "/v1/command", { ...update, requestId: "update-codex" })).toMatchObject({ status: 401 });
    const updateRequest = { ...update, requestId: "update-codex" };
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await call(url + "/v1/command", updateRequest, token)).toMatchObject({
        status: 200, body: { result: { ok: true, toolId: "codex" } },
      });
    }
    expect(updateCliTool).toHaveBeenCalledExactlyOnceWith("codex");
    const save = { command: "mobile:notes-save", input: { projectPath: root, title: "Plan", content: "Run the mobile suite" } };
    expect(await call(url + "/v1/command", save, token)).toMatchObject({ status: 400 });
    const saved = await call<{ result: { note: { id: string } } }>(url + "/v1/command", { ...save, requestId: "save-plan" }, token);
    expect(saved).toMatchObject({ status: 200, body: { result: { note: { title: "Plan", id: expect.any(String) } } } });
    const list = { command: "mobile:notes-list", input: { projectPath: root } };
    expect(await call(url + "/v1/command", list, token)).toMatchObject({
      status: 200, body: { result: { notes: [saved.body.result.note] } },
    });
    const { id } = saved.body.result.note;
    expect(await call(url + "/v1/command", { command: "mobile:notes-delete", requestId: "delete-plan", input: { id } }, token))
      .toMatchObject({ status: 200, body: { result: { deleted: true, id } } });
    expect(await call(url + "/v1/command", list, token)).toMatchObject({ status: 200, body: { result: { notes: [] } } });
    const toggle = { command: "remote-mcp:toggle", input: { id: "example", source: "project", projectPath: root, enabled: false } };
    expect((await call(url + "/v1/command", toggle, token)).status).toBe(400);
    expect(await call(url + "/v1/command", { ...toggle, requestId: "missing-config" }, token)).toMatchObject({
      status: 200, body: { result: { ok: false, error: expect.stringMatching(/file was not found/u) }, workspace: snapshot },
    });
    const mcpConfig = JSON.stringify({ mcpServers: { example: { command: "fixture" } } });
    await writeFile(join(root, ".mcp.json"), mcpConfig);
    expect(await call(url + "/v1/command", { ...toggle, requestId: "disable-project-server" }, token))
      .toMatchObject({ status: 200, body: { result: { ok: true } } });
    expect(JSON.parse(await readFile(join(root, ".claude/settings.local.json"), "utf8")))
      .toEqual({ disabledMcpjsonServers: ["example"] });
    expect(await readFile(join(root, ".mcp.json"), "utf8")).toBe(mcpConfig);
    expect(await call(url + "/v1/command", { command: "remote-git:issues", input: { path: root, state: "invalid" } }, token))
      .toMatchObject({ status: 400, body: { error: "Invalid issue state" } });

    const path = join(root, "quick-edit.txt");
    const original = "\uFEFFhello";
    const expectedSha256 = createHash("sha256").update(original).digest("hex");
    await writeFile(path, original);
    const file = { hostId: coreHostId, path };
    expect(await call(url + "/v1/command", { command: "remote-file:read", input: file }, token))
      .toMatchObject({ status: 200, body: { result: { content: original, sha256: expectedSha256 } } });
    const edit = { command: "remote-file:write", input: { ...file, content: "edit", expectedSha256 } };
    expect(await call(url + "/v1/command", edit, token)).toMatchObject({ status: 400 });
    expect(await call(url + "/v1/command", { ...edit, requestId: "quick-edit" }, token))
      .toMatchObject({ status: 200, body: { result: { ok: true, bytes: 4 } } });
    expect(await call(url + "/v1/command", { ...edit, requestId: "quick-edit-conflict" }, token))
      .toMatchObject({ status: 409, body: { code: "file_conflict", error: "文件已被外部修改，请重新加载后再保存" } });
    const content = "\u0001".repeat(512 * 1024);
    expect(await call(url + "/v1/command", { ...edit, requestId: "escaped-quick-edit", input: { ...file, content } }, token))
      .toMatchObject({ status: 200, body: { result: { ok: true, bytes: 512 * 1024 } } });
    expect(await readFile(path, "utf8")).toBe(content);

    const readOnlyCode = new URL(server.createPairing({ accessMode: "read-only" })).searchParams.get("code");
    const readOnlyPair = await call<{ token: string }>(url + "/v1/pair", { code: readOnlyCode, name: "Read-only phone" });
    expect(readOnlyPair.status).toBe(200);
    const readOnlyToken = readOnlyPair.body.token;
    const readOnlySnapshot = await call<{ capabilities: string[] }>(url + "/v1/snapshot", undefined, readOnlyToken);
    expect(readOnlySnapshot.body.capabilities).toEqual(expect.arrayContaining(["mobile:tracker-sources", "mobile:tracker-items"]));
    const trackerQuery = { provider: "linear", state: "open" };
    expect(await call(url + "/v1/command", { command: "mobile:tracker-sources" }, readOnlyToken)).toMatchObject({
      status: 200, body: { result: { detectedProvider: null, sources: [] } },
    });
    expect(trackerSources).toHaveBeenCalledWith(undefined);
    expect(await call(url + "/v1/command", { command: "mobile:tracker-items", input: trackerQuery }, readOnlyToken)).toMatchObject({
      status: 200, body: { result: { provider: "linear", sourceLabel: "Linear", items: [] } },
    });
    expect(trackerItems).toHaveBeenCalledWith(trackerQuery);

    const links = url + "/v1/guest/links";
    const linkRequest = { threadId: guestTarget.sessionId };
    expect((await call(links)).status).toBe(401);
    expect((await call(links, linkRequest, readOnlyToken)).status).toBe(403);
    expect(await call(links, undefined, readOnlyToken)).toEqual({ status: 200, body: [] });
    const created = await call<{ id: string; token: string; expiresAt: number }>(links, linkRequest, token);
    expect(created.status).toBe(201);
    const guestUrl = url + "/v1/guest/" + created.body.token;
    const viewed = await call(guestUrl + "/thread", undefined, "ignored-invalid-device-token", { origin: url });
    expect(viewed).toMatchObject({ status: 200, body: {
      threadId: guestTarget.sessionId, title: guestSession.displayName, expiresAt: created.body.expiresAt,
      messages: [{ id: "u1", author: "user", text: "hello", createdAt: Date.parse("2026-12-14T06:00:00.500Z") },
        { id: "a1", author: "assistant", text: expect.not.stringContaining(guestProviderSecret) }],
    } });
    expect((await call(url + "/v1/guest/unknown/thread", undefined, token)).status).toBe(404);
    const message = await call<{ id: string }>(guestUrl + "/message", {
      authorName: "Guest", text: "Approved feedback", attachments: [{ name: "notes.txt", sizeBytes: 123 }],
    }, undefined, { origin: url });
    expect(message.status).toBe(202);
    const approve = `${url}/v1/guest/messages/${message.body.id}/approve`;
    expect((await call(approve, {}, created.body.token)).status).toBe(401);
    expect((await call(approve, {}, readOnlyToken)).status).toBe(403);
    expect((await call(approve, {}, token)).status).toBe(200);
    expect((await call(approve, {}, token)).status).toBe(409);
    expect(sendChat).not.toHaveBeenCalled();
    const prompt = { ...guestTarget, identity: "live-record", sequence: 5, text: "[Guest: Guest] Approved feedback" };
    const send = { command: "mobile:session-chat-send", requestId: "approved-guest", input: prompt };
    expect(await call(url + "/v1/command", send, token)).toMatchObject({ status: 200, body: { result: { sent: true } } });
    expect(await call(url + "/v1/command", send, token)).toMatchObject({ status: 200, body: { result: { sent: true } } });
    expect(sendChat).toHaveBeenCalledExactlyOnceWith(prompt);

    const scopedCode = new URL(server.createPairing({ restrictProjects: true, allowedProjectIds: ["repo"] })).searchParams.get("code");
    const scopedPair = await call<{ token: string }>(url + "/v1/pair", { code: scopedCode, name: "Project phone" });
    expect(scopedPair.status).toBe(200);
    const scoped = scopedPair.body.token;
    expect((await call(links, undefined, scoped)).status).toBe(403);
    expect((await call(links, linkRequest, scoped)).status).toBe(403);
    expect((await call(links + "/" + created.body.id, undefined, scoped, { method: "DELETE" })).status).toBe(403);
    expect((await call(approve, {}, scoped)).status).toBe(403);
    expect((await call(links, undefined, token, { origin: url })).status).toBe(403);
    expect((await call(guestUrl + "/thread", undefined, undefined, { origin: "https://other.example" })).status).toBe(403);
    const lateMessage = await call<{ id: string }>(guestUrl + "/message", { text: "Arrived before the session closed" });
    expect(lateMessage.status).toBe(202);
    guestTranscript = "replacement-record";
    expect((await call(guestUrl + "/thread")).status).toBe(404);
    expect((await call(guestUrl + "/message", { text: "Old link" })).status).toBe(404);
    expect((await call(`${url}/v1/guest/messages/${lateMessage.body.id}/approve`, {}, token)).status).toBe(404);
    guestSessionLive = false;
    expect(sendChat).toHaveBeenCalledTimes(1);
    expect((await call(guestUrl + "/thread")).status).toBe(404);
    const revoke = links + "/" + created.body.id;
    expect((await call(revoke, undefined, readOnlyToken, { method: "DELETE" })).status).toBe(403);
    expect((await call(revoke, undefined, token, { method: "DELETE" })).status).toBe(204);
    expect((await call(guestUrl + "/thread")).status).toBe(404);
  } finally {
    await server?.stop();
    await rm(root, { recursive: true, force: true });
  }
});

it("attaches uplinkHostID to mobileSnapshot hosts and enforces read/write boundaries for uplink space commands", () => {
  const snapshot: AppSnapshot = {
    language: "zh-CN",
    tasks: [],
    stages: [],
    hosts: [
      {
        host: {
          id: "host-linux-1",
          displayName: "GPU Box",
          address: "uplink://host_abc",
          username: "dev",
          sshPort: 22,
          authKind: "ssh-agent",
          preferredTransport: "ssh",
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
        runtimeState: "online",
        sessions: [],
      },
    ],
  };
  const projected = mobileSnapshot(snapshot, () => false, (id) => id === "host-linux-1" ? "host_wire_123" : undefined);
  expect(projected.hosts[0]).toMatchObject({ id: "host-linux-1", uplinkHostID: "host_wire_123" });
  expect(mobileCommands.has("mobile:uplink-space-status")).toBe(true);
  expect(mobileReadCommands.has("mobile:uplink-space-status")).toBe(true);
  expect(mobileCommands.has("mobile:uplink-space-pair")).toBe(true);
  expect(mobileReadCommands.has("mobile:uplink-space-pair")).toBe(false);
  expect(mobileCommands.has("mobile:uplink-space-poll")).toBe(true);
  expect(mobileReadCommands.has("mobile:uplink-space-poll")).toBe(false);
});
