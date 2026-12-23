import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { HostRecord, SaveHostInput, SessionRecord } from "../../shared/contracts";
import { dailyChatInvokeChannels, type DailyChatAdapterOutcome, type DailyChatModelOption } from "../../shared/daily-chat";

vi.mock("electron", () => ({
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn(), on: vi.fn(), removeListener: vi.fn() },
  clipboard: {}, dialog: {}, nativeImage: {}, nativeTheme: {}, shell: {},
  Notification: { isSupported: () => false },
}));

import { SnapshotCoordinator } from "../application/snapshot-coordinator";
import { HostStore } from "../hosts/host-store";
import { registerIpcHandlers, type IpcDependencies } from "../ipc/register-ipc";
import { ManualSessionStore } from "../sessions/ManualSessionStore";
import { SessionBackends } from "../sessions/SessionBackends";
import { TmuxBackend } from "../sessions/TmuxBackend";
import { BoardStageStore } from "../tasks/BoardStageStore";
import { TaskStore } from "../tasks/TaskStore";
import { HostWorkbenchStore } from "../workbench/HostWorkbenchStore";
import { RemoteFileService } from "../workbench/RemoteFileService";
import { RemoteFileTransferService } from "../workbench/RemoteFileTransferService";
import { GitReadService } from "../workbench/GitReadService";
import { DailyChatService, type DailyChatServiceDependencies } from "../daily-chat/daily-chat-service";
import { DailyChatStore } from "../daily-chat/daily-chat-store";
import type { RemoteCommandRunner } from "../remote";
import { MobileServer, type MobileTerminal } from "./mobile-server";
import { mobileSnapshot } from "./protocol";
import { packFolder, unpackFolder, FOLDER_CONTENT_TYPE } from "./folder-bundle";

// Real HTTPS -> allowlisted IPC -> production stores/coordinator -> disk.
// Only SSH, PTY, Keychain and Electron are replaced. No actual host is contacted.
describe("mobile commands with isolated persisted workspace", () => {
  let root: string; let directory: string; let certificate: string; let privateKey: string;
  let server: MobileServer; let token: string; let dispose: (() => void) | undefined;
  let hosts: HostStore; let tasks: TaskStore; let stages: BoardStageStore; let sessions: ManualSessionStore;
  let coordinator: SnapshotCoordinator;
  let remoteHome: string; let fileTransfers: RemoteFileTransferService;
  let transfers: Array<{ direction: string; path: string }>;
  let remoteSessions: Set<string>; let tmuxCreates: Array<{ name: string; cwd?: string }>;
  let terminalOpens: Array<{ hostId: string; sessionId: string }>;
  let terminalWrites: string[]; let terminalCloses: string[];
  let secrets: Map<string, string>;
  let snapshot: ReturnType<typeof vi.fn<(host: HostRecord) => Promise<SessionRecord[]>>>;
  let closeDesktop: ReturnType<typeof vi.fn>; let closeMobile: ReturnType<typeof vi.fn>;
  let calls: Array<{ name: string; input: any }>;
  let afterTaskCreation: (() => void | Promise<void>) | undefined;
  let beforeTaskEdit: (() => void | Promise<void>) | undefined;
  let afterTaskEdit: (() => void | Promise<void>) | undefined;
  let beforeTaskRead: (() => void | Promise<void>) | undefined;
  let beforeGitInspect: ((input: any) => void | Promise<void>) | undefined;
  let pauseTransfer: ((direction: "upload" | "download", local: string, remote: string) => Promise<void>) | undefined;
  let resumeTransfers: (() => void) | undefined;
  let dailyChats: DailyChatService;
  const model: DailyChatModelOption = {
    id: "test-model", driver: "codex", provider: "codex", providerLabel: "Codex", providerLabelEn: "Codex",
    model: "test-model", label: "Test model", status: "ready",
    binding: { kind: "cli", provider: "codex", accountId: "system", model: "test-model" },
    capabilities: { supportsEffort: true, supportsImages: true, supportsTools: true, supportedEfforts: ["high"], resumeMode: "native" },
  };
  const launch = vi.fn<DailyChatServiceDependencies["promoteDeps"]["startWorkspaceChat"]>();
  const adapterPermissions: Array<string | undefined> = [];
  const answers: unknown[] = [];
  const reference = (id: string, kind: string) => `keychain://test/${id}:${kind}`;
  const input: SaveHostInput = { displayName: "临时主机", address: "test.invalid", username: "test", sshPort: 22, authKind: "password", password: "temporary-test-password", preferredTransport: "ssh" };

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "moshi-commands-test-"));
    await writeFile(join(root, "cert.conf"), "[req]\ndistinguished_name=dn\nx509_extensions=v3\nprompt=no\n[dn]\nCN=Moshi Test\n[v3]\nsubjectAltName=IP:127.0.0.1\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n");
    execFileSync("/usr/bin/openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-keyout", join(root, "key.pem"), "-out", join(root, "cert.pem"), "-days", "1", "-config", join(root, "cert.conf")], { stdio: "ignore" });
    certificate = await readFile(join(root, "cert.pem"), "utf8");
    privateKey = await readFile(join(root, "key.pem"), "utf8");
  });
  afterAll(async () => { await rm(root, { recursive: true, force: true }); });
  beforeEach(async () => {
    directory = await realpath(await mkdtemp(join(root, "workspace-")));
    remoteHome = join(directory, "remote-home"); await mkdir(remoteHome); transfers = [];
    pauseTransfer = undefined; resumeTransfers = undefined;
    remoteSessions = new Set(); tmuxCreates = []; terminalOpens = []; terminalWrites = []; terminalCloses = [];
    hosts = new HostStore(join(directory, "hosts.json"));
    let taskNumber = 0; let stageNumber = 0; let sessionNumber = 0;
    tasks = new TaskStore({ dataDirectory: directory, createId: () => `task-${++taskNumber}` });
    stages = new BoardStageStore({ dataDirectory: directory, createId: () => `stage-${++stageNumber}` });
    sessions = new ManualSessionStore({ dataDirectory: directory, createId: () => `session-${++sessionNumber}` });
    secrets = new Map(); snapshot = vi.fn().mockResolvedValue([]);
    coordinator = new SnapshotCoordinator(tasks, hosts, { snapshot }, "zh-CN", sessions, undefined, stages);
    await coordinator.initialize();
    launch.mockReset().mockImplementation(async ({ hostId, directory }) => ({
      handoffSent: true, target: { kind: "workspace-chat", targetId: "promoted", hostId, cwd: directory, createdAt: new Date().toISOString() },
    }));
    adapterPermissions.length = 0;
    answers.length = 0;
    dailyChats = new DailyChatService({
      store: new DailyChatStore(directory),
      models: async () => ({ models: [model] }),
      createAdapter: (_driver, record) => {
        adapterPermissions.push(record.permission);
        let complete: ((outcome: DailyChatAdapterOutcome) => void) | undefined;
        return {
          sendTurn: async (turn, emit) => {
            if (turn.text === "fail" && turn.attempt === 1) return { state: "failed", error: "Temporary failure" };
            if (turn.text === "ask" || turn.text === "hold") {
              return new Promise((resolve) => {
                complete = resolve;
                if (turn.text === "ask") emit({ kind: "prompt", prompt: {
                  id: "test-prompt", kind: "permission", title: "Approve the test action?",
                  options: [{ id: "allow", label: "Allow" }],
                } });
              });
            }
            emit({ kind: "events", upsert: [{ id: turn.turnId, kind: "assistant", text: "Test reply" }] });
            return { state: "completed" };
          },
          answerPrompt: async (_id, answer) => { answers.push(answer); complete?.({ state: "completed" }); },
          stopTurn: async () => complete?.({ state: "stopped" }),
          close: async () => complete?.({ state: "stopped" }),
          isRunning: () => true,
        };
      },
      promoteDeps: {
        isLocalHost: () => true, prepareTargetDirectory: async (target) => target.directory,
        startWorkspaceChat: launch, startTerminalSession: async () => { throw new Error("Unused in this test"); },
      },
    });
    const commands = new Map<string, (value: unknown) => unknown>();
    const testRoot = await realpath(directory);
    const runner: RemoteCommandRunner = { run: async (host, argv, options) => {
      // This test transport executes production scripts only against its own
      // temporary files. It never invokes SSH or honors the stored host address.
      if (host.address !== "test.invalid" || !["sh", "git"].includes(argv[0]!)) throw new Error("Not an isolated test command");
      // Resolve an omitted remote home only inside the temporary fixture.
      if (argv[0] === "sh" && argv[3] === "moshi-hub-list" && !argv[4]) argv = [...argv.slice(0, 4), remoteHome];
      for (const argument of argv) if (argument.startsWith("/") && !argument.startsWith(testRoot + "/")) throw new Error("Path escapes isolated test workspace");
      const result = await promisify(execFile)(argv[0]!, argv.slice(1), { cwd: testRoot, timeout: options?.timeoutMs ?? 20_000, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }, maxBuffer: 8_000_000 });
      return { stdout: result.stdout, stderr: result.stderr, exitCode: 0 };
    } };
    fileTransfers = new RemoteFileTransferService(runner, {
      uploadFile: async (host, local, remote) => {
        if (host.address !== "test.invalid" || !local.startsWith(testRoot + "/") || !remote.startsWith(remoteHome + "/")) throw new Error("Not an isolated upload");
        await pauseTransfer?.("upload", local, remote);
        await copyFile(local, remote); transfers.push({ direction: "upload", path: remote });
      },
      downloadFile: async (host, remote, local) => {
        if (host.address !== "test.invalid" || !local.startsWith(testRoot + "/") || !remote.startsWith(remoteHome + "/")) throw new Error("Not an isolated download");
        if (remote === join(remoteHome, "broken-download.bin")) throw new Error("Temporary download failure");
        await pauseTransfer?.("download", local, remote);
        await copyFile(remote, local); transfers.push({ direction: "download", path: remote });
      },
    }, join(directory, "drag-cache"));
    closeDesktop = vi.fn(); closeMobile = vi.fn();
    const dataListeners = new Set<(value: { connectionId: string; data: string }) => void>();
    const terminal: MobileTerminal = {
      open: async (input) => {
        if (!(await sessions.list()).some((item) => item.id === input.sessionId)) throw new Error("Missing test session");
        terminalOpens.push(input); return { connectionId: randomUUID(), transport: "ssh" };
      },
      ready: (connectionId) => { for (const listener of dataListeners) listener({ connectionId, data: "\u001b[?25lTemporary session\r\n" }); },
      write: (_id, data) => { terminalWrites.push(data); }, resize: vi.fn(),
      close: (id) => { terminalCloses.push(id); },
      onData: (listener) => { dataListeners.add(listener); return () => { dataListeners.delete(listener); }; }, onExit: () => () => undefined,
    };
    // Keep production tmux validation/parsing; replace all execution. No tmux
    // process (including a user's local default socket) is ever contacted.
    const tmux = new TmuxBackend({ run: async (_host, argv) => {
      let stdout = "";
      if (argv[0] === "sh" && argv[1] === "-lc" && argv[2]?.includes("__MOSHI_HUB_TMUX_LIST_BEGIN_V1__")) {
        stdout = [...remoteSessions].map((name) => `${name}\t1\t0\t1787290000\t1787290000`).join("\n");
      } else if (argv[0] === "test" && argv[1] === "-d" && argv[2] === remoteHome) {
        // Only this fixture directory exists in the simulated remote host.
      } else if (argv[0] === "env" && argv[2] === "tmux" && argv[3] === "new-session") {
        const name = argv[6]!; const cwd = argv.includes("-c") ? argv[argv.indexOf("-c") + 1] : undefined;
        remoteSessions.add(name); tmuxCreates.push({ name, ...(cwd ? { cwd } : {}) });
      } else { throw new Error("Unexpected simulated tmux command"); }
      return { stdout, stderr: "", exitCode: 0 };
    } });
    dispose = registerIpcHandlers({
      commandRegistry: commands, coordinator, taskStore: tasks, boardStageStore: stages, dailyChats,
      hostStore: hosts, manualSessionStore: sessions, workbenchStore: new HostWorkbenchStore(join(directory, "workbench.json")),
      terminal: { ...terminal, closeHost: closeDesktop, closeSession: vi.fn() }, onHostDisconnect: closeMobile,
      sshRunner: { closeHost: vi.fn() },
      sessionBackends: new SessionBackends([tmux]),
      remoteFiles: new RemoteFileService(runner), gitRead: new GitReadService(runner),
      keychain: {
        setHostSecret: async (id: string, kind: string, secret: string) => { const ref = reference(id, kind); secrets.set(ref, secret); return ref; },
        deleteSecret: async (ref: string) => secrets.delete(ref),
      },
    } as unknown as IpcDependencies);
    calls = [];
    afterTaskCreation = undefined;
    beforeTaskEdit = undefined; afterTaskEdit = undefined; beforeTaskRead = undefined;
    beforeGitInspect = undefined;
    for (const [name, handler] of commands) commands.set(name, async (input) => {
      calls.push({ name, input });
      if (name === "mobile:task-edit") await beforeTaskEdit?.();
      if (name === "mobile:task-read") await beforeTaskRead?.();
      if (name === "remote-git:inspect") await beforeGitInspect?.(input);
      if (name === "remote-directory:list") resumeTransfers?.();
      const result = await handler(input);
      if (name === "mobile:task-create") await afterTaskCreation?.();
      if (name === "mobile:task-edit") await afterTaskEdit?.();
      return result;
    });
    server = new MobileServer({ dataDirectory: join(directory, "mobile"), certificate, privateKey, address: "127.0.0.1", port: 0, name: "Temporary Mac", version: "test", snapshot: () => mobileSnapshot(coordinator.getSnapshot()), commands, terminal, files: {
      supportsFolders: true,
      upload: async (id, target, local) => { const host = await hosts.get(id); if (!host) throw new Error("Missing test host"); return fileTransfers.upload(host, local, target); },
      download: async (id, remote, local, kind) => { const host = await hosts.get(id); if (!host) throw new Error("Missing test host"); return fileTransfers.download(host, remote, local, { maximumBytes: 64 * 1024 * 1024, fileOnly: kind !== "directory", maximumEntries: 1_000, maximumDepth: 32 }); },
    } });
    await server.start();
    token = "";
    const pairing = await call("/v1/pair", { code: new URL(server.createPairing()).searchParams.get("code"), name: "Temporary iPhone" });
    expect(pairing.status).toBe(200); token = pairing.body.token;
  });
  afterEach(async () => { await server?.stop(); await dailyChats?.closeAll(); await fileTransfers?.dispose(); dispose?.(); vi.restoreAllMocks(); });

  async function call(path: string, body?: unknown): Promise<{ status: number; body: any }> {
    return new Promise((resolve, reject) => {
      const req = request(server.url + path, { method: body === undefined ? "GET" : "POST", rejectUnauthorized: false,
        headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) } }, (response) => {
        const chunks: Buffer[] = []; response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => resolve({ status: response.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString()) }));
      }); req.on("error", reject); req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  }
  const command = (name: string, value: unknown, requestId: string = randomUUID()) => call("/v1/command", { command: name, input: value, requestId });
  async function ok(name: string, value: unknown) {
    const response = await command(name, value); expect(response.status, JSON.stringify(response.body)).toBe(200); return response.body.workspace;
  }
  async function seedHost(): Promise<HostRecord> {
    const host: HostRecord = { ...input, id: "existing-host", authKind: "private-key", privateKeyPath: "/temporary/key", authRef: reference("existing-host", "private-key-passphrase"), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    const saved = await hosts.save(host); secrets.set(host.authRef!, "old-temporary-secret"); await coordinator.reloadHosts(); return saved;
  }
  it("runs the full Daily Chat command lifecycle through paired HTTPS", async () => {
    const host = await seedHost();
    const initial = await call("/v1/snapshot");
    expect(initial.body.capabilities).toEqual(expect.arrayContaining([...dailyChatInvokeChannels]));
    async function daily(name: string, input: unknown, requestId?: string) {
      const response = await command(`daily-chat:${name}`, input, requestId);
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      return response.body.result;
    }
    const readID = randomUUID();
    expect(await daily("list", null, readID)).toMatchObject({ chats: [] });
    expect(await daily("models", null)).toMatchObject({ models: [model], promotionAgents: expect.arrayContaining([
      expect.objectContaining({ id: "codex", supportsWorkspaceChat: true }),
    ]) });
    const image = { name: "example.png", mimeType: "image/png", data: "aGVsbG8=" };
    const draft = { draftId: randomUUID(), clientMessageId: randomUUID(), text: "initial", binding: model.binding, images: [image] };
    const { chat: { id: chatId }, turnId } = await daily("create-and-send", draft);
    expect(await daily("create-and-send", draft)).toMatchObject({ chat: { id: chatId }, turnId });
    const snapshot = () => daily("snapshot", { chatId, includeImages: true });
    await vi.waitFor(async () => expect((await snapshot()).snapshot.status).toBe("idle"), { interval: 15 });
    const page = await snapshot();
    expect(page.snapshot.events).toEqual([expect.objectContaining({ kind: "user" }), expect.objectContaining({ text: "Test reply" })]);
    expect(page.imagesByEvent).toMatchObject({ [`user:${turnId}`]: [image] });
    const listed = await daily("list", null, readID);
    expect(listed.chats).toHaveLength(1);
    expect(listed.chats[0]).toMatchObject({ id: chatId, unread: true, permission: "read-only" });
    expect(await daily("mark-read", { chatId, readReplySeq: listed.chats[0].lastReplySeq })).toMatchObject({ chat: { unread: false } });
    expect(await daily("rename", { chatId, title: "New title" })).toMatchObject({ chat: { title: "New title" } });
    expect(await daily("pin", { chatId, pinned: true })).toMatchObject({ chat: { pinned: true } });

    const send = (text: string, permission?: string) => daily("send", { chatId, text, permission, clientMessageId: randomUUID() });
    await send("ask", "approve-each");
    await vi.waitFor(async () => expect((await snapshot()).snapshot.prompt?.id).toBe("test-prompt"), { interval: 15 });
    await daily("answer", { chatId, promptId: "test-prompt", answer: { optionIds: ["allow"] } });
    expect(answers).toEqual([{ optionIds: ["allow"], text: undefined }]);
    expect(adapterPermissions).toEqual(["read-only", "approve-each"]);
    await vi.waitFor(async () => expect((await snapshot()).snapshot.status).toBe("idle"), { interval: 15 });
    const held = await send("hold");
    await daily("stop", { chatId, turnId: held.turnId });
    await vi.waitFor(async () => expect((await snapshot()).snapshot.status).toBe("stopped"), { interval: 15 });
    const failed = await send("fail");
    await vi.waitFor(async () => expect((await snapshot()).recoveryTurnId).toBe(failed.turnId), { interval: 15 });
    await daily("recover", { chatId, turnId: failed.turnId, action: "retry" });
    await vi.waitFor(async () => expect((await snapshot()).snapshot.status).toBe("idle"), { interval: 15 });
    const latest = await daily("snapshot", { chatId, limit: 1 });
    expect(latest.earlierCursor).toMatch(/^t:/);
    expect((await daily("snapshot", { chatId, beforeCursor: latest.earlierCursor })).snapshot.events.length).toBeGreaterThan(0);

    await writeFile(join(page.workingDirectory, "handoff.md"), "Temporary notes");
    const target = { chatId, hostId: host.id, directory: remoteHome, createWorktree: false, targetMode: "workspace-chat", targetAgent: "codex" };
    const preview = await daily("promote-preview", target);
    expect(preview).toMatchObject({ canCopyScratchFiles: true, scratchFiles: [{ relativePath: "handoff.md" }] });
    expect(preview.handoffText).toContain("Test reply");
    const promotionID = randomUUID();
    const promote = { ...target, handoffText: "Edited handoff", copyScratchFiles: ["handoff.md"] };
    expect(await daily("promote-execute", promote, promotionID)).toMatchObject({ handoffSent: true, target: { targetId: "promoted" } });
    expect(await daily("promote-execute", promote, promotionID)).toMatchObject({ handoffSent: true });
    expect(launch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ handoffText: "Edited handoff" }));
    expect(await readFile(join(remoteHome, "handoff.md"), "utf8")).toBe("Temporary notes");
    expect((await command("daily-chat:rename", { chatId, title: " " })).status).toBe(400);
    await daily("delete", { chatId });
    expect(await daily("list", null)).toMatchObject({ chats: [] });
  });
  it("recovers the exact task after a dropped HTTPS reply and namespaces operations by authenticated device", async () => {
    const operationId = randomUUID(); const input = { operationId, task: { title: "Same name", repo: "/temporary/repo", completed: true } };
    afterTaskCreation = undefined;
    await expect(new Promise<void>((resolve, reject) => {
      const req = request(server.url + "/v1/command", { method: "POST", rejectUnauthorized: false, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } }, () => resolve());
      afterTaskCreation = () => { afterTaskCreation = undefined; req.destroy(new Error("simulated lost response")); };
      req.on("error", reject); req.end(JSON.stringify({ command: "mobile:task-create", input, requestId: randomUUID() }));
    })).rejects.toThrow("lost response");
    const original = (await tasks.list())[0]!;
    await tasks.create({ title: "Same name" }); await coordinator.reloadTasks();
    const recovered = await command("mobile:task-create", input);
    expect(recovered.status).toBe(200); expect(recovered.body.result.taskId).toBe(original.id);
    expect(await tasks.list()).toHaveLength(2);
    expect((await command("mobile:task-create", { ...input, task: { title: "changed" } })).status).toBe(400);
    const originalToken = token;
    const paired = await call("/v1/pair", { code: new URL(server.createPairing()).searchParams.get("code"), name: "Second temporary phone" });
    token = paired.body.token;
    const other = await command("mobile:task-create", { ...input, operationKey: calls.find((call) => call.name === "mobile:task-create")!.input.operationKey });
    expect(other.status).toBe(200); expect(other.body.result.taskId).not.toBe(original.id);
    token = originalToken;
    await server.stop(); await server.start();
    const restarted = await command("mobile:task-create", input);
    expect(restarted.body.result.taskId).toBe(original.id); expect(await tasks.list()).toHaveLength(3);
    await tasks.remove(original.id); await coordinator.reloadTasks();
    expect((await command("mobile:task-create", input)).body.error).toContain("已被删除");
    expect(await new TaskStore({ dataDirectory: directory }).list()).toHaveLength(2);
  });
  it("rejects removed stages and sessions before any edit, then commits a complete task through HTTPS", async () => {
    const original = await tasks.create({ title: "Original" }); await coordinator.reloadTasks();
    const revision = (await call("/v1/snapshot")).body.workspace.tasks[0].editRevision;
    const edit = { taskId: original.id, revision, task: { title: "Full edit", description: "note", repo: "/temporary/repo", completed: true, priority: "high", checklist: [{ id: "c", title: "check", done: true }], stage: "missing", sessionId: "" } };
    expect((await command("mobile:task-edit", edit)).body.error).toContain("列表已移除");
    edit.task.stage = "verify"; edit.task.sessionId = "missing";
    expect((await command("mobile:task-edit", edit)).body.error).toContain("会话已移除");
    expect(await new TaskStore({ dataDirectory: directory }).list()).toEqual([original]);
    edit.task.sessionId = "";
    const response = await command("mobile:task-edit", edit);
    expect(response.status).toBe(200); expect(response.body.workspace.tasks[0]).toMatchObject({ title: "Full edit", stageID: "verify", note: "note", completed: true });
    expect(response.body.workspace.tasks[0].editRevision).not.toBe(revision);
    await tasks.update(original.id, { title: "Later Mac edit" });
    expect((await command("mobile:task-edit", edit)).body.error).toContain("其他位置修改");
    const refreshed = await command("mobile:task-read", { taskId: original.id });
    expect(refreshed.body.workspace.tasks[0].title).toBe("Later Mac edit");
    await tasks.remove(original.id);
    expect((await command("mobile:task-read", { taskId: original.id })).body.workspace.tasks).toEqual([]);
  });
  it("confirms a lost edit response without applying it again or overwriting a subsequent edit", async () => {
    const task = await tasks.create({ title: "Original" }); await coordinator.reloadTasks();
    const revision = (await call("/v1/snapshot")).body.workspace.tasks[0].editRevision;
    const input = { taskId: task.id, revision, task: { title: "Phone", description: "", repo: "", completed: false, priority: "medium", checklist: [], stage: "verify", sessionId: "" } };
    await expect(new Promise<void>((resolve, reject) => {
      const req = request(server.url + "/v1/command", { method: "POST", rejectUnauthorized: false, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } }, () => resolve());
      afterTaskEdit = () => { afterTaskEdit = undefined; req.destroy(new Error("simulated lost edit reply")); };
      req.on("error", reject); req.end(JSON.stringify({ command: "mobile:task-edit", input, requestId: randomUUID() }));
    })).rejects.toThrow("lost edit reply");
    const saved = await tasks.list();
    expect((await command("mobile:task-edit", input)).status).toBe(200);
    expect(await tasks.list()).toEqual(saved);
    await tasks.update(task.id, { title: "Mac wins later" });
    expect((await command("mobile:task-edit", input)).status).toBe(400);
    expect((await tasks.list())[0]!.title).toBe("Mac wins later");
  });
  it("retries the same transport ID after a committed create error without caching the failure", async () => {
    const input = { operationId: randomUUID(), task: { title: "Retry same transport ID" } }; const id = randomUUID();
    expect((await command("mobile:task-create", input, "")).status).toBe(400);
    expect(await tasks.list()).toEqual([]);
    afterTaskCreation = () => { afterTaskCreation = undefined; throw new Error("result lost after commit"); };
    expect((await command("mobile:task-create", input, id)).status).toBe(400);
    expect((await command("mobile:task-create", input, id)).body.result.taskId).toBe((await tasks.list())[0]!.id);
    expect(await tasks.list()).toHaveLength(1);
  });
  it.runIf(process.env.MOSHI_FOLDER_SWIFT_PACKAGE)("transfers real Swift folder bundles through the pinned HTTPS client", async () => {
    const host = await seedHost(); await coordinator.syncAll();
    const result = await promisify(execFile)("/usr/bin/swift", ["test", "--scratch-path", "/private/tmp/moshi-core-live-build", "--filter", "FolderTransferTests"], {
      cwd: process.env.MOSHI_FOLDER_SWIFT_PACKAGE, timeout: 120_000,
      env: { ...process.env, MOSHI_FOLDER_TEST_INVITATION: server.createPairing(), MOSHI_FOLDER_HOST: host.id, MOSHI_FOLDER_REMOTE: remoteHome },
    });
    await writeFile("/private/tmp/moshi-folder-swift-result.log", result.stdout + result.stderr);
    expect(await readFile(join(remoteHome, "swift-folder", "中文", "binary.bin"))).toEqual(Buffer.from(Array.from({ length: 4096 }, (_, index) => index % 256)));
    expect((await stat(join(remoteHome, "swift-folder", "中文", "empty"))).isDirectory()).toBe(true);
    expect(await readFile(join(remoteHome, "swift-folder", ".hidden"), "utf8")).toBe("hidden");
    expect(transfers.filter((entry) => entry.direction === "upload")).toHaveLength(2);
    expect(transfers.filter((entry) => entry.direction === "download")).toHaveLength(2);
  }, 150_000);
  it.runIf(process.env.MOSHI_TASK_SWIFT_PACKAGE)("retains the Swift creation record through local disk failures and restart", async () => {
    let failed = false;
    afterTaskCreation = () => { if (!failed) { failed = true; throw new Error("Temporary result failure after commit"); } };
    await promisify(execFile)("/usr/bin/swift", ["test", "--filter", "taskCreationSurvivesLocalWriteFailureAndRestart"], {
      cwd: process.env.MOSHI_TASK_SWIFT_PACKAGE, timeout: 120_000,
      env: { ...process.env, MOSHI_TASK_TEST_INVITATION: server.createPairing() },
    });
    expect(calls.filter((call) => call.name === "mobile:task-create")).toHaveLength(4);
    expect(await new TaskStore({ dataDirectory: directory }).list()).toEqual([
      expect.objectContaining({ title: "Swift retry", repo: "/temporary/repository", priority: "high", completed: true }),
    ]);
  }, 150_000);
  async function binary(action: "upload" | "download", parameters: Record<string, string>, bytes?: Buffer): Promise<{ status: number; bytes: Buffer }> {
    return new Promise((resolve, reject) => {
      const req = request(`${server.url}/v1/files/${action}?${new URLSearchParams(parameters)}`, {
        method: action === "upload" ? "POST" : "GET", rejectUnauthorized: false,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": parameters.kind === "directory" ? FOLDER_CONTENT_TYPE : "application/octet-stream" },
      }, (response) => {
        const chunks: Buffer[] = []; response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => resolve({ status: response.statusCode!, bytes: Buffer.concat(chunks) }));
      }); req.on("error", reject); req.end(bytes);
    });
  }
  async function seedRepository(): Promise<string> {
    const repository = join(remoteHome, "repo"); await mkdir(repository);
    const git = async (...args: string[]) => promisify(execFile)("git", ["-C", repository, "-c", "user.name=Temporary Test", "-c", "user.email=test@example.invalid", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", ...args], { env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
    await git("init", "--initial-branch=main", "--template=");
    await writeFile(join(repository, "hello 世界.txt"), "first 世界\n");
    await git("add", "--", "hello 世界.txt"); await git("commit", "-m", "Initial phone fixture");
    await git("branch", "feature"); await git("switch", "feature");
    await writeFile(join(repository, "feature.txt"), "branch fixture\n");
    await git("add", "--", "feature.txt"); await git("commit", "-m", "Feature phone fixture");
    await git("switch", "main"); await writeFile(join(repository, "hello 世界.txt"), "updated 世界\n");
    await writeFile(join(remoteHome, "binary.bin"), Buffer.from([0, 1, 2, 255]));
    await writeFile(join(remoteHome, "delete-me.txt"), "Only a temporary test file\n");
    return repository;
  }

  it("transfers exact bytes with the production file service and rejects overwrites, links, directories and oversized files", async () => {
    const host = await seedHost(); const name = "手机 binary.bin";
    const bytes = Buffer.from(Array.from({ length: 4096 }, (_, index) => index % 256));
    const uploaded = await binary("upload", { hostId: host.id, directory: remoteHome, name }, bytes);
    expect(uploaded.status, uploaded.bytes.toString()).toBe(200);
    expect(await readFile(join(remoteHome, name))).toEqual(bytes);
    const duplicate = await binary("upload", { hostId: host.id, directory: remoteHome, name }, Buffer.from("do not replace"));
    expect(duplicate.status).toBe(400); expect(await readFile(join(remoteHome, name))).toEqual(bytes);
    const downloaded = await binary("download", { hostId: host.id, path: join(remoteHome, name) });
    expect(downloaded.status).toBe(200); expect(downloaded.bytes).toEqual(bytes);
    await mkdir(join(remoteHome, "directory")); await symlink(join(remoteHome, name), join(remoteHome, "link"));
    await writeFile(join(remoteHome, "large.bin"), ""); await truncate(join(remoteHome, "large.bin"), 64 * 1024 * 1024 + 1);
    for (const file of ["directory", "link", "large.bin"]) {
      expect((await binary("download", { hostId: host.id, path: join(remoteHome, file) })).status, file).toBe(400);
    }
    expect(transfers.filter((entry) => entry.direction === "download")).toEqual([{ direction: "download", path: join(remoteHome, name) }]);
    expect((await command("remote-directory:list", { hostId: host.id })).body.result.path).toBe(remoteHome);
  });
  it("transfers bounded folder trees through HTTPS and the production file service", async () => {
    const host = await seedHost(); const source = join(directory, "phone-folder");
    await mkdir(join(source, "中文", "empty"), { recursive: true });
    const bytes = Buffer.from(Array.from({ length: 4096 }, (_, index) => index % 256));
    await writeFile(join(source, "中文", "binary.bin"), bytes); await writeFile(join(source, ".hidden"), "hidden");
    const archive = join(directory, "upload.bundle"); await packFolder(source, archive);
    const input = { hostId: host.id, directory: remoteHome, name: "phone-folder", kind: "directory" };
    const uploaded = await binary("upload", input, await readFile(archive));
    expect(uploaded.status, uploaded.bytes.toString()).toBe(200);
    expect(await readFile(join(remoteHome, "phone-folder", "中文", "binary.bin"))).toEqual(bytes);
    expect((await stat(join(remoteHome, "phone-folder", "中文", "empty"))).isDirectory()).toBe(true);
    const duplicate = await binary("upload", input, await readFile(archive));
    expect(duplicate.status).toBe(400);
    expect(await readFile(join(remoteHome, "phone-folder", ".hidden"), "utf8")).toBe("hidden");
    const download = await binary("download", { hostId: host.id, path: join(remoteHome, "phone-folder"), kind: "directory" });
    expect(download.status, download.bytes.toString()).toBe(200);
    const received = join(directory, "received.bundle"); await writeFile(received, download.bytes);
    await unpackFolder(received, join(directory, "unpacked"));
    expect(await readFile(join(directory, "unpacked", "中文", "binary.bin"))).toEqual(bytes);
    expect((await stat(join(directory, "unpacked", "中文", "empty"))).isDirectory()).toBe(true);
    // Cumulative limit is checked before copying the file that would exceed it.
    const excessive = join(remoteHome, "excessive"); await mkdir(excessive);
    for (const name of ["a", "b"]) { await writeFile(join(excessive, name), ""); await truncate(join(excessive, name), 33 * 1024 * 1024); }
    const before = transfers.length;
    expect((await binary("download", { hostId: host.id, path: excessive, kind: "directory" })).status).toBe(400);
    expect(transfers.length - before).toBe(1);
    await symlink(source, join(remoteHome, "phone-folder", "link"));
    expect((await binary("download", { hostId: host.id, path: join(remoteHome, "phone-folder"), kind: "directory" })).status).toBe(400);
    expect((await call("/v1/snapshot")).body.capabilities).toContain("mobile:folder-transfer");
    const malformed = await binary("upload", { ...input, name: "broken" }, Buffer.from("not a folder"));
    expect(malformed.status).toBe(400);
    await expect(stat(join(remoteHome, "broken"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps a saved replacement credential when reconnect fails", async () => {
    const host = await seedHost(); snapshot.mockRejectedValue(new Error("temporary offline"));
    expect((await command("host:save", { ...input, hostId: host.id })).status).toBe(400);
    const saved = await new HostStore(join(directory, "hosts.json")).get(host.id);
    expect(saved?.authKind).toBe("password"); expect(secrets.get(saved!.authRef!)).toBe(input.password);
    expect(secrets.has(host.authRef!)).toBe(false);
    expect(closeDesktop).toHaveBeenCalledWith(host.id); expect(closeMobile).toHaveBeenCalledWith(host.id);
  });
  it("rolls back a newly added host and its credential when connection fails", async () => {
    snapshot.mockRejectedValue(new Error("temporary offline"));
    expect((await command("host:save", input)).status).toBe(400);
    expect(await hosts.list()).toEqual([]); expect(secrets.size).toBe(0);
    expect((await call("/v1/snapshot")).body.workspace.hosts).toEqual([]);
  });
  it("retains credentials if removing a failed new host cannot be persisted", async () => {
    snapshot.mockRejectedValue(new Error("temporary offline"));
    vi.spyOn(hosts, "remove").mockRejectedValue(new Error("disk unavailable"));
    expect((await command("host:save", input)).status).toBe(400);
    const saved = (await hosts.list())[0]!; expect(secrets.get(saved.authRef!)).toBe(input.password);
  });
  it("removes only an uncommitted credential when storing an edit fails", async () => {
    const host = await seedHost(); vi.spyOn(hosts, "save").mockRejectedValue(new Error("disk full"));
    expect((await command("host:save", { ...input, hostId: host.id })).status).toBe(400);
    expect(await hosts.get(host.id)).toEqual(host);
    expect([...secrets.keys()]).toEqual([host.authRef]);
  });
  it("preserves a committed credential when the store reports an error after writing", async () => {
    const host = await seedHost(); const save = hosts.save.bind(hosts);
    vi.spyOn(hosts, "save").mockImplementation(async (record) => { await save(record); throw new Error("metadata update failed"); });
    expect((await command("host:save", { ...input, hostId: host.id })).status).toBe(400);
    const saved = await hosts.get(host.id); expect(secrets.get(saved!.authRef!)).toBe(input.password);
    expect(secrets.has(host.authRef!)).toBe(false);
  });
  it("preserves the Mac private key path during a phone rename and redacts it", async () => {
    const host = await seedHost();
    const response = await command("host:save", { ...input, hostId: host.id, displayName: "改名", authKind: "private-key", password: undefined });
    expect(response.status).toBe(200);
    expect((await hosts.get(host.id))?.privateKeyPath).toBe(host.privateKeyPath);
    expect((await hosts.get(host.id))?.authRef).toBe(host.authRef);
    expect(JSON.stringify(response.body)).not.toContain(host.privateKeyPath!);
    expect(JSON.stringify(response.body)).not.toContain(host.authRef!);
    expect(await readFile(join(directory, "hosts.json"), "utf8")).not.toContain(input.password!);
  });
  it("persists task and list CRUD, completion, ordering and deleted-list fallback", async () => {
    let workspace = await ok("stage:create", { title: "手机验收" });
    const stage = workspace.stages.find((item: any) => item.title === "手机验收").id;
    workspace = await ok("stage:rename", { stageId: stage, title: "待手机验收", language: "zh-CN" });
    expect(workspace.stages.find((item: any) => item.id === stage).title).toBe("待手机验收");
    workspace = await ok("stage:move", { stageId: stage, beforeStageId: workspace.stages[0].id });
    expect(workspace.stages[0].id).toBe(stage);
    const body = { title: "新任务", stage, priority: "high" };
    const id = randomUUID();
    const duplicate = await Promise.all([command("task:create", body, id), command("task:create", body, id)]);
    expect(duplicate.map((r) => r.status)).toEqual([200, 200]);
    expect(await tasks.list()).toHaveLength(1);
    const task = (await tasks.list())[0]!;
    workspace = await ok("task:update", { taskId: task.id, update: { title: "已完成", description: "手机备注", completed: true, checklist: [{ id: "check-1", title: "检查", done: true }] } });
    expect(workspace.tasks[0]).toMatchObject({ title: "已完成", note: "手机备注", completed: true, checklist: [{ id: "check-1", done: true }] });
    await ok("task:create", { title: "第二个", stage }); const second = (await tasks.list())[1]!;
    workspace = await ok("task:move", { taskId: second.id, stage, beforeTaskId: task.id });
    expect(workspace.tasks.map((item: any) => item.id)).toEqual([second.id, task.id]);
    expect((await command("task:move", { taskId: task.id, stage: "missing" })).status).toBe(400);
    workspace = await ok("stage:delete", { stageId: stage });
    expect(workspace.tasks.every((item: any) => item.stageID === "unclassified")).toBe(true);
    expect(workspace.stages.some((item: any) => item.id === stage)).toBe(false);
    await ok("task:delete", { taskId: task.id });
    const reloadedTasks = await new TaskStore({ dataDirectory: directory }).list();
    expect(reloadedTasks).toHaveLength(1); expect(reloadedTasks[0]!.id).toBe(second.id);
    expect((await new BoardStageStore({ dataDirectory: directory }).list()).some((item) => item.id === stage)).toBe(false);
  });
  it("persists host/session ordering, disconnect and task unlinking on removals", async () => {
    let workspace = await ok("host:save", input); const host = workspace.hosts[0].id;
    workspace = await ok("host:save", { ...input, address: "another.invalid", displayName: "第二台" }); const second = workspace.hosts[1].id;
    workspace = await ok("host:move", { hostId: second, beforeHostId: host }); expect(workspace.hosts[0].id).toBe(second);
    workspace = await ok("session:create", { hostId: host, kind: "tmux", name: "会话一", tmuxTarget: "%1", cwd: "/tmp" }); const session = workspace.sessions[0].id;
    workspace = await ok("session:create", { hostId: host, kind: "tmux", name: "重复选择", tmuxTarget: "%1" }); expect(workspace.sessions).toHaveLength(1);
    workspace = await ok("session:create", { hostId: host, kind: "shell", name: "终端" }); const shell = workspace.sessions[1].id;
    workspace = await ok("session:move", { sessionId: shell, beforeSessionId: session }); expect(workspace.sessions[0].id).toBe(shell);
    workspace = await ok("task:create", { title: "关联任务" }); const task = workspace.tasks[0].id;
    await ok("task:link-session", { taskId: task, sessionId: session });
    workspace = await ok("session:delete", { sessionId: session }); expect(workspace.tasks[0].sessionID).toBeUndefined();
    await ok("task:link-session", { taskId: task, sessionId: shell });
    workspace = await ok("host:disconnect", { hostId: host }); expect(workspace.hosts.find((item: any) => item.id === host).runtimeState).toBe("disconnected");
    expect((await hosts.get(host))?.autoConnect).toBe(false);
    workspace = await ok("host:connect", { hostId: host }); expect(workspace.hosts.find((item: any) => item.id === host).online).toBe(true);
    workspace = await ok("host:remove", { hostId: host });
    expect(workspace.tasks[0].sessionID).toBeUndefined(); expect(workspace.sessions).toEqual([]);
    expect(await new ManualSessionStore({ dataDirectory: directory }).list()).toEqual([]);
    expect(await new HostStore(join(directory, "hosts.json")).get(host)).toBeUndefined();
    expect(secrets.has(reference(host, "password"))).toBe(false);
    expect(closeDesktop).toHaveBeenCalledWith(host); expect(closeMobile).toHaveBeenCalledWith(host);
  });
  it("reads real temporary files and Git history through authenticated mobile commands", async () => {
    const host = await seedHost();
    const repository = join(await realpath(directory), "file-and-git-test"); await mkdir(repository);
    const git = async (...args: string[]) => promisify(execFile)("git", ["-C", repository, "-c", "user.name=Temporary Test", "-c", "user.email=test@example.invalid", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", ...args], { env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
    await git("init", "--initial-branch=main", "--template=");
    const source = join(repository, "hello 世界.txt"); await writeFile(source, "first 世界\n");
    await git("add", "--", "hello 世界.txt"); await git("commit", "-m", "Temporary initial commit");
    await writeFile(source, "updated 世界\n"); await writeFile(join(repository, "binary.bin"), Buffer.from([0, 1, 2, 255]));
    const list = await command("remote-directory:list", { hostId: host.id, path: repository });
    expect(list.status).toBe(200); expect(list.body.result.entries.map((item: any) => item.name)).toContain("hello 世界.txt");
    const file = await command("remote-file:read", { hostId: host.id, path: source });
    expect(file.status).toBe(200); expect(file.body.result).toMatchObject({ kind: "text", content: "updated 世界\n" });
    expect((await command("remote-file:read", { hostId: host.id, path: join(repository, "binary.bin") })).body.result.kind).toBe("binary");
    const inspection = await command("remote-git:inspect", { hostId: host.id, directory: repository, historyRef: "refs/heads/main" });
    expect(inspection.status).toBe(200); expect(inspection.body.result).toMatchObject({ branch: "main", repositoryPath: repository, historyRef: "refs/heads/main" });
    expect(inspection.body.result.changes).toContainEqual(expect.objectContaining({ path: "hello 世界.txt", worktreeStatus: "M" }));
    const commit = inspection.body.result.commits[0]; expect(commit.subject).toBe("Temporary initial commit");
    const diff = await command("remote-git-diff:read", { hostId: host.id, repositoryPath: repository, path: "hello 世界.txt" });
    expect(diff.status).toBe(200); expect(diff.body.result.content).toContain("+updated 世界");
    await git("add", "--", "hello 世界.txt");
    await writeFile(source, "unstaged 世界\n");
    const scopeInput = { hostId: host.id, repositoryPath: repository, path: "hello 世界.txt" };
    const staged = await command("remote-git-diff:read", { ...scopeInput, scope: "staged" });
    const unstaged = await command("remote-git-diff:read", { ...scopeInput, scope: "unstaged" });
    expect(staged.body.result.content).toContain("-first 世界\n+updated 世界");
    expect(unstaged.body.result.content).toContain("-updated 世界\n+unstaged 世界");
    const untracked = await command("remote-git-diff:read", { ...scopeInput, scope: "untracked", path: "binary.bin" });
    expect(untracked.body.result.content).toMatch(/binary files .* differ/i);
    expect((await command("remote-git-diff:read", { ...scopeInput, scope: "invalid" })).status).toBe(400);
    await writeFile(source, "updated 世界\n");
    const detail = await command("remote-git-commit:read", { hostId: host.id, repositoryPath: repository, revision: commit.hash });
    expect(detail.status).toBe(200); expect(detail.body.result.files).toContainEqual(expect.objectContaining({ path: "hello 世界.txt", status: "A" }));
    const initial = await command("remote-git-diff:read", { hostId: host.id, repositoryPath: repository, path: "hello 世界.txt", revision: commit.hash });
    expect(initial.body.result.content).toContain("+first 世界");
    expect((await command("remote-git-diff:read", { hostId: host.id, repositoryPath: repository, path: "../outside" })).status).toBe(400);
    expect((await command("remote-git:inspect", { hostId: host.id, directory: repository, historyRef: "refs/heads/missing" })).status).toBe(400);
    expect((await command("remote-entry:delete", { hostId: host.id, remotePath: join(repository, "binary.bin") })).status).toBe(200);
    await expect(stat(join(repository, "binary.bin"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(source, "utf8")).toBe("updated 世界\n");
  });
  it.runIf(process.env.MOSHI_WORKSPACE_UI_PROJECT)("persists native iPhone CRUD and ordering through real business stores", async () => {
    const host = await seedHost();
    await hosts.save({ ...host, displayName: "UI Mac A", preferredTransport: "mosh" });
    await hosts.save({ ...host, id: "other-host", address: "other.invalid", displayName: "UI Mac B", authKind: "ssh-agent", authRef: undefined, privateKeyPath: undefined });
    await sessions.create(host, { hostId: host.id, kind: "tmux", name: "UI session A", tmuxTarget: "%1" });
    await sessions.create(host, { hostId: host.id, kind: "shell", name: "UI session B" });
    await coordinator.reloadHosts(); await coordinator.reloadManualSessions(); await coordinator.syncAll();
    const project = process.env.MOSHI_WORKSPACE_UI_PROJECT!;
    let failed = false;
    afterTaskCreation = () => { if (!failed) { failed = true; throw new Error("模拟创建已完成但结果未送达，请重试确认。"); } };
    await runNativeUI(project, "MacWorkspaceUITests", "WorkspaceFixture", "workspace", { invitation: server.createPairing() });
    const savedTasks = await new TaskStore({ dataDirectory: directory }).list();
    expect(savedTasks).toHaveLength(1);
    expect(savedTasks[0]).toMatchObject({ id: "task-1", title: "UI task revised", description: "Written on iPhone", repo: "/temporary/ui-repo", completed: true, stage: "unclassified", sessionId: "manual:existing-host:session-1" });
    const creates = calls.filter((call) => call.name === "mobile:task-create");
    expect(creates).toHaveLength(3); expect(creates[0]!.input).toEqual(creates[1]!.input);
    const savedHosts = await new HostStore(join(directory, "hosts.json")).list();
    expect(savedHosts.map((item) => item.id)).toEqual(["other-host", "existing-host"]);
    expect(savedHosts[1]).toMatchObject({ displayName: "UI Mac edited", preferredTransport: "mosh", privateKeyPath: "/temporary/key", authRef: host.authRef });
    expect((await new ManualSessionStore({ dataDirectory: directory }).list()).map((item) => item.displayName)).toEqual(["UI session B", "UI session A"]);
    expect((await new BoardStageStore({ dataDirectory: directory }).list()).some((item) => item.id === "custom-stage-1")).toBe(false);
    for (const name of ["stage:create", "stage:rename", "stage:move", "stage:delete", "mobile:task-create", "mobile:task-edit", "task:delete", "host:save", "host:move", "host:remove", "session:move"]) expect(calls.some((call) => call.name === name), name).toBe(true);
    expect(calls.some((call) => ["task:update", "task:move", "task:link-session"].includes(call.name))).toBe(false);
    expect(calls.filter((call) => call.name === "stage:move").map((call) => call.input.stageId)).toEqual(["custom-stage-1", "custom-stage-1"]);
  }, 450_000);
  it.runIf(process.env.MOSHI_TASK_EDIT_UI_PROJECT)("keeps native edit input on conflict and confirms a committed edit after response failure", async () => {
    const original = await tasks.create({ title: "Task before", stage: "verify" }); await coordinator.reloadTasks();
    beforeTaskEdit = async () => {
      beforeTaskEdit = undefined; await tasks.update(original.id, { title: "Mac changed", description: "Mac note" }); await coordinator.reloadTasks();
    };
    afterTaskEdit = () => { afterTaskEdit = undefined; throw new Error("模拟保存已完成但响应丢失，请重试保存。"); };
    beforeTaskRead = () => { beforeTaskRead = undefined; throw new Error("模拟刷新失败，原输入保留。"); };
    await runNativeUI(process.env.MOSHI_TASK_EDIT_UI_PROJECT!, "MacTaskEditUITests", "TaskEditFixture", "task-edit", { invitation: server.createPairing() });
    expect(await new TaskStore({ dataDirectory: directory }).list()).toEqual([expect.objectContaining({ title: "Phone final", description: "Mac note", stage: "verify" })]);
    const edits = calls.filter((call) => call.name === "mobile:task-edit");
    expect(edits).toHaveLength(3); expect(edits[1]!.input).toEqual(edits[2]!.input);
    expect(calls.some((call) => ["task:update", "task:move", "task:link-session"].includes(call.name))).toBe(false);
  }, 450_000);
  it.runIf(process.env.MOSHI_FILES_UI_PROJECT)("browses real files and Git history from native iPhone UI", async () => {
    const host = await seedHost(); await coordinator.syncAll(); const repository = await seedRepository();
    let featureReads = 0;
    beforeGitInspect = async (input) => {
      if (input.directory === repository && input.historyRef === "refs/heads/feature" && ++featureReads === 2) {
        // Simulate another client removing this selected branch. Only this
        // synthetic repository is changed; no remote transport is involved.
        await promisify(execFile)("git", ["-C", repository, "-c", "core.hooksPath=/dev/null", "update-ref", "-d", "refs/heads/feature"], {
          env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
        });
      }
    };
    await runNativeUI(process.env.MOSHI_FILES_UI_PROJECT!, "MacFilesUITests", "FilesFixture", "files", { invitation: server.createPairing(), repository });
    expect(await readFile(join(repository, "hello 世界.txt"), "utf8")).toBe("updated 世界\n");
    expect(calls.some(({ name, input }) => name === "remote-git:inspect" && input.historyRef === "refs/heads/main")).toBe(true);
    expect(calls.some(({ name, input }) => name === "remote-git:inspect" && input.historyRef === "refs/heads/feature")).toBe(true);
    expect(calls.filter(({ name }) => name === "remote-git-diff:read")).toHaveLength(2);
    expect(calls.some(({ name }) => name === "remote-git-commit:read")).toBe(true);
    expect(featureReads).toBe(2);
    const inspections = calls.filter(({ name, input }) => name === "remote-git:inspect" && input.directory === repository);
    const failedRead = inspections.map(({ input }) => input.historyRef).lastIndexOf("refs/heads/feature");
    expect(inspections.slice(failedRead + 1).map(({ input }) => input.historyRef)).toEqual([undefined, "refs/heads/main"]);
    const recovered = await command("remote-git:inspect", { hostId: host.id, directory: repository });
    expect(recovered.status).toBe(200);
    expect(recovered.body.result.branches).toEqual(["refs/heads/main"]);
    expect(recovered.body.result.commits.map((commit: { subject: string }) => commit.subject)).toEqual(["Initial phone fixture"]);
  }, 450_000);
  it.runIf(process.env.MOSHI_TRANSFERS_UI_PROJECT)("uploads through the system picker and saves a download back to Files with exact bytes", async () => {
    await seedHost(); await coordinator.syncAll();
    const bytes = Buffer.from(Array.from({ length: 4096 }, (_, index) => index % 256));
    await writeFile(join(remoteHome, "server-download.bin"), bytes); await writeFile(join(remoteHome, "broken-download.bin"), "fixture");
    await mkdir(join(remoteHome, "incoming"));
    await mkdir(join(remoteHome, "server-folder", "中文", "empty"), { recursive: true });
    await writeFile(join(remoteHome, "server-folder", "中文", "binary.bin"), bytes);
    await writeFile(join(remoteHome, "server-folder", ".hidden"), "hidden");
    await writeFile(join(remoteHome, "slow-download.bin"), bytes);
    await mkdir(join(remoteHome, "slow-folder")); await writeFile(join(remoteHome, "slow-folder", "payload.bin"), bytes);
    await mkdir(join(remoteHome, "cancel-target"));
    const waiting: Array<() => void> = []; const paused: string[] = [];
    resumeTransfers = () => { for (const release of waiting.splice(0)) release(); };
    pauseTransfer = async (direction, _local, remote) => {
      if ((direction === "download" && (remote === join(remoteHome, "slow-download.bin") || remote.startsWith(join(remoteHome, "slow-folder") + "/"))) ||
          (direction === "upload" && dirname(remote) === join(remoteHome, "cancel-target"))) {
        paused.push(direction + ":" + remote); await new Promise<void>((resolve) => waiting.push(resolve));
      }
    };
    const folder = `Moshi-Test-${randomUUID()}`;
    const destination = process.env.MOSHI_UI_DESTINATION ?? "platform=iOS Simulator,id=6A0653E3-41D7-421D-B62C-669C2CDE8AB9";
    const simulator = /(?:^|,)id=([^,]+)/u.exec(destination)?.[1];
    if (!simulator) throw new Error("The isolated transfer test requires an explicit simulator ID");
    let phoneDirectory: string | undefined;
    const locate = async () => {
      const result = await promisify(execFile)("/usr/bin/xcrun", ["simctl", "get_app_container", simulator, process.env.MOSHI_UI_BUNDLE_ID ?? "com.misterraindrop.moshi.ios.dev", "data"]);
      return join(result.stdout.trim(), "Documents", folder);
    };
    // xcodebuild shuts down a simulator it booted itself, which would make the
    // byte checks below unable to find the app container. Boot it first.
    await promisify(execFile)("/usr/bin/xcrun", ["simctl", "bootstatus", simulator, "-b"], { timeout: 180_000 });
    // A run that failed before its cleanup leaves its folder behind, and the
    // system Files picker reopens it as the last location. Start from none.
    const documents = await locate().then(dirname).catch(() => undefined);
    if (documents) {
      for (const name of await readdir(documents).catch(() => [] as string[])) {
        if (/^Moshi-Test-[0-9a-f-]{36}$/u.test(name)) await rm(join(documents, name), { recursive: true, force: true });
      }
    }
    try {
      await runNativeUI(process.env.MOSHI_TRANSFERS_UI_PROJECT!, "MacTransfersUITests", "TransfersFixture", "transfers", { invitation: server.createPairing(), folder });
      phoneDirectory = await locate();
      expect(await readFile(join(phoneDirectory, "server-download.bin"))).toEqual(bytes);
      expect(await readFile(join(phoneDirectory, "phone-upload.bin"))).toEqual(bytes);
      expect(await readFile(join(remoteHome, "phone-upload.bin"))).toEqual(bytes);
      expect(await readFile(join(remoteHome, "incoming", "server-download.bin"))).toEqual(bytes);
      expect(transfers.slice(0, 3)).toEqual([
        { direction: "upload", path: expect.any(String) },
        { direction: "download", path: join(remoteHome, "server-download.bin") },
        { direction: "upload", path: expect.any(String) },
      ]);
      for (const [index, target] of [[0, remoteHome], [2, join(remoteHome, "incoming")]] as const) {
        const temporary = transfers[index]!.path;
        expect(dirname(temporary)).toBe(target);
        expect(basename(temporary)).toMatch(/^\.moshi-hub-upload-[a-f0-9-]+\.part$/u);
        await expect(stat(temporary)).rejects.toMatchObject({ code: "ENOENT" });
      }
      for (const tree of [join(remoteHome, "phone-folder"), join(phoneDirectory, "server-folder"), join(remoteHome, "incoming", "server-folder")]) {
        expect(await readFile(join(tree, "中文", "binary.bin"))).toEqual(bytes);
        expect(await readFile(join(tree, ".hidden"), "utf8")).toBe("hidden");
        expect((await stat(join(tree, "中文", "empty"))).isDirectory()).toBe(true);
      }
      // A phone cancellation stops waiting, but an already dispatched host copy
      // may finish. The UI must never claim that this write was rolled back.
      await vi.waitFor(async () => expect(await readFile(join(remoteHome, "cancel-target", "phone-upload.bin"))).toEqual(bytes));
      expect(paused.filter((entry) => entry.startsWith("upload:"))).toHaveLength(1);
      expect(paused.filter((entry) => entry.startsWith("download:"))).toHaveLength(3);
      expect(waiting).toHaveLength(0);
      expect(transfers.filter((entry) => entry.direction === "upload")).toHaveLength(7);
      expect(transfers.filter((entry) => entry.direction === "download")).toHaveLength(6);
      await vi.waitFor(async () => expect(await readdir(join(directory, "mobile", "transfers"))).toEqual([]));
    } finally {
      resumeTransfers?.();
      phoneDirectory ??= await locate().catch(() => undefined);
      if (phoneDirectory) await rm(phoneDirectory, { recursive: true, force: true });
    }
  }, 450_000);
  it.runIf(process.env.MOSHI_SESSIONS_UI_PROJECT)("creates and removes native terminal connections with persisted sessions", async () => {
    const host = await seedHost(); remoteSessions.add("existing-session"); await coordinator.syncAll();
    const existing = await sessions.create(host, { hostId: host.id, kind: "tmux", name: "existing-session", tmuxTarget: "existing-session" });
    const linked = await tasks.create({ title: "Keep task when connection is removed" });
    await tasks.linkSession(linked.id, existing.id); await coordinator.reloadTasks(); await coordinator.reloadManualSessions();
    await runNativeUI(process.env.MOSHI_SESSIONS_UI_PROJECT!, "MacSessionsUITests", "SessionsFixture", "sessions", { invitation: server.createPairing(), directory: remoteHome });
    const persisted = await new ManualSessionStore({ dataDirectory: directory }).list();
    expect(persisted.map((session) => session.provider)).toEqual(["tmux", "shell"]);
    expect(persisted[0]).toMatchObject({ displayName: "phone-created", tmuxPane: "phone-created", cwd: remoteHome });
    expect((await new TaskStore({ dataDirectory: directory }).list())[0]?.sessionId).toBeUndefined();
    expect([...remoteSessions]).toEqual(["existing-session", "phone-created"]);
    expect(tmuxCreates).toEqual([{ name: "phone-created", cwd: remoteHome }]);
    expect(terminalOpens.map((input) => input.sessionId)).toEqual([existing.id, persisted[0]!.id, persisted[1]!.id]);
    expect(terminalWrites).toEqual(["\u0003", "\u0003", "\u0003"]);
    expect(terminalCloses).toHaveLength(3);
  }, 450_000);
});

async function runNativeUI(project: string, suite: string, fixtureName: string, label: string, value: Record<string, string>): Promise<void> {
  const fixture = join(project, "MoshiUITests", `${fixtureName}.json`);
  const logPath = `/private/tmp/moshi-native-${label}-result.log`;
  await writeFile(fixture, JSON.stringify(value), { mode: 0o600 });
  try {
    await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project });
    const log = createWriteStream(logPath);
    try {
      await new Promise<void>((resolve, reject) => {
        const child = spawn("/usr/bin/xcodebuild", ["-project", "Moshi.xcodeproj", "-scheme", "Moshi", "-destination", process.env.MOSHI_UI_DESTINATION ?? "platform=iOS Simulator,id=6A0653E3-41D7-421D-B62C-669C2CDE8AB9", "-derivedDataPath", "/private/tmp/moshi-ios-live-derived", `-only-testing:MoshiUITests/${suite}`, "test"], { cwd: project, timeout: 420_000 });
        child.stdout.pipe(log, { end: false }); child.stderr.pipe(log, { end: false });
        child.on("error", reject); child.on("close", (code) => code === 0 ? resolve() : reject(new Error(`Native ${label} test failed (${code}); see ${logPath}`)));
      });
    } finally { await new Promise<void>((resolve) => log.end(resolve)); }
  } finally { await rm(fixture, { force: true }); await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project }); }
}
