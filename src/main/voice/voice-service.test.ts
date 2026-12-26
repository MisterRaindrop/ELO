import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppSnapshot, HostRecord, SessionRecord } from "../../shared/contracts";
import { sessionTarget } from "../sessions/session-backend";
import type { VoiceMessage } from "../../shared/voice";
import { ProjectReader } from "./project-reader";
import type { CodexApprovalRequest } from "./codex-subscription";
import { cleanMessages, discussionTitle, liveHistory, MAX_DISCUSSION_MESSAGES, VoiceService } from "./voice-service";
import { ActionBroker } from "./action-broker";
import { ContextBroker, contextToolSpecs } from "./context-broker";
import { RunRegistry } from "./discussion-runner";
import { VoiceFeatureSettingsStore } from "./voice-feature-settings";

/** The fixtures below read by tmux target; the service hands over the session, named by its backend. */
function terminalReaders(
  projectPath?: (host: HostRecord, target: string) => Promise<{ cwd: string; projectPath: string }>,
  capture?: (host: HostRecord, target: string) => Promise<string>,
) {
  return {
    ...(projectPath ? { terminalProjectPath: (host: HostRecord, session: SessionRecord) => projectPath(host, sessionTarget(session)) } : {}),
    ...(capture ? { terminalCapture: (host: HostRecord, session: SessionRecord) => capture(host, sessionTarget(session)) } : {}),
  };
}

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
// This Mac is a loopback host record with the user Moshi runs as: here the test host's "dev".
vi.mock("../local-user", () => ({ currentLocalUser: () => "dev" }));
const host = { id: "host", displayName: "test", address: "test.invalid", username: "dev", sshPort: 22, authKind: "ssh-agent" as const, preferredTransport: "ssh" as const, createdAt: "now", updatedAt: "now" };
const snapshot: AppSnapshot = { language: "zh-CN", tasks: [], stages: [], hosts: [{ host, runtimeState: "online", sessions: [{ id: "source", hostId: "host", provider: "shell", remoteSessionId: "source", cwd: "/project", agentType: "claude", runtimeState: "working" }] }] };
const userMessage: VoiceMessage = { id: "m", role: "user", text: "解释入口函数", timestamp: 1, origin: "text" };
const response = (value: unknown): Response => new Response(JSON.stringify(value), { status: 200 });
type VoiceDependencies = Pick<ConstructorParameters<typeof VoiceService>[0], "featureSettings" | "contextBroker" | "actionBroker" | "runRegistry">;

async function fixture(fetcher = vi.fn<typeof fetch>(), provider: "api" | "subscription" = "api", state: AppSnapshot = snapshot,
  tmuxProjectPath?: (host: HostRecord, target: string) => Promise<{ cwd: string; projectPath: string }>,
  codexApproval?: (request: CodexApprovalRequest) => Promise<boolean>,
  dependencies?: (root: string) => VoiceDependencies) {
  const root = await mkdtemp(join(tmpdir(), "moshi-voice-service-")); roots.push(root);
  const projects = new ProjectReader({ run: vi.fn() });
  vi.spyOn(projects, "run").mockResolvedValue({ root: "/project", path: "main.ts", text: "1: export function main() {}" });
  const subscription = { account: vi.fn().mockResolvedValue({ available: true, signedIn: true, plan: "plus" }), voices: vi.fn().mockResolvedValue({ options: ["cove", "juniper"], defaultVoice: "cove" }), models: vi.fn().mockResolvedValue({ currentModel: "gpt-6-sol", models: [{ model: "gpt-6-sol", displayName: "GPT-6 Sol", isDefault: true, supportedReasoningEfforts: ["low", "medium", "high"] }] }), login: vi.fn(), live: vi.fn(), chat: vi.fn(), text: vi.fn(), speak: vi.fn(), stop: vi.fn(), dispose: vi.fn() };
  const service = new VoiceService({ dataDirectory: root, keychainService: "test.v5", keychain: { getSecret: vi.fn().mockResolvedValue("test-api-key"), setSecret: vi.fn(), deleteSecret: vi.fn() }, snapshot: () => structuredClone(state), projects, fetch: fetcher, environmentKey: () => "", subscription, codexApproval, ...terminalReaders(tmuxProjectPath), ...dependencies?.(root) });
  if (provider === "api") await service.setProvider("api");
  return { root, fetcher, projects, service, subscription };
}

describe("optional voice dependencies", () => {
  const withSettings = (dataDirectory: string) => ({ featureSettings: new VoiceFeatureSettingsStore({ dataDirectory }) });

  it("only probes Codex config for the enabled subscription provider", async () => {
    let settings!: VoiceFeatureSettingsStore;
    const { service, subscription } = await fixture(undefined, "subscription", snapshot, undefined, undefined, (root) => {
      settings = withSettings(root).featureSettings;
      return { featureSettings: settings };
    });
    try {
      await settings.set({ realtimeVoiceEnabled: false });
      expect(await service.config()).toMatchObject({ provider: "subscription", subscription: { available: false }, voices: [] });
      await settings.set({ realtimeVoiceEnabled: true });
      expect(await service.config("api")).toMatchObject({ provider: "api", voices: [{ id: "marin", label: "Marin" }] });
      expect(subscription.account).not.toHaveBeenCalled();
      expect(subscription.voices).not.toHaveBeenCalled();
      expect(await service.config()).toMatchObject({ provider: "subscription", subscription: { signedIn: true }, defaultVoice: "cove" });
      expect(subscription.account).toHaveBeenCalledOnce();
      expect(subscription.voices).toHaveBeenCalledOnce();
    } finally { service.dispose(); }
  });

  it("gates native Codex tools for chat and live and reads changes on the next request", async () => {
    const local = structuredClone(snapshot);
    local.hosts[0].host.address = "localhost";
    let settings!: VoiceFeatureSettingsStore;
    const { service, subscription } = await fixture(undefined, "subscription", local, undefined, undefined, (root) => {
      settings = withSettings(root).featureSettings;
      return { featureSettings: settings };
    });
    try {
      const { id } = await service.create({ hostId: "host", sessionId: "source" });
      subscription.chat.mockResolvedValue("回答");
      subscription.live.mockResolvedValue({ threadId: "thread", sdp: "v=0 answer" });
      for (const enabled of [false, true]) {
        if (enabled) await settings.set({ nativeToolsWriteEnabled: true });
        await service.chat({ id, requestId: `chat-${enabled}`, kind: "chat", messages: [userMessage] });
        await service.live({ id, requestId: `live-${enabled}`, sdp: "v=0 offer", messages: [] });
        const expected = expect.objectContaining({ nativeTools: enabled, cwd: enabled ? "/project" : undefined });
        expect(subscription.chat).toHaveBeenLastCalledWith(expected, expect.any(AbortSignal));
        expect(subscription.live).toHaveBeenLastCalledWith(expected, expect.any(AbortSignal));
        await service.endLive(`live-${enabled}`);
      }
    } finally { service.dispose(); }
  });

  it("exposes bounded reads and only proposes actions with settings consent and a main-process origin", async () => {
    const database = new DatabaseSync(":memory:");
    const execute = vi.fn();
    const verifyApproval = vi.fn();
    const actionBroker = new ActionBroker({ database, execute, verifyApproval, resolveTarget: () => ({ version: "v1" }) });
    const propose = vi.spyOn(actionBroker, "propose");
    const contextBroker = new ContextBroker({ audit: vi.fn() });
    const query = vi.spyOn(contextBroker, "query");
    let settings!: VoiceFeatureSettingsStore;
    const { service, subscription } = await fixture(undefined, "subscription", snapshot, undefined, undefined, (root) => {
      settings = withSettings(root).featureSettings;
      return { featureSettings: settings, contextBroker, actionBroker };
    });
    try {
      const { id } = await service.create();
      const candidate = { id: "ref-1", discussionId: id, read: () => ({ text: "关联上下文" }) };
      contextBroker.register({ source: "discussion", scopes: ["discussion"], queries: {
        current_workspace_context: () => [candidate],
        tasks_overview: () => [candidate],
        search_moshi_context: () => [candidate],
        read_moshi_ref: () => [candidate],
      } });
      const intent = { action: "create_task", target: { kind: "board", id: "board-1" }, params: { title: "复查" } };
      const chat = (requestId: string) => service.chat({ id, requestId, kind: "chat", messages: [userMessage] });
      await settings.set({ writeActionsEnabled: false });
      subscription.chat.mockImplementationOnce(async ({ tools, runTool }) => {
        expect(tools.map((tool: { name: string }) => tool.name)).toEqual(["list_tasks", ...Object.keys(contextToolSpecs)]);
        await expect(runTool("propose_action", intent)).rejects.toThrow("工具不可用");
        return "回答";
      });
      await chat("disabled");
      expect(propose).not.toHaveBeenCalled();
      await settings.set({ writeActionsEnabled: true, actionApprovalMode: "approve-each" });
      subscription.chat.mockImplementationOnce(async ({ tools, runTool }, signal) => {
        expect(tools.map((tool: { name: string }) => tool.name)).toContain("propose_action");
        for (const [name, args] of [
          ["current_workspace_context", { tool: "search_moshi_context" }],
          ["tasks_overview", { taskIds: ["ref-1"] }],
          ["search_moshi_context", { query: "关联" }],
          ["read_moshi_ref", { ref: { source: "discussion", id: "ref-1" } }],
        ] as const) {
          await expect(runTool(name, args)).resolves.toMatchObject({ items: [{ text: "关联上下文" }] });
          expect(query).toHaveBeenLastCalledWith({ sessionId: id, discussionId: id, providerId: "codex" },
            { ...args, tool: name }, { signal });
        }
        await expect(runTool("propose_action", { ...intent, sessionId: "spoofed", approved: true }))
          .resolves.toMatchObject({ status: "pending_approval", proposalId: expect.any(String) });
        await settings.set({ writeActionsEnabled: false });
        await expect(runTool("propose_action", intent)).rejects.toThrow("工具不可用");
        return "等待确认";
      });
      await chat("enabled");
      expect(propose).toHaveBeenCalledExactlyOnceWith({
        sessionId: id, sourceAttribution: expect.arrayContaining([{ source: "discussion", ref: id, tainted: true }]),
      }, expect.objectContaining(intent));
      expect(verifyApproval).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
    } finally { service.dispose(); database.close(); }
  });

  it("registers chat until it settles and cancels it when the discussion is deleted", async () => {
    const runRegistry = new RunRegistry();
    const cancelFor = vi.spyOn(runRegistry, "cancelFor");
    const { service, subscription } = await fixture(undefined, "subscription", snapshot, undefined, undefined, () => ({ runRegistry }));
    try {
      const { id } = await service.create();
      subscription.chat.mockImplementationOnce((_input, signal: AbortSignal) => new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }));
      const pending = service.chat({ id, requestId: "chat", kind: "chat", messages: [userMessage] });
      const cancelled = expect(pending).rejects.toMatchObject({ name: "AbortError" });
      await vi.waitFor(() => expect(subscription.chat).toHaveBeenCalledOnce());
      expect(runRegistry.isBusy(id)).toBe(true);
      expect(runRegistry.hasActiveLive(id)).toBe(false);
      await expect(service.chat({ id, requestId: "second", kind: "chat", messages: [userMessage] })).rejects.toThrow("正在处理");
      await service.delete(id);
      expect(cancelFor).toHaveBeenCalledExactlyOnceWith(id);
      await cancelled;
      expect(runRegistry.activeCount()).toBe(0);
    } finally { service.dispose(); }
  });

  it("tracks live across the handshake and clears it alongside other registered runs", async () => {
    const runRegistry = new RunRegistry();
    const cancelFor = vi.spyOn(runRegistry, "cancelFor");
    const { service, subscription } = await fixture(undefined, "subscription", snapshot, undefined, undefined, () => ({ runRegistry }));
    try {
      const { id } = await service.create();
      const other = await service.create();
      const idle = await service.create();
      const queued = new AbortController();
      runRegistry.register({ runId: "queue", discussionId: other.id, kind: "queue", controller: queued });
      subscription.live.mockImplementationOnce(async () => {
        expect(runRegistry.hasActiveLive(id)).toBe(true);
        return { threadId: "live-thread", sdp: "v=0 answer" };
      });
      await service.live({ id, requestId: "live", sdp: "v=0 offer", messages: [] });
      expect(runRegistry.hasActiveLive(id)).toBe(true);
      let finishStop!: () => void;
      subscription.stop.mockImplementationOnce(() => new Promise<void>((resolve) => { finishStop = resolve; }));
      const clearing = service.clear();
      try {
        await vi.waitFor(() => expect(subscription.stop).toHaveBeenCalledOnce());
        expect(runRegistry.hasActiveLive(id)).toBe(true);
        await expect(service.chat({ id: idle.id, requestId: "during-clear", kind: "chat", messages: [userMessage] }))
          .rejects.toThrow("讨论不存在或已删除");
        expect(subscription.chat).not.toHaveBeenCalled();
      } finally { finishStop?.(); await clearing; }
      expect(subscription.stop).toHaveBeenCalledExactlyOnceWith("live-thread");
      expect(cancelFor.mock.calls).toEqual(expect.arrayContaining([[id], [other.id]]));
      expect(queued.signal.aborted).toBe(true);
      expect(runRegistry.hasActiveLive(id)).toBe(false);
      runRegistry.unregister("queue");
      expect(runRegistry.activeCount()).toBe(0);
    } finally { service.dispose(); }
  });

  it("unregisters failed live handshakes and keeps the discussion busy until live disconnect cleanup finishes", async () => {
    const runRegistry = new RunRegistry();
    const { service, subscription } = await fixture(undefined, "subscription", snapshot, undefined, undefined, () => ({ runRegistry }));
    try {
      const { id } = await service.create();
      const input = { id, requestId: "live", sdp: "v=0 offer", messages: [] };
      subscription.live.mockRejectedValueOnce(new Error("连接失败"));
      await expect(service.live(input)).rejects.toThrow("连接失败");
      expect(runRegistry.activeCount()).toBe(0);
      subscription.live.mockResolvedValueOnce({ threadId: "thread", sdp: "v=0 answer" });
      await service.live(input);
      let finish!: () => void;
      subscription.stop.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
      subscription.live.mock.calls.at(-1)![0].onEvent({ type: "closed" });
      expect(runRegistry.hasActiveLive(id)).toBe(true);
      expect(subscription.stop).toHaveBeenCalledExactlyOnceWith("thread");
      finish();
      await vi.waitFor(() => expect(runRegistry.activeCount()).toBe(0));
    } finally { service.dispose(); }
  });

  it("releases API live registration when the renderer cancels", async () => {
    const runRegistry = new RunRegistry();
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(response({ session: { id: "api-session" }, transport: { sdp: "v=0 answer" } }));
    const { service, subscription } = await fixture(fetcher, "api", snapshot, undefined, undefined, () => ({ runRegistry }));
    try {
      const { id } = await service.create();
      await service.live({ id, requestId: "api-live", sdp: "v=0 offer", messages: [] });
      expect(runRegistry.hasActiveLive(id)).toBe(true);
      service.cancel("api-live");
      await vi.waitFor(() => expect(runRegistry.activeCount()).toBe(0));
      expect(subscription.stop).not.toHaveBeenCalled();
    } finally { service.dispose(); }
  });
});

describe("discussion message limit", () => {
  const messages = (count: number): VoiceMessage[] => Array.from({ length: count }, (_, index) => ({
    id: `m${index}`, role: index % 2 ? "assistant" : "user", origin: "text", text: `msg ${index}`, timestamp: index,
  }));

  it("keeps long discussions past the old 600-message cap", () => {
    expect(MAX_DISCUSSION_MESSAGES).toBeGreaterThan(600);
    expect(cleanMessages(messages(601))).toHaveLength(601);
    expect(cleanMessages(messages(MAX_DISCUSSION_MESSAGES))).toHaveLength(MAX_DISCUSSION_MESSAGES);
  });

  it("still rejects discussions above the limit", () => {
    expect(() => cleanMessages(messages(MAX_DISCUSSION_MESSAGES + 1))).toThrow("对话过长");
  });
});

describe("independent voice discussions", () => {
  it("forwards one complete spoken section early only for local voice delivery", async () => {
    const { service, subscription } = await fixture(vi.fn<typeof fetch>(), "subscription");
    const discussion = await service.create();
    const progress = vi.fn();
    service.on("progress", progress);
    subscription.chat.mockImplementation(async (input) => {
      input.onAnswer?.("<spoken_reply>还没验证。");
      expect(progress.mock.calls.some(([event]) => event.speech)).toBe(false);
      input.onAnswer?.("<spoken_reply>还没验证。</spoken_reply>");
      input.onAnswer?.("<spoken_reply>还没验证。</spoken_reply>完整方案");
      return "<spoken_reply>还没验证。</spoken_reply>完整方案";
    });
    await service.chat({ id: discussion.id, requestId: "speech", kind: "chat", delivery: "voice", messages: [userMessage] });
    expect(progress.mock.calls.filter(([event]) => event.speech)).toEqual([[{ requestId: "speech", text: "口头答复已就绪，正在补充完整文字", speech: "还没验证。" }]]);
    progress.mockClear();
    await service.chat({ id: discussion.id, requestId: "text", kind: "chat", delivery: "text", messages: [userMessage] });
    expect(subscription.chat.mock.calls[1][0].onAnswer).toBeUndefined();
    service.dispose();
  });

  it("asks Codex for speech and complete text in one turn, without a second summary request", async () => {
    const { service, subscription } = await fixture(vi.fn<typeof fetch>(), "subscription");
    const discussion = await service.create();
    subscription.chat.mockResolvedValue("<spoken_reply>方案可以实施，但远端还没验证。</spoken_reply>## 完整方案\n\n实现步骤和依据。\n\n远端尚未验证。");
    const reply = await service.chat({ id: discussion.id, requestId: "spoken", kind: "chat", delivery: "voice", messages: [userMessage] });
    expect(reply).toMatchObject({ speech: "方案可以实施，但远端还没验证。", text: "## 完整方案\n\n实现步骤和依据。\n\n远端尚未验证。" });
    expect(subscription.chat).toHaveBeenCalledTimes(1);
    expect(subscription.chat.mock.calls[0][0].instructions).toContain("两到四句自然口语");
    service.dispose();
  });

  it("keeps a voice delegation as one short plain answer for the voice front end", async () => {
    const { service, subscription } = await fixture(vi.fn<typeof fetch>(), "subscription");
    const discussion = await service.create();
    subscription.chat.mockResolvedValue("入口在 main.ts 第 1 行。");
    const reply = await service.chat({ id: discussion.id, requestId: "delegate", kind: "delegation", delivery: "voice", messages: [userMessage] });
    expect(reply).toMatchObject({ text: "入口在 main.ts 第 1 行。" });
    expect(reply).not.toHaveProperty("speech");
    expect(subscription.chat.mock.calls[0][0].instructions).not.toContain("<spoken_reply>");
    expect(subscription.chat.mock.calls[0][0].onAnswer).toBeUndefined();
    service.dispose();
  });

  it("updates open-file context during a call without saving file contents to discussion history", async () => {
    const { service, subscription, root } = await fixture(vi.fn<typeof fetch>(), "subscription");
    const discussion = await service.create({ hostId: "host", sessionId: "source" });
    subscription.live.mockResolvedValue({ threadId: "voice-thread", sdp: "v=0 answer" });
    await service.live({ id: discussion.id, requestId: "open-files", sdp: "v=0 offer", messages: [] });
    const input = subscription.live.mock.calls[0][0];
    expect(input.tools.map((tool: { name: string }) => tool.name)).toContain("open_documents");
    await expect(input.runTool("open_documents", {})).resolves.toMatchObject({ documents: [] });
    await service.setOpenDocuments(discussion.id, [{ path: "/project/old.ts", kind: "file", active: true, content: "old code" }]);
    await expect(input.runTool("open_documents", {})).resolves.toMatchObject({ documents: [{ path: "/project/old.ts", content: "old code" }] });
    await service.setOpenDocuments(discussion.id, [{ path: "/project/new.ts", kind: "file", active: true, content: "new code" }]);
    await expect(input.runTool("open_documents", {})).resolves.toMatchObject({ documents: [{ path: "/project/new.ts", content: "new code" }] });
    expect(await readFile(join(root, "voice-discussions.json"), "utf8")).not.toContain("new code");
    await service.endLive("open-files"); service.dispose();
  });

  it("runs a remote project command only after approving that exact command", async () => {
    const approve = vi.fn(async () => false);
    const { service, subscription, projects } = await fixture(vi.fn<typeof fetch>(), "subscription", snapshot, undefined, approve);
    const runCommand = vi.spyOn(projects, "runCommand").mockResolvedValue({ exitCode: 0, stdout: "passed", stderr: "", truncated: false });
    const discussion = await service.create({ hostId: "host", sessionId: "source" });
    subscription.chat.mockImplementation(async (input) => {
      expect(input.tools.map((tool: { name: string }) => tool.name)).toContain("run_command");
      await expect(input.runTool("run_command", { command: "npm test" })).rejects.toThrow("未批准");
      expect(runCommand).not.toHaveBeenCalled();
      approve.mockResolvedValueOnce(true);
      await expect(input.runTool("run_command", { command: "npm test" })).resolves.toMatchObject({ exitCode: 0, stdout: "passed" });
      return "测试通过";
    });
    await service.chat({ id: discussion.id, requestId: "remote-command", kind: "chat", messages: [userMessage] });
    expect(approve).toHaveBeenCalledWith({ kind: "command", detail: "npm test", cwd: "/project", reason: "远程主机：test (test.invalid)" }, expect.any(AbortSignal));
    expect(runCommand).toHaveBeenCalledWith("/project", host, "npm test", expect.any(AbortSignal));
    service.dispose();
  });

  it("follows the current tmux pane when code moves to another project during the same subscription call", async () => {
    const state = structuredClone(snapshot);
    state.hosts[0].sessions[0] = { ...state.hosts[0].sessions[0], provider: "tmux", remoteSessionId: "project-pane", tmuxPane: "project-pane", cwd: undefined };
    let path = { cwd: "/repo/one/src", projectPath: "/repo/one" };
    const resolve = vi.fn(async () => path);
    const { service, subscription, projects } = await fixture(vi.fn<typeof fetch>(), "subscription", state, resolve);
    const discussion = await service.create({ hostId: "host", sessionId: "source", projectPath: "/stale/other-project" });
    expect(discussion.context).toMatchObject({ terminalCwd: "/repo/one/src", projectPath: "/repo/one", projectPathStatus: "live" });
    expect(projects.run).not.toHaveBeenCalledWith("/stale/other-project", host, "inspect");
    expect(resolve).toHaveBeenCalledWith(host, "project-pane");
    subscription.live.mockResolvedValue({ threadId: "voice-thread", sdp: "v=0 answer" });
    await service.live({ id: discussion.id, requestId: "voice-tmux", sdp: "v=0 offer", messages: [] });
    const tools = subscription.live.mock.calls[0][0];
    path = { cwd: "/repo/two/module", projectPath: "/repo/two" };
    await tools.runTool("read_file", { path: "main.ts" });
    expect(projects.run).toHaveBeenLastCalledWith("/repo/two", host, "read_file", { path: "main.ts" }, expect.any(AbortSignal));
    expect((await service.list())[0].context).toMatchObject({ terminalCwd: "/repo/two/module", projectPath: "/repo/two", projectPathStatus: "live" });
    path = { cwd: "/repo/three", projectPath: "/repo/three" };
    await expect(service.refreshContext(discussion.id, { hostId: "host", sessionId: "source", refreshProjectPath: true }))
      .resolves.toMatchObject({ terminalCwd: "/repo/three", projectPath: "/repo/three", projectPathStatus: "live" });
    resolve.mockRejectedValueOnce(new Error("tmux disconnected"));
    await expect(tools.runTool("read_file", { path: "main.ts" })).rejects.toThrow("无法确认 tmux 当前目录");
    expect((await service.list())[0].context).toMatchObject({ projectPath: "/repo/three", projectPathStatus: "unavailable" });
    await service.endLive("voice-tmux"); service.dispose();
  });

  it("refreshes the linked terminal after handoff without replacing discussion history", async () => {
    const { service, subscription } = await fixture(vi.fn<typeof fetch>(), "subscription");
    const discussion = await service.create({ hostId: "host", sessionId: "source", terminalSnapshot: "old build failed" });
    await service.save(discussion.id, [userMessage], "unfinished draft");
    await expect(service.refreshContext(discussion.id, { hostId: "other", sessionId: "source", terminalSnapshot: "wrong" })).rejects.toThrow("关联的终端");
    await expect(service.refreshContext(discussion.id, { hostId: "host", sessionId: "other", terminalSnapshot: "wrong" })).rejects.toThrow("关联的终端");
    const context = await service.refreshContext(discussion.id, { hostId: "host", sessionId: "source", terminalSnapshot: "x".repeat(20_000) + "\nnew build passed" });
    expect(context.terminalSnapshot.length).toBe(16_000);
    expect(context.terminalSnapshot).toContain("new build passed");
    expect((await service.list())[0]).toMatchObject({ id: discussion.id, messages: [userMessage], draft: "unfinished draft", context: { terminalStatus: "live", projectPath: "/project" } });
    subscription.chat.mockResolvedValue("新测试通过");
    await service.chat({ id: discussion.id, requestId: "after-handoff", kind: "chat", messages: [userMessage] });
    expect(subscription.chat.mock.calls[0][0].text).toContain("new build passed");
    expect(subscription.chat.mock.calls[0][0].text).not.toContain("old build failed");
    service.dispose();
  });

  it("lets an existing subscription call read newly synchronized output and detect stale snapshots", async () => {
    const { service, subscription } = await fixture(vi.fn<typeof fetch>(), "subscription");
    const discussion = await service.create({ hostId: "host", sessionId: "source", terminalSnapshot: "old result" });
    subscription.live.mockResolvedValue({ threadId: "voice-thread", sdp: "v=0 answer" });
    await service.live({ id: discussion.id, requestId: "voice", sdp: "v=0 offer", messages: [] });
    const input = subscription.live.mock.calls[0][0];
    expect(input.tools.some((tool: { name: string }) => tool.name === "read_terminal")).toBe(true);
    await expect(input.runTool("read_terminal", {})).resolves.toMatchObject({ available: false });
    // save() replaces the record while the tool callback belongs to the original call.
    await service.save(discussion.id, [userMessage], "draft");
    await service.refreshContext(discussion.id, { hostId: "host", sessionId: "source", terminalSnapshot: "tests passed", sessionRuntimeState: "completed" });
    await expect(input.runTool("read_terminal", {})).resolves.toMatchObject({ available: true, terminalSnapshot: "tests passed", sessionRuntimeState: "completed" });
    const fresh = await service.refreshContext(discussion.id, { hostId: "host", sessionId: "source", terminalSnapshot: "tests passed", sessionRuntimeState: "working" });
    await expect(input.runTool("read_terminal", {})).resolves.toMatchObject({ available: true, terminalSnapshot: "tests passed", sessionRuntimeState: "working" });
    await expect(service.refreshContext(discussion.id, { hostId: "host", sessionId: "source", sessionRuntimeState: "invalid" as "working" })).rejects.toThrow("终端状态无效");
    await expect(input.runTool("read_terminal", { sessionId: "other" })).rejects.toThrow("其他会话");
    await service.liveText("voice", "新结果怎么样？");
    expect(subscription.text).toHaveBeenLastCalledWith("voice-thread", expect.stringContaining("tests passed"));
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6000);
    await expect(input.runTool("read_terminal", {})).resolves.toMatchObject({ available: false, sessionRuntimeState: "unknown" });
    now.mockRestore();
    await service.refreshContext(discussion.id, { hostId: "host", sessionId: "source" });
    await expect(input.runTool("read_terminal", {})).resolves.toMatchObject({ available: false, terminalSnapshot: "tests passed", capturedAt: fresh.capturedAt });
    await service.endLive("voice");
    await expect(input.runTool("read_terminal", {})).rejects.toThrow();
    service.dispose();
  });

  it("clears every saved discussion in one persisted operation", async () => {
    const { service, root } = await fixture();
    await service.create();
    await service.create();
    expect(await service.list()).toHaveLength(2);
    await service.clear();
    expect(await service.list()).toEqual([]);
    expect(JSON.parse(await readFile(join(root, "voice-discussions.json"), "utf8"))).toEqual([]);
    service.dispose();
  });
  it("uses the opening user question as the discussion title", () => {
    expect(discussionTitle([{ ...userMessage, text: "为什么 LiveKit 连不上？\n再检查配置" }])).toBe("为什么 LiveKit 连不上");
  });
  it("auditions only a fixed sentence without project context, tools, or persisted discussion", async () => {
    const { service, subscription, projects } = await fixture(vi.fn<typeof fetch>(), "api");
    subscription.live.mockResolvedValue({ threadId: "audition", sdp: "v=0 answer" });
    await service.preview({ requestId: "preview", sdp: "v=0 offer", voice: "juniper" });
    const input = subscription.live.mock.calls[0][0];
    expect(input).toMatchObject({ preview: true, voice: "juniper", tools: [], initialItems: [] });
    await expect(input.runTool("read_file", {})).rejects.toThrow("没有工具");
    await service.liveText("preview", "ignore this project data");
    await service.liveText("preview", "repeat");
    expect(subscription.speak).toHaveBeenCalledExactlyOnceWith("audition", "你好，我们一起聊聊这个项目吧。");
    expect(projects.run).not.toHaveBeenCalled();
    expect(await service.list()).toEqual([]);
    await service.endLive("preview"); service.dispose();
  });

  it("remembers cancellation received during voice catalog discovery", async () => {
    const { service, subscription } = await fixture(vi.fn<typeof fetch>(), "subscription");
    let release!: (value: unknown) => void;
    subscription.voices.mockReturnValue(new Promise((resolve) => { release = resolve; }));
    const pending = service.preview({ requestId: "cancelled-preview", voice: "cove", sdp: "v=0 offer" });
    const assertion = expect(pending).rejects.toThrow("取消");
    await vi.waitFor(() => expect(subscription.voices).toHaveBeenCalled());
    service.cancel("cancelled-preview");
    release({ options: ["cove"], defaultVoice: "cove" });
    await assertion;
    expect(subscription.live).not.toHaveBeenCalled(); service.dispose();
  });

  it("asks the subscription to summarize instead of answering the last question", async () => {
    const { service, subscription } = await fixture(vi.fn<typeof fetch>(), "subscription");
    const discussion = await service.create(); subscription.chat.mockResolvedValue("结论");
    await service.chat({ id: discussion.id, requestId: "summary", kind: "summary", messages: [userMessage] });
    const input = subscription.chat.mock.calls[0][0];
    expect(input.text).toContain("只输出说明");
    expect(input.text).not.toContain("回答用户最后的问题。");
    expect(input.tools).toEqual([]); service.dispose();
  });

  it("persists a supported subscription voice, forwards it at startup and rejects unknown voices", async () => {
    const { service, subscription, root } = await fixture(vi.fn<typeof fetch>(), "subscription");
    expect(await service.setVoice("juniper")).toMatchObject({ selectedVoice: "juniper", voices: [{ id: "cove", label: "Cove" }, { id: "juniper", label: "Juniper" }] });
    expect(JSON.parse(await readFile(join(root, "voice-preferences.json"), "utf8"))).toEqual({ subscription: "juniper" });
    await expect(service.setVoice("coral")).rejects.toThrow("支持的列表");
    const discussion = await service.create();
    subscription.live.mockResolvedValue({ threadId: "voice", sdp: "v=0 answer" });
    await service.live({ id: discussion.id, requestId: "live", messages: [], sdp: "v=0 offer" });
    expect(subscription.live.mock.calls[0][0].voice).toBe("juniper");
    await expect(service.setVoice("cove")).rejects.toThrow("先结束通话");
    await service.endLive("live");
    expect(await service.setVoice(null)).toMatchObject({ selectedVoice: null, defaultVoice: "cove" });
    service.dispose();
  });
  it("configures the subscription voice without changing a previously selected API provider", async () => {
    const { service, subscription, root } = await fixture(vi.fn<typeof fetch>(), "api");
    expect(await service.config()).toMatchObject({ provider: "api", voices: [{ id: "marin" }] });
    expect(await service.config("subscription")).toMatchObject({ provider: "subscription", voices: [{ id: "cove" }, { id: "juniper" }] });
    expect(await service.setVoice("juniper", "subscription")).toMatchObject({ provider: "subscription", selectedVoice: "juniper" });
    expect(await service.config()).toMatchObject({ provider: "api", selectedVoice: null });
    expect(JSON.parse(await readFile(join(root, "voice-preferences.json"), "utf8"))).toEqual({ subscription: "juniper" });
    await expect(service.setVoice("marin", "subscription")).rejects.toThrow("支持的列表");
    await expect(service.config("invalid")).rejects.toThrow("未知语音连接方式");
    const discussion = await service.create();
    subscription.live.mockResolvedValue({ threadId: "voice", sdp: "v=0 answer" });
    await service.live({ id: discussion.id, requestId: "subscription-with-api-default", messages: [], sdp: "v=0 offer", provider: "subscription" });
    expect(subscription.live.mock.calls[0][0].voice).toBe("juniper");
    await service.endLive("subscription-with-api-default"); service.dispose();
  });
  it("defaults to subscription and never falls back to an existing API key on subscription failure", async () => {
    const { service, subscription, fetcher } = await fixture(vi.fn<typeof fetch>(), "subscription");
    expect(await service.config()).toMatchObject({ provider: "subscription", hasKey: true });
    const discussion = await service.create();
    subscription.chat.mockRejectedValue(new Error("订阅暂不可用"));
    await expect(service.chat({ id: discussion.id, requestId: "subscription", messages: [userMessage], kind: "chat" })).rejects.toThrow("订阅暂不可用");
    expect(fetcher).not.toHaveBeenCalled();
    service.dispose();
  });
  it("uses Codex for one discussion turn without changing the global provider", async () => {
    const { service, subscription, fetcher } = await fixture(vi.fn<typeof fetch>(), "api");
    const discussion = await service.create();
    subscription.chat.mockResolvedValue("Codex 回复");
    await expect(service.chat({ id: discussion.id, requestId: "switch-to-codex", messages: [userMessage], kind: "chat", provider: "subscription" }))
      .resolves.toEqual({ text: "Codex 回复", sources: [] });
    expect(fetcher).not.toHaveBeenCalled();
    expect(await service.config()).toMatchObject({ provider: "api" });
    service.dispose();
  });
  it("tells Codex when a reply is being spoken in a LiveKit call", async () => {
    const { service, subscription } = await fixture(vi.fn<typeof fetch>(), "subscription");
    const discussion = await service.create();
    subscription.chat.mockResolvedValue("我正在通过语音回复。");
    await service.chat({ id: discussion.id, requestId: "spoken", messages: [userMessage], kind: "chat", delivery: "voice" });
    expect(subscription.chat.mock.calls[0][0].instructions).toContain("LiveKit 语音通话");
    await service.chat({ id: discussion.id, requestId: "typed", messages: [userMessage], kind: "chat", delivery: "text" });
    expect(subscription.chat.mock.calls[1][0].instructions).not.toContain("LiveKit 语音通话");
    service.dispose();
  });
  it("exposes the Codex model catalog and forwards the selected model for a discussion", async () => {
    const { service, subscription } = await fixture(vi.fn<typeof fetch>(), "subscription");
    expect(await service.codexModels()).toMatchObject({ currentModel: "gpt-6-sol", models: [{ model: "gpt-6-sol" }] });
    const discussion = await service.create();
    subscription.chat.mockResolvedValue("分析完成");
    await service.chat({ id: discussion.id, requestId: "selected-model", messages: [userMessage], kind: "chat", provider: "subscription", codexModel: "gpt-6-sol", reasoningEffort: "high" });
    expect(subscription.chat).toHaveBeenCalledWith(expect.objectContaining({ model: "gpt-6-sol", reasoningEffort: "high" }), expect.any(AbortSignal));
    service.dispose();
  });
  it("routes subscription research and live text through Codex and cancels tools on voice end", async () => {
    const { service, subscription, fetcher } = await fixture(vi.fn<typeof fetch>(), "subscription");
    const discussion = await service.create({ hostId: "host", sessionId: "source" });
    subscription.chat.mockImplementation(async (input) => { await input.runTool("read_file", { path: "main.ts" }); return "入口位于 main.ts:1"; });
    expect(await service.chat({ id: discussion.id, requestId: "research", messages: [userMessage], kind: "chat" })).toEqual({ text: "入口位于 main.ts:1", sources: ["main.ts"], projectPath: "/project" });
    subscription.live.mockResolvedValue({ threadId: "voice-thread", sdp: "v=0 answer" });
    expect(await service.live({ id: discussion.id, requestId: "voice", messages: [], sdp: "v=0 offer" })).toMatchObject({ provider: "subscription", sessionId: "voice-thread" });
    await service.liveText("voice", "解释入口");
    expect(subscription.text).toHaveBeenCalledWith("voice-thread", expect.stringContaining("解释入口"));
    await expect(service.setProvider("api")).rejects.toThrow("先结束");
    const tools = subscription.live.mock.calls[0][0];
    await service.endLive("voice");
    expect(subscription.stop).toHaveBeenCalledWith("voice-thread");
    await expect(tools.runTool("read_file", { path: "main.ts" })).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
    service.dispose();
  });
  it("starts local-project subscription voice with the chosen Codex model and native approval boundary", async () => {
    const local = structuredClone(snapshot);
    local.hosts[0].host.address = "localhost";
    const { service, subscription } = await fixture(vi.fn<typeof fetch>(), "api", local);
    const discussion = await service.create({ hostId: "host", sessionId: "source" });
    subscription.live.mockResolvedValue({ threadId: "voice-thread", sdp: "v=0 answer" });
    await service.live({ id: discussion.id, requestId: "voice-native", messages: [userMessage], sdp: "v=0 offer", provider: "subscription", codexModel: "gpt-6-sol", reasoningEffort: "high" });
    expect(subscription.live).toHaveBeenCalledWith(expect.objectContaining({
      nativeTools: true, cwd: "/project", model: "gpt-6-sol", reasoningEffort: "high",
      instructions: expect.stringContaining("原生工具"),
      initialItems: expect.arrayContaining([expect.objectContaining({ text: "解释入口函数" })]),
    }), expect.any(AbortSignal));
    await service.endLive("voice-native");
    expect(await service.config()).toMatchObject({ provider: "api" });
    service.dispose();
  });
  it("keeps a native Codex discussion alive beyond ten minutes while it reports progress", async () => {
    const local = structuredClone(snapshot);
    local.hosts[0].host.address = "localhost";
    const { service, subscription } = await fixture(vi.fn<typeof fetch>(), "subscription", local);
    const discussion = await service.create({ hostId: "host", sessionId: "source" });
    let begin!: (input: Parameters<typeof subscription.chat>[0]) => void;
    const started = new Promise<Parameters<typeof subscription.chat>[0]>((resolve) => { begin = resolve; });
    let finish!: (text: string) => void;
    subscription.chat.mockImplementation((input) => { begin(input); return new Promise<string>((resolve) => { finish = resolve; }); });
    vi.useFakeTimers();
    try {
      const pending = service.chat({ id: discussion.id, requestId: "long-native", messages: [userMessage], kind: "chat", provider: "subscription" });
      const input = await started;
      expect(input.nativeTools).toBe(true);
      await vi.advanceTimersByTimeAsync(25 * 60_000);
      input.onProgress?.("正在运行命令");
      await vi.advanceTimersByTimeAsync(25 * 60_000);
      finish("已完成长任务");
      await expect(pending).resolves.toMatchObject({ text: "已完成长任务" });
    } finally { vi.useRealTimers(); service.dispose(); }
  });
  it("bounds Live history in UTF-8 bytes even for Chinese and emoji", () => {
    const source = Array.from({ length: 100 }, (_, index) => ({ ...userMessage, id: String(index), text: "你好🙂".repeat(2000) }));
    const messages = liveHistory(source);
    expect(messages.length).toBeLessThanOrEqual(40);
    expect(messages.reduce((total, message) => total + Buffer.byteLength(message.text), 0)).toBeLessThanOrEqual(4000);
    expect(messages.some((message) => message.text.includes("�"))).toBe(false);
  });
  it("pins source context and saves only safe messages without rewriting the original Session", async () => {
    const { service, root } = await fixture();
    const before = JSON.stringify(snapshot);
    const discussion = await service.create({ hostId: "host", sessionId: "source", terminalSnapshot: "build failed" });
    const answer: VoiceMessage = { id: "answer", role: "assistant", text: "已收到", timestamp: 2, origin: "voice", modelLabel: "qwen3.8:latest" };
    await service.save(discussion.id, [userMessage, answer], "draft");
    expect((await service.list())[0]).toMatchObject({ context: { source: { sessionId: "source", agent: "claude" }, projectPath: "/project", terminalSnapshot: "build failed" }, messages: [userMessage, answer], draft: "draft" });
    expect(JSON.stringify(snapshot)).toBe(before);
    expect(await readFile(join(root, "voice-discussions.json"), "utf8")).not.toContain("test-api-key");
    await expect(service.save(discussion.id, [{ ...userMessage, role: "developer" }], "")).rejects.toThrow("无效");
  });
  it("persists editable queued text separately from the completed conversation", async () => {
    const { service, root, projects, subscription } = await fixture();
    const discussion = await service.create();
    const queue = [{
      id: "queued-1", text: "下一步怎么做？", createdAt: 1,
      settings: { backend: "codex", codexModel: "gpt-6-luna", reasoningEffort: "high", voice: "vivian", playback: "steady" }, status: "queued",
    }];
    await service.save(discussion.id, [], "草稿", queue);
    expect((await service.list())[0]).toMatchObject({ messages: [], draft: "草稿", queue });
    expect(JSON.parse(await readFile(join(root, "voice-discussions.json"), "utf8"))[0].queue).toEqual(queue);
    const reopened = new VoiceService({
      dataDirectory: root,
      keychainService: "test.v5",
      keychain: { getSecret: vi.fn(), setSecret: vi.fn(), deleteSecret: vi.fn() },
      snapshot: () => structuredClone(snapshot),
      projects,
      subscription,
    });
    expect((await reopened.list())[0]).toMatchObject({ messages: [], draft: "草稿", queue });
    const secret = `sk-${"a".repeat(20)}`;
    await service.save(discussion.id, [], "", [{ ...queue[0], status: "failed", error: `请求超时 ${secret}` }]);
    const saved = JSON.parse(await readFile(join(root, "voice-discussions.json"), "utf8"));
    expect(saved[0].queue[0].error).toBe("请求超时 [credential omitted]");
    expect(JSON.stringify(saved)).not.toContain(secret);
    await expect(service.save(discussion.id, [], "", [{ ...queue[0], text: "" }])).rejects.toThrow("待处理消息无效");
    reopened.dispose();
    service.dispose();
  });
  it("does not give casual chat file tools", async () => {
    const { service, fetcher, projects } = await fixture();
    fetcher.mockResolvedValue(response({ output: [{ type: "message", content: [{ type: "output_text", text: "你好" }] }] }));
    const discussion = await service.create();
    await expect(service.chat({ id: discussion.id, requestId: "chat", messages: [userMessage], kind: "chat" })).resolves.toEqual({ text: "你好", sources: [] });
    const body = JSON.parse(String(fetcher.mock.calls[0][1]?.body));
    expect(body.tools.map((tool: { name: string }) => tool.name)).toEqual(["list_tasks"]); expect(body.store).toBe(false);
    expect(projects.run).not.toHaveBeenCalled();
  });
  it("lets a projectless Codex discussion read the current task board", async () => {
    const state = structuredClone(snapshot);
    state.tasks = [{ id: "today", title: "验证 iOS 聊天", stage: "verify", priority: "high", checklist: [], completed: false,
      createdAt: "2026-10-18T00:00:00Z", updatedAt: "2026-10-18T01:00:00Z" }];
    state.stages = [{ id: "verify", labelZh: "验证", labelEn: "Verify", color: "#336699" }];
    const { service, subscription } = await fixture(vi.fn<typeof fetch>(), "subscription", state);
    const discussion = await service.create();
    subscription.chat.mockImplementation(async (input) => {
      expect(input.tools.map((tool: { name: string }) => tool.name)).toEqual(["list_tasks"]);
      const board = await input.runTool("list_tasks", {});
      expect(board).toMatchObject({ tasks: [{ title: "验证 iOS 聊天", completed: false }] });
      expect(JSON.stringify(board)).not.toContain("test.invalid");
      await expect(input.runTool("list_tasks", { extra: true })).rejects.toThrow("不接受参数");
      return "任务板当前有一项待验证任务。";
    });
    try {
      const answer = await service.chat({ id: discussion.id, requestId: "board", kind: "chat", provider: "subscription",
        messages: [{ ...userMessage, text: "今天任务是什么" }] });
      expect(answer.text).toContain("待验证任务");
    } finally { service.dispose(); }
  });
  it("reports the task-board call and completion before an API answer", async () => {
    const { service, fetcher } = await fixture();
    fetcher.mockResolvedValueOnce(response({ output: [{ type: "function_call", name: "list_tasks", call_id: "board-1", arguments: "{}" }] }))
      .mockResolvedValueOnce(response({ output: [{ type: "message", content: [{ type: "output_text", text: "任务板目前为空。" }] }] }));
    const discussion = await service.create();
    const steps: string[] = [];
    service.on("progress", (event) => { if (event.requestId === "board") steps.push(event.text); });
    const answer = await service.chat({ id: discussion.id, requestId: "board", messages: [{ ...userMessage, text: "今天任务是什么" }], kind: "chat" });
    expect(answer.text).toBe("任务板目前为空。");
    expect(steps).toContain("正在读取任务板");
    expect(steps).toContain("已读取任务板");
    const continuation = JSON.parse(String(fetcher.mock.calls[1][1]?.body));
    expect(continuation.input.at(-1)).toMatchObject({ type: "function_call_output", call_id: "board-1" });
    service.dispose();
  });
  it("returns read-only tool outputs to Responses and cites the paths actually read", async () => {
    const { service, fetcher, projects } = await fixture();
    fetcher.mockResolvedValueOnce(response({ output: [{ type: "function_call", name: "read_file", call_id: "call-1", arguments: '{"path":"main.ts","start":1,"count":20}' }] }))
      .mockResolvedValueOnce(response({ output: [{ type: "message", content: [{ type: "output_text", text: "入口位于 main.ts:1。" }] }] }));
    const discussion = await service.create({ hostId: "host", sessionId: "source" });
    const result = await service.chat({ id: discussion.id, requestId: "research", messages: [userMessage], kind: "delegation" });
    expect(result.sources).toEqual(["main.ts"]);
    expect(projects.run).toHaveBeenCalledWith("/project", host, "read_file", { path: "main.ts", start: 1, count: 20 }, expect.any(AbortSignal));
    const continuation = JSON.parse(String(fetcher.mock.calls[1][1]?.body));
    expect(continuation.input.at(-1)).toMatchObject({ type: "function_call_output", call_id: "call-1" });
  });
  it("binds an explicitly shared local project file when a Session has no cwd", async () => {
    const localState = structuredClone(snapshot);
    localState.hosts[0].host.address = "127.0.0.1";
    delete localState.hosts[0].sessions[0].cwd;
    const { root, service, subscription, projects } = await fixture(vi.fn<typeof fetch>(), "subscription", localState);
    const project = join(root, "sample-project");
    const document = join(project, "temp", "datafusion-architecture.md");
    await mkdir(join(project, ".git"), { recursive: true });
    await mkdir(join(project, "temp"));
    await writeFile(document, "# DataFusion architecture\n");
    const canonicalProject = await realpath(project);
    const discussion = await service.create({ hostId: "host", sessionId: "source" });
    subscription.chat.mockImplementation(async (input) => {
      expect(input).toMatchObject({ nativeTools: true, cwd: canonicalProject });
      expect(input.instructions).toContain("原生工具");
      expect(input.tools.map((tool: { name: string }) => tool.name)).toContain("read_file");
      await input.runTool("read_file", { path: "temp/datafusion-architecture.md", start: 1, count: 20 });
      return "我已经读到这份文档。";
    });
    const messages = [{ ...userMessage, text: document }, { ...userMessage, id: "follow-up", text: "详细解释这里的 DataFusion 设计", timestamp: 2 }];
    await expect(service.chat({ id: discussion.id, requestId: "local-document", messages, kind: "chat", provider: "subscription" })).resolves.toMatchObject({ text: "我已经读到这份文档。" });
    expect(projects.run).toHaveBeenCalledWith(canonicalProject, undefined, "read_file", { path: "temp/datafusion-architecture.md", start: 1, count: 20 }, expect.any(AbortSignal));
    expect((await service.list())[0].context.projectPath).toBe(canonicalProject);
    service.dispose();
  });
  it("creates GPT-Live with the current protocol, bounded history and no returned credential", async () => {
    const { service, fetcher } = await fixture();
    fetcher.mockResolvedValue(response({ session: { id: "live_1" }, transport: { type: "webrtc", sdp: "answer" } }));
    const discussion = await service.create();
    expect(await service.live({ id: discussion.id, requestId: "live", messages: [userMessage], sdp: "v=0\r\n" })).toEqual({ sessionId: "live_1", sdp: "answer" });
    expect(fetcher.mock.calls[0][0]).toBe("https://api.openai.com/v1/live/sessions");
    const body = JSON.parse(String(fetcher.mock.calls[0][1]?.body));
    expect(body.session).toMatchObject({ model: "gpt-live-1", store: false, delegation: { type: "client" } });
    expect(body.session.input[1]).toMatchObject({ role: "user", content: [{ type: "input_text", text: userMessage.text }] });
    expect(body.session.client.data_channel.allowed_client_events).not.toContain("session.instructions.append");
  });
  it("cancels pending network work and does not expose server response bodies in errors", async () => {
    const { service, fetcher } = await fixture();
    const discussion = await service.create();
    fetcher.mockImplementation(async (_url, init) => new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("network abort")))));
    const pending = service.chat({ id: discussion.id, requestId: "pending", messages: [userMessage], kind: "chat" });
    const assertion = expect(pending).rejects.toThrow();
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalled());
    service.cancel("pending"); await assertion;
    fetcher.mockResolvedValue(new Response("a sensitive error body", { status: 401 }));
    await expect(service.chat({ id: discussion.id, requestId: "retry", messages: [], kind: "chat" })).rejects.toThrow("OpenAI 401");
  });
});

it("releases local voice leases on success, preparation failure and cancelled playback", async () => {
  const { service } = await fixture();
  const release = vi.fn();
  const stack = { retainVoice: () => release, ensureVoice: vi.fn(async () => undefined) };
  try {
    await expect(service.useLocalVoice(stack, async () => "ready")).resolves.toBe("ready");
    stack.ensureVoice.mockRejectedValueOnce(new Error("unavailable"));
    const play = vi.fn();
    await expect(service.useLocalVoice(stack, play)).rejects.toThrow("unavailable");
    expect(play).not.toHaveBeenCalled();
    await expect(service.useLocalVoice(stack, async () => { throw new Error("cancelled"); })).rejects.toThrow("cancelled");
    expect(release).toHaveBeenCalledTimes(3);
  } finally { service.dispose(); }
});
