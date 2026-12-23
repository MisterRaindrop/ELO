import { EventEmitter } from "node:events";
import { readFile, stat } from "node:fs/promises";
import { BrowserWindow, dialog, ipcMain, shell } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { localVoiceEventChannel, voiceChannels, voiceEventChannel, voiceProgressChannel } from "../../shared/voice";
import { readVoiceCharacter } from "./character-pack";
import { registerVoiceIpc } from "./ipc";
import { createLocalLiveKitToken } from "./livekit-token";
import { LocalVoiceBridge } from "./local-voice-bridge";
import { SpeakerProfileStore, speakerDirectory } from "./speaker-profile";
import type { VoiceService } from "./voice-service";

vi.mock("electron", () => ({
  BrowserWindow: { fromWebContents: vi.fn() },
  dialog: { showOpenDialog: vi.fn() },
  ipcMain: { handle: vi.fn(), on: vi.fn(), removeHandler: vi.fn(), removeListener: vi.fn() },
  shell: { openExternal: vi.fn() },
}));
vi.mock("node:fs/promises", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:fs/promises")>(),
  readFile: vi.fn(), stat: vi.fn(),
}));
vi.mock("./character-pack", () => ({ readVoiceCharacter: vi.fn() }));
vi.mock("./livekit-token", () => ({ createLocalLiveKitToken: vi.fn() }));
vi.mock("./local-voice-bridge", () => ({ LocalVoiceBridge: vi.fn() }));
vi.mock("./speaker-profile", () => ({ SpeakerProfileStore: vi.fn(), speakerDirectory: vi.fn() }));

function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function windowSender(id: number) {
  const sender = Object.assign(new EventEmitter(), { id, mainFrame: {}, send: vi.fn(), isDestroyed: vi.fn(() => false) });
  return {
    sender,
    event: { sender, senderFrame: sender.mainFrame } as unknown as Electron.IpcMainInvokeEvent,
    destroy() {
      sender.isDestroyed.mockReturnValue(true);
      sender.emit("destroyed");
    },
  };
}

const serviceMethods = [
  "config", "setProvider", "setVoice", "login", "endLive", "liveText", "saveKey", "deleteKey",
  "list", "codexModels", "create", "refreshContext", "setOpenDocuments", "save", "claimQueuedMessage",
  "finishQueuedMessage", "retryQueuedResult", "delete", "clear", "chat", "live", "preview", "cancel",
  "releaseQueueOwner", "ensureLocalProject", "dispose",
] as const;

const localMethods = [
  "health", "voices", "importVoice", "prepare", "cancel", "agentText", "warmupOllama", "run", "dispose",
] as const;

function mockMethods<K extends string>(names: readonly K[]) {
  const entries = names.map((name) => [name, vi.fn().mockResolvedValue(undefined)]);
  return Object.fromEntries(entries) as Record<K, ReturnType<typeof vi.fn>>;
}

type VoiceOptions = NonNullable<Parameters<typeof registerVoiceIpc>[2]>;
const disposers: Array<() => void> = [];

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(BrowserWindow.fromWebContents).mockReturnValue({} as BrowserWindow);
});
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
});

function setup(options: VoiceOptions = {}, useDefaultBridge = false) {
  const service = Object.assign(new EventEmitter(), mockMethods(serviceMethods));
  const local = Object.assign(new EventEmitter(), mockMethods(localMethods));
  const speaker = mockMethods(["status", "control"]);
  vi.mocked(speakerDirectory).mockReturnValue("/voice-data/speaker");
  vi.mocked(SpeakerProfileStore).mockImplementation(function () { return speaker as unknown as SpeakerProfileStore; });
  vi.mocked(LocalVoiceBridge).mockImplementation(function () { return local as unknown as LocalVoiceBridge; });
  const dispose = registerVoiceIpc(service as unknown as VoiceService, "/voice-data", {
    ...(useDefaultBridge ? {} : { localBridge: local as unknown as LocalVoiceBridge }),
    ...options,
  });
  disposers.push(dispose);
  const { sender, event, destroy } = windowSender(1);
  const handlers = new Map(vi.mocked(ipcMain.handle).mock.calls);
  const listeners = new Map(vi.mocked(ipcMain.on).mock.calls);
  return {
    service, local, speaker, sender, event, destroy, dispose,
    call: (channel: string, payload?: unknown, from = event) => handlers.get(channel)!(from, payload),
    run: (payload: unknown, from = event) => listeners.get(voiceChannels.localRun)!(from as unknown as Electron.IpcMainEvent, payload),
  };
}

describe("voice IPC", () => {
  it("rejects unrelated web contents, subframes, and untrusted top-level renderers", async () => {
    const trustedSender = vi.fn().mockReturnValue(false);
    const { call, run, event, local, service, sender } = setup({ trustedSender });
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValueOnce(null);
    await expect(call(voiceChannels.saveKey, { key: "fixture-key" })).rejects.toThrow("unavailable to this frame");
    await expect(call(voiceChannels.config, {}, { ...event, senderFrame: {} } as Electron.IpcMainInvokeEvent))
      .rejects.toThrow("unavailable to this frame");
    expect(trustedSender).not.toHaveBeenCalled();
    await expect(call(voiceChannels.saveKey, { key: "fixture-key" })).rejects.toThrow("unavailable to this frame");
    run({ requestId: "blocked" });
    expect(service.saveKey).not.toHaveBeenCalled();
    expect(local.run).not.toHaveBeenCalled();
    expect(sender.send).not.toHaveBeenCalled();
    trustedSender.mockReturnValue(true);
    await call(voiceChannels.saveKey, { key: "fixture-key" });
    expect(service.saveKey).toHaveBeenCalledWith("fixture-key");
  });

  it("keeps discussion writes tied to a save baseline and forwards discussion operations", async () => {
    const { call, service } = setup();
    const source = { path: "/fixture-project" };
    const messages = [{ role: "user", content: "hello" }];
    const base = { revision: 3 };
    await expect(call(voiceChannels.save, { id: "discussion" })).rejects.toThrow("讨论保存基线缺失");
    expect(service.save).not.toHaveBeenCalled();
    await call(voiceChannels.save, { id: "discussion", messages, draft: "reply", queue: [], base });
    expect(service.save).toHaveBeenCalledWith("discussion", messages, "reply", [], base);
    const routes = [
      [voiceChannels.create, { source }, "create", [source]],
      [voiceChannels.refreshContext, { id: "discussion", source }, "refreshContext", ["discussion", source]],
      [voiceChannels.openDocuments, { id: "discussion", documents: ["/fixture-project/README.md"] },
        "setOpenDocuments", ["discussion", ["/fixture-project/README.md"]]],
      [voiceChannels.list, undefined, "list", []],
      [voiceChannels.delete, { id: "discussion" }, "delete", ["discussion"]],
      [voiceChannels.clear, undefined, "clear", []],
      [voiceChannels.codexModels, { id: "discussion" }, "codexModels", ["discussion"]],
      [voiceChannels.codexModels, { id: 42 }, "codexModels", [undefined]],
    ] as const;
    for (const [channel, payload, method, args] of routes) {
      await call(channel, payload);
      expect(service[method]).toHaveBeenLastCalledWith(...args);
    }
  });

  it("uses the active voice provider and delegates login to Electron", async () => {
    const { call, service } = setup();
    service.login.mockResolvedValue("https://example.test/sign-in");
    await call(voiceChannels.config, { provider: "openai" });
    await call(voiceChannels.character);
    await call(voiceChannels.setProvider, { provider: "openai" });
    await call(voiceChannels.setVoice, { voice: "alloy", provider: "openai" });
    await call(voiceChannels.login);
    await call(voiceChannels.deleteKey);
    expect(service.config).toHaveBeenCalledWith("openai");
    expect(readVoiceCharacter).toHaveBeenCalledWith("/voice-data");
    expect(service.setProvider).toHaveBeenCalledWith("openai");
    expect(service.setVoice).toHaveBeenCalledWith("alloy", "openai");
    expect(shell.openExternal).toHaveBeenCalledWith("https://example.test/sign-in");
    expect(service.deleteKey).toHaveBeenCalledOnce();
  });

  it("forwards live events solely to their owner and releases the ID after terminal events", async () => {
    const { call, service, sender } = setup();
    const other = windowSender(2);
    const request = { requestId: "audio" };
    await expect(call(voiceChannels.live, {})).rejects.toThrow("语音连接编号无效");
    await call(voiceChannels.live, request);
    await expect(call(voiceChannels.preview, request, other.event)).rejects.toThrow("语音连接编号无效");
    expect(service.preview).not.toHaveBeenCalled();
    await call(voiceChannels.liveText, { ...request, text: "hello", messages: [] });
    expect(service.liveText).toHaveBeenCalledWith("audio", "hello", []);
    const event = { ...request, type: "closed" };
    service.emit("live", event);
    service.emit("live", event);
    expect(sender.send.mock.calls).toEqual([[voiceEventChannel, event]]);
    expect(sender.listenerCount("destroyed")).toBe(0);
    await call(voiceChannels.preview, request, other.event);
    service.emit("live", { ...request, type: "error" });
    expect(other.sender.send).toHaveBeenCalledWith(voiceEventChannel, { ...request, type: "error" });
    expect(other.sender.listenerCount("destroyed")).toBe(0);
  });

  it("releases live requests after handler errors, explicit end errors, and window destruction", async () => {
    const { call, service, sender, destroy } = setup();
    const request = { requestId: "reusable" };
    service.preview.mockRejectedValueOnce(new Error("preview failed"));
    await expect(call(voiceChannels.preview, request)).rejects.toThrow("preview failed");
    expect(sender.listenerCount("destroyed")).toBe(0);
    await call(voiceChannels.live, request);
    service.endLive.mockRejectedValue(new Error("socket lost"));
    await expect(call(voiceChannels.endLive, request)).rejects.toThrow("socket lost");
    expect(sender.listenerCount("destroyed")).toBe(0);
    await call(voiceChannels.live, request);
    destroy();
    expect(service.endLive.mock.calls).toEqual([["reusable"], ["reusable"]]);
    service.emit("live", { ...request, type: "closed" });
    expect(sender.send).not.toHaveBeenCalled();
  });

  it("scopes queue claims and progress by window and releases pending work on destruction", async () => {
    const { call, service, local, sender, destroy } = setup();
    const other = windowSender(2);
    const pending = deferred();
    service.chat.mockReturnValue(pending.promise);
    await call(voiceChannels.queueClaim, { id: "discussion", expected: "draft" });
    await call(voiceChannels.queueClaim, { id: "discussion", expected: "draft" });
    expect(sender.listenerCount("destroyed")).toBe(1);
    expect(service.claimQueuedMessage).toHaveBeenCalledWith("discussion", "draft", "desktop:1");
    await call(voiceChannels.queueFinish, { token: "claim", outcome: "done" }, other.event);
    expect(service.finishQueuedMessage).toHaveBeenCalledWith("claim", "desktop:2", "done");
    await call(voiceChannels.queueRetryResult, { id: "discussion" });
    expect(service.retryQueuedResult).toHaveBeenCalledWith("discussion");

    const result = call(voiceChannels.chat, { requestId: "chat" });
    const progress = { requestId: "chat", text: "working" };
    service.emit("progress", progress);
    local.emit("progress", progress);
    expect(sender.send.mock.calls).toEqual([[voiceProgressChannel, progress], [voiceProgressChannel, progress]]);
    expect(other.sender.send).not.toHaveBeenCalled();
    destroy();
    expect(service.cancel).toHaveBeenCalledWith("chat");
    expect(local.cancel).toHaveBeenCalledWith("chat");
    expect(service.releaseQueueOwner).toHaveBeenCalledWith("desktop:1");
    pending.resolve();
    await result;
    service.emit("progress", progress);
    expect(sender.send).toHaveBeenCalledTimes(2);
    await call(voiceChannels.cancel, { requestId: "manual" });
    expect(service.cancel).toHaveBeenLastCalledWith("manual");
  });

  it("validates local run IDs and lets the owning window receive terminal events", async () => {
    const { run, sender, local, call } = setup();
    const first = deferred();
    const second = deferred();
    local.run.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const other = windowSender(2);
    run({});
    expect(sender.send).toHaveBeenCalledWith(localVoiceEventChannel, expect.objectContaining({ requestId: "invalid", type: "error" }));
    run({ requestId: "local" });
    run({ requestId: "local" }, other.event);
    expect(other.sender.send).toHaveBeenCalledWith(localVoiceEventChannel, expect.objectContaining({ requestId: "local", type: "error" }));
    const done = { requestId: "local", type: "done" };
    local.emit("event", done);
    expect(sender.send).toHaveBeenLastCalledWith(localVoiceEventChannel, done);
    expect(sender.listenerCount("destroyed")).toBe(0);

    run({ requestId: "local" }, other.event);
    first.resolve();
    await first.promise;
    await call(voiceChannels.localCancel, { requestId: "local" });
    expect(local.cancel).toHaveBeenCalledWith("local");
    expect(other.sender.listenerCount("destroyed")).toBe(0);
    second.resolve();
    await second.promise;
  });

  it("surfaces local run validation failures and cancels work abandoned by its window", async () => {
    const { run, local, sender, destroy } = setup();
    local.run.mockRejectedValueOnce(new Error("missing model")).mockRejectedValueOnce("unknown failure");
    run({ requestId: "bad" });
    await vi.waitFor(() => expect(sender.send).toHaveBeenCalledWith(localVoiceEventChannel, {
      requestId: "bad", type: "error", message: "missing model",
    }));
    await vi.waitFor(() => expect(sender.listenerCount("destroyed")).toBe(0));
    run({ requestId: "bad" });
    await vi.waitFor(() => expect(sender.send).toHaveBeenLastCalledWith(localVoiceEventChannel, {
      requestId: "bad", type: "error", message: "本地语音失败。",
    }));
    await vi.waitFor(() => expect(sender.listenerCount("destroyed")).toBe(0));
    const pending = deferred();
    local.run.mockReturnValueOnce(pending.promise);
    run({ requestId: "abandoned" });
    destroy();
    expect(local.cancel).toHaveBeenCalledWith("abandoned");
    pending.reject(new Error("already cancelled"));
    await pending.promise.catch(() => undefined);
    expect(sender.send).toHaveBeenCalledTimes(2);
  });

  it("uses the file picker for project folders and enforces the WAV size limit before reading", async () => {
    const { call, service, local } = setup();
    const pick = vi.mocked(dialog.showOpenDialog);
    pick.mockResolvedValueOnce({ canceled: true, filePaths: [] })
      .mockResolvedValueOnce({ canceled: false, filePaths: ["/fixture-project"] })
      .mockResolvedValueOnce({ canceled: false, filePaths: [] })
      .mockResolvedValue({ canceled: false, filePaths: ["/fixture.wav"] });
    await expect(call(voiceChannels.chooseProject)).resolves.toBeNull();
    await call(voiceChannels.chooseProject);
    expect(service.create).toHaveBeenCalledExactlyOnceWith(undefined, "/fixture-project");

    await expect(call(voiceChannels.localImportVoice, { label: "speaker" })).rejects.toThrow("请填写音色名称和录音文字");
    const input = { label: "speaker", sourceText: "sample text" };
    await expect(call(voiceChannels.localImportVoice, input)).resolves.toBeNull();
    vi.mocked(stat).mockResolvedValueOnce({ size: 20 * 1024 * 1024 + 1 } as never)
      .mockResolvedValueOnce({ size: 20 * 1024 * 1024 } as never);
    await expect(call(voiceChannels.localImportVoice, input)).rejects.toThrow("录音不能超过 20 MB");
    expect(readFile).not.toHaveBeenCalled();
    const wav = Buffer.from("RIFF");
    vi.mocked(readFile).mockResolvedValueOnce(wav);
    await call(voiceChannels.localImportVoice, input);
    expect(local.importVoice).toHaveBeenCalledExactlyOnceWith("speaker", "sample text", wav);
    expect(pick).toHaveBeenLastCalledWith(expect.objectContaining({ filters: [{ name: "WAV 录音", extensions: ["wav"] }] }));
  });

  it("resolves a Claude discussion project and forwards local text, prepare, and device operations", async () => {
    const { call, service, local, speaker } = setup();
    const input = { discussionId: "discussion", backend: "claude", kind: "chat", messages: [], context: { mode: "plan" }, requestId: "text" };
    service.ensureLocalProject.mockResolvedValue("/discussion");
    local.agentText.mockResolvedValue({ text: "answer" });
    await expect(call(voiceChannels.localAgentText, input)).resolves.toEqual({ text: "answer", projectPath: "/discussion" });
    expect(service.ensureLocalProject).toHaveBeenCalledWith("discussion", []);
    expect(local.agentText).toHaveBeenCalledWith({ ...input, projectPath: "/discussion", context: { mode: "work", projectPath: "/discussion" } });
    await call(voiceChannels.localAgentText, { backend: "ollama", kind: "chat", context: { mode: "plan" } });
    expect(local.agentText).toHaveBeenLastCalledWith(expect.objectContaining({ context: { mode: "plan" }, projectPath: undefined }));
    expect(service.ensureLocalProject).toHaveBeenCalledOnce();
    await call(voiceChannels.localHealth);
    const imported = { id: "custom_0123456789abcdef", label: "Recording" };
    const preset = { id: "vivian", label: "Vivian" };
    local.voices.mockResolvedValue([preset, imported]);
    await expect(call(voiceChannels.localVoices)).resolves.toEqual([imported]);
    await expect(call(voiceChannels.localVoices, { includePresets: true })).resolves.toEqual([preset, imported]);
    await call(voiceChannels.localPrepare, { requestId: "prepare" });
    await call(voiceChannels.localAgentWarmup, { model: "fixture-model" });
    expect(local.health).toHaveBeenCalledOnce();
    expect(local.voices).toHaveBeenCalledTimes(2);
    expect(local.prepare).toHaveBeenCalledWith({ requestId: "prepare" });
    expect(local.warmupOllama).toHaveBeenCalledWith({ model: "fixture-model" });
    await expect(call(voiceChannels.localSpeakerControl, { action: "export" })).rejects.toThrow("无效的声纹操作");
    expect(speaker.control).not.toHaveBeenCalled();
    await call(voiceChannels.localSpeakerStatus);
    await call(voiceChannels.localSpeakerControl, { action: "disable" });
    expect(speaker.status).toHaveBeenCalledOnce();
    expect(speaker.control).toHaveBeenCalledWith("disable");
    expect(speakerDirectory).toHaveBeenCalledWith("/voice-data");
    expect(SpeakerProfileStore).toHaveBeenCalledWith("/voice-data/speaker");
  });

  it("starts the managed voice stack before token creation and reports unavailable managers", async () => {
    const unavailable = setup({}, true);
    await expect(unavailable.call(voiceChannels.qwenRuntimeStatus)).rejects.toThrow("管理不可用");
    await expect(unavailable.call(voiceChannels.localStackStatus)).rejects.toThrow("部署不可用");
    expect(LocalVoiceBridge).toHaveBeenCalledWith({ approveClaude: undefined, language: expect.any(Function) });
    disposers.pop()!();

    const qwen = mockMethods(["status", "selectMode", "install", "cancelInstall", "restart", "dispose"]);
    const stack = mockMethods(["status", "install", "cancelInstall", "ensureCall", "dispose"]);
    const connection = { url: "ws://127.0.0.1:7880" };
    stack.ensureCall.mockResolvedValue(connection);
    const { call, service, local, sender } = setup({
      qwenRuntime: qwen as unknown as VoiceOptions["qwenRuntime"],
      localStack: stack as unknown as VoiceOptions["localStack"], localVoiceAgentName: "voice-agent",
    });
    qwen.status.mockResolvedValue("qwen status");
    stack.status.mockResolvedValue("stack status");
    await expect(call(voiceChannels.qwenRuntimeStatus)).resolves.toBe("qwen status");
    await call(voiceChannels.qwenRuntimeMode, { mode: "managed" });
    await call(voiceChannels.qwenRuntimeInstall);
    qwen.status.mockClear();
    await expect(call(voiceChannels.qwenRuntimeCancel)).resolves.toBe("qwen status");
    await call(voiceChannels.qwenRuntimeRestart);
    expect(qwen.selectMode).toHaveBeenCalledWith("managed");
    expect(qwen.install).toHaveBeenCalledOnce();
    expect(qwen.cancelInstall).toHaveBeenCalledBefore(qwen.status);
    expect(qwen.restart).toHaveBeenCalledOnce();

    await expect(call(voiceChannels.localStackStatus)).resolves.toBe("stack status");
    await call(voiceChannels.localStackInstall, { includeModel: true });
    await expect(call(voiceChannels.localStackCancel)).resolves.toBe("stack status");
    expect(stack.install).toHaveBeenCalledWith(true);
    expect(stack.cancelInstall).toHaveBeenCalledOnce();
    const tokenRequest = { room: "fixture-room" };
    await call(voiceChannels.localLiveKitToken, tokenRequest);
    expect(stack.ensureCall).toHaveBeenCalledBefore(vi.mocked(createLocalLiveKitToken));
    expect(createLocalLiveKitToken).toHaveBeenCalledWith(tokenRequest, { ...connection, agentName: "voice-agent", language: "zh-CN" });

    await call(voiceChannels.live, { requestId: "active" });
    disposers.pop()!();
    expect(sender.listenerCount("destroyed")).toBe(0);
    expect(service.listenerCount("live")).toBe(0);
    expect(service.listenerCount("progress")).toBe(0);
    expect(local.listenerCount("event")).toBe(0);
    expect(local.listenerCount("progress")).toBe(0);
    expect(service.dispose).toHaveBeenCalledOnce();
    expect(local.dispose).toHaveBeenCalledOnce();
    expect(qwen.dispose).toHaveBeenCalledOnce();
    expect(stack.dispose).toHaveBeenCalledOnce();
    expect(ipcMain.removeListener).toHaveBeenCalledWith(voiceChannels.localRun, expect.any(Function));
    expect(ipcMain.removeHandler).toHaveBeenCalledWith(voiceChannels.live);
  });
});
