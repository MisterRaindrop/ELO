import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import { deflateSync } from "node:zlib";
import { request } from "node:https";
import { createServer, type Server } from "node:http";
import { LocalVoiceBridge } from "../voice/local-voice-bridge";
import { randomUUID } from "node:crypto";
import type { AppSnapshot } from "../../shared/contracts";
import type { VoiceSource } from "../../shared/voice";
import { VoiceService } from "../voice/voice-service";
import { ProjectReader } from "../voice/project-reader";
import { MobileApprovals } from "./mobile-approvals";
import { MobileDiscussions, MOBILE_SUMMARY_TEXT } from "./mobile-discussions";
import { MobileServer, type MobileTerminal } from "./mobile-server";
import { registerMobileVoiceSettings } from "./mobile-voice-settings";
import { mobileSnapshot } from "./protocol";
import { MobileProjectBrowser } from "./mobile-project-browser";
import { CoreDatabase } from "../core/database";
import { BotRepository } from "../bots/BotRepository";
import { BotImageStore } from "../bots/bot-images";
import { MobileBots } from "./mobile-bots";
import { BotScheduleStore } from "../schedules/BotScheduleStore";
import type { BotSupervisor } from "../executions/BotSupervisor";
import type { ExecutionStore } from "../executions/ExecutionStore";

// Real HTTPS, discussion service and JSON persistence. Providers, SSH and
// Keychain are replaced. Explicit project tests read newly created temp folders.
describe("persisted mobile assistant workflow", () => {
  let directory: string; let server: MobileServer; let serverCertificate: string; let token: string;
  let service: VoiceService; let approvals: MobileApprovals; let discussions: MobileDiscussions;
  let projects: ProjectReader;
  let subscription: NonNullable<ConstructorParameters<typeof VoiceService>[0]["subscription"]>;
  let commands: Map<string, (input: any) => unknown>;
  let cancelled: boolean;
  let captureFails: boolean; let captureText: string; let captureCount: number;
  let decisions: boolean[];
  let state: AppSnapshot;
  let modelServer: Server | undefined; let modelBridge: LocalVoiceBridge | undefined;
  let modelRequests: Array<{ url: string; body: any }>;
  let botDatabase: CoreDatabase; let botRepository: BotRepository; let botImages: BotImageStore;
  /** Conversations the fixture Bot is still answering; "慢慢回复" keeps it busy for 8 seconds. */
  let botReplying: Array<{ conversationId: string }>;
  // Bot tasks as the Mac's execution store lists them, for the lock-screen card.
  let botExecutions: Array<Record<string, unknown>>;
  let botApprovals: Array<Record<string, unknown>>;
  let botDecisions: Array<{ approvalId: unknown; approve: unknown }>;
  async function localModelFixture() {
    modelRequests = [];
    modelServer = createServer((req, res) => {
      const chunks: Buffer[] = []; req.on("data", (data) => chunks.push(data));
      req.on("end", () => {
        modelRequests.push({ url: req.url!, body: JSON.parse(Buffer.concat(chunks).toString()) });
        res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ choices: [{ message: { content: "本机模型选项已收到" } }] }));
      });
    });
    await new Promise<void>((resolve, reject) => { modelServer!.once("error", reject); modelServer!.listen(0, "127.0.0.1", resolve); });
    const address = modelServer.address() as { port: number }; const endpoint = `http://127.0.0.1:${address.port}/v1`;
    modelBridge = new LocalVoiceBridge({ fetch: async (url, init) => {
      if (String(url) !== `${endpoint}/chat/completions`) throw new Error("Only the test loopback provider is permitted");
      return fetch(url, init);
    }, claudeCandidates: [], spawnClaude: vi.fn(() => { throw new Error("No CLI permitted"); }) });
    discussions = new MobileDiscussions(service, modelBridge, () => false);
    return endpoint;
  }
  let phoneTerminal: MobileTerminal; let phoneID: string;
  let createPhone: (source: { hostId: string; sessionId: string }, connectionID: string, key: string, read: () => import("../../shared/voice").PhoneTerminalScreen | undefined) => Promise<unknown>;
  let emitPhone: (event: { connectionId: string; data: string }) => void;
  function addPhoneShell() {
    state.hosts[0]!.sessions.push({ id: "phone-shell", hostId: "test-host", provider: "shell", remoteSessionId: "phone-shell", displayName: "手机普通终端", cwd: directory, runtimeState: "ready" });
  }
  function makeService() {
    return new VoiceService({ dataDirectory: directory, keychainService: "temporary-mobile-tests", snapshot: () => structuredClone(state), projects, subscription,
      keychain: { getSecret: vi.fn(async () => null), setSecret: vi.fn(), deleteSecret: vi.fn() },
      terminalProjectPath: async () => ({ cwd: directory, projectPath: directory }),
      terminalCapture: async () => { captureCount++; if (captureFails) throw new Error("Fixture tmux unavailable"); return captureText; },
      environmentKey: () => "", fetch: vi.fn(async () => { throw new Error("No external fetch permitted"); }),
      codexApproval: async (input, signal) => { const allowed = await approvals.request(input, () => new Promise(() => undefined), signal); decisions.push(allowed); return allowed; },
    });
  }
  beforeEach(async () => {
    modelServer = undefined; modelBridge = undefined;
    directory = await mkdtemp(join(tmpdir(), "moshi-discussions-test-")); cancelled = false; decisions = []; captureFails = false; captureCount = 0; captureText = "Fixture terminal initial\nAPI_KEY=fixture-private-key";
    const now = new Date().toISOString();
    state = { language: "zh-CN", tasks: [], stages: [], hosts: [{ host: { id: "test-host", displayName: "临时讨论主机", address: "test.invalid", username: "test", sshPort: 22, preferredTransport: "ssh", authKind: "ssh-agent", createdAt: now, updatedAt: now }, runtimeState: "online", sessions: [{ id: "test-session", hostId: "test-host", provider: "tmux", tmuxPane: "%42", remoteSessionId: "test-session", displayName: "临时项目", cwd: directory, runtimeState: "ready" }] }] };
    approvals = new MobileApprovals();
    projects = new ProjectReader({ run: vi.fn(async () => { throw new Error("No SSH permitted"); }) });
    vi.spyOn(projects, "run").mockResolvedValue({ root: directory });
    vi.spyOn(projects, "runCommand").mockResolvedValue({ exitCode: 0, stdout: "fixture-only", stderr: "", truncated: false });
    subscription = { account: vi.fn(async () => ({ available: true, signedIn: true, plan: "test" })), voices: vi.fn(async () => ({ options: ["cove", "juniper"], defaultVoice: "cove" })), models: vi.fn(), login: vi.fn(), live: vi.fn(), text: vi.fn(), speak: vi.fn(), stop: vi.fn(), dispose: vi.fn(), chat: vi.fn(async (input, signal) => {
      const history = JSON.parse(input.text.split("\n对话记录：")[1]!.split("\n")[0]!) as Array<{ text: string }>;
      const text = history.at(-1)!.text;
      if (text === MOBILE_SUMMARY_TEXT) {
        expect(input.tools).toEqual([]); expect(input.nativeTools).toBe(false); expect(input.remoteAgent).toBe(false); expect(input.cwd).toBeUndefined();
        expect(input.text).not.toContain("Fixture terminal");
        return "讨论结论：保留已有结论，下一步验证真机连接。";
      }
      if (text === "Allow temporary operation" || text === "Deny temporary operation") {
        try { await input.runTool!("run_command", { command: "fixture-command-never-executed" }); return "临时操作已允许"; }
        catch (error) { if (String(error).includes("未批准")) return "临时操作已拒绝"; throw error; }
      }
      if (text === "Cancel delayed response") return await new Promise<string>((_resolve, reject) => {
        input.onProgress?.("正在读取临时项目");
        const abort = () => { cancelled = true; reject(new Error("Fixture cancelled")); };
        if (signal.aborted) abort(); else signal.addEventListener("abort", abort, { once: true });
      });
      if (text === "Simulate provider error") { captureFails = true; throw new Error("临时供应商离线"); }
      if (text === "Read phone screen") {
        const initial = await input.runTool("read_terminal", {}) as { available: boolean; terminalSnapshot: string };
        expect(initial.available).toBe(true); expect(initial.terminalSnapshot).toContain("Phone 世界 é 😀 ready");
        expect(initial.terminalSnapshot).toContain("[credential omitted]");
        expect(initial.terminalSnapshot).not.toMatch(/obsolete|fixture-phone-secret|\u001b/u);
        emitPhone({ connectionId: phoneID, data: "\u001b[2J\u001b[HPhone refreshed 世界 é 😀\r\n" });
        await vi.waitFor(async () => expect(await input.runTool("read_terminal", {})).toMatchObject({ available: true, terminalSnapshot: expect.stringContaining("Phone refreshed 世界 é 😀") }), { timeout: 10_000, interval: 300 });
        return "已读取手机终端的新输出";
      }
      captureFails = false; captureText = "Fixture terminal recovered";
      input.onProgress?.("正在读取临时项目");
      expect(await input.runTool("read_terminal", {})).toMatchObject({ available: true, terminalSnapshot: captureText });
      return "恢复后的临时回复";
    }) };
    service = makeService(); discussions = new MobileDiscussions(service, { agentText: vi.fn(async () => { throw new Error("Local provider disabled in fixture"); }), cancel: vi.fn() }, () => false);
    commands = new Map<string, (input: any) => unknown>([
      ["voice:list", () => service.list()], ["voice:create", (input) => service.create(input?.source as VoiceSource)],
      ["mobile:discussion-queue-add", (input) => service.addMobileQueue(input)],
      ["mobile:discussion-queue", (input) => service.mobileQueue(input)],
      ["mobile:discussion-queue-update", (input) => service.updateMobileQueue(input)],
      ["mobile:discussion-create", (input) => service.createOnce(input.source, input.operationKey)],
      ["mobile:discussion-create-project", (input) => service.createProjectOnce(input.projectPath, input.operationKey)],
      ["voice:delete", (input) => service.delete(input.id)], ["voice:refresh-context", (input) => service.refreshContext(input.id, input.source)],
      ["mobile:discussion-send", (input) => discussions.send(input)], ["mobile:discussion-options", () => discussions.options()], ["voice:codex-models", (input) => service.codexModels(input?.id)], ["mobile:discussion-status", () => discussions.status()],
      ["mobile:discussion-summary", (input) => discussions.summarize(input)],
      ["mobile:discussion-cancel", (input) => discussions.cancel(input)], ["mobile:approvals", () => approvals.list()],
      ["mobile:approval-resolve", (input) => approvals.resolve(input)],
    ]);
    botDatabase = new CoreDatabase(join(directory, "temporary-bots.sqlite"));
    botRepository = new BotRepository(botDatabase);
    botRepository.initialize({ bots: [], conversations: [] });
    botReplying = [];
    botExecutions = []; botApprovals = []; botDecisions = [];
    // Task threads as the Mac keeps them; linking a task posts its prompt and a first Bot line in the thread.
    const threadSummaries = (conversationId: string) => botRepository.threads(conversationId).map((thread) => ({
      id: thread.id, taskId: thread.taskId, title: thread.title, unread: false, updatedAt: thread.updatedAt,
      status: thread.reviewState === "closed" ? "closed" : thread.reviewState === "queued" ? "waiting" : "idle",
    }));
    const botSupervisor = {
      replying: () => botReplying, createExecutions: () => { throw new Error("Fixture must not run remote sessions"); },
      threadSummaries,
      workingConversations: () => new Set<string>(),
      linkTasks: (conversationId: string, tasks: Array<{ id: string; title: string }>) => {
        for (const task of tasks) {
          const { thread, created } = botRepository.createThread(conversationId, task);
          if (!created) continue;
          botRepository.appendMessage({ conversationId: thread.id, sender: "me", clientMessageId: `task:${task.id}`, text: `请完成任务：${task.title}` });
          botRepository.appendMessage({ conversationId: thread.id, sender: "bot", senderBotId: "personal-assistant", text: `已开始：${task.title}` });
        }
        return threadSummaries(conversationId);
      },
      reviewThread: async (threadId: string, action: "read" | "skip" | "close" | "reopen") => threadSummaries(botRepository.reviewThread(threadId, action).parentId),
      unlinkThread: async (threadId: string) => {
        const parentId = botRepository.thread(threadId)!.parentId;
        botRepository.removeThread(threadId);
        return threadSummaries(parentId);
      },
      onUserMessage: (message: { conversationId: string; text?: string }) => {
        // "推进任务" moves the fixture's Bot task on: while running it asks for approval twice
        // (answered from the phone's card, then its notification), then it is done.
        const task = botExecutions.find((execution) => execution.conversationId === message.conversationId);
        if (message.text?.includes("推进任务") && task) {
          const at = new Date().toISOString();
          if (task.state === "running" && botDecisions.length === 1) {
            // The second request comes a few seconds later, after the phone has left the chat, so it notifies.
            setTimeout(() => {
              Object.assign(task, { state: "waiting_approval", updatedAt: new Date().toISOString() });
              botApprovals = [{ id: "approval-2", executionId: task.id, command: "git push origin main", risk: "medium", requestedAt: at }];
            }, 6_000);
            botRepository.appendMessage({ conversationId: message.conversationId, sender: "bot", senderBotId: "personal-assistant", text: "任务状态：稍后要你批准" });
            return;
          }
          if (task.state === "running" && botDecisions.length === 0) {
            Object.assign(task, { state: "waiting_approval", updatedAt: at });
            botApprovals = [{ id: "approval-1", executionId: task.id, command: "npm run package:mac", risk: "medium", requestedAt: at }];
          } else {
            Object.assign(task, { state: "done", lastReply: "架构说明整理好了，已经发到对话里。", updatedAt: at, finishedAt: at });
            botApprovals = [];
          }
          botRepository.appendMessage({ conversationId: message.conversationId, sender: "bot", senderBotId: "personal-assistant", text: `任务状态：${String(task.state)}` });
          return;
        }
        if (message.text?.includes("慢慢回复")) {
          botReplying = [{ conversationId: message.conversationId }];
          setTimeout(() => {
            botRepository.appendMessage({ conversationId: message.conversationId, sender: "bot", senderBotId: "personal-assistant", text: "慢慢想好了：明天先修登录。" });
            botReplying = [];
          }, 8_000);
          return;
        }
        botRepository.appendMessage({ conversationId: message.conversationId, sender: "bot", senderBotId: "personal-assistant", text: "临时 Bot 已收到" });
      },
    } as unknown as BotSupervisor;
    const mobileBots = new MobileBots(botRepository, botSupervisor, {
      list: () => botExecutions,
      active: () => botExecutions.filter((execution) => !["done", "failed", "cancelled"].includes(String(execution.state))),
      pendingApproval: (id: string) => botApprovals.find((approval) => approval.executionId === id),
      pendingApprovals: () => botApprovals,
    } as unknown as ExecutionStore,
      new BotScheduleStore(botDatabase), () => structuredClone(state), async () => "GPT-6 Sol", async () => [{ provider: "codex", id: "gpt-6-sol", label: "GPT-6 Sol", supportedEfforts: ["low", "medium", "high"] }],
      botImages = new BotImageStore(join(directory, "bot-images")));
    commands.set("mobile:bot-snapshot", () => mobileBots.snapshot());
    commands.set("mobile:bot-messages", (input) => mobileBots.messages(input));
    commands.set("mobile:bot-model-options", () => mobileBots.modelOptions());
    commands.set("mobile:bot-options", (input) => mobileBots.setOptions(input));
    commands.set("mobile:bot-create", (input) => mobileBots.create(input));
    commands.set("mobile:bot-send", (input) => mobileBots.send(input));
    commands.set("mobile:bot-execution-action", (input: { id: string; action: string; approvalId?: string; approve?: boolean }) => {
      const task = botExecutions.find((execution) => execution.id === input.id);
      if (input.action !== "approval" || !task || !botApprovals.some((approval) => approval.id === input.approvalId)) throw new Error("审批已经变化");
      botDecisions.push({ approvalId: input.approvalId, approve: input.approve });
      botApprovals = [];
      Object.assign(task, { state: "running", lastReply: input.approve ? "已批准，继续打包" : "已拒绝，换个办法", updatedAt: new Date().toISOString() });
      return { ok: true };
    });
    commands.set("mobile:bot-image-save", (input) => mobileBots.saveImage(input));
    commands.set("mobile:bot-image", (input) => mobileBots.image(input));
    commands.set("mobile:bot-link-session", (input) => mobileBots.linkSession(input));
    commands.set("mobile:bot-unlink-session", (input) => mobileBots.unlinkSession(input));
    commands.set("mobile:bot-link-tasks", (input) => botSupervisor.linkTasks(input.conversationId, (input.taskIds as string[])
      .map((taskId) => state.tasks.find((task) => task.id === taskId)).filter((task) => task !== undefined)));
    commands.set("mobile:bot-threads", (input) => botSupervisor.threadSummaries(input.conversationId));
    commands.set("mobile:bot-thread-review", (input) => botSupervisor.reviewThread(input.threadId, input.action));
    commands.set("mobile:bot-unlink-thread", (input) => botSupervisor.unlinkThread(input.threadId));
    registerMobileVoiceSettings(commands, service);
    const browser = new MobileProjectBrowser(directory);
    commands.set("mobile:project-directories", (input) => browser.list(input));
    await writeFile(join(directory, "cert.conf"), "[req]\ndistinguished_name=dn\nx509_extensions=v3\nprompt=no\n[dn]\nCN=Moshi Test\n[v3]\nsubjectAltName=IP:127.0.0.1\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n");
    execFileSync("/usr/bin/openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-keyout", join(directory, "key.pem"), "-out", join(directory, "cert.pem"), "-days", "1", "-config", join(directory, "cert.conf")], { stdio: "ignore" });
    phoneID = "";
    phoneTerminal = {
      open: vi.fn(async (input) => { if (input.sessionId !== "phone-shell") throw new Error("Only temporary phone shell permitted"); phoneID = randomUUID(); return { connectionId: phoneID, transport: "ssh" }; }),
      ready: vi.fn((connectionId) => emitPhone({ connectionId, data: "\u001b[2 qobsolete\r\u001b[2KPhone 世界 é 😀 ready\r\nAPI_KEY=fixture-phone-secret\r\n" })),
      write: vi.fn(() => { throw new Error("Phone screen test never types into a terminal"); }), resize: vi.fn(), close: vi.fn(),
      onData: (listener) => { emitPhone = listener; return () => undefined; }, onExit: () => () => undefined,
    };
    commands.set("tmux:list", () => []);
    createPhone = (source, connectionID, key, read) => service.createFromPhoneTerminalOnce(source, connectionID, key, read);
    const certificate = await readFile(join(directory, "cert.pem"), "utf8");
    serverCertificate = certificate;
    server = new MobileServer({ dataDirectory: join(directory, "mobile"), address: "127.0.0.1", port: 0, certificate, privateKey: await readFile(join(directory, "key.pem"), "utf8"), name: "Temporary assistant Mac", version: "test", snapshot: () => mobileSnapshot(state), commands,
      terminal: phoneTerminal, terminalDiscussion: (source, read) => service.createFromPhoneTerminal(source, read),
      terminalDiscussionOnce: (...args) => createPhone(...args),
    });
    await server.start(); token = "";
    token = (await call("/v1/pair", { code: new URL(server.createPairing()).searchParams.get("code"), name: "Temporary iPhone" })).body.token;
  });
  afterEach(async () => { modelBridge?.dispose(); if (modelServer) { modelServer.closeAllConnections(); await new Promise<void>((resolve) => modelServer!.close(() => resolve())); } approvals?.close(); service?.dispose(); await server?.stop(); botDatabase?.close(); await rm(directory, { recursive: true, force: true }); });
  async function call(path: string, body: unknown): Promise<{ status: number; body: any }> {
    return new Promise((resolve, reject) => {
      const req = request(server.url + path, { method: "POST", ca: serverCertificate, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) } }, (response) => {
        const chunks: Buffer[] = []; response.on("data", (chunk) => chunks.push(chunk)); response.on("end", () => resolve({ status: response.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString()) }));
      }); req.on("error", reject); req.end(JSON.stringify(body));
    });
  }
  const command = (name: string, input = {}) => call("/v1/command", { command: name, input, requestId: randomUUID() });

  it("syncs the Mac Bot contact, creates a Bot once and handles paired phone chat without a remote command", async () => {
    const initial = await command("mobile:bot-snapshot");
    expect(initial.status).toBe(200);
    expect(initial.body.result.bots).toEqual(expect.arrayContaining([expect.objectContaining({ id: "personal-assistant" })]));
    const operationId = randomUUID();
    const draft = { name: "临时手机 Bot", avatar: "sparkles", avatarKind: "symbol", responsibility: "测试", environment: "Mac" };
    const first = await command("mobile:bot-create", { operationId, draft });
    const retried = await command("mobile:bot-create", { operationId, draft });
    expect(first.status).toBe(200); expect(retried.body.result.conversation.id).toBe(first.body.result.conversation.id);
    const id = first.body.result.conversation.id as string;
    const sent = await command("mobile:bot-send", { conversationId: id, clientMessageId: "same-message", text: "你好" });
    expect(sent.status).toBe(200);
    expect((await command("mobile:bot-messages", { conversationId: id })).body.result.map((item: { text: string }) => item.text))
      .toEqual([expect.stringContaining("已创建"), "你好", "临时 Bot 已收到"]);
    const linked = await command("mobile:bot-link-session", { conversationId: id, hostId: "test-host", sessionId: "test-session" });
    expect(linked.status).toBe(200);
    expect(linked.body.result.linkedTargets).toEqual([{ hostId: "test-host", sessionId: "test-session" }]);
    expect((await command("mobile:bot-send", { conversationId: id, clientMessageId: "must-not-run", text: "不要在测试中运行远端命令" })).status).not.toBe(200);
  });
  async function create() {
    const result = await command("voice:create", { source: { hostId: "test-host", sessionId: "test-session" } });
    expect(result.status).toBe(200); return result.body.result.id as string;
  }
  async function persisted() {
    const reopened = makeService(); try { return await reopened.list(); } finally { reopened.dispose(); }
  }
  it("persists authenticated summaries, retries failed disk writes and prevents regeneration after restart", async () => {
    const id = await create();
    expect((await command("mobile:discussion-send", { id, requestId: "history", text: "Continue after failure" })).status).toBe(200);
    const captureBefore = captureCount;
    const input = { id, requestId: "summary-once", backend: "claude", text: "must not execute" };
    const paired = token; token = "";
    expect((await command("mobile:discussion-summary", input)).status).toBe(401); token = paired;
    const obstruction = join(directory, "voice-discussions.json.tmp"); await mkdir(obstruction);
    try { expect((await command("mobile:discussion-summary", input)).status).not.toBe(200); }
    finally { await rm(obstruction, { recursive: true, force: true }); }
    expect((await persisted())[0]!.messages).toHaveLength(2); expect(subscription.chat).toHaveBeenCalledTimes(1);
    expect((await command("mobile:discussion-summary", input)).status).toBe(200);
    expect((await persisted())[0]!.messages.map((m) => m.text)).toEqual(["Continue after failure", "恢复后的临时回复", MOBILE_SUMMARY_TEXT, "讨论结论：保留已有结论，下一步验证真机连接。"]);
    expect(captureCount).toBe(captureBefore); expect(subscription.chat).toHaveBeenCalledTimes(2); expect(projects.runCommand).not.toHaveBeenCalled();
    service.dispose(); service = makeService();
    discussions = new MobileDiscussions(service, { agentText: vi.fn(), cancel: vi.fn() }, () => false);
    expect((await command("mobile:discussion-summary", input)).status).not.toBe(200);
    expect((await persisted())[0]!.messages).toHaveLength(4); expect(subscription.chat).toHaveBeenCalledTimes(2);
  });
  it("delivers transient provider progress over authenticated HTTPS without adding it to history", async () => {
    const id = await create();
    let finish!: (text: string) => void;
    vi.mocked(subscription.chat).mockImplementationOnce(async (input) => {
      input.onProgress?.("正在读取临时文件\nAPI_KEY=temporary-progress-secret");
      return await new Promise<string>((resolve) => { finish = resolve; });
    });
    const sending = command("mobile:discussion-send", { id, requestId: "progress-http", text: "Temporary progress" });
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    try {
      const status = await command("mobile:discussion-status");
      expect(status.status).toBe(200);
      expect(status.body.result).toEqual([expect.objectContaining({ id, requestId: "progress-http", progress: "正在读取临时文件 API_KEY=[credential omitted]", progressAt: expect.any(String) })]);
      expect((await persisted())[0]!.messages.map((message) => message.text)).toEqual(["Temporary progress"]);
    } finally { finish("最终回复"); }
    expect((await sending).status).toBe(200);
    service.emit("progress", { requestId: "progress-http", text: "late status" });
    expect((await command("mobile:discussion-status")).body.result).toEqual([]);
    expect((await persisted())[0]!.messages.map((message) => message.text)).toEqual(["Temporary progress", "最终回复"]);
  });
  it("recovers durable creations over HTTPS after restart, scopes identities to devices and rejects conflicting reuse", async () => {
    const input = { operationId: randomUUID(), source: { hostId: "test-host", sessionId: "test-session" }, operationKey: "phone-cannot-choose-this" };
    const first = await command("mobile:discussion-create", input); expect(first.status).toBe(200);
    const original = first.body.result.id;
    service.dispose(); service = makeService();
    await server.stop(); await server.start();
    const retry = await command("mobile:discussion-create", input); expect(retry.status).toBe(200); expect(retry.body.result.id).toBe(original);
    expect((await command("mobile:discussion-create", { ...input, source: undefined })).status).not.toBe(200);
    expect((await command("mobile:discussion-create", { ...input, operationId: "bad" })).status).toBe(400);
    const originalToken = token;
    token = (await call("/v1/pair", { code: new URL(server.createPairing()).searchParams.get("code"), name: "Other temporary phone" })).body.token;
    const other = await command("mobile:discussion-create", input); expect(other.status).toBe(200); expect(other.body.result.id).not.toBe(original);
    expect(await persisted()).toHaveLength(2);
    token = originalToken; await service.delete(original);
    expect((await command("mobile:discussion-create", input)).status).not.toBe(200);
    expect(await persisted()).toHaveLength(1);
  });
  it("appends once through HTTPS, strips phone execution overrides and scopes receipts to devices", async () => {
    const record = await service.create();
    const input = { id: record.id, operationId: randomUUID(), text: "HTTPS queued", backend: "ollama", operationKey: "forged", settings: { backend: "claude" }, origin: "desktop" };
    const handler = vi.fn((value: unknown) => service.addMobileQueue(value)); commands.set("mobile:discussion-queue-add", handler);
    const original = token; token = ""; expect((await command("mobile:discussion-queue-add", input)).status).toBe(401); expect(handler).not.toHaveBeenCalled(); token = original;
    expect((await command("mobile:discussion-queue-add", input)).status).toBe(200);
    expect(handler.mock.calls[0][0]).toEqual({ id: record.id, text: "HTTPS queued", backend: "ollama", operationKey: expect.stringMatching(/^[a-f0-9]{64}$/u) });
    service.dispose(); service = makeService(); await server.stop(); await server.start();
    expect((await command("mobile:discussion-queue-add", input)).status).toBe(200); expect((await service.list())[0].queue).toHaveLength(1);
    expect((await command("mobile:discussion-queue-add", { ...input, text: "Changed" })).status).not.toBe(200);
    token = (await call("/v1/pair", { code: new URL(server.createPairing()).searchParams.get("code"), name: "Other enqueue phone" })).body.token;
    expect((await command("mobile:discussion-queue-add", input)).status).toBe(200); expect((await service.list())[0].queue).toHaveLength(2);
    commands.set("voice:chat", vi.fn(() => { throw new Error("Raw route must not execute"); }));
    expect((await command("voice:chat", { id: record.id })).status).toBe(404); expect(commands.get("voice:chat")).not.toHaveBeenCalled();
    await server.revokeAll(); expect((await command("mobile:discussion-queue-add", input)).status).toBe(401);
    expect(subscription.chat).not.toHaveBeenCalled(); expect(phoneTerminal.open).not.toHaveBeenCalled();
  });
  it.runIf(process.env.MOSHI_QUEUE_CREATE_SWIFT_PACKAGE)("recovers Swift queue creation after local and remote failures without duplicating it", async () => {
    const record = await service.create(); const inputs: unknown[] = [];
    commands.set("mobile:discussion-queue-add", async (input) => {
      inputs.push(structuredClone(input)); const result = await service.addMobileQueue(input);
      if (inputs.length === 1) { service.dispose(); service = makeService(); throw new Error("Temporary lost enqueue response"); }
      return result;
    });
    const result = await promisify(execFile)("/usr/bin/swift", ["test", "--scratch-path", "/private/tmp/moshi-core-queue-add", "--filter", "QueueCreationTests"], {
      cwd: process.env.MOSHI_QUEUE_CREATE_SWIFT_PACKAGE, timeout: 120_000,
      env: { ...process.env, MOSHI_QUEUE_CREATE_INVITATION: server.createPairing(), MOSHI_QUEUE_CREATE_DISCUSSION: record.id },
    });
    await writeFile("/private/tmp/moshi-queue-add-swift-live.log", result.stdout + result.stderr);
    expect(inputs).toHaveLength(3); expect(inputs[0]).toEqual(inputs[1]); expect(inputs[1]).toEqual(inputs[2]);
    expect((await persisted())[0].queue).toHaveLength(1); expect((await persisted())[0].queue![0]).toMatchObject({ text: "Swift enqueued", settings: { backend: "ollama" }, origin: "phone" });
    expect(subscription.chat).not.toHaveBeenCalled();
  }, 150_000);
  it.runIf(process.env.MOSHI_QUEUE_CREATE_UI_PROJECT)("creates and confirms a new queue message after native iPhone relaunch", async () => {
    const record = await service.create(); const project = process.env.MOSHI_QUEUE_CREATE_UI_PROJECT!; const inputs: unknown[] = [];
    commands.set("mobile:discussion-queue-add", async (input) => {
      inputs.push(structuredClone(input)); const result = await service.addMobileQueue(input);
      if (inputs.length === 1) { service.dispose(); service = makeService(); throw new Error("临时排队响应中断，请重试确认"); }
      return result;
    });
    const fixture = join(project, "MoshiUITests", "QueueCreationFixture.json");
    await writeFile(fixture, JSON.stringify({ invitation: server.createPairing(), id: record.id }), { mode: 0o600 });
    try {
      await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project });
      const log = createWriteStream("/private/tmp/moshi-native-queue-add-result.log");
      try {
        await new Promise<void>((resolve, reject) => {
          const child = spawn("/usr/bin/xcodebuild", ["-project", "Moshi.xcodeproj", "-scheme", "Moshi", "-destination", process.env.MOSHI_UI_DESTINATION ?? "platform=iOS Simulator,id=6A0653E3-41D7-421D-B62C-669C2CDE8AB9", "-derivedDataPath", "/private/tmp/moshi-ios-live-derived", "-only-testing:MoshiUITests/MacQueueCreationUITests", "test"], { cwd: project, timeout: 420_000 });
          child.stdout.pipe(log, { end: false }); child.stderr.pipe(log, { end: false }); child.on("error", reject);
          child.on("close", (code) => code === 0 ? resolve() : reject(new Error(`Native queue creation failed (${code}); see /private/tmp/moshi-native-queue-add-result.log`)));
        });
      } finally { await new Promise<void>((resolve) => log.end(resolve)); }
    } finally { await rm(fixture, { force: true }); await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project }); }
    expect(inputs).toHaveLength(2); expect(inputs[0]).toEqual(inputs[1]);
    expect((await persisted())[0]).toMatchObject({ messages: [], queue: [{ text: "Native enqueued message", origin: "phone", settings: { backend: "ollama" } }] });
    expect((await persisted())[0].queue).toHaveLength(1);
    expect(subscription.chat).not.toHaveBeenCalled(); expect(phoneTerminal.open).not.toHaveBeenCalled();
  }, 450_000);
  async function queueFixture() {
    const discussion = await service.create();
    await service.save(discussion.id, [], "Mac draft stays", [{ id: "phone-queue", text: "Original queued message", createdAt: 1, status: "failed", error: "Interrupted", settings: { backend: "codex", voice: "vivian", playback: "steady" } }]);
    return discussion.id;
  }
  it("authenticates queue reads and binds durable queue updates to the paired device", async () => {
    const id = await queueFixture(); const originalToken = token; token = "";
    expect((await command("mobile:discussion-queue", { id })).status).toBe(401); token = originalToken;
    const item = (await command("mobile:discussion-queue", { id })).body.result.items[0];
    const input = { id, itemId: item.id, revision: item.revision, operationId: randomUUID(), action: "edit", text: "Updated from HTTPS", operationKey: "cannot-forge" };
    expect((await command("mobile:discussion-queue-update", input)).status).toBe(200);
    service.dispose(); service = makeService(); await server.stop(); await server.start();
    expect((await command("mobile:discussion-queue-update", input)).status).toBe(200);
    token = (await call("/v1/pair", { code: new URL(server.createPairing()).searchParams.get("code"), name: "Other queue phone" })).body.token;
    expect((await command("mobile:discussion-queue-update", input)).status).not.toBe(200);
    token = originalToken;
    expect((await command("mobile:discussion-queue-update", { ...input, text: "Changed retry" })).status).not.toBe(200);
    expect((await command("mobile:discussion-queue-update", { ...input, operationId: "bad" })).status).toBe(400);
    await server.revokeAll(); expect((await command("mobile:discussion-queue", { id })).status).toBe(401);
    expect((await persisted())[0]).toMatchObject({ draft: "Mac draft stays", queue: [{ text: "Updated from HTTPS", status: "failed" }] });
    expect(subscription.chat).not.toHaveBeenCalled(); expect(phoneTerminal.open).not.toHaveBeenCalled();
  });
  it.runIf(process.env.MOSHI_QUEUE_SWIFT_PACKAGE)("restores Swift queue operations across disk failure, lost response, restart and changed pairing", async () => {
    const id = await queueFixture(); const inputs: unknown[] = [];
    commands.set("mobile:discussion-queue-update", async (input) => {
      inputs.push(structuredClone(input)); const result = await service.updateMobileQueue(input);
      if (inputs.length === 1) { service.dispose(); service = makeService(); throw new Error("Temporary lost queue response"); }
      return result;
    });
    const result = await promisify(execFile)("/usr/bin/swift", ["test", "--scratch-path", "/private/tmp/moshi-core-phone-queue", "--filter", "DiscussionQueueTests"], {
      cwd: process.env.MOSHI_QUEUE_SWIFT_PACKAGE, timeout: 120_000,
      env: { ...process.env, MOSHI_QUEUE_TEST_INVITATION: server.createPairing(), MOSHI_QUEUE_TEST_DISCUSSION: id },
    });
    await writeFile("/private/tmp/moshi-phone-queue-swift-live.log", result.stdout + result.stderr);
    expect(inputs).toHaveLength(3); expect(inputs[0]).toEqual(inputs[1]); expect(inputs[1]).toEqual(inputs[2]);
    expect((await persisted())[0]).toMatchObject({ draft: "Mac draft stays", queue: [{ text: "Swift edited text", status: "failed" }] });
    expect(subscription.chat).not.toHaveBeenCalled();
  }, 150_000);
  it.runIf(process.env.MOSHI_QUEUE_UI_PROJECT)("edits, recovers, retries and withdraws queue items in native iPhone UI", async () => {
    const id = await queueFixture(); const project = process.env.MOSHI_QUEUE_UI_PROJECT!;
    const inputs: Array<any> = [];
    commands.set("mobile:discussion-queue-update", async (input) => {
      inputs.push(structuredClone(input)); const result = await service.updateMobileQueue(input);
      if (inputs.length === 1) { service.dispose(); service = makeService(); throw new Error("临时队列响应中断，请重试确认"); }
      return result;
    });
    const fixture = join(project, "MoshiUITests", "QueueFixture.json");
    await writeFile(fixture, JSON.stringify({ invitation: server.createPairing(), id }), { mode: 0o600 });
    try {
      await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project });
      const log = createWriteStream("/private/tmp/moshi-native-queue-result.log");
      try {
        await new Promise<void>((resolve, reject) => {
          const child = spawn("/usr/bin/xcodebuild", ["-project", "Moshi.xcodeproj", "-scheme", "Moshi", "-destination", process.env.MOSHI_UI_DESTINATION ?? "platform=iOS Simulator,id=6A0653E3-41D7-421D-B62C-669C2CDE8AB9", "-derivedDataPath", "/private/tmp/moshi-ios-live-derived", "-only-testing:MoshiUITests/MacDiscussionQueueUITests", "test"], { cwd: project, timeout: 420_000 });
          child.stdout.pipe(log, { end: false }); child.stderr.pipe(log, { end: false }); child.on("error", reject);
          child.on("close", (code) => code === 0 ? resolve() : reject(new Error(`Native queue failed (${code}); see /private/tmp/moshi-native-queue-result.log`)));
        });
      } finally { await new Promise<void>((resolve) => log.end(resolve)); }
    } finally { await rm(fixture, { force: true }); await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project }); }
    expect(inputs.map((input) => input.action)).toEqual(["edit", "edit", "retry", "withdraw"]);
    expect(inputs[0]).toEqual(inputs[1]);
    expect((await persisted())[0]).toMatchObject({ draft: "Mac draft stays", queue: [], messages: [] });
    expect(subscription.chat).not.toHaveBeenCalled(); expect(phoneTerminal.open).not.toHaveBeenCalled();
  }, 450_000);
  it("browses local folders only after pairing and stops returning names after revocation", async () => {
    const workspace = join(directory, "workspace"); await mkdir(workspace);
    const folder = join(workspace, "临时目录"); await mkdir(folder);
    await writeFile(join(workspace, "key.pem"), "synthetic-only");
    const browser = new MobileProjectBrowser(workspace);
    const handler = vi.fn((input: unknown) => browser.list(input)); commands.set("mobile:project-directories", handler);
    const original = token; token = "";
    expect((await command("mobile:project-directories")).status).toBe(401); expect(handler).not.toHaveBeenCalled();
    token = original;
    const response = await command("mobile:project-directories");
    expect(response.status).toBe(200); expect(response.body.result.entries).toEqual([{ name: "临时目录", path: await realpath(folder) }]);
    expect(response.body.result.entries).not.toContainEqual(expect.objectContaining({ name: "key.pem" }));
    await server.revokeAll();
    expect((await command("mobile:project-directories")).status).toBe(401); expect(handler).toHaveBeenCalledTimes(1);
    expect(phoneTerminal.open).not.toHaveBeenCalled(); expect(subscription.chat).not.toHaveBeenCalled();
  });
  it("withholds an in-flight folder response if device authorization is revoked", async () => {
    let finish!: () => void;
    commands.set("mobile:project-directories", async () => {
      await new Promise<void>((resolve) => { finish = resolve; });
      return { path: directory, entries: [{ name: "synthetic-private-project", path: join(directory, "synthetic-private-project") }] };
    });
    const pending = command("mobile:project-directories");
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    await server.revokeAll(); finish();
    const response = await pending; expect(response.status).toBe(401); expect(JSON.stringify(response.body)).not.toContain("synthetic-private-project");
  });
  it("creates local projects without a host and recovers device-scoped receipts after restart and a moved directory", async () => {
    state.hosts = [];
    const folder = join(directory, "项目 with spaces"); await mkdir(folder); const project = await realpath(folder);
    const reader = new ProjectReader({ run: vi.fn(async () => { throw new Error("No SSH permitted"); }) });
    vi.mocked(projects.run).mockImplementation(async (root, host, operation) => {
      expect(root).toBe(project); expect(host).toBeUndefined(); expect(operation).toBe("inspect");
      return reader.run(root, undefined, operation);
    });
    const input = { operationId: randomUUID(), projectPath: project, source: { hostId: "untrusted", sessionId: "untrusted" }, operationKey: "client-cannot-choose-this" };
    const [first, duplicate] = await Promise.all([command("mobile:discussion-create-project", input), command("mobile:discussion-create-project", input)]);
    expect(first.status).toBe(200); expect(duplicate.body.result.id).toBe(first.body.result.id);
    expect(first.body.result.context).toMatchObject({ mode: "work", projectPath: project, terminalSnapshot: "" });
    expect(first.body.result.context.source).toBeUndefined();
    const originalToken = token;
    token = (await call("/v1/pair", { code: new URL(server.createPairing()).searchParams.get("code"), name: "Other project phone" })).body.token;
    const other = await command("mobile:discussion-create-project", input);
    expect(other.status).toBe(200); expect(other.body.result.id).not.toBe(first.body.result.id); token = originalToken;
    vi.mocked(subscription.chat).mockImplementationOnce(async (request) => {
      expect(request.cwd).toBe(project); return "临时项目上下文已收到";
    });
    const reply = await command("mobile:discussion-send", { id: first.body.result.id, requestId: "project-routing", text: "Inspect this temporary project", backend: "subscription" });
    expect(reply.status).toBe(200);
    expect(reply.body.result.messages.at(-1).text).toBe("临时项目上下文已收到");
    const reads = vi.mocked(projects.run).mock.calls.length;
    await rename(project, project + "-moved"); service.dispose(); service = makeService();
    await server.stop(); await server.start();
    expect((await command("mobile:discussion-create-project", input)).body.result.id).toBe(first.body.result.id);
    expect((await command("mobile:discussion-create-project", { ...input, projectPath: project + "-moved" })).status).not.toBe(200);
    expect((await command("mobile:discussion-create", { operationId: input.operationId })).status).not.toBe(200);
    expect(projects.run).toHaveBeenCalledTimes(reads);
    await service.delete(first.body.result.id);
    expect((await command("mobile:discussion-create-project", input)).status).not.toBe(200);
    expect(await persisted()).toHaveLength(1);
    expect(subscription.chat).toHaveBeenCalledTimes(1); expect(phoneTerminal.open).not.toHaveBeenCalled();
  });
  it("rejects malformed project creation before inspection and rejects files or missing directories without receipts", async () => {
    for (const path of [null, {}, 42, "", "~/project", "relative", "/", "/tmp\nproject", "x".repeat(4097)]) {
      expect((await command("mobile:discussion-create-project", { operationId: randomUUID(), projectPath: path })).status).not.toBe(200);
    }
    expect((await command("mobile:discussion-create-project", { operationId: "bad", projectPath: directory })).status).toBe(400);
    expect(projects.run).not.toHaveBeenCalled();
    const file = join(directory, "file.txt"); await writeFile(file, "temporary");
    const reader = new ProjectReader({ run: vi.fn(async () => { throw new Error("No SSH permitted"); }) });
    vi.mocked(projects.run).mockImplementation(async (root, host, operation) => {
      expect([file, join(directory, "missing")]).toContain(root); expect(host).toBeUndefined();
      return reader.run(root, undefined, operation);
    });
    for (const projectPath of [file, join(directory, "missing")]) {
      expect((await command("mobile:discussion-create-project", { operationId: randomUUID(), projectPath })).status).not.toBe(200);
    }
    expect(await service.list()).toEqual([]);
    await expect(readFile(join(directory, "voice-discussions.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });
  it.runIf(process.env.MOSHI_DISCUSSION_SWIFT_PACKAGE)("recovers Swift discussion creation after disk failure, response loss and app reload", async () => {
    const inputs: unknown[] = [];
    commands.set("mobile:discussion-create", async (input) => {
      inputs.push(structuredClone(input));
      const result = await service.createOnce(input.source, input.operationKey);
      if (inputs.length === 1) { service.dispose(); service = makeService(); throw new Error("Temporary lost creation response"); }
      return result;
    });
    const result = await promisify(execFile)("/usr/bin/swift", ["test", "--scratch-path", "/private/tmp/moshi-core-discussion-create", "--filter", "DiscussionCreationTests"], {
      cwd: process.env.MOSHI_DISCUSSION_SWIFT_PACKAGE, timeout: 120_000,
      env: { ...process.env, MOSHI_DISCUSSION_TEST_INVITATION: server.createPairing() },
    });
    await writeFile("/private/tmp/moshi-discussion-create-swift.log", result.stdout + result.stderr);
    expect(inputs).toHaveLength(3); expect(inputs[0]).toEqual(inputs[1]); expect(inputs[1]).toEqual(inputs[2]);
    expect(await persisted()).toHaveLength(1);
  }, 150_000);
  it("approves or rejects exact operations over HTTPS and persists only actual responses", async () => {
    const id = await create();
    for (const allowed of [true, false]) {
      const pending = command("mobile:discussion-send", { id, requestId: randomUUID(), text: allowed ? "Allow temporary operation" : "Deny temporary operation" });
      await vi.waitFor(() => expect(approvals.list()).toHaveLength(1));
      const approval = (await command("mobile:approvals")).body.result[0];
      expect(approval).toMatchObject({ kind: "command", detail: "fixture-command-never-executed", cwd: directory });
      expect((await command("mobile:approval-resolve", { id: approval.id, allowed })).status).toBe(200);
      expect((await pending).status).toBe(200);
      expect((await command("mobile:approval-resolve", { id: approval.id, allowed })).status).not.toBe(200);
    }
    expect(projects.runCommand).toHaveBeenCalledTimes(1);
    expect(decisions).toEqual([true, false]); expect(approvals.list()).toEqual([]);
    expect((await persisted())[0]!.messages.map((message) => message.text)).toEqual(["Allow temporary operation", "临时操作已允许", "Deny temporary operation", "临时操作已拒绝"]);
  });
  it("cancels a real service request and recovers after a provider failure without duplicate user text", async () => {
    const id = await create();
    const sending = command("mobile:discussion-send", { id, requestId: "cancel-me", text: "Cancel delayed response" });
    await vi.waitFor(() => expect(subscription.chat).toHaveBeenCalled());
    expect((await command("mobile:discussion-cancel", { requestId: "cancel-me" })).status).toBe(200);
    expect((await sending).status).not.toBe(200); expect(cancelled).toBe(true);
    expect((await command("mobile:discussion-send", { id, requestId: "error", text: "Simulate provider error" })).status).not.toBe(200);
    expect((await command("mobile:discussion-send", { id, requestId: "error", text: "Simulate provider error" })).status).not.toBe(200);
    expect((await command("mobile:discussion-send", { id, requestId: "continue", text: "Continue after failure" })).status).toBe(200);
    expect((await persisted())[0]!.messages.map((message) => message.text)).toEqual(["Cancel delayed response", "Simulate provider error", "Continue after failure", "恢复后的临时回复"]);
    expect(discussions.status()).toEqual([]);
    expect((await command("voice:delete", { id })).status).toBe(200); expect(await persisted()).toEqual([]);
  });
  it("cancels while waiting for approval without running the pending command", async () => {
    const id = await create();
    const sending = command("mobile:discussion-send", { id, requestId: "cancel-approval", text: "Allow temporary operation" });
    await vi.waitFor(() => expect(approvals.list()).toHaveLength(1));
    const approvalId = approvals.list()[0]!.id;
    expect((await command("mobile:discussion-cancel", { requestId: "cancel-approval" })).status).toBe(200);
    expect((await sending).status).not.toBe(200);
    expect((await command("mobile:approval-resolve", { id: approvalId, allowed: true })).status).not.toBe(200);
    expect(approvals.list()).toEqual([]); expect(discussions.status()).toEqual([]); expect(projects.runCommand).not.toHaveBeenCalled();
    expect((await persisted())[0]!.messages.map((message) => message.role)).toEqual(["user"]);
  });
  it("rejects a replay after restarting the discussion service without another provider call", async () => {
    const id = await create();
    const input = { id, requestId: randomUUID(), text: "Continue after failure" };
    const send = commands.get("mobile:discussion-send")!;
    commands.set("mobile:discussion-send", async (value) => {
      await send(value);
      throw new Error("Temporary response failure after saved reply");
    });
    expect((await command("mobile:discussion-send", input)).status).not.toBe(200);
    expect(subscription.chat).toHaveBeenCalledTimes(1);
    service.dispose(); service = makeService();
    discussions = new MobileDiscussions(service, { agentText: vi.fn(), cancel: vi.fn() }, () => false);
    commands.set("mobile:discussion-send", (value) => discussions.send(value));
    expect((await command("mobile:discussion-send", input)).status).not.toBe(200);
    expect(subscription.chat).toHaveBeenCalledTimes(1);
    const records = (await command("voice:list")).body.result;
    expect(records[0].messages.map((message: { id: string }) => message.id)).toEqual([input.requestId, `${input.requestId}-reply`]);
    expect(records[0].messages.map((message: { text: string }) => message.text)).toEqual([input.text, "恢复后的临时回复"]);
  });
  it("preserves desktop messages, draft and queue during phone context reads and delayed replies", async () => {
    const id = await create();
    const base = structuredClone((await service.list())[0]!);
    let releaseContext!: () => void; let releaseReply!: (text: string) => void;
    const contextGate = new Promise<void>((resolve) => { releaseContext = resolve; });
    const replyGate = new Promise<string>((resolve) => { releaseReply = resolve; });
    const refresh = service.refreshContext.bind(service);
    const refreshing = vi.spyOn(service, "refreshContext").mockImplementationOnce(async (...args) => {
      const result = await refresh(...args); await contextGate; return result;
    });
    vi.mocked(subscription.chat).mockImplementationOnce(() => replyGate);
    const input = { id, requestId: randomUUID(), text: "Phone question" };
    const sending = command("mobile:discussion-send", input);
    const desktop = { id: "desktop-1", role: "user" as const, origin: "text" as const, text: "Desktop during context lookup", timestamp: 1 };
    const queue = [{ id: "desktop-queue", text: "Desktop next", createdAt: 1, status: "queued", settings: { backend: "codex", voice: "vivian", playback: "steady" } }];
    try {
      await vi.waitFor(() => expect(refreshing).toHaveBeenCalled());
      await service.save(id, [desktop], "Desktop draft", queue, base);
      releaseContext();
      await vi.waitFor(() => expect(subscription.chat).toHaveBeenCalled());
      const modelText = vi.mocked(subscription.chat).mock.calls[0]![0].text;
      expect(modelText).toContain(desktop.text); expect(modelText).toContain(input.text);
      const latest = structuredClone((await service.list())[0]!);
      await service.save(id, [...latest.messages, { ...desktop, id: "desktop-2", text: "Desktop during reply" }], "New desktop draft", queue, latest);
      releaseReply("Phone reply"); expect((await sending).status).toBe(200);
      // A delayed old-window save cannot remove phone delivery identifiers.
      await service.save(id, [desktop], base.draft, base.queue, base);
      const records = await persisted();
      expect(records[0]).toMatchObject({ draft: "New desktop draft", queue });
      expect(records[0]!.messages.map((message) => message.id)).toEqual([desktop.id, input.requestId, "desktop-2", `${input.requestId}-reply`]);
      service.dispose(); service = makeService();
      discussions = new MobileDiscussions(service, { agentText: vi.fn(), cancel: vi.fn() }, () => false);
      expect((await command("mobile:discussion-send", input)).status).not.toBe(200);
      expect(subscription.chat).toHaveBeenCalledTimes(1);
      const rawSave = vi.fn(); commands.set("voice:save", rawSave);
      expect((await command("voice:save", { id, messages: [], draft: "erase" })).status).not.toBe(200);
      expect(rawSave).not.toHaveBeenCalled();
    } finally { releaseContext(); releaseReply("Cleanup reply"); await sending; }
  });
  it("does not confirm a failed user-message write over HTTPS and safely retries the original ID", async () => {
    const id = await create();
    const input = { id, requestId: randomUUID(), text: "Continue after failure" };
    const save = service.appendMessage.bind(service);
    vi.spyOn(service, "appendMessage").mockImplementationOnce(async (...args) => {
      // Obstruct the real atomic-write path only for this message, after context refresh.
      const obstruction = join(directory, "voice-discussions.json.tmp");
      await mkdir(obstruction);
      try { return await save(...args); } finally { await rm(obstruction, { recursive: true, force: true }); }
    });
    expect((await command("mobile:discussion-send", input)).status).not.toBe(200);
    expect(subscription.chat).not.toHaveBeenCalled(); expect(discussions.status()).toEqual([]);
    const listed = await command("voice:list"); expect(listed.status).toBe(200);
    expect(listed.body.result[0].messages).toEqual([]);
    expect((await persisted())[0]!.messages).toEqual([]);
    expect((await command("mobile:discussion-send", input)).status).toBe(200);
    expect(subscription.chat).toHaveBeenCalledTimes(1);
    expect((await persisted())[0]!.messages.map((message) => message.id)).toEqual([input.requestId, `${input.requestId}-reply`]);
  });
  it("keeps the committed user message but never exposes a reply whose disk write failed", async () => {
    const id = await create();
    const input = { id, requestId: randomUUID(), text: "Continue after failure" };
    const save = service.appendMessage.bind(service); let obstructReply = true;
    vi.spyOn(service, "appendMessage").mockImplementation(async (...args) => {
      const message = args[1];
      if (!obstructReply || message.role !== "assistant") return save(...args);
      obstructReply = false;
      const obstruction = join(directory, "voice-discussions.json.tmp");
      await mkdir(obstruction);
      try { return await save(...args); } finally { await rm(obstruction, { recursive: true, force: true }); }
    });
    expect((await command("mobile:discussion-send", input)).status).not.toBe(200);
    const listed = await command("voice:list"); expect(listed.status).toBe(200);
    expect(listed.body.result[0].messages.map((message: { id: string }) => message.id)).toEqual([input.requestId]);
    expect((await persisted())[0]!.messages).toEqual(listed.body.result[0].messages);
    expect((await command("mobile:discussion-send", input)).status).not.toBe(200);
    expect(subscription.chat).toHaveBeenCalledTimes(1);
    expect((await command("mobile:discussion-send", { ...input, requestId: randomUUID() })).status).toBe(200);
    expect(subscription.chat).toHaveBeenCalledTimes(2);
    expect((await persisted())[0]!.messages).toHaveLength(3);
  });
  it("persists separate voice preferences, recovers after a failed reply, and keeps credential commands closed", async () => {
    expect((await command("voice:config")).body.result).toMatchObject({ provider: "subscription", hasKey: false, selectedVoice: null });
    expect((await command("voice:set-voice", { provider: "subscription", voice: "juniper" })).status).toBe(200);
    expect((await command("voice:set-voice", { provider: "api", voice: "marin" })).status).toBe(200);
    expect((await command("voice:config")).body.result.provider).toBe("subscription");
    // The write succeeds but fetching the returned account status fails.
    vi.mocked(subscription.account).mockRejectedValueOnce(new Error("Temporary account lookup failure"));
    expect((await command("voice:set-provider", { provider: "api" })).status).not.toBe(200);
    expect((await command("voice:config")).body.result).toMatchObject({ provider: "api", selectedVoice: "marin" });
    expect((await command("voice:config", { provider: "subscription" })).body.result.selectedVoice).toBe("juniper");
    expect((await command("voice:set-voice", { provider: "subscription", voice: "unsupported" })).status).not.toBe(200);
    expect((await command("voice:set-provider", { provider: "invalid" })).status).not.toBe(200);
    for (const name of ["voice:save-key", "voice:delete-key", "voice:login"]) {
      expect((await command(name, { key: "must-not-be-written" })).status).not.toBe(200);
    }
    const reopened = makeService();
    try { expect(await reopened.config()).toMatchObject({ provider: "api", selectedVoice: "marin", hasKey: false }); }
    finally { reopened.dispose(); }
    expect(JSON.parse(await readFile(join(directory, "voice-preferences.json"), "utf8"))).toEqual({ subscription: "juniper", api: "marin" });
    expect((await command("voice:set-voice", { provider: "api", voice: null })).body.result.selectedVoice).toBeNull();
    expect(JSON.stringify((await command("voice:config")).body)).not.toContain("must-not-be-written");
  });
  it("rejects preference changes during an active discussion and accepts them after cancellation", async () => {
    const id = await create();
    const sending = command("mobile:discussion-send", { id, requestId: "settings-busy", text: "Cancel delayed response" });
    await vi.waitFor(() => expect(subscription.chat).toHaveBeenCalled());
    expect((await command("voice:set-provider", { provider: "api" })).status).not.toBe(200);
    expect((await command("voice:set-voice", { provider: "subscription", voice: "juniper" })).status).not.toBe(200);
    expect((await command("voice:config")).body.result).toMatchObject({ provider: "subscription", selectedVoice: null });
    await command("mobile:discussion-cancel", { requestId: "settings-busy" }); await sending;
    expect((await command("voice:set-voice", { provider: "subscription", voice: "juniper" })).status).toBe(200);
  });
  it("keeps phone discussion screens distinct from desktop and marks them stale across close, retarget and reload", async () => {
    addPhoneShell();
    const opened = await call("/v1/terminal/open", { hostID: "test-host", sessionID: "phone-shell", columns: 80, rows: 24, requestId: randomUUID() });
    expect(opened.status).toBe(200); const connectionID = opened.body.connectionId;
    const upload = (revision: number, text = "Phone only\nAPI_KEY=fixture-phone-secret") => call("/v1/terminal/screen", { connectionID, text, cursor: 1, revision, atBottom: true });
    expect((await upload(1)).status).toBe(200);
    const created = await call("/v1/terminal/discussion", { connectionID, requestId: randomUUID() });
    expect(created.status).toBe(200); const id = created.body.result.id;
    expect(created.body.result.context).toMatchObject({ terminalOrigin: "phone", terminalStatus: "live", terminalSnapshot: "Phone only\nAPI_KEY=[credential omitted]" });
    const source = { hostId: "test-host", sessionId: "phone-shell", terminalSnapshot: "Wrong desktop PTY", projectPath: "/wrong" };
    expect(await service.refreshContext(id, source)).toMatchObject({ terminalSnapshot: "Phone only\nAPI_KEY=[credential omitted]", projectPath: directory });
    await upload(2, "Phone next"); expect((await service.list())[0]!.context.terminalSnapshot).toBe("Phone next");
    state.hosts[0]!.host.address = "changed.invalid";
    expect((await service.list())[0]!.context.terminalStatus).toBe("unavailable");
    state.hosts[0]!.host.address = "test.invalid";
    expect((await service.list())[0]!.context.terminalStatus).toBe("live");
    state.hosts[0]!.sessions[1]!.remoteSessionId = "different-session";
    expect((await service.list())[0]!.context.terminalStatus).toBe("unavailable");
    state.hosts[0]!.sessions[1]!.remoteSessionId = "phone-shell";
    expect((await service.list())[0]!.context.terminalStatus).toBe("live");
    expect((await persisted())[0]!.context).toMatchObject({ terminalOrigin: "phone", terminalSnapshot: "Phone next", terminalStatus: "unavailable" });
    await call("/v1/terminal/close", { connectionID });
    expect((await service.list())[0]!.context).toMatchObject({ terminalSnapshot: "Phone next", terminalStatus: "unavailable" });
    expect(await readFile(join(directory, "voice-discussions.json"), "utf8")).not.toContain("fixture-phone-secret");
    expect(captureCount).toBe(0); expect(phoneTerminal.write).not.toHaveBeenCalled();
    await service.delete(id); expect(await service.list()).toEqual([]);
    await expect(service.createFromPhoneTerminal({ hostId: "test-host", sessionId: "test-session" }, () => undefined)).rejects.toThrow();
  });
  it("recovers a phone creation across stream closure and full service restart without rebinding", async () => {
    addPhoneShell();
    const open = async () => (await call("/v1/terminal/open", { hostID: "test-host", sessionID: "phone-shell", columns: 80, rows: 24, requestId: randomUUID() })).body.connectionId as string;
    const connectionID = await open();
    const input = { connectionID, hostID: "test-host", sessionID: "phone-shell", operationId: randomUUID() };
    const attempt = (value = input) => call("/v1/terminal/discussion-create", { ...value, requestId: randomUUID() });
    expect((await attempt()).status).not.toBe(200); expect(await persisted()).toHaveLength(0);
    await call("/v1/terminal/screen", { connectionID, text: "Historical screen", cursor: 1, revision: 1, atBottom: false });
    expect((await attempt()).status).not.toBe(200); expect(await persisted()).toHaveLength(0);
    expect(projects.run).not.toHaveBeenCalled();
    await call("/v1/terminal/screen", { connectionID, text: "Original phone screen", cursor: 1, revision: 2, atBottom: true });
    expect((await attempt({ ...input, sessionID: "other-session" })).status).not.toBe(200);
    const records = await Promise.all([attempt(), attempt()]);
    expect(records.every((response) => response.status === 200)).toBe(true);
    const id = records[0]!.body.result.id; expect(records[1]!.body.result.id).toBe(id);
    const originalToken = token;
    token = (await call("/v1/pair", { code: new URL(server.createPairing()).searchParams.get("code"), name: "Other phone" })).body.token;
    expect((await attempt()).status).toBe(404); token = originalToken;
    await call("/v1/terminal/close", { connectionID });
    expect((await attempt()).body.result).toMatchObject({ id, context: { terminalOrigin: "phone", terminalStatus: "unavailable", terminalSnapshot: "Original phone screen" } });
    service.dispose(); service = makeService(); await server.stop(); await server.start();
    const replacement = await open();
    await call("/v1/terminal/screen", { connectionID: replacement, text: "Replacement must stay separate", cursor: 1, revision: 1, atBottom: true });
    expect((await attempt({ ...input, connectionID: replacement })).status).not.toBe(200);
    expect((await attempt({ ...input, hostID: "changed-host" })).status).not.toBe(200);
    const retried = await attempt(); expect(retried.status).toBe(200);
    expect(retried.body.result).toMatchObject({ id, context: { terminalOrigin: "phone", terminalStatus: "unavailable", terminalSnapshot: "Original phone screen" } });
    expect((await service.list())[0]!.context.terminalSnapshot).toBe("Original phone screen");
    await service.delete(id);
    expect((await attempt()).status).not.toBe(200); expect(await persisted()).toHaveLength(0);
    expect(phoneTerminal.write).not.toHaveBeenCalled();
  });
  it.runIf(process.env.MOSHI_PHONE_CREATE_SWIFT_PACKAGE)("restores Swift phone creation records without replaying against a replacement terminal", async () => {
    addPhoneShell(); const attempts: unknown[] = [];
    createPhone = async (source, connectionID, key, read) => {
      attempts.push({ source, connectionID, key });
      const result = await service.createFromPhoneTerminalOnce(source, connectionID, key, read);
      if (attempts.length === 1) { service.dispose(); service = makeService(); throw new Error("Temporary lost phone creation response"); }
      return result;
    };
    const result = await promisify(execFile)("/usr/bin/swift", ["test", "--scratch-path", "/private/tmp/moshi-core-phone-create", "--filter", "DiscussionCreationTests"], {
      cwd: process.env.MOSHI_PHONE_CREATE_SWIFT_PACKAGE, timeout: 120_000,
      env: { ...process.env, MOSHI_PHONE_CREATE_TEST_INVITATION: server.createPairing() },
    });
    await writeFile("/private/tmp/moshi-phone-create-swift.log", result.stdout + result.stderr);
    expect(attempts).toHaveLength(3); expect(attempts[0]).toEqual(attempts[1]); expect(attempts[1]).toEqual(attempts[2]);
    const records = await persisted(); expect(records).toHaveLength(1);
    expect(records[0]!.context).toMatchObject({ terminalOrigin: "phone", terminalStatus: "unavailable", terminalSnapshot: "Original Swift phone screen" });
  }, 150_000);
  it("sends custom model and reasoning settings through the real local bridge to a loopback provider", async () => {
    const endpoint = await localModelFixture(); const id = await create();
    const options = await command("mobile:discussion-options"); expect(options.status).toBe(200); expect(options.body.result.localModelUrl).toBe("http://127.0.0.1:11434/v1");
    const rejected = await command("mobile:discussion-send", { id, requestId: randomUUID(), text: "must not persist", backend: "ollama", localModelUrl: "https://user:secret@localhost/v1" });
    expect(rejected.status).not.toBe(200); expect((await service.list())[0]!.messages).toHaveLength(0);
    const sent = await command("mobile:discussion-send", { id, requestId: randomUUID(), text: "Use local options", backend: "ollama", localModelUrl: endpoint, localModel: "temporary-ollama-model", reasoningEffort: "high" });
    expect(sent.status).toBe(200);
    expect(modelRequests).toHaveLength(1); expect(modelRequests[0]).toMatchObject({ url: "/v1/chat/completions", body: { model: "temporary-ollama-model", reasoning_effort: "high" } });
    expect((await persisted())[0]!.messages.map((message) => message.text)).toEqual(["Use local options", "本机模型选项已收到"]);
    expect(subscription.chat).not.toHaveBeenCalled();
  });
  it.runIf(process.env.MOSHI_CHAT_OPTIONS_UI_PROJECT)("restores per-provider phone options and rejects stale Codex depth in native UI", async () => {
    const endpoint = await localModelFixture(); const id = await create();
    let codexCount = 0;
    vi.mocked(subscription.models).mockImplementation(async () => ({ currentModel: "fixture-codex", models: [{ model: "fixture-codex", displayName: "临时 Codex", isDefault: true, supportedReasoningEfforts: codexCount ? ["low"] : ["low", "high"] }] }));
    vi.mocked(subscription.chat).mockImplementation(async (input) => {
      expect(input.model).toBe("fixture-codex"); expect(input.reasoningEffort).toBe(codexCount ? "low" : "high"); codexCount++;
      return codexCount === 1 ? "Codex 高深度已收到" : "Codex 低深度已收到";
    });
    const project = process.env.MOSHI_CHAT_OPTIONS_UI_PROJECT!;
    const fixture = join(project, "MoshiUITests", "ChatOptionsFixture.json");
    await writeFile(fixture, JSON.stringify({ invitation: server.createPairing(), endpoint, discussionID: id }), { mode: 0o600 });
    try {
      await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project });
      const log = createWriteStream("/private/tmp/moshi-native-chat-options-result.log");
      try {
        await new Promise<void>((resolve, reject) => {
          const child = spawn("/usr/bin/xcodebuild", ["-project", "Moshi.xcodeproj", "-scheme", "Moshi", "-destination", process.env.MOSHI_UI_DESTINATION ?? "platform=iOS Simulator,id=6A0653E3-41D7-421D-B62C-669C2CDE8AB9", "-derivedDataPath", "/private/tmp/moshi-ios-live-derived", "-only-testing:MoshiUITests/MacChatOptionsUITests", "test"], { cwd: project, timeout: 420_000 });
          child.stdout.pipe(log, { end: false }); child.stderr.pipe(log, { end: false }); child.on("error", reject);
          child.on("close", (code) => code === 0 ? resolve() : reject(new Error(`Native chat options failed (${code}); see /private/tmp/moshi-native-chat-options-result.log`)));
        });
      } finally { await new Promise<void>((resolve) => log.end(resolve)); }
    } finally { await rm(fixture, { force: true }); await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project }); }
    expect(modelRequests).toHaveLength(1); expect(modelRequests[0]).toMatchObject({ url: "/v1/chat/completions", body: { model: "temporary-ollama-model", reasoning_effort: "medium" } });
    expect(codexCount).toBe(2);
    expect((await persisted())[0]!.messages.map((message) => message.text)).toEqual(["Use local options", "本机模型选项已收到", "Use high depth", "Codex 高深度已收到", "Use low depth", "Codex 低深度已收到"]);
  }, 450_000);
  it.runIf(process.env.MOSHI_BOT_UI_PROJECT)("uses Mac Bot contacts and keeps the latest reply above the native keyboard", async () => {
    const project = process.env.MOSHI_BOT_UI_PROJECT!;
    const conversationID = botRepository.snapshot().conversations.find((item) => item.memberIds.includes("personal-assistant"))!.id;
    const fixture = join(project, "MoshiUITests", "RemoteBotFixture.json");
    await writeFile(fixture, JSON.stringify({ invitation: server.createPairing(), conversationID }), { mode: 0o600 });
    try {
      await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project });
      const log = createWriteStream("/private/tmp/moshi-native-remote-bot-result.log");
      try {
        await new Promise<void>((resolve, reject) => {
          const child = spawn("/usr/bin/xcodebuild", ["-project", "Moshi.xcodeproj", "-scheme", "Moshi", "-destination", process.env.MOSHI_UI_DESTINATION ?? "platform=iOS Simulator,id=AF66C89C-D31F-479F-886A-FE59286C4BBF", "-derivedDataPath", "/private/tmp/moshi-ios-live-derived", "-only-testing:MoshiUITests/RemoteBotUITests", "test"], { cwd: project, timeout: 420_000 });
          child.stdout.pipe(log, { end: false }); child.stderr.pipe(log, { end: false }); child.on("error", reject);
          child.on("close", (code) => code === 0 ? resolve() : reject(new Error(`Native Bot chat failed (${code}); see /private/tmp/moshi-native-remote-bot-result.log`)));
        });
      } finally { await new Promise<void>((resolve) => log.end(resolve)); }
    } finally { await rm(fixture, { force: true }); await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project }); }
    expect(botRepository.snapshot().bots.some((bot) => bot.name === "手机新 Bot")).toBe(true);
    expect(botRepository.messages(conversationID).map((message) => message.text)).toContain("你好，今天做什么？");
  }, 450_000);
  it.runIf(process.env.MOSHI_BOT_SCROLL_UI_PROJECT)("keeps the last Bot message in view when the phone keyboard opens", async () => {
    const project = process.env.MOSHI_BOT_SCROLL_UI_PROJECT!;
    const conversationID = botRepository.snapshot().conversations.find((item) => item.memberIds.includes("personal-assistant"))!.id;
    // More than a screen of mixed-length messages, so the lazy list has to measure rows it has not drawn.
    for (let index = 0; index < 30; index++) {
      botRepository.appendMessage({ conversationId: conversationID, sender: index % 2 ? "bot" : "me", senderBotId: index % 2 ? "personal-assistant" : undefined,
        text: index % 3 === 0 ? `第 ${index} 条：${"很长的一段说明，用来撑开行高。".repeat(6)}` : `第 ${index} 条` });
    }
    botRepository.appendMessage({ conversationId: conversationID, sender: "bot", senderBotId: "personal-assistant", text: "最后一条：检查完毕" });
    const fixture = join(project, "MoshiUITests", "BotScrollFixture.json");
    await writeFile(fixture, JSON.stringify({ invitation: server.createPairing(), conversationID }), { mode: 0o600 });
    try {
      await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project });
      const log = createWriteStream("/private/tmp/moshi-native-bot-scroll-result.log");
      try {
        await new Promise<void>((resolve, reject) => {
          const child = spawn("/usr/bin/xcodebuild", ["-project", "Moshi.xcodeproj", "-scheme", "Moshi", "-destination", process.env.MOSHI_UI_DESTINATION ?? "platform=iOS Simulator,id=6A0653E3-41D7-421D-B62C-669C2CDE8AB9", "-derivedDataPath", "/private/tmp/moshi-ios-bot-scroll-derived", "-only-testing:MoshiUITests/BotScrollUITests", "test"], { cwd: project });
          child.stdout.pipe(log, { end: false }); child.stderr.pipe(log, { end: false }); child.on("error", reject);
          child.on("close", (code) => code === 0 ? resolve() : reject(new Error(`Native Bot scroll failed (${code}); see /private/tmp/moshi-native-bot-scroll-result.log`)));
        });
      } finally { await new Promise<void>((resolve) => log.end(resolve)); }
    } finally { await rm(fixture, { force: true }); await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project }); }
  }, 450_000);
  it.runIf(process.env.MOSHI_BOT_IMAGE_UI_PROJECT)("adds recent photos to a Bot message and shows the model and thinking depth", async () => {
    const project = process.env.MOSHI_BOT_IMAGE_UI_PROJECT!;
    const simulator = "6A0653E3-41D7-421D-B62C-669C2CDE8AB9";
    const conversationID = botRepository.snapshot().conversations.find((item) => item.memberIds.includes("personal-assistant"))!.id;
    const photo = join(directory, "moshi-bot-photo.png");
    await writeFile(photo, gradientPng(300, 600));
    const fixture = join(project, "MoshiUITests", "BotImageFixture.json");
    await writeFile(fixture, JSON.stringify({ invitation: server.createPairing(), conversationID }), { mode: 0o600 });
    try {
      await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project });
      await promisify(execFile)("/usr/bin/xcrun", ["simctl", "boot", simulator]).catch(() => undefined);
      // The app asks for access itself; start from "not asked yet". Two photos, a moment apart.
      await promisify(execFile)("/usr/bin/xcrun", ["simctl", "privacy", simulator, "reset", "photos", "com.misterraindrop.moshi.ios.dev"]).catch(() => undefined);
      await promisify(execFile)("/usr/bin/xcrun", ["simctl", "addmedia", simulator, photo]);
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await promisify(execFile)("/usr/bin/xcrun", ["simctl", "addmedia", simulator, photo]);
      const log = createWriteStream("/private/tmp/moshi-native-bot-image-result.log");
      try {
        await new Promise<void>((resolve, reject) => {
          const child = spawn("/usr/bin/xcodebuild", ["-project", "Moshi.xcodeproj", "-scheme", "Moshi", "-destination", `platform=iOS Simulator,id=${simulator}`, "-derivedDataPath", "/private/tmp/moshi-ios-bot-image-derived", "-only-testing:MoshiUITests/BotImageUITests", "test"], { cwd: project });
          child.stdout.pipe(log, { end: false }); child.stderr.pipe(log, { end: false }); child.on("error", reject);
          child.on("close", (code) => code === 0 ? resolve() : reject(new Error(`Native Bot image failed (${code}); see /private/tmp/moshi-native-bot-image-result.log`)));
        });
      } finally { await new Promise<void>((resolve) => log.end(resolve)); }
    } finally { await rm(fixture, { force: true }); await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project }); }
    const sent = botRepository.messages(conversationID).find((message) => message.text === "看看这两张图");
    expect(sent?.meta).toMatchObject({ kind: "attachments", items: [{ kind: "image" }, { kind: "image" }] });
    const items = sent?.meta?.kind === "attachments" ? sent.meta.items : [];
    for (const item of items) {
      const stored = await readFile(botImages.path(item.id)!);
      expect([...stored.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
      expect(stored.length).toBeLessThanOrEqual(700_000);
    }
    expect(botRepository.getConversation(conversationID)?.reasoningEffort).toBe("high");
  }, 450_000);
  it.runIf(process.env.MOSHI_BOT_STATUS_UI_PROJECT)("shows a working Bot with a spinner and notifies when its reply lands", async () => {
    const project = process.env.MOSHI_BOT_STATUS_UI_PROJECT!;
    const conversationID = botRepository.snapshot().conversations.find((item) => item.memberIds.includes("personal-assistant"))!.id;
    const fixture = join(project, "MoshiUITests", "BotStatusFixture.json");
    await writeFile(fixture, JSON.stringify({ invitation: server.createPairing(), conversationID }), { mode: 0o600 });
    try {
      await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project });
      const log = createWriteStream("/private/tmp/moshi-native-bot-status-result.log");
      try {
        await new Promise<void>((resolve, reject) => {
          const child = spawn("/usr/bin/xcodebuild", ["-project", "Moshi.xcodeproj", "-scheme", "Moshi", "-destination", process.env.MOSHI_UI_DESTINATION ?? "platform=iOS Simulator,id=6A0653E3-41D7-421D-B62C-669C2CDE8AB9", "-derivedDataPath", "/private/tmp/moshi-ios-bot-status-derived", "-only-testing:MoshiUITests/BotStatusUITests", "test"], { cwd: project });
          child.stdout.pipe(log, { end: false }); child.stderr.pipe(log, { end: false }); child.on("error", reject);
          child.on("close", (code) => code === 0 ? resolve() : reject(new Error(`Native Bot status failed (${code}); see /private/tmp/moshi-native-bot-status-result.log`)));
        });
      } finally { await new Promise<void>((resolve) => log.end(resolve)); }
    } finally { await rm(fixture, { force: true }); await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project }); }
    expect(botRepository.messages(conversationID).map((message) => message.text)).toContain("慢慢想好了：明天先修登录。");
  }, 450_000);
  it.runIf(process.env.MOSHI_BOT_CARD_UI_PROJECT)("puts a Bot task on the lock screen: what it said and its steps, then the command it waits on, then the result", async () => {
    const project = process.env.MOSHI_BOT_CARD_UI_PROJECT!;
    const conversationID = botRepository.snapshot().conversations.find((item) => item.memberIds.includes("personal-assistant"))!.id;
    const now = new Date().toISOString();
    const item = (index: number, state: string) => ({ id: `item-${index}`, title: `第 ${index} 步`, instruction: "", acceptance: [], state });
    botExecutions = [{
      id: "exec-card", botId: "personal-assistant", conversationId: conversationID, hostId: "moshi-core", mode: "supervised",
      target: "Claude · 临时工作区", goal: "整理 example-repo-datafusion 的架构说明", state: "running", acceptance: [], rounds: 1, maxRounds: 8,
      deadlineAt: now, createdAt: now, updatedAt: now, startedAt: now,
      lastReply: "df_core 是用 Rust 写的执行核心，C 胶水层负责把计划交给它",
      workItems: [item(1, "done"), item(2, "done"), item(3, "running"), item(4, "queued"), item(5, "queued")], currentWorkItemId: "item-3",
    }];
    const fixture = join(project, "MoshiUITests", "BotCardFixture.json");
    await writeFile(fixture, JSON.stringify({ invitation: server.createPairing(), conversationID }), { mode: 0o600 });
    try {
      await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project });
      const log = createWriteStream("/private/tmp/moshi-native-bot-card-result.log");
      try {
        await new Promise<void>((resolve, reject) => {
          const child = spawn("/usr/bin/xcodebuild", ["-project", "Moshi.xcodeproj", "-scheme", "Moshi", "-destination", process.env.MOSHI_UI_DESTINATION ?? "platform=iOS Simulator,id=6A0653E3-41D7-421D-B62C-669C2CDE8AB9", "-derivedDataPath", "/private/tmp/moshi-ios-bot-card-derived", "-only-testing:MoshiUITests/BotCardUITests", "test"], { cwd: project });
          child.stdout.pipe(log, { end: false }); child.stderr.pipe(log, { end: false }); child.on("error", reject);
          child.on("close", (code) => code === 0 ? resolve() : reject(new Error(`Native Bot card failed (${code}); see /private/tmp/moshi-native-bot-card-result.log`)));
        });
      } finally { await new Promise<void>((resolve) => log.end(resolve)); }
    } finally { await rm(fixture, { force: true }); await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project }); }
    expect(botExecutions[0]!.state).toBe("done");
    // The first approval came from the lock-screen card, the second from the notification.
    expect(botDecisions).toEqual([{ approvalId: "approval-1", approve: true }, { approvalId: "approval-2", approve: true }]);
  }, 450_000);
  it.runIf(process.env.MOSHI_TASK_LINK_UI_PROJECT)("links several board tasks at once from the phone, each in its own thread", async () => {
    const project = process.env.MOSHI_TASK_LINK_UI_PROJECT!;
    const stamp = new Date().toISOString();
    state.stages = [{ id: "plan", labelZh: "计划", labelEn: "Plan", color: "#6b756f" }];
    state.tasks = ["修复登录", "整理设置页", "补充单元测试"].map((title, index) => ({
      id: `task-${index + 1}`, title, stage: "plan", priority: "medium", checklist: [], createdAt: stamp, updatedAt: stamp,
    })) as typeof state.tasks;
    const conversationID = botRepository.snapshot().conversations.find((item) => item.memberIds.includes("personal-assistant"))!.id;
    const fixture = join(project, "MoshiUITests", "TaskLinkFixture.json");
    await writeFile(fixture, JSON.stringify({ invitation: server.createPairing(), conversationID }), { mode: 0o600 });
    try {
      await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project });
      const log = createWriteStream("/private/tmp/moshi-native-task-link-result.log");
      try {
        await new Promise<void>((resolve, reject) => {
          const child = spawn("/usr/bin/xcodebuild", ["-project", "Moshi.xcodeproj", "-scheme", "Moshi", "-destination", process.env.MOSHI_UI_DESTINATION ?? "platform=iOS Simulator,id=6A0653E3-41D7-421D-B62C-669C2CDE8AB9", "-derivedDataPath", "/private/tmp/moshi-ios-task-link-derived", "-only-testing:MoshiUITests/TaskLinkUITests", "test"], { cwd: project });
          child.stdout.pipe(log, { end: false }); child.stderr.pipe(log, { end: false }); child.on("error", reject);
          child.on("close", (code) => code === 0 ? resolve() : reject(new Error(`Native task link failed (${code}); see /private/tmp/moshi-native-task-link-result.log`)));
        });
      } finally { await new Promise<void>((resolve) => log.end(resolve)); }
    } finally { await rm(fixture, { force: true }); await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project }); }
    // Two tasks were linked in one go; the phone then removed the second.
    expect(botRepository.threads(conversationID).map((thread) => thread.title)).toEqual(["修复登录"]);
  }, 450_000);
  it.runIf(process.env.MOSHI_PHONE_SCREEN_UI_PROJECT)("reads actual native VT screens during a phone discussion and preserves stale context after leaving", async () => {
    addPhoneShell(); const project = process.env.MOSHI_PHONE_SCREEN_UI_PROJECT!;
    const creationAttempts: Array<{ source: unknown; connectionID: string; key: string }> = [];
    let openCount = 0;
    vi.mocked(phoneTerminal.ready).mockImplementation((connectionId) => {
      openCount++;
      emitPhone({ connectionId, data: openCount >= 3 ? "\u001b[2 qReplacement screen must stay separate\r\n" : "\u001b[2 qobsolete\r\u001b[2KPhone 世界 é 😀 ready\r\nAPI_KEY=fixture-phone-secret\r\n" });
    });
    createPhone = async (source, connectionID, key, read) => {
      creationAttempts.push({ source, connectionID, key });
      const result = await service.createFromPhoneTerminalOnce(source, connectionID, key, read);
      if (creationAttempts.length === 2) {
        service.dispose(); service = makeService();
        discussions = new MobileDiscussions(service, { agentText: vi.fn(async () => { throw new Error("Local provider disabled in fixture"); }), cancel: vi.fn() }, () => false);
        throw new Error("临时创建响应中断，请确认上次讨论创建");
      }
      return result;
    };
    const fixture = join(project, "MoshiUITests", "PhoneScreenFixture.json");
    await writeFile(fixture, JSON.stringify({ invitation: server.createPairing() }), { mode: 0o600 });
    try {
      await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project });
      const log = createWriteStream("/private/tmp/moshi-native-phone-screen-result.log");
      try {
        await new Promise<void>((resolve, reject) => {
          const child = spawn("/usr/bin/xcodebuild", ["-project", "Moshi.xcodeproj", "-scheme", "Moshi", "-destination", process.env.MOSHI_UI_DESTINATION ?? "platform=iOS Simulator,id=6A0653E3-41D7-421D-B62C-669C2CDE8AB9", "-derivedDataPath", "/private/tmp/moshi-ios-live-derived", "-only-testing:MoshiUITests/MacPhoneScreenUITests", "-only-testing:MoshiTests/LiveTerminalModelTests", "test"], { cwd: project, timeout: 420_000 });
          child.stdout.pipe(log, { end: false }); child.stderr.pipe(log, { end: false }); child.on("error", reject);
          child.on("close", (code) => code === 0 ? resolve() : reject(new Error(`Native phone screen failed (${code}); see /private/tmp/moshi-native-phone-screen-result.log`)));
        });
      } finally { await new Promise<void>((resolve) => log.end(resolve)); }
    } finally { await rm(fixture, { force: true }); await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project }); }
    const records = await persisted(); expect(records).toHaveLength(2);
    const spoken = records.find((record) => record.messages.length)!;
    expect(spoken.context).toMatchObject({ terminalOrigin: "phone", terminalStatus: "unavailable", terminalSnapshot: expect.stringContaining("Phone refreshed 世界 é 😀") });
    expect(spoken.messages.map((message) => message.text)).toEqual(["Read phone screen", "已读取手机终端的新输出"]);
    const recovered = records.find((record) => !record.messages.length)!;
    expect(recovered.context).toMatchObject({ terminalOrigin: "phone", terminalStatus: "unavailable", terminalSnapshot: expect.stringContaining("Phone 世界 é 😀 ready") });
    expect(JSON.stringify(records)).not.toContain("Replacement screen");
    expect(creationAttempts).toHaveLength(3); expect(creationAttempts[1]).toEqual(creationAttempts[2]);
    expect(openCount).toBe(3);
    expect(phoneTerminal.write).not.toHaveBeenCalled(); expect(phoneTerminal.close).toHaveBeenCalledWith(phoneID); expect(captureCount).toBe(0);
    expect(await readFile(join(directory, "voice-discussions.json"), "utf8")).not.toContain("fixture-phone-secret");
  }, 450_000);
  it.runIf(process.env.MOSHI_SETTINGS_UI_PROJECT)("edits Mac preferences through native settings and verifies them after reopening storage", async () => {
    const project = process.env.MOSHI_SETTINGS_UI_PROJECT!;
    vi.mocked(subscription.account)
      .mockRejectedValueOnce(new Error("Temporary account lookup failure"))
      .mockResolvedValueOnce({ available: true, signedIn: true, plan: "test" })
      .mockResolvedValueOnce({ available: true, signedIn: true, plan: "test" })
      .mockRejectedValueOnce(new Error("Temporary status failure after saving"));
    const fixture = join(project, "MoshiUITests", "AssistantSettingsFixture.json");
    await writeFile(fixture, JSON.stringify({ invitation: server.createPairing() }), { mode: 0o600 });
    try {
      await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project });
      const log = createWriteStream("/private/tmp/moshi-native-settings-result.log");
      try {
        await new Promise<void>((resolve, reject) => {
          const child = spawn("/usr/bin/xcodebuild", ["-project", "Moshi.xcodeproj", "-scheme", "Moshi", "-destination", process.env.MOSHI_UI_DESTINATION ?? "platform=iOS Simulator,id=6A0653E3-41D7-421D-B62C-669C2CDE8AB9", "-derivedDataPath", "/private/tmp/moshi-ios-live-derived", "-only-testing:MoshiUITests/MacAssistantSettingsUITests", "test"], { cwd: project, timeout: 420_000 });
          child.stdout.pipe(log, { end: false }); child.stderr.pipe(log, { end: false }); child.on("error", reject);
          child.on("close", (code) => code === 0 ? resolve() : reject(new Error(`Native settings workflow failed (${code}); see /private/tmp/moshi-native-settings-result.log`)));
        });
      } finally { await new Promise<void>((resolve) => log.end(resolve)); }
    } finally { await rm(fixture, { force: true }); await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project }); }
    const reopened = makeService();
    try {
      expect(await reopened.config()).toMatchObject({ provider: "subscription", selectedVoice: "juniper" });
      expect(await reopened.config("api")).toMatchObject({ selectedVoice: "marin" });
    } finally { reopened.dispose(); }
    expect(await readFile(join(directory, "voice-provider.json"), "utf8")).toBe('"subscription"');
    expect(subscription.chat).not.toHaveBeenCalled(); expect(subscription.live).not.toHaveBeenCalled(); expect(subscription.login).not.toHaveBeenCalled();
  }, 450_000);
  it.runIf(process.env.MOSHI_PROJECT_DISCUSSIONS_UI_PROJECT)("creates and recovers a standalone Mac project through the native iPhone UI", async () => {
    const project = process.env.MOSHI_PROJECT_DISCUSSIONS_UI_PROJECT!;
    state.hosts = [];
    const folder = join(directory, "手机 独立项目"); await mkdir(folder); const projectPath = await realpath(folder);
    await mkdir(join(directory, ".隐藏项目"));
    const browser = new MobileProjectBrowser(directory);
    const browseRequests: Array<{ path: string; showHidden: boolean }> = [];
    let failedListing = false;
    commands.set("mobile:project-directories", async (input) => {
      expect(["", await realpath(directory), projectPath]).toContain(input.path);
      browseRequests.push(structuredClone(input));
      if (input.path === projectPath && !failedListing) { failedListing = true; throw new Error("临时目录读取中断，请重试"); }
      return browser.list(input);
    });
    const reader = new ProjectReader({ run: vi.fn(async () => { throw new Error("No SSH permitted"); }) });
    vi.mocked(projects.run).mockImplementation(async (root, host, operation) => {
      expect(root).toBe(projectPath); expect(host).toBeUndefined(); expect(operation).toBe("inspect");
      return reader.run(root, undefined, operation);
    });
    const inputs: unknown[] = [];
    commands.set("mobile:discussion-create-project", async (input) => {
      inputs.push(structuredClone(input));
      const result = await service.createProjectOnce(input.projectPath, input.operationKey);
      if (inputs.length === 1) {
        await rename(projectPath, projectPath + "-moved"); service.dispose(); service = makeService();
        throw new Error("临时创建响应中断，请重试确认");
      }
      return result;
    });
    const fixture = join(project, "MoshiUITests", "ProjectDiscussionFixture.json");
    await writeFile(fixture, JSON.stringify({ invitation: server.createPairing(), project: projectPath }), { mode: 0o600 });
    try {
      await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project });
      const log = createWriteStream("/private/tmp/moshi-native-project-discussions-result.log");
      try {
        await new Promise<void>((resolve, reject) => {
          const child = spawn("/usr/bin/xcodebuild", ["-project", "Moshi.xcodeproj", "-scheme", "Moshi", "-destination", process.env.MOSHI_UI_DESTINATION ?? "platform=iOS Simulator,id=6A0653E3-41D7-421D-B62C-669C2CDE8AB9", "-derivedDataPath", "/private/tmp/moshi-ios-live-derived", "-only-testing:MoshiUITests/MacProjectDiscussionsUITests", "test"], { cwd: project, timeout: 420_000 });
          child.stdout.pipe(log, { end: false }); child.stderr.pipe(log, { end: false }); child.on("error", reject);
          child.on("close", (code) => code === 0 ? resolve() : reject(new Error(`Native project discussion failed (${code}); see /private/tmp/moshi-native-project-discussions-result.log`)));
        });
      } finally { await new Promise<void>((resolve) => log.end(resolve)); }
    } finally { await rm(fixture, { force: true }); await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project }); }
    const records = await persisted(); expect(records).toHaveLength(1);
    expect(records[0]!.context).toMatchObject({ mode: "work", projectPath, terminalSnapshot: "" });
    expect(records[0]!.context.source).toBeUndefined(); expect(records[0]!.messages).toEqual([]);
    expect(inputs).toHaveLength(2); expect(inputs[0]).toEqual(inputs[1]); expect(projects.run).toHaveBeenCalledTimes(1);
    expect(browseRequests.some((input) => input.showHidden)).toBe(true);
    expect(browseRequests.filter((input) => input.path === projectPath)).toHaveLength(3);
    expect(failedListing).toBe(true);
    expect(phoneTerminal.open).not.toHaveBeenCalled(); expect(subscription.chat).not.toHaveBeenCalled();
  }, 450_000);
  it.runIf(process.env.MOSHI_DISCUSSIONS_UI_PROJECT)("creates, approves, rejects, cancels and recovers in native iPhone UI", async () => {
    const project = process.env.MOSHI_DISCUSSIONS_UI_PROJECT!;
    const retriedSends: unknown[] = [];
    const retriedCreations: unknown[] = [];
    const retriedSummaries: unknown[] = [];
    let creationFailed = false;
    const send = commands.get("mobile:discussion-send")!;
    let writeFailed = false;
    let summaryWriteFailed = false;
    const installWriteFailure = () => {
      const save = service.appendMessage.bind(service);
      vi.spyOn(service, "appendMessage").mockImplementation(async (...args) => {
        const last = args[1];
        if (last?.role !== "user") return save(...args);
        if (last.text === "Recover original message" && !writeFailed) writeFailed = true;
        else if (last.text === MOBILE_SUMMARY_TEXT && !summaryWriteFailed) summaryWriteFailed = true;
        else return save(...args);
        const obstruction = join(directory, "voice-discussions.json.tmp");
        await mkdir(obstruction);
        try { return await save(...args); } finally { await rm(obstruction, { recursive: true, force: true }); }
      });
    };
    installWriteFailure();
    commands.set("mobile:discussion-create", async (input) => {
      if (input.source) retriedCreations.push(structuredClone(input));
      const result = await service.createOnce(input.source, input.operationKey);
      if (!creationFailed) {
        creationFailed = true;
        service.dispose(); service = makeService();
        discussions = new MobileDiscussions(service, { agentText: vi.fn(async () => { throw new Error("Local provider disabled in fixture"); }), cancel: vi.fn() }, () => false);
        installWriteFailure();
        throw new Error("临时创建响应中断，请重试确认");
      }
      return result;
    });
    commands.set("mobile:discussion-send", async (input) => {
      if (input.text === "Recover original message") {
        retriedSends.push(structuredClone(input));
      }
      return send(input);
    });
    commands.set("mobile:discussion-summary", async (input) => {
      retriedSummaries.push(structuredClone(input));
      await discussions.summarize(input);
      // Also lose the successful response. The phone must confirm from saved
      // history without a third request or erasing its unrelated draft.
      throw new Error("临时总结响应中断");
    });
    // Preserve one discussion so the test verifies actual persisted messages
    // after deleting the separate empty discussion it creates at the end.
    const fixture = join(project, "MoshiUITests", "DiscussionsFixture.json");
    await writeFile(fixture, JSON.stringify({ invitation: server.createPairing() }), { mode: 0o600 });
    try {
      await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project });
      const log = createWriteStream("/private/tmp/moshi-native-discussions-result.log");
      try {
        await new Promise<void>((resolve, reject) => {
          const child = spawn("/usr/bin/xcodebuild", ["-project", "Moshi.xcodeproj", "-scheme", "Moshi", "-destination", process.env.MOSHI_UI_DESTINATION ?? "platform=iOS Simulator,id=6A0653E3-41D7-421D-B62C-669C2CDE8AB9", "-derivedDataPath", "/private/tmp/moshi-ios-live-derived", "-only-testing:MoshiUITests/MacDiscussionsUITests", "test"], { cwd: project, timeout: 420_000 });
          child.stdout.pipe(log, { end: false }); child.stderr.pipe(log, { end: false }); child.on("error", reject);
          child.on("close", (code) => code === 0 ? resolve() : reject(new Error(`Native discussion workflow failed (${code}); see /private/tmp/moshi-native-discussions-result.log`)));
        });
      } finally { await new Promise<void>((resolve) => log.end(resolve)); }
    } finally { await rm(fixture, { force: true }); await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project }); }
    expect(decisions).toEqual([true, false]); expect(projects.runCommand).toHaveBeenCalledTimes(1); expect(cancelled).toBe(true);
    const records = await persisted(); expect(records).toHaveLength(1);
    expect(records[0]!.context).toMatchObject({ terminalStatus: "live", terminalSnapshot: "Fixture terminal recovered" });
    expect(captureCount).toBeGreaterThan(5);
    expect(records[0]!.context.source).toMatchObject({ hostId: "test-host", sessionId: "test-session" });
    expect(records[0]!.messages.map((message) => message.text)).toEqual(["Allow temporary operation", "临时操作已允许", "Deny temporary operation", "临时操作已拒绝", "Cancel delayed response", "Simulate provider error", "Continue after failure", "恢复后的临时回复", "Recover original message", "恢复后的临时回复", MOBILE_SUMMARY_TEXT, "讨论结论：保留已有结论，下一步验证真机连接。"]);
    expect(retriedSends).toHaveLength(2);
    expect(retriedSends[0]).toEqual(retriedSends[1]);
    expect(retriedCreations).toHaveLength(2); expect(retriedCreations[0]).toEqual(retriedCreations[1]);
    expect(writeFailed).toBe(true); expect(summaryWriteFailed).toBe(true); expect(subscription.chat).toHaveBeenCalledTimes(7);
    expect(retriedSummaries).toHaveLength(2); expect(retriedSummaries[0]).toEqual(retriedSummaries[1]);
    expect(discussions.status()).toEqual([]); expect(approvals.list()).toEqual([]);
  }, 450_000);
});

/** A small RGB gradient PNG with no metadata, so Photos dates it at import. */
function gradientPng(width: number, height: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (data: Buffer): number => { let c = 0xffffffff; for (const byte of data) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13); header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const at = y * (width * 3 + 1) + 1 + x * 3; rows[at] = 40; rows[at + 1] = Math.round(y * 255 / height); rows[at + 2] = Math.round(x * 255 / width);
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}
