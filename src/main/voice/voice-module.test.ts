import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppSnapshot } from "../../shared/contracts";
import { voiceActionChannels, voiceFeatureChannels, voiceGeminiChannels, voiceRuntimeChannels } from "../../shared/voice-settings";
import { VOICE_RUNTIME_PROTOCOL, type VoiceRuntimeManifest } from "../../shared/voice-runtime-manifest";
import { BotRepository } from "../bots/BotRepository";
import type { ChatSocket } from "../connectors/chat-http";
import { CoreDatabase } from "../core/database";
import { ExecutionStore } from "../executions/ExecutionStore";
import { BoardStageStore } from "../tasks/BoardStageStore";
import { TaskStore } from "../tasks/TaskStore";
import { registerVoiceIpc } from "./ipc";
import { LocalVoiceBridge } from "./local-voice-bridge";
import { LocalVoiceStackManager } from "./local-voice-stack";
import { QwenRuntimeManager } from "./qwen-runtime-manager";
import { createVoiceModule, type VoiceModule } from "./voice-module";

class Port extends EventEmitter {
  start = vi.fn();
  postMessage = vi.fn();
  close = vi.fn();
}

class WindowContents extends EventEmitter {
  readonly mainFrame = {};
  readonly send = vi.fn();
  readonly postMessage = vi.fn();
  constructor(readonly id: number) { super(); }
  isDestroyed() { return false; }
}

const electron = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, payload?: unknown) => Promise<unknown>>(),
  windows: new Map<unknown, { isDestroyed(): boolean; webContents: unknown }>(),
  ports: [] as Array<{ port1: Port; port2: Port }>,
  openDialog: vi.fn(),
}));
vi.mock("electron", () => ({
  BrowserWindow: { fromWebContents: (contents: unknown) => electron.windows.get(contents), getAllWindows: () => [...electron.windows.values()] },
  MessageChannelMain: class {
    port1 = new Port();
    port2 = new Port();
    constructor() { electron.ports.push(this); }
  },
  ipcMain: {
    handle: (channel: string, handler: () => Promise<unknown>) => electron.handlers.set(channel, handler),
    removeHandler: (channel: string) => electron.handlers.delete(channel), on: vi.fn(), removeListener: vi.fn(),
  },
  dialog: { showOpenDialog: electron.openDialog }, shell: { openExternal: vi.fn() },
}));

const manifest: VoiceRuntimeManifest = {
  version: "1.0.0", runtimeProtocol: VOICE_RUNTIME_PROTOCOL, platform: "darwin", arch: "arm64", minMacOsVersion: "14.0",
  artifactFormat: "tar.gz", sha256: "a".repeat(64), uvLockSha256: "b".repeat(64), sizeBytes: 1024,
  downloadUrls: { primary: "https://example.test/voice.tar.gz", mirrors: ["https://mirror.example.test/voice.tar.gz"] },
};

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
  electron.handlers.clear();
  electron.windows.clear();
  electron.ports.length = 0;
  electron.openDialog.mockReset();
});

async function fixture(prepareRuntime?: Promise<{ manifest: VoiceRuntimeManifest }>) {
  const dataDirectory = await mkdtemp(join(tmpdir(), "moshi-voice-module-"));
  cleanups.push(() => rm(dataDirectory, { recursive: true, force: true }));
  const database = new CoreDatabase(":memory:");
  cleanups.push(() => database.close());
  const bots = new BotRepository(database);
  const store = new ExecutionStore(database);
  const tasks = new TaskStore({ dataDirectory });
  const stages = new BoardStageStore({ dataDirectory });
  const snapshot = (): AppSnapshot => ({ hosts: [], tasks: [], stages: [], language: "zh-CN" });
  type Subscription = NonNullable<Parameters<typeof createVoiceModule>[0]["service"]["subscription"]>;
  const chat = vi.fn<Subscription["chat"]>(async () => "Codex queued reply");
  const codexDispose = vi.fn();
  const createRuntimeManagers = vi.fn((resolver: VoiceModule["runtimeResolver"]) => {
    const qwenRuntime = new QwenRuntimeManager(dataDirectory, "unused", "unused", undefined, undefined, resolver);
    return { qwenRuntime, localStack: new LocalVoiceStackManager({ dataDirectory, qwen: qwenRuntime,
      uv: "unused", livekitServer: "unused", agentSource: "unused", agentName: "test", runtimeResolver: resolver }) };
  });
  const socketEvents = new EventEmitter();
  const socket: ChatSocket = { readyState: 1, send: vi.fn(), close: vi.fn(), addEventListener: (event, listener) => { socketEvents.on(event, listener); } };
  const socketFactory = vi.fn(() => socket);
  const voice = createVoiceModule({
    dataDirectory, database, installer: prepareRuntime ? undefined : { manifest }, prepareRuntime, createRuntimeManagers,
    service: { keychainService: "test", keychain: { getSecret: vi.fn(), setSecret: vi.fn(), deleteSecret: vi.fn() },
      snapshot, projects: {} as Parameters<typeof createVoiceModule>[0]["service"]["projects"], subscription: {
        chat, dispose: codexDispose, account: vi.fn(), voices: vi.fn(), models: vi.fn(), login: vi.fn(),
        live: vi.fn(), text: vi.fn(), speak: vi.fn(), stop: vi.fn(),
      } },
    context: { bots, store, snapshot, capture: vi.fn(), dailyChat: { list: vi.fn(), snapshot: vi.fn() } },
    auditContext: vi.fn(),
    actions: { boardId: "board", tasks, stages, snapshot, reloadTasks: vi.fn(async () => undefined), bots, executions: store,
      canAccessTarget: () => true, supervisor: { submitUserMessage: vi.fn(), validateUserMessage: vi.fn(), onUserMessage: vi.fn(), replying: vi.fn() },
      terminal: { panes: vi.fn(), resolveTarget: vi.fn(), sendText: vi.fn() } },
    isDeviceAuthorized: () => false,
    gemini: { apiKey: async () => "gemini-test-key", socketFactory },
  });
  cleanups.push(() => voice.dispose());
  const registerIpc = () => {
    cleanups.push(registerVoiceIpc(voice.service, dataDirectory, { voiceModule: voice, trustedSender: ({ sender }) => sender.id !== 3,
      trustedWindow: (window) => window.webContents.id !== 3 }));
  };
  return { voice, tasks, chat, codexDispose, createRuntimeManagers, socket, socketEvents, socketFactory, registerIpc };
}

function window(id: number) {
  const sender = new WindowContents(id);
  electron.windows.set(sender, { isDestroyed: () => false, webContents: sender });
  return sender;
}

function invoke(channel: string, sender: WindowContents, payload?: unknown, senderFrame = sender.mainFrame) {
  return electron.handlers.get(channel)!({ sender, senderFrame }, payload);
}

describe("createVoiceModule", () => {
  it("registers IPC before the manifest is ready and waits for it on first use", async () => {
    let release!: (options: { manifest: VoiceRuntimeManifest }) => void;
    const { voice, registerIpc } = await fixture(new Promise((resolve) => { release = resolve; }));
    registerIpc();
    const pending = invoke(voiceRuntimeChannels.status, window(1));
    expect(voice.runtimeInstaller).toBeUndefined();
    release({ manifest });
    await pending;
    expect(voice.runtimeInstaller).toBeDefined();
  });

  it("gates initialization on both feature flags and disposes the lazily created managers once", async () => {
    const qwenInit = vi.spyOn(QwenRuntimeManager.prototype, "initialize").mockResolvedValue();
    const stackInit = vi.spyOn(LocalVoiceStackManager.prototype, "initialize").mockResolvedValue();
    const qwenDispose = vi.spyOn(QwenRuntimeManager.prototype, "dispose");
    const stackDispose = vi.spyOn(LocalVoiceStackManager.prototype, "dispose");
    const { voice, createRuntimeManagers, codexDispose } = await fixture();
    await voice.start();
    await voice.featureSettings.set({ localRuntimeAutoStart: true, realtimeVoiceEnabled: false });
    await voice.initializeLocalStack();
    expect(createRuntimeManagers).not.toHaveBeenCalled();
    expect(voice.runtimeInstaller).toBeDefined();
    await voice.featureSettings.set({ realtimeVoiceEnabled: true });
    await voice.initializeLocalStack();
    expect(createRuntimeManagers).toHaveBeenCalledWith(voice.runtimeResolver);
    expect(qwenInit).toHaveBeenCalledOnce();
    expect(stackInit).toHaveBeenCalledOnce();
    const disposal = voice.dispose();
    expect(voice.dispose()).toBe(disposal);
    await disposal;
    expect(qwenDispose).toHaveBeenCalledOnce();
    expect(stackDispose).toHaveBeenCalledOnce();
    expect(codexDispose).toHaveBeenCalledOnce();
    expect(voice.featureSettings.listenerCount("change")).toBe(0);
  });

  it("pumps saved work at startup and processes newly queued phone turns without a sidebar", async () => {
    const { voice, chat } = await fixture();
    const localText = vi.spyOn(LocalVoiceBridge.prototype, "agentText").mockResolvedValue({ text: "Ollama queued reply" });
    const original = await voice.service.create();
    await voice.service.addMobileQueue({ id: original.id, backend: "codex", text: "saved turn", operationKey: "a".repeat(64) });
    await voice.start();
    expect(chat).toHaveBeenCalledOnce();
    expect((await voice.service.list())[0].messages.map((message) => message.text)).toEqual(["saved turn", "Codex queued reply"]);
    await voice.addMobileQueue({ id: original.id, backend: "ollama", text: "phone turn", operationKey: "b".repeat(64) });
    await vi.waitFor(async () => expect((await voice.service.mobileQueue({ id: original.id })).items).toEqual([]));
    expect(localText).toHaveBeenCalledOnce();
    expect((await voice.service.list())[0].messages.map((message) => message.text))
      .toEqual(["saved turn", "Codex queued reply", "phone turn", "Ollama queued reply"]);
    expect(voice.runRegistry.activeCount()).toBe(0);
  });

  it("aborts an in-flight queue turn and persists its result before disposal completes", async () => {
    const { voice, chat } = await fixture();
    const id = (await voice.service.create()).id;
    let signal: AbortSignal | undefined;
    chat.mockImplementationOnce((_request, currentSignal) => new Promise<string>((_resolve, reject) => {
      signal = currentSignal;
      currentSignal?.addEventListener("abort", () => reject(currentSignal.reason), { once: true });
    }));
    await voice.addMobileQueue({ id, backend: "codex", text: "in flight", operationKey: "c".repeat(64) });
    await vi.waitFor(() => expect(signal).toBeDefined());
    await voice.dispose();
    expect(signal?.aborted).toBe(true);
    expect(voice.runRegistry.activeCount()).toBe(0);
    expect((await voice.service.mobileQueue({ id })).items).toMatchObject([{ status: "failed" }]);
  });

  it("broadcasts settings and proposals and dispatches a bound approval through the primary database", async () => {
    const { voice, tasks, registerIpc } = await fixture();
    registerIpc();
    const first = window(1), second = window(2), external = window(3);
    const id = (await voice.service.create()).id;
    await invoke(voiceFeatureChannels.set, first, { writeActionsEnabled: true });
    expect(second.send).toHaveBeenCalledWith(voiceFeatureChannels.changed, expect.objectContaining({ writeActionsEnabled: true }));
    const proposal = await voice.actionBroker.propose({ sessionId: id, sourceAttribution: [] },
      { action: "create_task", target: { kind: "board", id: "board" }, params: { title: "Review the voice module" } });
    expect(second.send).toHaveBeenCalledWith(voiceActionChannels.changed, [proposal]);
    expect(external.send).not.toHaveBeenCalled();
    await expect(invoke(voiceActionChannels.approve, second, { proposalId: proposal.id, paramsHash: "wrong" })).rejects.toThrow();
    const approval = { proposalId: proposal.id, paramsHash: proposal.paramsHash };
    await expect(invoke(voiceActionChannels.approve, second, approval)).resolves.toMatchObject({ status: "executed" });
    expect(voice.actionBroker.getReceipt(id, proposal.idempotencyKey)?.status).toBe("executed");
    expect(await tasks.list()).toMatchObject([{ title: "Review the voice module" }]);
    expect(second.send).toHaveBeenLastCalledWith(voiceActionChannels.changed, []);
  });

  it("asks for a runtime package in main and passes only selected supported paths to the installer", async () => {
    const { voice, registerIpc } = await fixture();
    registerIpc();
    const sender = window(1);
    const install = vi.spyOn(voice.runtimeInstaller!, "install").mockResolvedValue("activated");
    electron.openDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] });
    await expect(invoke(voiceRuntimeChannels.importPackage, sender)).resolves.toBeNull();
    expect(install).not.toHaveBeenCalled();
    electron.openDialog.mockResolvedValueOnce({ canceled: false, filePaths: ["/tmp/voice.tar.gz"] });
    await expect(invoke(voiceRuntimeChannels.importPackage, sender)).resolves.toBe("activated");
    expect(install).toHaveBeenCalledWith({ localPath: "/tmp/voice.tar.gz", signal: voice.signal });
    await expect(invoke(voiceRuntimeChannels.importPackage, sender, { localPath: "/tmp/voice.zip" })).rejects.toThrow();
  });

  it("transfers the Gemini port only to its trusted top-level owner and sends text after setup", async () => {
    const { voice, socket, socketFactory, socketEvents, registerIpc } = await fixture();
    registerIpc();
    const first = window(1), other = window(2), external = window(3);
    const id = (await voice.service.create()).id;
    await expect(invoke(voiceGeminiChannels.start, first, { discussionId: id }, {})).rejects.toThrow("unavailable");
    await expect(invoke(voiceGeminiChannels.start, external, { discussionId: id })).rejects.toThrow("unavailable");
    expect(electron.ports).toHaveLength(0);
    await expect(invoke(voiceGeminiChannels.start, first, { discussionId: id })).rejects.toThrow("启用 Gemini Live");
    expect(electron.ports.shift()?.port2.close).toHaveBeenCalledOnce();
    await voice.featureSettings.set({ geminiLiveEnabled: true });
    const { sessionId } = await invoke(voiceGeminiChannels.start, first, { discussionId: id }) as { sessionId: string };
    expect(first.postMessage).toHaveBeenCalledWith(voiceGeminiChannels.port, { sessionId }, [electron.ports[0].port2]);
    expect(other.postMessage).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(socketFactory).toHaveBeenCalledOnce());
    socketEvents.emit("open", {});
    socketEvents.emit("message", { data: JSON.stringify({ setupComplete: {} }) });
    await vi.waitFor(() => expect(first.send).toHaveBeenCalledWith(voiceGeminiChannels.event, expect.objectContaining({ sessionId, type: "started" })));
    await expect(invoke(voiceGeminiChannels.sendText, other, { sessionId, text: "wrong owner" })).rejects.toThrow();
    await invoke(voiceGeminiChannels.sendText, first, { sessionId, text: "hello" });
    expect(socket.send).toHaveBeenLastCalledWith(JSON.stringify({ realtimeInput: { text: "hello" } }));
    await invoke(voiceGeminiChannels.stop, other, { sessionId });
    expect(voice.geminiBridge.activeSessionCount).toBe(1);
    first.emit("destroyed");
    expect(voice.geminiBridge.activeSessionCount).toBe(0);
    expect(electron.ports[0].port1.close).toHaveBeenCalledOnce();
  });
});
