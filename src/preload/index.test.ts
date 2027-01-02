import { once } from "node:events";
import { MessageChannel } from "node:worker_threads";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActivityFocusQueue } from "../main/activity/focus-queue";
import { botFocusChannel } from "../shared/bot-contracts";
import { autopilotBrowserCommandChannel, autopilotFocusChannel } from "../shared/autopilot-contracts";
import type { TerminalChunk, TerminalExitListener } from "../shared/contracts";
import type { CoreTransportStats } from "./message-channel-bridge";
import { dailyChatEventChannels, dailyChatInvokeChannels, type DailyChatSnapshotPatch, type DailyChatSummaryPatch } from "../shared/daily-chat";
import { tailscaleChannels, uplinkChannels } from "../shared/uplink/channels";
import { voiceActionChannels, voiceFeatureChannels, voiceGeminiChannels, voiceRuntimeChannels } from "../shared/voice-settings";

const bridge = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn(),
  ipcRenderer: { invoke: vi.fn(), send: vi.fn(), on: vi.fn(), removeListener: vi.fn() },
}));
vi.mock("electron", () => ({
  contextBridge: {
    exposeInMainWorld: (name: string, api: unknown) => {
      (globalThis as unknown as { window: Record<string, unknown> }).window[name] = api;
      bridge.exposeInMainWorld(name, api);
    },
  },
  ipcRenderer: bridge.ipcRenderer,
  webUtils: {},
}));
const originalArgv = process.argv;
afterEach(() => {
  process.argv = originalArgv;
  vi.unstubAllGlobals();
  bridge.exposeInMainWorld.mockClear();
  bridge.ipcRenderer.invoke.mockClear();
  bridge.ipcRenderer.send.mockClear();
  bridge.ipcRenderer.on.mockClear();
  bridge.ipcRenderer.removeListener.mockClear();
  vi.resetModules();
});

async function loadPreload(url: string, trusted: string, extra: string[] = []): Promise<void> {
  type Receiver = (event: { source: unknown; data: unknown; ports: unknown[] }) => void;
  const receivers = new Set<Receiver>();
  const page = {
    get top() { return page; },
    addEventListener: (_type: string, listener: Receiver) => receivers.add(listener),
    removeEventListener: (_type: string, listener: Receiver) => receivers.delete(listener),
    postMessage: (data: unknown, _origin: string, ports: unknown[]) => {
      for (const receive of receivers) receive({ source: page, data, ports });
    },
  };
  vi.stubGlobal("window", page);
  vi.stubGlobal("location", new URL(url));
  process.argv = [...originalArgv, `--moshi-renderer-entry=${encodeURIComponent(trusted)}`, ...extra];
  await import("./index");
}

describe("preload bridge", () => {
  it("retains early browser commands once per request through the App subscription handoff", async () => {
    const entry = "file:///moshi/renderer/index.html";
    await loadPreload(entry, entry);
    const api = bridge.exposeInMainWorld.mock.calls[0][1];
    const receive = bridge.ipcRenderer.on.mock.calls.find(([name]) => name === autopilotBrowserCommandChannel)![1];
    const open = { requestId: "first", runId: "run", action: "open", url: "https://example.org" };
    const inspect = { requestId: "second", runId: "run", action: "inspect" };
    receive({}, open);
    receive({}, open);
    receive({}, inspect);
    const initial = vi.fn(), remounted = vi.fn();
    const stop = api.onAutopilotBrowserCommand(initial);
    expect(initial.mock.calls).toEqual([[open], [inspect]]);
    stop();
    const capture = { requestId: "third", runId: "run", action: "screenshot" };
    receive({}, capture);
    api.onAutopilotBrowserCommand(remounted);
    expect(remounted).toHaveBeenCalledExactlyOnceWith(capture);
  });

  it.each(["#voice-companion", "#surface-popout=code"])("does not queue broadcasts for %s", async (hash) => {
    const entry = "file:///moshi/renderer/index.html";
    await loadPreload(entry + hash, entry);
    expect(bridge.ipcRenderer.on).not.toHaveBeenCalledWith(autopilotBrowserCommandChannel, expect.anything());
  });

  it("projects cold workspace snapshots before crossing the isolated bridge", async () => {
    const entry = "file:///moshi/renderer/index.html";
    await loadPreload(entry, entry);
    const api = bridge.exposeInMainWorld.mock.calls[0][1];
    bridge.ipcRenderer.invoke.mockResolvedValueOnce({ runs: [{ state: "inbox_ready", unread: true, goal: "long" }] })
      .mockResolvedValueOnce({ conversations: [{ id: "bot", name: "Bot", workspace: {} }] });
    expect(await api.autopilotRunStates()).toEqual([{ state: "inbox_ready", unread: true }]);
    expect(await api.botConversationNames()).toEqual([{ id: "bot", name: "Bot" }]);
    expect(bridge.ipcRenderer.invoke.mock.calls).toEqual([["autopilot:snapshot"], ["bot:snapshot"]]);
  });

  it.each([
    ["bot", "onBotFocus", botFocusChannel],
    ["autopilot", "onAutopilotFocus", autopilotFocusChannel],
  ] as const)("takes a cold %s click only after subscription and dispatches warm clicks once", async (kind, method, channel) => {
    const entry = "file:///moshi/renderer/index.html";
    const queue = new ActivityFocusQueue();
    queue.offer({ hostId: "host", sessionId: "previous" });
    queue.offer({ kind, id: "cold" });
    await loadPreload(entry, entry);
    expect(bridge.ipcRenderer.invoke).not.toHaveBeenCalledWith(channel);
    expect(queue.take()).toBeUndefined();
    expect(queue.takeWorkspace(kind === "bot" ? "autopilot" : "bot")).toBeUndefined();
    bridge.ipcRenderer.invoke.mockImplementation(async (name) => name === channel ? queue.takeWorkspace(kind) : undefined);
    const api = bridge.exposeInMainWorld.mock.calls[0][1];
    const stale = vi.fn(), current = vi.fn(), workspace = vi.fn();
    const unmount = api[method](stale);
    unmount();
    const off = api[method](current);
    const offWorkspace = api[method](workspace);
    await Promise.resolve();
    expect(stale).not.toHaveBeenCalled();
    expect(current.mock.calls).toEqual([["cold"]]);
    const nudge = bridge.ipcRenderer.on.mock.calls.find(([name]) => name === channel)![1];
    queue.offer({ kind, id: "warm" });
    nudge();
    nudge();
    await Promise.resolve();
    expect(current.mock.calls).toEqual([["cold"], ["warm"]]);
    expect(workspace.mock.calls).toEqual(current.mock.calls);
    off();
    offWorkspace();
    expect(bridge.ipcRenderer.removeListener).toHaveBeenLastCalledWith(channel, nudge);
    bridge.ipcRenderer.invoke.mockReset();
  });

  it("allows only the declared Tailscale and Uplink invokes, never sends or subscriptions", async () => {
    const entry = "file:///moshi/renderer/index.html";
    await loadPreload(entry, entry);
    const api = bridge.exposeInMainWorld.mock.calls[0][1] as {
      invoke(channel: string, payload?: unknown): unknown;
      send(channel: string): void;
      on(channel: string, listener: () => void): void;
    };
    const channels = [tailscaleChannels.discover, ...Object.values(uplinkChannels)];
    expect(new Set(channels).size).toBe(33);
    expect(channels).toEqual(expect.arrayContaining([
      "uplink:roster:get-status", "uplink:roster:init-owner", "uplink:roster:ack-recovery-kit",
      "uplink:roster:export-recovery-kit",
      "uplink:roster:apple-keychain-status",
      "uplink:roster:save-recovery-kit-to-apple-keychain",
      "uplink:roster:recover-owner-from-apple-keychain",
      "uplink:roster:delete-recovery-kit-from-apple-keychain",
      "uplink:roster:sync", "uplink:roster:revoke-device", "uplink:roster:recover-owner",
      "uplink:pair:create-session", "uplink:pair:poll-session", "uplink:pair:cancel-session",
      "uplink:pair:accept-uri", "uplink:host:attach-direct-address", "uplink:host:deploy-core",
      "uplink:set-summary-sync", "uplink:summary-sync-status",
    ]));
    expect(channels.filter((channel) => channel.startsWith("uplink:up:"))).toEqual([
      "uplink:up:create-command", "uplink:up:list-tickets", "uplink:up:poll-ticket", "uplink:up:cancel-ticket",
    ]);
    for (const channel of channels) {
      const payload = channel.startsWith("uplink:host:") ? { hostId: "remote" } : undefined;
      api.invoke(channel, payload);
      expect(bridge.ipcRenderer.invoke).toHaveBeenLastCalledWith(channel, payload);
      expect(() => api.invoke(`${channel}:unknown`)).toThrow("Unsupported IPC channel");
      expect(() => api.send(channel)).toThrow("Unsupported IPC channel");
      expect(() => api.on(channel, vi.fn())).toThrow("Unsupported IPC channel");
    }
    expect(() => api.invoke("tailscale:login")).toThrow("Unsupported IPC channel");
    expect(() => api.invoke("uplink:space:key")).toThrow("Unsupported IPC channel");
    expect(bridge.ipcRenderer.invoke).toHaveBeenCalledTimes(channels.length);
  });

  it("keeps the bridge out of subframes even at the trusted entry URL", async () => {
    const entry = "file:///moshi/renderer/index.html";
    vi.stubGlobal("window", { top: {} });
    vi.stubGlobal("location", new URL(entry));
    process.argv = [...originalArgv, `--moshi-renderer-entry=${encodeURIComponent(entry)}`];
    await import("./index");
    expect(bridge.exposeInMainWorld).not.toHaveBeenCalled();
  });

  it("tunnels the DevicePanel contract and knowledge flywheel through Core", async () => {
    const entry = "http://127.0.0.1:5173/";
    await loadPreload(entry, entry);
    const api = bridge.exposeInMainWorld.mock.calls[0][1] as { invoke(channel: string, payload?: unknown): unknown };
    const payload = { id: "emulator-5554", platform: "android-emulator" };
    for (const [tool, method] of [
      ["device_list", "list"], ["device_screenshot", "screenshot"], ["device_tap", "tap"],
      ["device_swipe", "swipe"], ["device_type", "type"], ["device_key", "key"],
      ["device_ui_tree", "ui-tree"], ["device_open", "open"], ["device_shutdown", "shutdown"],
      ["device_set_appearance", "set-appearance"], ["device_pair_wireless", "pair-wireless"],
      ["device_connect_wireless", "connect-wireless"],
    ]) {
      api.invoke("device:dispatch", { tool, args: payload });
      expect(bridge.ipcRenderer.invoke).toHaveBeenLastCalledWith("elo-core:invoke", { method: `devices.${method}`, params: payload });
      api.invoke(`device:${method}`, payload);
      expect(bridge.ipcRenderer.invoke).toHaveBeenLastCalledWith("elo-core:invoke", { method: `devices.${method}`, params: payload });
    }
    api.invoke("device:set-agent-control", { enabled: true });
    expect(bridge.ipcRenderer.invoke).toHaveBeenLastCalledWith("elo-core:invoke", {
      method: "devices.agent-control-set", params: { enabled: true },
    });
    api.invoke("device:get-agent-control");
    expect(bridge.ipcRenderer.invoke).toHaveBeenLastCalledWith("elo-core:invoke", {
      method: "devices.agent-control-get", params: {},
    });
    for (const method of ["pr-distill", "recall"]) {
      const params = { repoPath: "/repo" };
      api.invoke(`knowledge:${method}`, params);
      expect(bridge.ipcRenderer.invoke).toHaveBeenLastCalledWith("elo-core:invoke", { method: `knowledge.${method}`, params });
    }
    expect(() => api.invoke("device:dispatch", { tool: "device_set_agent_control" })).toThrow("Unsupported device tool");
    expect(() => api.invoke("device:dispatch", { tool: "core.retire" })).toThrow("Unsupported device tool");
    expect(() => api.invoke("device:unknown")).toThrow("Unsupported IPC channel");
  });

  it("forwards the terminal subscription handshake through the invoke whitelist", async () => {
    const { ipcChannels: ch } = await import("../shared/contracts");
    const entry = "http://127.0.0.1:5173/";
    await loadPreload(entry, entry);
    const api = bridge.exposeInMainWorld.mock.calls[0][1] as { invoke(channel: string, payload: unknown): unknown };
    const subscription = { connectionId: "term", generation: 2 };
    for (const [channel, payload] of [
      [ch.terminalOpen, { viewNonce: "pane", hostId: "host", sessionId: "session", columns: 80, rows: 24 }],
      [ch.terminalSubscribe, { connectionId: "term" }],
      [ch.terminalReady, subscription],
      [ch.terminalUnsubscribe, subscription],
    ] as const) {
      api.invoke(channel, payload);
      expect(bridge.ipcRenderer.invoke).toHaveBeenLastCalledWith(channel, payload);
    }
  });

  it("invokes a terminal history page and returns its response through the bridge", async () => {
    const { ipcChannels } = await import("../shared/contracts");
    const entry = "http://127.0.0.1:5173/";
    await loadPreload(entry, entry);
    const api = bridge.exposeInMainWorld.mock.calls[0][1] as { invoke(channel: string, payload: unknown): Promise<unknown> };
    const request = { connectionId: "term", snapshotId: "snapshot", cursor: "cursor", lines: 1_000 };
    const response = { snapshotId: "snapshot", lines: ["history"], startLine: 0, nextCursor: null, done: true };
    bridge.ipcRenderer.invoke.mockResolvedValueOnce(response);
    await expect(api.invoke(ipcChannels.terminalHistoryPage, request)).resolves.toEqual(response);
    expect(bridge.ipcRenderer.invoke).toHaveBeenLastCalledWith(ipcChannels.terminalHistoryPage, request);
  });

  it.each([
    ["main", ""],
    ["standalone Code", `#surface-popout=${encodeURIComponent(JSON.stringify({ kind: "code" }))}`],
  ])("allows every workbench channel in the trusted %s document and rejects unknown channels", async (_document, hash) => {
    const { surfaceWorkbenchChannels: ch } = await import("../shared/surface-workbench");
    const entry = "http://127.0.0.1:5173/";
    await loadPreload(entry + hash, entry);
    const api = bridge.exposeInMainWorld.mock.calls[0][1] as { invoke(channel: string, payload?: unknown): unknown };
    const request = { hostId: "host", rootPath: "/repo" };
    for (const channel of Object.values(ch)) {
      api.invoke(channel, request);
      expect(bridge.ipcRenderer.invoke, channel).toHaveBeenLastCalledWith(channel, request);
      expect(() => api.invoke(`${channel}:unknown`, request)).toThrow("Unsupported IPC channel");
    }
    expect(() => api.invoke("moshi-surface:unknown", request)).toThrow("Unsupported IPC channel");
    expect(bridge.ipcRenderer.invoke).not.toHaveBeenCalledWith("moshi-surface:unknown", request);
  });
  it("lets the settings window read the selected runtime profile", async () => {
    await loadPreload("http://127.0.0.1:5173/", "http://127.0.0.1:5173/");
    const api = bridge.exposeInMainWorld.mock.calls[0][1] as { invoke(channel: string): Promise<unknown> };
    bridge.ipcRenderer.invoke.mockResolvedValueOnce("moshi-hub-dev2");
    await expect(api.invoke("runtime-profile:get")).resolves.toBe("moshi-hub-dev2");
    expect(bridge.ipcRenderer.invoke).toHaveBeenCalledWith("runtime-profile:get", undefined);
  });

  it("allows voice feature, runtime, action and Gemini invokes and forwards their event subscriptions", async () => {
    const entry = "http://127.0.0.1:5173/";
    await loadPreload(entry, entry);
    const api = bridge.exposeInMainWorld.mock.calls[0][1] as {
      invoke(channel: string, payload?: unknown): unknown;
      onVoiceFeatureSettings(listener: (payload: unknown) => void): () => void;
      onVoiceActionChanged(listener: (payload: unknown) => void): () => void;
      onGeminiLiveEvent(listener: (payload: unknown) => void): () => void;
      onGeminiLivePort(listener: (payload: unknown) => void): () => void;
    };
    const payload = { sessionId: "gemini-session" };
    for (const channel of [voiceFeatureChannels.get, voiceFeatureChannels.set, voiceFeatureChannels.migrateLegacyToggle,
      ...Object.values(voiceRuntimeChannels), voiceActionChannels.listProposals, voiceActionChannels.approve, voiceActionChannels.decline,
      voiceGeminiChannels.start, voiceGeminiChannels.stop, voiceGeminiChannels.sendText]) {
      api.invoke(channel, payload);
      expect(bridge.ipcRenderer.invoke).toHaveBeenLastCalledWith(channel, payload);
    }
    for (const [channel, subscribe, event] of [
      [voiceFeatureChannels.changed, api.onVoiceFeatureSettings, { geminiLiveEnabled: true }],
      [voiceActionChannels.changed, api.onVoiceActionChanged, [{ id: "proposal" }]],
      [voiceGeminiChannels.event, api.onGeminiLiveEvent, { ...payload, type: "closed", reason: "client" }],
    ] as const) {
      expect(() => api.invoke(channel)).toThrow("Unsupported IPC channel");
      const listener = vi.fn();
      const unsubscribe = subscribe(listener);
      const [registered, receive] = bridge.ipcRenderer.on.mock.calls.at(-1)!;
      expect(registered).toBe(channel);
      receive({ sender: {} }, event);
      expect(listener).toHaveBeenCalledExactlyOnceWith(event);
      unsubscribe();
      expect(bridge.ipcRenderer.removeListener).toHaveBeenLastCalledWith(channel, receive);
    }
    expect(() => api.invoke(voiceGeminiChannels.port)).toThrow("Unsupported IPC channel");
    const listener = vi.fn();
    const unsubscribe = api.onGeminiLivePort(listener);
    const [registered, receive] = bridge.ipcRenderer.on.mock.calls.at(-1)!;
    expect(registered).toBe(voiceGeminiChannels.port);
    const portListeners = new Map<string, Set<(event: unknown) => void>>();
    const port = {
      start: vi.fn(),
      close: vi.fn(),
      postMessage: vi.fn(),
      addEventListener: vi.fn((type: string, fn: (event: unknown) => void) => {
        let set = portListeners.get(type);
        if (!set) { set = new Set(); portListeners.set(type, set); }
        set.add(fn);
      }),
      removeEventListener: vi.fn((type: string, fn: (event: unknown) => void) => {
        portListeners.get(type)?.delete(fn);
      }),
    };
    receive({ ports: [] }, payload);
    receive({ ports: [port] }, {});
    receive({ ports: [port] }, payload);
    expect(listener).toHaveBeenCalledOnce();
    const received = listener.mock.calls[0][0] as {
      sessionId: string;
      port: {
        start(): void;
        close(): void;
        postMessage(message: unknown, transfer?: unknown[]): void;
        addEventListener(type: string, cb: (event: { data?: unknown }) => void): void;
        removeEventListener(type: string, cb: (event: { data?: unknown }) => void): void;
      };
    };
    expect(received.sessionId).toBe(payload.sessionId);
    // Raw isolated-world MessagePort is never leaked directly across the context bridge.
    expect(received.port).not.toBe(port);
    received.port.start();
    expect(port.start).toHaveBeenCalledOnce();
    const pcm = new ArrayBuffer(8);
    received.port.postMessage({ type: "audio", pcm }, [pcm]);
    expect(port.postMessage).toHaveBeenCalledWith({ type: "audio", pcm }, [pcm]);
    const onMsg = vi.fn();
    received.port.addEventListener("message", onMsg);
    for (const cb of portListeners.get("message") ?? []) cb({ data: { type: "started" } });
    expect(onMsg).toHaveBeenCalledWith({ data: { type: "started" } });
    received.port.close();
    expect(port.close).toHaveBeenCalledOnce();
    unsubscribe();
    expect(bridge.ipcRenderer.removeListener).toHaveBeenLastCalledWith(voiceGeminiChannels.port, receive);
  });

  it("does not expose native commands after an external navigation", async () => {
    await loadPreload("https://example.com/", "file:///Applications/Moshi/renderer/index.html");
    expect(bridge.exposeInMainWorld).not.toHaveBeenCalled();
  });
  it("exposes native commands only at the configured development document", async () => {
    await loadPreload("http://127.0.0.1:5173/#/tasks", "http://127.0.0.1:5173/");
    expect(bridge.exposeInMainWorld).toHaveBeenCalledOnce();
  });
  it("allows only attachment invokes and forwards progress without the IPC event until unsubscribed", async () => {
    const { attachmentChannels, attachmentInvokeChannels } = await import("../shared/attachments");
    await loadPreload("http://127.0.0.1:5173/", "http://127.0.0.1:5173/");
    const api = bridge.exposeInMainWorld.mock.calls[0][1] as {
      invoke(channel: string, payload?: unknown): unknown;
      onAttachmentProgress(listener: (payload: unknown) => void): () => void;
    };
    for (const channel of attachmentInvokeChannels) {
      api.invoke(channel, { jobId: "a" });
      expect(bridge.ipcRenderer.invoke).toHaveBeenCalledWith(channel, { jobId: "a" });
    }
    expect(() => api.invoke(attachmentChannels.progress)).toThrow("Unsupported IPC channel");
    expect(() => api.invoke("attachment:unknown")).toThrow("Unsupported IPC channel");
    const listener = vi.fn();
    const off = api.onAttachmentProgress(listener);
    const [channel, handler] = bridge.ipcRenderer.on.mock.calls.at(-1)!;
    expect(channel).toBe(attachmentChannels.progress);
    (handler as (event: unknown, payload: unknown) => void)({}, { jobId: "a", progress: 20 });
    expect(listener).toHaveBeenCalledWith({ jobId: "a", progress: 20 });
    off();
    expect(bridge.ipcRenderer.removeListener).toHaveBeenCalledWith(channel, handler);
  });
  it("lets the window use the structured chat's channels and hear its patches", async () => {
    await loadPreload("http://127.0.0.1:5173/", "http://127.0.0.1:5173/");
    const api = bridge.exposeInMainWorld.mock.calls[0][1] as { invoke(channel: string, payload?: unknown): unknown; onStructuredChat(listener: (patch: unknown) => void): () => void };
    api.invoke("structured-chat:answer", { chatId: "c" });
    expect(bridge.ipcRenderer.invoke).toHaveBeenCalledWith("structured-chat:answer", { chatId: "c" });
    expect(() => api.invoke("structured-chat:unknown")).toThrow("Unsupported IPC channel");
    const listener = vi.fn();
    const stop = api.onStructuredChat(listener);
    const [channel, handler] = bridge.ipcRenderer.on.mock.calls.at(-1)!;
    expect(channel).toBe("structured-chat:changed");
    (handler as (event: unknown, patch: unknown) => void)({}, { chatId: "c", version: 1 });
    expect(listener).toHaveBeenCalledWith({ chatId: "c", version: 1 });
    stop();
    expect(bridge.ipcRenderer.removeListener).toHaveBeenCalledWith("structured-chat:changed", handler);
  });
  it("allows every daily chat invoke and only exposes its events through dedicated subscriptions", async () => {
    await loadPreload("http://127.0.0.1:5173/", "http://127.0.0.1:5173/");
    const api = bridge.exposeInMainWorld.mock.calls[0][1] as {
      invoke(channel: string): unknown;
      onDailyChatSummaryPatch(listener: (patch: DailyChatSummaryPatch) => void): () => void;
      onDailyChatSnapshotPatch(listener: (patch: DailyChatSnapshotPatch) => void): () => void;
    };
    for (const channel of dailyChatInvokeChannels) {
      api.invoke(channel);
      expect(bridge.ipcRenderer.invoke).toHaveBeenLastCalledWith(channel, undefined);
    }
    const subscriptions = [
      [dailyChatEventChannels.summaryPatch, api.onDailyChatSummaryPatch, { summaryVersion: 1, removeId: "chat" }],
      [dailyChatEventChannels.snapshotPatch, api.onDailyChatSnapshotPatch, { chatId: "chat", snapshotVersion: 2, reset: true }],
    ] as const;
    for (const [channel, subscribe, patch] of subscriptions) {
      expect(() => api.invoke(channel)).toThrow("Unsupported IPC channel");
      const listener = vi.fn();
      const stop = subscribe(listener);
      const [registeredChannel, handler] = bridge.ipcRenderer.on.mock.calls.at(-1)!;
      expect(registeredChannel).toBe(channel);
      (handler as (event: unknown, payload: unknown) => void)({ sender: {} }, patch);
      expect(listener).toHaveBeenCalledExactlyOnceWith(patch);
      stop();
      expect(bridge.ipcRenderer.removeListener).toHaveBeenLastCalledWith(channel, handler);
    }
  });
  it("lets the window use Git actions, 对话搜索, Worktree 清理 and the Agent catalog", async () => {
    const { gitActionInvokeChannels } = await import("../shared/git-actions");
    const { sessionSearchInvokeChannels } = await import("../shared/session-search");
    const { worktreeCleanupChannels } = await import("../shared/worktree-cleanup");
    const { agentCatalogInvokeChannels } = await import("../shared/agent-launch-defaults");
    await loadPreload("http://127.0.0.1:5173/", "http://127.0.0.1:5173/");
    const api = bridge.exposeInMainWorld.mock.calls[0][1] as { invoke(channel: string, payload?: unknown): unknown };
    for (const channel of [...gitActionInvokeChannels, ...sessionSearchInvokeChannels, ...Object.values(worktreeCleanupChannels), ...agentCatalogInvokeChannels]) {
      expect(() => api.invoke(channel, {}), channel).not.toThrow();
    }
  });
  it("lets the window use a Bot's soul, memory, journal, skills and new-Bot channels", async () => {
    const { botCoreChannels } = await import("../shared/bot-core-contracts");
    await loadPreload("http://127.0.0.1:5173/", "http://127.0.0.1:5173/");
    const api = bridge.exposeInMainWorld.mock.calls[0][1] as { invoke(channel: string, payload?: unknown): unknown };
    for (const channel of Object.values(botCoreChannels)) expect(() => api.invoke(channel, {}), channel).not.toThrow();
  });
  it("hands the window the OS user the main process names, so it can tell this Mac's host apart", async () => {
    await loadPreload("http://127.0.0.1:5173/", "http://127.0.0.1:5173/", ["--moshi-local-user=li%20xy"]);
    expect(bridge.exposeInMainWorld.mock.calls[0][1]).toMatchObject({ localUser: "li xy" });
  });

  it("allows the new-session local folder picker and image paste channels", async () => {
    await loadPreload("http://127.0.0.1:5173/", "http://127.0.0.1:5173/");
    const api = bridge.exposeInMainWorld.mock.calls[0][1] as { invoke(channel: string, payload?: unknown): unknown };
    for (const channel of ["local-directory:pick", "session:stage-image", "clipboard:read-image"]) {
      expect(() => api.invoke(channel, {}), channel).not.toThrow();
    }
  });

  it("forwards model and detection snapshots without exposing IPC events or permitting invokes", async () => {
    await loadPreload("http://127.0.0.1:5173/", "http://127.0.0.1:5173/");
    const api = bridge.exposeInMainWorld.mock.calls[0][1] as {
      invoke(channel: string): unknown;
      onDailyChatModelsInvalidated(listener: () => void): () => void;
      onModelOptionsUpdated(listener: (data: unknown) => void): () => void;
      onAgentDetectionUpdated(listener: (data: unknown) => void): () => void;
    };
    const invalidate = vi.fn();
    const stop = api.onDailyChatModelsInvalidated(invalidate);
    const [event, handler] = bridge.ipcRenderer.on.mock.calls.at(-1)!;
    expect(event).toBe(dailyChatEventChannels.modelsInvalidated);
    expect(() => api.invoke(event)).toThrow();
    (handler as (event: unknown) => void)({ sender: {} });
    expect(invalidate).toHaveBeenCalledExactlyOnceWith();
    stop();
    expect(bridge.ipcRenderer.removeListener).toHaveBeenLastCalledWith(event, handler);
    for (const [subscribe, channel, data] of [
      [api.onModelOptionsUpdated, "bot:model-options-updated", []],
      [api.onAgentDetectionUpdated, "agent-catalog:detection-updated", { hostId: "one", installed: [] }],
    ] as const) {
      expect(() => api.invoke(channel)).toThrow();
      const listener = vi.fn();
      const stop = subscribe(listener);
      const [name, handler] = bridge.ipcRenderer.on.mock.calls.at(-1)!;
      expect(name).toBe(channel);
      (handler as (e: unknown, p: unknown) => void)({ sender: {} }, data);
      expect(listener).toHaveBeenCalledExactlyOnceWith(data);
      stop();
      expect(bridge.ipcRenderer.removeListener).toHaveBeenLastCalledWith(channel, handler);
    }
  });

  it("allows Agent CLI update and Bot Skill update invoke and event channels", async () => {
    const { agentCliUpdateInvokeChannels, agentCliUpdateEventChannels } = await import("../shared/agent-cli-update");
    const { botSkillUpdateChannels, botSkillUpdateEventChannels } = await import("../shared/bot-skill-updates");
    await loadPreload("http://127.0.0.1:5173/", "http://127.0.0.1:5173/");
    const api = bridge.exposeInMainWorld.mock.calls[0][1] as {
      invoke(channel: string, payload?: unknown): unknown;
      onAgentCliUpdateChanged(listener: (snapshot: unknown) => void): () => void;
      onBotSkillUpdateChanged(listener: (snapshot: unknown) => void): () => void;
    };
    for (const channel of [...agentCliUpdateInvokeChannels, ...Object.values(botSkillUpdateChannels)]) {
      expect(() => api.invoke(channel, {}), channel).not.toThrow();
    }
    const cliListener = vi.fn();
    const stopCli = api.onAgentCliUpdateChanged(cliListener);
    const [cliChan, cliHandler] = bridge.ipcRenderer.on.mock.calls.at(-1)!;
    expect(cliChan).toBe(agentCliUpdateEventChannels.changed);
    (cliHandler as (e: unknown, p: unknown) => void)({ sender: {} }, { hosts: [] });
    expect(cliListener).toHaveBeenCalledExactlyOnceWith({ hosts: [] });
    stopCli();
    expect(bridge.ipcRenderer.removeListener).toHaveBeenLastCalledWith(cliChan, cliHandler);

    const skillListener = vi.fn();
    const stopSkill = api.onBotSkillUpdateChanged(skillListener);
    const [skillChan, skillHandler] = bridge.ipcRenderer.on.mock.calls.at(-1)!;
    expect(skillChan).toBe(botSkillUpdateEventChannels.changed);
    (skillHandler as (e: unknown, p: unknown) => void)({ sender: {} }, { autoUpdatedCount: 0, conflicts: [] });
    expect(skillListener).toHaveBeenCalledExactlyOnceWith({ autoUpdatedCount: 0, conflicts: [] });
    stopSkill();
    expect(bridge.ipcRenderer.removeListener).toHaveBeenLastCalledWith(skillChan, skillHandler);
  });

  it("upgrades terminal, snapshot, and core lifecycle streams to MessagePort when core:transport-port arrives and falls back to IPC otherwise", async () => {
    const { ipcChannels } = await import("../shared/contracts");
    const { CORE_LIFECYCLE_EVENT_CHANNEL, CORE_TRANSPORT_PORT_CHANNEL } = await import("./message-channel-bridge");
    await loadPreload("http://127.0.0.1:5173/", "http://127.0.0.1:5173/");
    const api = bridge.exposeInMainWorld.mock.calls[0][1] as {
      send(channel: string, payload?: unknown): void;
      onTerminalData(listener: (chunk: unknown) => void): () => void;
      onTerminalExit(listener: TerminalExitListener): () => void;
      onSnapshotChanged(listener: (snapshot: unknown) => void): () => void;
      onCoreLifecycle(listener: (event: unknown) => void): () => void;
    };

    const portTransferCall = bridge.ipcRenderer.on.mock.calls.find(([ch]) => ch === CORE_TRANSPORT_PORT_CHANNEL);
    expect(portTransferCall).toBeDefined();

    // Without a port attached, high-frequency sends use ipcRenderer.send.
    api.send(ipcChannels.terminalAck, { connectionId: "t1", bytes: 4096 });
    expect(bridge.ipcRenderer.send).toHaveBeenLastCalledWith(ipcChannels.terminalAck, { connectionId: "t1", bytes: 4096 });

    const onData = vi.fn();
    const onSnapshot = vi.fn();
    const onLifecycle = vi.fn();
    const offData = api.onTerminalData(onData);
    const onExit = vi.fn();
    const offExit = api.onTerminalExit(onExit);
    const exitIpc = bridge.ipcRenderer.on.mock.calls.find(([channel]) => channel === ipcChannels.terminalExit)![1];
    exitIpc({}, "legacy");
    exitIpc({}, { connectionId: "daemon", reason: "daemon-disconnected" });
    exitIpc({}, { connectionId: "success", reason: "process-exit", exitCode: 0 });
    exitIpc({}, { connectionId: "failure", reason: "process-exit", exitCode: 7 });
    exitIpc({}, { connectionId: "adopted", reason: "process-exit", exitCode: 0, exitStatusUnknown: true });
    expect(onExit.mock.calls).toEqual([
      ["legacy"], ["daemon", "daemon-disconnected"],
      ["success", "process-exit", 0], ["failure", "process-exit", 7],
      ["adopted", "process-exit", undefined, true],
    ]);
    const offSnapshot = api.onSnapshotChanged(onSnapshot);
    const offLifecycle = api.onCoreLifecycle(onLifecycle);

    // Attach a MessageChannelMain port in preload's isolated world.
    const portListeners = new Map<string, Set<(event: unknown) => void>>();
    const port = {
      start: vi.fn(),
      close: vi.fn(),
      postMessage: vi.fn(),
      addEventListener: vi.fn((type: string, fn: (event: unknown) => void) => {
        let set = portListeners.get(type);
        if (!set) { set = new Set(); portListeners.set(type, set); }
        set.add(fn);
      }),
      removeEventListener: vi.fn((type: string, fn: (event: unknown) => void) => {
        portListeners.get(type)?.delete(fn);
      }),
    };
    const receivePort = portTransferCall![1] as (event: { ports: unknown[] }, capabilities: unknown) => void;
    receivePort({ ports: [port] }, { acceptsRendererMessages: true });
    expect(port.start).toHaveBeenCalledOnce();

    // Outbound ack now routes directly over MessagePort.
    api.send(ipcChannels.terminalAck, { connectionId: "t1", bytes: 8192 });
    expect(port.postMessage).toHaveBeenCalledWith({
      channel: ipcChannels.terminalAck,
      payload: { connectionId: "t1", bytes: 8192 },
    });

    // Inbound terminal data, snapshot, and lifecycle events deliver directly from the port.
    const emitPort = (data: unknown) => {
      for (const cb of portListeners.get("message") ?? []) cb({ data });
    };
    emitPort({ channel: ipcChannels.terminalData, payload: { connectionId: "t1", data: "hello" } });
    emitPort({ channel: ipcChannels.terminalExit, payload: { connectionId: "t1", reason: "route-changed" } });
    expect(onExit).toHaveBeenLastCalledWith("t1", "route-changed");
    offExit();
    emitPort({ channel: ipcChannels.terminalExit, payload: "ignored" });
    expect(onExit).toHaveBeenCalledTimes(6);
    emitPort({ channel: ipcChannels.snapshotChanged, payload: { revision: 3 } });
    emitPort({ channel: CORE_LIFECYCLE_EVENT_CHANNEL, payload: { state: "reconnecting", attempt: 1 } });

    expect(onData).toHaveBeenCalledExactlyOnceWith({ connectionId: "t1", data: "hello" });
    expect(onSnapshot).toHaveBeenCalledExactlyOnceWith({ revision: 3 });
    expect(onLifecycle).toHaveBeenCalledExactlyOnceWith({ state: "reconnecting", attempt: 1 });

    // Closing the port automatically falls back to ipcRenderer.send.
    for (const cb of portListeners.get("close") ?? []) cb({});
    api.send(ipcChannels.terminalAck, { connectionId: "t1", bytes: 1024 });
    expect(bridge.ipcRenderer.send).toHaveBeenLastCalledWith(ipcChannels.terminalAck, { connectionId: "t1", bytes: 1024 });

    offData();
    offSnapshot();
    offLifecycle();
  });

  it("allowlists Window SnapShots permission deep-link invoke and captured event subscription", async () => {
    const { windowSnapshotChannels, windowSnapshotInvokeChannels } = await import("../shared/window-snapshots");
    const entry = "http://127.0.0.1:5173/";
    await loadPreload(entry, entry);
    const api = bridge.exposeInMainWorld.mock.calls[0][1] as {
      invoke(channel: string, payload?: unknown): unknown;
      on(channel: string, listener: (payload: unknown) => void): () => void;
      onWindowSnapshotCaptured(listener: (snapshot: unknown) => void): () => void;
    };

    for (const channel of windowSnapshotInvokeChannels) {
      api.invoke(channel, { kind: "screen" });
      expect(bridge.ipcRenderer.invoke).toHaveBeenLastCalledWith(channel, { kind: "screen" });
    }
    expect(() => api.invoke(windowSnapshotChannels.onCaptured)).toThrow("Unsupported IPC channel");
    expect(() => api.on("window-snapshots:unknown", vi.fn())).toThrow("Unsupported IPC channel");

    const sampleSnapshot = {
      id: "snap-1",
      appName: "Xcode",
      windowTitle: "Editor",
      width: 1200,
      height: 800,
      capturedAt: 1734000000000,
      imageDataUrl: "data:image/png;base64,abc",
    };

    // Generic allowlisted `on` subscription (used by ChatView.tsx)
    const onListener = vi.fn();
    const offOn = api.on(windowSnapshotChannels.onCaptured, onListener);
    const [onChannel, onHandler] = bridge.ipcRenderer.on.mock.calls.at(-1)!;
    expect(onChannel).toBe("window-snapshots:captured");
    (onHandler as (event: unknown, payload: unknown) => void)({ sender: {} }, sampleSnapshot);
    expect(onListener).toHaveBeenCalledExactlyOnceWith(sampleSnapshot);
    offOn();
    expect(bridge.ipcRenderer.removeListener).toHaveBeenLastCalledWith(onChannel, onHandler);

    // Typed dedicated subscription
    const typedListener = vi.fn();
    const offTyped = api.onWindowSnapshotCaptured(typedListener);
    const [typedChannel, typedHandler] = bridge.ipcRenderer.on.mock.calls.at(-1)!;
    expect(typedChannel).toBe("window-snapshots:captured");
    (typedHandler as (event: unknown, payload: unknown) => void)({ sender: {} }, sampleSnapshot);
    expect(typedListener).toHaveBeenCalledExactlyOnceWith(sampleSnapshot);
    offTyped();
    expect(bridge.ipcRenderer.removeListener).toHaveBeenLastCalledWith(typedChannel, typedHandler);
  });

  it("delivers a Mi of UTF-16 output and its credits once across IPC, real MessagePorts and disconnect", async () => {
    const { ipcChannels } = await import("../shared/contracts");
    const { CORE_TRANSPORT_PORT_CHANNEL } = await import("./message-channel-bridge");
    const entry = "file:///moshi/renderer/index.html";
    await loadPreload(entry, entry);
    const api = bridge.exposeInMainWorld.mock.calls[0][1] as {
      onTerminalData(listener: (chunk: TerminalChunk) => void): () => void;
      send(channel: string, payload: unknown): void;
      getStreamTransportStats(): CoreTransportStats;
    };
    const received: TerminalChunk[] = [];
    const off = api.onTerminalData(chunk => {
      received.push(chunk);
      if (chunk.ack) api.send(ipcChannels.terminalAck, { connectionId: chunk.connectionId, ...chunk.ack });
    });
    const listener = (name: string) => bridge.ipcRenderer.on.mock.calls.find(([channel]) => channel === name)![1];
    const transfer = listener(CORE_TRANSPORT_PORT_CHANNEL);
    const fromIpc = listener(ipcChannels.terminalData);
    const first = new MessageChannel();
    const second = new MessageChannel();
    const reset: TerminalChunk = { connectionId: "term", reset: true, data: "reset", outputSeq: 0 };
    const data = "中🙂x".repeat(16_384);
    const chunks: TerminalChunk[] = Array.from({ length: 16 }, (_, i) => ({
      connectionId: "term", data, outputSeq: (i + 1) * data.length, ack: { chars: data.length, epoch: 3 },
    }));
    const frame = (payload: TerminalChunk) => ({ channel: ipcChannels.terminalData, payload });
    try {
      fromIpc({}, reset);
      transfer({ ports: [first.port2] }, { acceptsRendererMessages: false });
      first.port1.postMessage({ type: "batch", frames: chunks.slice(0, 15).map(frame) });
      await vi.waitFor(() => expect(received).toHaveLength(16));
      expect(bridge.ipcRenderer.send).toHaveBeenCalledTimes(15);
      expect(bridge.ipcRenderer.send).toHaveBeenLastCalledWith(ipcChannels.terminalAck, {
        connectionId: "term", chars: data.length, epoch: 3,
      });
      transfer({ ports: [second.port2] }, { acceptsRendererMessages: true });
      const ack = once(second.port1, "message");
      second.port1.postMessage(frame(chunks[15]));
      expect(await ack).toEqual([{
        channel: ipcChannels.terminalAck, payload: { connectionId: "term", chars: data.length, epoch: 3 },
      }]);
      expect(api.getStreamTransportStats()).toMatchObject({
        mode: "message-port", portGeneration: 2, acceptsRendererMessages: true,
        terminal: { chunksViaPort: 16, charsViaPort: 1_048_576, chunksViaIpc: 1, acksViaIpc: 15, acksViaPort: 1 },
      });
      const closed = once(second.port2, "close");
      second.port1.close();
      await closed;
      const tail = { connectionId: "term", data: "!", outputSeq: 1_048_577, ack: { chars: 1, epoch: 3 } };
      fromIpc({}, tail);
      expect(received).toEqual([reset, ...chunks, tail]);
      expect(bridge.ipcRenderer.send).toHaveBeenCalledTimes(16);
      expect(api.getStreamTransportStats()).toMatchObject({
        mode: "ipc", acceptsRendererMessages: false, terminal: { chunksViaIpc: 2, acksViaIpc: 16 },
      });
    } finally {
      off();
      first.port1.close();
      first.port2.close();
      second.port1.close();
      second.port2.close();
    }
  });

  it("delivers every terminal control frame once before and after a receive-only port attaches", async () => {
    const { ipcChannels } = await import("../shared/contracts");
    const { CORE_TRANSPORT_PORT_CHANNEL } = await import("./message-channel-bridge");
    const entry = "http://127.0.0.1:5173/";
    await loadPreload(entry, entry);
    const api = bridge.exposeInMainWorld.mock.calls[0][1] as {
      send(channel: string, payload: unknown): void;
    };
    const frames = [
      [ipcChannels.terminalWrite, { connectionId: "t1", data: "ls\n" }],
      [ipcChannels.terminalResize, { connectionId: "t1", columns: 120, rows: 40 }],
      [ipcChannels.terminalAck, { connectionId: "t1", chars: 1024, epoch: 1 }],
      [ipcChannels.terminalFront, { connectionIds: ["t1"], focused: true, visible: true }],
    ] as const;
    for (const [channel, payload] of frames) api.send(channel, payload);
    expect(bridge.ipcRenderer.send.mock.calls).toEqual(frames);

    const port = { start: vi.fn(), postMessage: vi.fn() };
    const [, receivePort] = bridge.ipcRenderer.on.mock.calls.find(([channel]) => channel === CORE_TRANSPORT_PORT_CHANNEL)!;
    receivePort({ ports: [port] }, { acceptsRendererMessages: false });
    expect(port.start).toHaveBeenCalledOnce();

    for (const [channel, payload] of frames) api.send(channel, payload);
    expect(bridge.ipcRenderer.send.mock.calls).toEqual([...frames, ...frames]);
    expect(port.postMessage).not.toHaveBeenCalled();
  });
});

it("allows only the explicit structured chat inspection invokes, never arbitrary path channels", async () => {
  const entry = "file:///moshi/renderer/index.html";
  await loadPreload(entry, entry);
  const api = bridge.exposeInMainWorld.mock.calls[0][1];
  for (const channel of ["structured-chat:running-items", "structured-chat:inspect-running-item"]) {
    const payload = { chatId: "a", inspectId: "b" };
    api.invoke(channel, payload);
    expect(bridge.ipcRenderer.invoke).toHaveBeenLastCalledWith(channel, payload);
    expect(() => api.send(channel)).toThrow();
    expect(() => api.on(channel, vi.fn())).toThrow();
  }
  expect(() => api.invoke("structured-chat:read-log")).toThrow("Unsupported IPC channel");
});
