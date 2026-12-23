import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TokenVerifier } from "livekit-server-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VoiceService } from "./voice-service";
import type { LocalVoiceBridge } from "./local-voice-bridge";
import { voiceChannels } from "../../shared/voice";

const electron = vi.hoisted(() => ({ handlers: new Map<string, (event: any, payload: any) => Promise<unknown>>(), trusted: new Set<unknown>() }));
vi.mock("electron", () => ({
  BrowserWindow: { fromWebContents: (sender: unknown) => electron.trusted.has(sender) ? {} : undefined },
  ipcMain: { handle: (name: string, handler: any) => electron.handlers.set(name, handler), removeHandler: (name: string) => electron.handlers.delete(name), on: vi.fn(), removeListener: vi.fn() },
  dialog: { showOpenDialog: vi.fn() }, shell: { openExternal: vi.fn() },
}));
import { registerVoiceIpc } from "./ipc";

describe("desktop queue IPC ownership", () => {
  let dispose: () => void;
  let service: ReturnType<typeof makeService>;
  let localCancel: ReturnType<typeof vi.fn>;
  const makeService = () => Object.assign(new EventEmitter(), {
    claimQueuedMessage: vi.fn(async () => ({ token: "server-token", discussion: {} })),
    finishQueuedMessage: vi.fn(async () => ({})), retryQueuedResult: vi.fn(async () => ({})),
    releaseQueueOwner: vi.fn(async () => undefined), cancel: vi.fn(), chat: vi.fn(async () => ({})), dispose: vi.fn(),
  });
  const sender = (id: number) => {
    const value = Object.assign(new EventEmitter(), { id, mainFrame: {}, isDestroyed: () => false });
    electron.trusted.add(value); return value;
  };
  const invoke = (name: string, owner: ReturnType<typeof sender>, payload: unknown, frame = owner.mainFrame) => electron.handlers.get(name)!({ sender: owner, senderFrame: frame }, payload);
  beforeEach(() => {
    electron.handlers.clear(); electron.trusted.clear(); service = makeService();
    localCancel = vi.fn(async () => undefined);
    const local = Object.assign(new EventEmitter(), { cancel: localCancel, dispose: vi.fn() });
    dispose = registerVoiceIpc(service as unknown as VoiceService, "/private/tmp/moshi-queue-ipc-unused", { localBridge: local as unknown as LocalVoiceBridge });
  });
  afterEach(() => dispose());

  it("rejects a top-level window whose URL is outside the trusted renderer", async () => {
    dispose();
    const local = Object.assign(new EventEmitter(), { cancel: localCancel, dispose: vi.fn() });
    dispose = registerVoiceIpc(service as unknown as VoiceService, "/private/tmp/moshi-queue-ipc-unused", {
      localBridge: local as unknown as LocalVoiceBridge, trustedSender: () => false,
    });
    const foreign = sender(10);
    await expect(invoke(voiceChannels.queueClaim, foreign, { id: "discussion" })).rejects.toThrow("Voice IPC is unavailable");
    expect(service.claimQueuedMessage).not.toHaveBeenCalled();
  });

  it("binds claims and completion to the sender, ignoring a supplied owner", async () => {
    const first = sender(10), second = sender(20); const expected = { id: "queue" };
    await invoke(voiceChannels.queueClaim, first, { id: "discussion", expected, owner: "desktop:20" });
    expect(service.claimQueuedMessage).toHaveBeenCalledWith("discussion", expected, "desktop:10");
    const outcome = { kind: "completed" };
    await invoke(voiceChannels.queueFinish, second, { token: "server-token", owner: "desktop:10", outcome });
    expect(service.finishQueuedMessage).toHaveBeenCalledWith("server-token", "desktop:20", outcome);
    first.emit("destroyed"); expect(service.releaseQueueOwner).toHaveBeenCalledWith("desktop:10");
  });

  it("cancels only the closing window's active provider requests", async () => {
    const first = sender(10), second = sender(20);
    await invoke(voiceChannels.queueClaim, first, { id: "first", expected: {} });
    let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; });
    service.chat.mockImplementation(async () => { await gate; return {}; });
    const a = invoke(voiceChannels.chat, first, { requestId: "first-request" });
    const b = invoke(voiceChannels.chat, second, { requestId: "second-request" });
    first.emit("destroyed");
    expect(service.cancel.mock.calls).toEqual([["first-request"]]);
    expect(localCancel.mock.calls).toEqual([["first-request"]]);
    expect(service.releaseQueueOwner).toHaveBeenCalledWith("desktop:10");
    release(); await Promise.all([a, b]);
  });

  it.each([voiceChannels.queueClaim, voiceChannels.queueFinish, voiceChannels.queueRetryResult])("rejects untrusted windows and subframes for %s", async (channel) => {
    const owner = sender(10);
    await expect(invoke(channel, owner, {}, {})).rejects.toThrow("unavailable");
    electron.trusted.delete(owner);
    await expect(invoke(channel, owner, {})).rejects.toThrow("unavailable");
    expect(service.claimQueuedMessage).not.toHaveBeenCalled(); expect(service.finishQueuedMessage).not.toHaveBeenCalled();
    expect(service.retryQueuedResult).not.toHaveBeenCalled();
  });
});

describe("local voice IPC and this profile's files", () => {
  const owner = Object.assign(new EventEmitter(), { id: 99, mainFrame: {}, isDestroyed: () => false });
  const invoke = (name: string, payload?: unknown) => electron.handlers.get(name)!({ sender: owner, senderFrame: owner.mainFrame }, payload);
  let directory = "";
  let dispose: (() => void) | undefined;
  beforeEach(async () => {
    electron.handlers.clear(); electron.trusted.clear(); electron.trusted.add(owner);
    directory = await mkdtemp(join(tmpdir(), "moshi-voice-ipc-"));
  });
  afterEach(async () => {
    dispose?.();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  });
  const register = (localStack?: unknown) => {
    const service = Object.assign(new EventEmitter(), { dispose: vi.fn() });
    const local = Object.assign(new EventEmitter(), { cancel: vi.fn(), dispose: vi.fn() });
    dispose = registerVoiceIpc(service as unknown as VoiceService, directory, { localBridge: local as unknown as LocalVoiceBridge, localStack: localStack as never });
  };

  it("reads the voiceprint from this profile's data directory", async () => {
    vi.stubEnv("MOSHI_SPEAKER_PROFILE", "");
    vi.stubEnv("MOSHI_SPEAKER_MODEL", "");
    // Not this Mac's real home: a release-build voiceprint there must not count.
    vi.stubEnv("HOME", join(directory, "home"));
    await mkdir(join(directory, "local-voice", "speaker-data"), { recursive: true });
    await writeFile(join(directory, "local-voice", "speaker-data", "profile.json"), JSON.stringify({ version: 1, enabled: true, embedding: Array.from({ length: 128 }, () => 0.1) }));
    register();
    expect(await invoke(voiceChannels.localSpeakerStatus)).toMatchObject({ enrolled: true });
  });

  it("brings a deployed local voice up before handing out the call's token", async () => {
    const order: string[] = [];
    const connection = { url: "ws://127.0.0.1:7880", apiKey: "managed-fixture-key", apiSecret: "managed-fixture-secret" };
    let release!: () => void;
    const ensureCall = vi.fn(() => new Promise<typeof connection>((resolve) => {
      order.push("ensure");
      release = () => { order.push("ready"); resolve(connection); };
    }));
    register({ ensureCall, dispose: vi.fn() });
    const token = invoke(voiceChannels.localLiveKitToken, { discussionId: "d1", voice: "vivian" }) as Promise<{ url: string; room: string; token: string }>;
    await vi.waitFor(() => expect(ensureCall).toHaveBeenCalledOnce());
    expect(order).toEqual(["ensure"]);
    release();
    const call = await token;
    expect(call.url).toBe(connection.url);
    const claims = await new TokenVerifier(connection.apiKey, connection.apiSecret).verify(call.token);
    expect(claims.video).toMatchObject({ room: call.room, roomJoin: true });
    expect(order).toEqual(["ensure", "ready"]);
  });
});

describe("window-closed cleanup for voice requests", () => {
  const owner = Object.assign(new EventEmitter(), { id: 7, mainFrame: {}, isDestroyed: () => false, send: vi.fn() });
  const invoke = (name: string, payload?: unknown) => electron.handlers.get(name)!({ sender: owner, senderFrame: owner.mainFrame }, payload);
  let dispose: (() => void) | undefined;
  afterEach(() => { dispose?.(); owner.removeAllListeners(); });

  it("releases watchers after remote closure, startup failures, and registration disposal", async () => {
    electron.handlers.clear(); electron.trusted.clear(); electron.trusted.add(owner);
    const service = Object.assign(new EventEmitter(), {
      live: vi.fn(async () => ({})), preview: vi.fn(async () => ({})),
      endLive: vi.fn(async () => undefined), dispose: vi.fn(),
    });
    const local = Object.assign(new EventEmitter(), { cancel: vi.fn(), dispose: vi.fn() });
    dispose = registerVoiceIpc(service as unknown as VoiceService, "/private/tmp/moshi-voice-cleanup-unused", { localBridge: local as unknown as LocalVoiceBridge });
    await invoke(voiceChannels.live, { requestId: "remote" });
    service.emit("live", { requestId: "remote", type: "closed" });
    expect(owner.listenerCount("destroyed")).toBe(0);
    service.live.mockRejectedValueOnce(new Error("startup failed"));
    await expect(invoke(voiceChannels.live, { requestId: "failed" })).rejects.toThrow("startup failed");
    expect(owner.listenerCount("destroyed")).toBe(0);
    await invoke(voiceChannels.preview, { requestId: "preview-error" });
    service.emit("live", { requestId: "preview-error", type: "error" });
    expect(owner.listenerCount("destroyed")).toBe(0);
    await invoke(voiceChannels.live, { requestId: "end-failed" });
    service.endLive.mockRejectedValueOnce(new Error("remote stop failed"));
    await expect(invoke(voiceChannels.endLive, { requestId: "end-failed" })).rejects.toThrow("remote stop failed");
    expect(owner.listenerCount("destroyed")).toBe(0);
    await invoke(voiceChannels.preview, { requestId: "open" });
    expect(owner.listenerCount("destroyed")).toBe(1);
    dispose(); dispose = undefined;
    expect(owner.listenerCount("destroyed")).toBe(0);
  });

  it("releases a cancelled local turn and does not remove a new turn that reuses its id", async () => {
    electron.handlers.clear(); electron.trusted.clear(); electron.trusted.add(owner);
    const { ipcMain } = await import("electron");
    vi.mocked(ipcMain.on).mockClear();
    const service = Object.assign(new EventEmitter(), { dispose: vi.fn() });
    const pending: Array<() => void> = [];
    const local = Object.assign(new EventEmitter(), {
      run: vi.fn(() => new Promise<void>((resolve) => { pending.push(resolve); })),
      cancel: vi.fn(async () => ({ cancelled: true })), dispose: vi.fn(),
    });
    dispose = registerVoiceIpc(service as unknown as VoiceService, "/private/tmp/moshi-voice-cleanup-unused", { localBridge: local as unknown as LocalVoiceBridge });
    const run = vi.mocked(ipcMain.on).mock.calls.find(([channel]) => channel === voiceChannels.localRun)![1] as (event: unknown, payload: unknown) => void;
    run({ sender: owner, senderFrame: owner.mainFrame }, { requestId: "reuse" });
    await invoke(voiceChannels.localCancel, { requestId: "reuse" });
    expect(owner.listenerCount("destroyed")).toBe(0);
    run({ sender: owner, senderFrame: owner.mainFrame }, { requestId: "reuse" });
    expect(owner.listenerCount("destroyed")).toBe(1);
    pending[0]();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(owner.listenerCount("destroyed")).toBe(1);
    pending[1]();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(owner.listenerCount("destroyed")).toBe(0);
  });

  it("stops watching the window once a request ends, and still cleans up the ones that have not", async () => {
    electron.handlers.clear(); electron.trusted.clear(); electron.trusted.add(owner);
    const { ipcMain } = await import("electron");
    vi.mocked(ipcMain.on).mockClear();
    const service = Object.assign(new EventEmitter(), {
      live: vi.fn(async () => ({ sessionId: "s", sdp: "v=0", provider: "subscription" })),
      endLive: vi.fn(async () => undefined), dispose: vi.fn(),
    });
    const local = Object.assign(new EventEmitter(), { run: vi.fn(() => new Promise<void>(() => undefined)), cancel: vi.fn(async () => undefined), dispose: vi.fn() });
    dispose = registerVoiceIpc(service as unknown as VoiceService, "/private/tmp/moshi-voice-cleanup-unused", { localBridge: local as unknown as LocalVoiceBridge });
    const startLocalRun = vi.mocked(ipcMain.on).mock.calls.find(([channel]) => channel === voiceChannels.localRun)![1] as (event: unknown, payload: unknown) => void;

    // Twelve calls and twelve local turns, each ended: no listener left behind (and no MaxListeners warning).
    for (let index = 0; index < 12; index += 1) {
      await invoke(voiceChannels.live, { requestId: `call-${index}` });
      await invoke(voiceChannels.endLive, { requestId: `call-${index}` });
      startLocalRun({ sender: owner, senderFrame: owner.mainFrame }, { requestId: `turn-${index}` });
      local.emit("event", { requestId: `turn-${index}`, type: "done" });
    }
    expect(owner.listenerCount("destroyed")).toBe(0);

    // Requests still open when the window goes are ended as before.
    await invoke(voiceChannels.live, { requestId: "open-call" });
    startLocalRun({ sender: owner, senderFrame: owner.mainFrame }, { requestId: "open-turn" });
    expect(owner.listenerCount("destroyed")).toBe(2);
    service.endLive.mockClear();
    owner.emit("destroyed");
    expect(service.endLive.mock.calls).toEqual([["open-call"]]);
    expect(local.cancel.mock.calls).toEqual([["open-turn"]]);
  });
});
