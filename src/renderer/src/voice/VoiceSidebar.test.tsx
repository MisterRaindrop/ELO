// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OLLAMA_DISCUSSION_MODEL, voiceChannels, type LocalVoiceBackend, type VoiceDiscussion, type VoiceProgressEvent, type VoiceQueueOutcome } from "../../../shared/voice";
import { discussionContent, mergeDiscussionContent } from "../../../shared/discussion-content";
import { ipcChannels } from "../../../shared/contracts";
import type { GeminiLiveEvent } from "../../../shared/gemini-live";
import { defaultVoiceFeatureSettings, voiceActionChannels, voiceFeatureChannels, voiceGeminiChannels, voiceRuntimeChannels } from "../../../shared/voice-settings";
import type { ActionProposal } from "../../../main/voice/action-broker";
import { publishQwenRuntime, subscribeVoiceSettings } from "./voice-shared-state";

const clients = vi.hoisted(() => [] as Array<{
  connect: ReturnType<typeof vi.fn>;
  prepare: ReturnType<typeof vi.fn>;
  run: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
}>);

const liveKitClients = vi.hoisted(() => [] as Array<{
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  setMuted: ReturnType<typeof vi.fn>;
  interrupt: ReturnType<typeof vi.fn>;
  speakerControl: ReturnType<typeof vi.fn>;
}>);
const subscriptionClients = vi.hoisted(() => [] as Array<{
  callbacks: { status(value: string): void; turn?(running: boolean): void; transcript(value: { role: "user" | "assistant"; delta: string; startMs: number; endMs: number }): void };
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  mute: ReturnType<typeof vi.fn>;
  sendText: ReturnType<typeof vi.fn>;
}>);
const auditions = vi.hoisted(() => [] as Array<{ start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; callbacks: { status(value: string): void } }>);
const geminiAudioClients = vi.hoisted(() => [] as Array<{
  options: { port: MessagePort };
  start: ReturnType<typeof vi.fn>;
  mute: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
}>);
const diagramRender = vi.hoisted(() => vi.fn());
vi.mock("mermaid", () => ({ default: { initialize: vi.fn(), render: diagramRender } }));

vi.mock("./local-voice-client", () => ({
  LocalVoiceClient: class {
    connect = vi.fn();
    prepare = vi.fn(async (_target: string, onState?: (state: string) => void) => {
      onState?.("preparing");
      onState?.("idle");
    });
    health = vi.fn(async () => ({ available: true, endpoint: "http://127.0.0.1:8768" }));
    run = vi.fn(async (options: { onState?(state: string): void; onText?(delta: string): void; onDone?(event: unknown): void }) => {
      options.onState?.("thinking");
      options.onText?.("本地回答");
      options.onDone?.({ type: "done", text: "本地回答" });
      options.onState?.("idle");
    });
    stop = vi.fn(async () => undefined);
    dispose = vi.fn(async () => undefined);
    constructor() { clients.push(this); }
  },
}));

vi.mock("./livekit-local-client", () => ({
  LiveKitLocalClient: class {
    connected = false;
    start = vi.fn(async (options: {
      discussionId: string;
      onState(state: string): void;
      onReply(request: { messages: Array<{ role: "user" | "assistant"; text: string }> }, onSpeech?: (speech: string) => Promise<void>): Promise<{ text: string; speech?: string }>;
    }) => {
      this.connected = true;
      options.onState("listening");
    });
    stop = vi.fn(async () => { this.connected = false; });
    setMuted = vi.fn(async () => undefined);
    interrupt = vi.fn(async () => undefined);
    speakerControl = vi.fn(async (action: string) => ({ available: true, enrolled: action === "enroll", enabled: false, enrolling: action === "enroll", samples: 0, requiredSamples: 3 }));
    constructor() { liveKitClients.push(this); }
  },
}));
vi.mock("./live-client", () => ({
  LiveClient: class {
    runId = "subscription-run";
    requestId = "subscription-request";
    start = vi.fn(async () => { this.callbacks.status("connecting"); this.callbacks.status("listening"); });
    stop = vi.fn(async () => { this.callbacks.status("idle"); });
    mute = vi.fn();
    sendText = vi.fn(async () => undefined);
    constructor(public callbacks: (typeof subscriptionClients)[number]["callbacks"]) { subscriptionClients.push(this); }
  },
}));
vi.mock("./voice-audition", () => ({
  VoiceAudition: class {
    start = vi.fn(async () => { this.callbacks.status("playing"); });
    stop = vi.fn(async () => { this.callbacks.status("idle"); });
    constructor(public callbacks: { status(value: string): void }) { auditions.push(this); }
  },
}));
vi.mock("./gemini-live-audio-client", () => ({
  GeminiLiveAudioClient: class {
    start = vi.fn(async () => undefined);
    mute = vi.fn();
    dispose = vi.fn(async () => undefined);
    constructor(public options: { port: MessagePort }) { geminiAudioClients.push(this); }
  },
}));

import { VoiceSidebar } from "./VoiceSidebar";
import { updateVoiceFeatureSettings } from "./voice-plugin";
import { CJK, productText } from "../testing/product-text";

const work: VoiceDiscussion = {
  id: "work",
  title: "实现本地语音",
  context: {
    mode: "work",
    capturedAt: "2026-09-28T00:00:00.000Z",
    terminalSnapshot: "npm test",
    projectPath: "/repo",
    source: {
      hostId: "host",
      hostName: "Mac",
      sessionId: "session-1",
      sessionName: "v5-local-voice",
      agent: "codex",
    },
  },
  messages: [{ id: "m1", role: "user", text: "下一步做什么？", timestamp: 1, origin: "text" }],
  draft: "",
  updatedAt: "2026-09-28T00:00:00.000Z",
};

let invoke: ReturnType<typeof vi.fn>;
let createCount: number;
let progressListener: ((event: VoiceProgressEvent) => void) | undefined;
let selectedSubscriptionVoice: string | null;

beforeEach(() => {
  clients.splice(0);
  liveKitClients.splice(0);
  subscriptionClients.splice(0);
  auditions.splice(0);
  geminiAudioClients.splice(0);
  selectedSubscriptionVoice = null;
  createCount = 0;
  progressListener = undefined;
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
    clear: () => stored.clear(),
  });
  invoke = vi.fn(async (channel: string, payload?: any) => {
    if (channel === voiceChannels.list) return [structuredClone(work)];
    if (channel === voiceChannels.refreshContext) return { ...structuredClone(work.context),
      terminalSnapshot: payload.source.terminalSnapshot ?? work.context.terminalSnapshot,
      sessionRuntimeState: payload.source.sessionRuntimeState,
      terminalStatus: payload.source.terminalSnapshot === undefined ? "unavailable" : "live", capturedAt: "2026-10-09T04:00:00.000Z" };
    if (channel === voiceChannels.create) {
      createCount += 1;
      return { ...structuredClone(work), id: `new-${createCount}`, title: `新讨论 ${createCount}`, messages: [] };
    }
    if (channel === voiceChannels.save) {
      const { base: _base, ...content } = payload;
      return { ...structuredClone(work), ...content, updatedAt: new Date().toISOString() };
    }
    if (channel === voiceChannels.localAgentText) return { text: payload?.kind === "summary" ? "检查实现，然后运行测试。" : "本地回答" };
    if (channel === voiceChannels.localVoices) return [{ id: "custom_0123456789abcdef", label: "我的声音" }];
    if (channel === voiceChannels.codexModels) return { currentModel: "gpt-6-sol", models: [
      { model: "gpt-6-sol", displayName: "GPT-6 Sol", isDefault: true, supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
      { model: "gpt-6-luna", displayName: "GPT-6 Luna", isDefault: false, supportedReasoningEfforts: ["low", "medium", "high"] },
    ] };
    if (channel === voiceChannels.config || channel === voiceChannels.setProvider || channel === voiceChannels.setVoice) {
      if (channel === voiceChannels.setVoice) selectedSubscriptionVoice = payload.voice;
      if (payload?.provider !== "subscription" && channel === voiceChannels.config) return { provider: "api", subscription: { available: true, signedIn: true, plan: "plus" }, voices: [{ id: "marin", label: "Marin" }], selectedVoice: null, defaultVoice: "marin", hasKey: false, keySource: null, liveModel: "gpt-live-1", chatModel: "gpt-5.6-terra" };
      return { provider: "subscription", subscription: { available: true, signedIn: true, plan: "plus" }, voices: [{ id: "cove", label: "Cove" }, { id: "juniper", label: "Juniper" }], selectedVoice: selectedSubscriptionVoice, defaultVoice: "cove", hasKey: false, keySource: null, liveModel: "gpt-live-1", chatModel: "gpt-5.6-terra" };
    }
    if (channel === voiceChannels.chat) return { text: "Codex 回答", sources: [] };
    return undefined;
  });
  const listeners = new Set<(event: VoiceProgressEvent) => void>();
  progressListener = (event) => listeners.forEach((listener) => listener(event));
  window.moshi = { invoke, onLocalVoice: vi.fn(() => () => undefined), onVoiceProgress: vi.fn((listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; }) } as unknown as Window["moshi"];
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function ready(startCall = true): Promise<void> {
  await screen.findByText("v5-local-voice");
  if (!startCall) return;
  const button = screen.getByRole("button", { name: "继续语音通话" });
  await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
  fireEvent.click(button);
  await waitFor(() => expect(clients[0]?.prepare).toHaveBeenCalledWith("vivian", expect.any(Function)));
}

function view(overrides: Partial<React.ComponentProps<typeof VoiceSidebar>> = {}): ReturnType<typeof render> {
  return render(<VoiceSidebar
    visible
    source={{ hostId: "host", sessionId: "session-1", projectPath: "/repo" }}
    onClose={vi.fn()}
    onSendBack={vi.fn()}
    {...overrides}
  />);
}

describe("VoiceSidebar companion controls", () => {
  const key = "moshi-hub.local-voice.settings";
  const saved = () => JSON.parse(localStorage.getItem(key)!);
  const select = (name: string) => screen.getByRole<HTMLSelectElement>("combobox", { name });
  const toggleSettings = () => fireEvent.click(screen.getByRole("button", { name: "语音设置" }));
  const change = (name: string, value: string) => fireEvent.change(select(name), { target: { value } });
  const options = (name: string) => Array.from(select(name).options, (option) => option.value);

  function expectSingleProvider(excluded: RegExp): void {
    const settings = select("通话引擎").closest<HTMLElement>(".local-voice-settings")!;
    expect(settings.querySelectorAll(".local-voice-settings__scroll > section")).toHaveLength(1);
    // The engine menu itself must still offer the other providers.
    expect(within(settings).queryAllByText(excluded, { ignore: "option" })).toHaveLength(0);
    expect(within(settings).queryByText("对话后端")).toBeNull();
    expect(within(settings).queryByRole("combobox", { name: "选择后端" })).toBeNull();
  }

  it("defaults to Gemini Live, routes permission changes from the card and keeps Codex out of Gemini settings", async () => {
    const onChange = vi.fn();
    const onOpenVoiceSettings = vi.fn();
    const { container } = view({ companion: true, approvalControl: { mode: "approve-each", onChange }, onOpenVoiceSettings });
    await screen.findByRole("button", { name: "继续语音通话" });
    const card = container.querySelector<HTMLElement>(".local-voice-composer--card")!;
    expect(card.querySelector(".local-voice-composer__input-row textarea")).toHaveAttribute("placeholder", "输入消息，或开始语音通话…");
    const footer = card.querySelector<HTMLElement>(".local-voice-composer__footer")!;
    expect(footer.querySelector(".local-voice-composer__actions")).toContainElement(screen.getByRole("button", { name: "切换输入方式" }));
    expect(within(footer).getAllByRole("combobox")).toEqual([select("跨会话权限模式"), select("语音引擎")]);
    expect(footer.querySelector(".local-voice-composer__pill--permission")).toHaveAttribute("data-mode", "approve-each");
    expect(options("跨会话权限模式")).toEqual(["approve-each", "read-only", "auto-low-risk", "full-auto"]);
    expect(Array.from(select("跨会话权限模式").options).map((option) => option.textContent)).toEqual(["默认", "只读", "自动", "完全访问"]);
    expect(screen.getByText("语音对话")).toBeVisible();
    expect(screen.queryByText(/全局跨会话/)).toBeNull();
    change("跨会话权限模式", "auto-low-risk");
    expect(onChange).toHaveBeenCalledExactlyOnceWith("auto-low-risk");
    expect(select("语音引擎")).toHaveValue("gemini-live");
    expect(options("语音引擎")).toEqual(["gemini-live", "subscription"]);
    expect(screen.queryByRole("combobox", { name: /快捷切换/ })).toBeNull();

    toggleSettings();
    expect(select("通话引擎")).toHaveValue("gemini-live");
    expect(options("通话引擎")).toEqual(["gemini-live", "subscription"]);
    expectSingleProvider(/Codex|ChatGPT|思考深度|OpenAI|Claude|Ollama|语音输入|语音输出/);
    expect(screen.getByText("gemini-4-live · Kore")).toBeVisible();
    expect(screen.getByText(/Gemini API Key/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "在插件中配置 →" }));
    expect(onOpenVoiceSettings).toHaveBeenCalledExactlyOnceWith();
    fireEvent.click(screen.getByRole("button", { name: "保存设置" }));
    expect(saved()).toMatchObject({ voiceEngine: "local", backend: "ollama", realtimeFrontend: "gemini-live" });
    expect(invoke).not.toHaveBeenCalledWith(voiceChannels.config, expect.anything());
    expect(invoke).not.toHaveBeenCalledWith(voiceChannels.codexModels, expect.anything());
    expect(invoke).not.toHaveBeenCalledWith(voiceChannels.localSpeakerStatus);
  });

  it("sends disconnected Gemini text through its own session including retry and never opens audio", async () => {
    localStorage.setItem(key, JSON.stringify({ realtimeFrontend: "gemini-live", backend: "codex", voiceEngine: "subscription" }));
    const ipc = discussionIpc();
    const fallback = invoke.getMockImplementation() as (channel: string, payload?: unknown) => Promise<unknown>;
    let emit!: (event: GeminiLiveEvent & { sessionId: string }) => void;
    const off = vi.fn();
    window.moshi.onGeminiLiveEvent = (listener) => { emit = listener; return off; };
    let attempt = 0;
    invoke.mockImplementation(async (channel, payload) => {
      if (channel === voiceGeminiChannels.start) {
        const sessionId = String(++attempt);
        if (attempt === 1) emit({ sessionId, type: "error", code: "missing-key", message: "尚未配置 Gemini API 密钥。" });
        else emit({ sessionId, type: "started", model: "gemini-4-live", turnEpoch: 0, resumed: false });
        return { sessionId };
      }
      if (channel === voiceGeminiChannels.sendText) {
        emit({ sessionId: "other", type: "transcript", role: "assistant", text: "wrong", turnEpoch: 0, finished: true });
        emit({ sessionId: "2", type: "transcript", role: "assistant", text: "Gemini ", turnEpoch: 0 });
        emit({ sessionId: "2", type: "usage", usage: {
          sentAudioBytes: 0, receivedAudioBytes: 0, elapsedMs: 100, droppedInputFrames: 0, tokens: { responseTokenCount: 5 },
        } });
        emit({ sessionId: "2", type: "transcript", role: "assistant", text: "answer", turnEpoch: 0 });
        return;
      }
      return fallback(channel, payload);
    });
    view({ companion: true });
    await screen.findByRole("button", { name: "继续语音通话" });
    typeDraft("first");
    expect(screen.getByText(/文字发送至 Gemini Live/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "发送文字" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("尚未配置 Gemini API 密钥");
    fireEvent.click(screen.getByRole("button", { name: "编辑排队消息 1" }));
    typeDraft("新草稿");
    fireEvent.change(screen.getByRole("textbox", { name: "编辑排队消息 1" }), { target: { value: "revised" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await screen.findByText("Gemini answer", {}, { timeout: 2500 });
    expect(invoke).toHaveBeenCalledWith(voiceGeminiChannels.sendText, { sessionId: "2", text: "revised" });
    expect(invoke).toHaveBeenCalledWith(voiceGeminiChannels.stop, { sessionId: "2" });
    expect(off).toHaveBeenCalledTimes(2);
    expect(geminiAudioClients).toHaveLength(0);
    expect(invoke.mock.calls.filter(([channel]) => channel === voiceChannels.save).every(([, payload]) => !payload.queue.length)).toBe(true);
    expect(ipc.stored.get(work.id)?.messages.at(-1)).toMatchObject({ text: "Gemini answer", modelLabel: "Gemini Live" });
    expect(screen.getByRole("textbox", { name: "输入文字参与讨论" })).toHaveValue("新草稿");
    expect(invoke.mock.calls.map(([channel]) => channel)).not.toContain(voiceChannels.chat);
    expect(invoke.mock.calls.map(([channel]) => channel)).not.toContain(voiceChannels.localAgentText);
  });

  it("stops a pending text-only Gemini session and recovers the long unsent draft on unmount", async () => {
    const ipc = discussionIpc();
    const fallback = invoke.getMockImplementation() as (channel: string, payload?: unknown) => Promise<unknown>;
    const off = vi.fn();
    window.moshi.onGeminiLiveEvent = () => off;
    invoke.mockImplementation(async (channel, payload) =>
      channel === voiceGeminiChannels.start ? { sessionId: "pending" } : fallback(channel, payload));
    const { unmount } = view({ companion: true });
    await screen.findByRole("button", { name: "继续语音通话" });
    const unsent = "长消息".repeat(100) + "\nlast line";
    typeDraft(unsent);
    fireEvent.click(screen.getByRole("button", { name: "发送文字" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(voiceGeminiChannels.start, { discussionId: work.id }));
    typeDraft("another draft");
    unmount();
    await waitFor(() => expect(ipc.stored.get(work.id)?.draft).toBe(unsent + "\n\nanother draft"));
    expect(off).toHaveBeenCalledOnce();
    expect(invoke).toHaveBeenCalledWith(voiceGeminiChannels.stop, { sessionId: "pending" });
    expect(invoke.mock.calls.map(([channel]) => channel)).not.toContain(voiceChannels.chat);
  });

  it("keeps a failed Gemini turn with its original route and removes just its error", async () => {
    view({ companion: true });
    await screen.findByRole("button", { name: "继续语音通话" });
    typeDraft("first");
    fireEvent.click(screen.getByRole("button", { name: "发送文字" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Gemini Live");
    change("语音引擎", "subscription");
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Gemini Live");
    fireEvent.click(screen.getByRole("button", { name: "撤销排队消息 1" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(invoke.mock.calls.map(([channel]) => channel)).not.toContain(voiceChannels.chat);
  });

  it("does not use the subscription for disconnected OpenAI API messages", async () => {
    localStorage.setItem(key, JSON.stringify({ realtimeFrontend: "openai-api", backend: "codex" }));
    view({ companion: true });
    await screen.findByRole("button", { name: "继续语音通话" });
    typeDraft("OpenAI question");
    fireEvent.click(screen.getByRole("button", { name: "发送文字" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(voiceChannels.chat, expect.objectContaining({ provider: "api" })));
    expect(invoke).not.toHaveBeenCalledWith(voiceChannels.chat, expect.objectContaining({ provider: "subscription" }));
  });

  it("retains multiline text, sends one complete turn beyond the shared queue limit, and explains overflow", async () => {
    const ipc = discussionIpc();
    view();
    await ready(false);
    const draft = screen.getByRole("textbox", { name: "输入文字参与讨论" });
    const text = "前文".repeat(130) + "\nTRACK-C";
    typeDraft(text);
    expect(draft).toHaveValue(text);
    expect(screen.getByText(`${text.length}/4000`)).toBeVisible();
    fireEvent.keyDown(draft, { key: "Enter", shiftKey: true });
    fireEvent.keyDown(draft, { key: "Enter", isComposing: true });
    expect(invoke.mock.calls.filter(([channel]) => channel === voiceChannels.localAgentText)).toHaveLength(0);
    fireEvent.keyDown(draft, { key: "Enter" });
    await screen.findByText("本地回答");
    const turns = invoke.mock.calls.filter(([channel]) => channel === voiceChannels.localAgentText);
    expect(turns).toHaveLength(1);
    expect(turns[0][1].messages.at(-1).text).toBe(text);
    expect(ipc.stored.get(work.id)?.messages.at(-2)?.text).toBe(text);
    typeDraft("x".repeat(4001));
    expect(draft).toHaveValue("x".repeat(4001));
    expect(screen.getByText(/消息过长/)).toBeVisible();
    expect(screen.getByRole("button", { name: "发送文字" })).toBeDisabled();
  });

  it("gates every Codex catalog request on freshly confirmed sign-in", async () => {
    const fallback = invoke.getMockImplementation() as (channel: string, payload?: unknown) => Promise<unknown>;
    let signedIn = false;
    invoke.mockImplementation(async (channel, payload) => {
      if (channel === voiceChannels.config && !signedIn) return { subscription: { signedIn: false } };
      return fallback(channel, payload);
    });
    localStorage.setItem(key, JSON.stringify({ voiceEngine: "subscription" }));
    view({ companion: true });
    await screen.findByRole("button", { name: "继续语音通话" });
    change("语音引擎", "gemini-live");
    change("语音引擎", "subscription");
    toggleSettings();
    await screen.findByText("尚未登录 ChatGPT");
    fireEvent.click(screen.getByRole("button", { name: "刷新状态" }));
    await screen.findByText("尚未登录 ChatGPT");
    expect(screen.getByRole("button", { name: "刷新模型列表" })).toBeDisabled();
    toggleSettings();
    toggleSettings();
    await screen.findByText("尚未登录 ChatGPT");
    expect(invoke.mock.calls.map(([channel]) => channel)).not.toContain(voiceChannels.codexModels);
    signedIn = true;
    fireEvent.click(screen.getByRole("button", { name: "刷新状态" }));
    await screen.findByRole("option", { name: "GPT-6 Luna · gpt-6-luna" });
    expect(invoke.mock.calls.filter(([channel]) => channel === voiceChannels.codexModels)).toHaveLength(1);
    signedIn = false;
    toggleSettings();
    toggleSettings();
    await screen.findByText("尚未登录 ChatGPT");
    expect(invoke.mock.calls.filter(([channel]) => channel === voiceChannels.codexModels)).toHaveLength(1);
  });

  it("loads Codex models in live view and immediately saves, publishes and uses the quick selections", async () => {
    view({ companion: true, approvalControl: { mode: "read-only", onChange: vi.fn() } });
    await screen.findByRole("button", { name: "继续语音通话" });
    const published = vi.fn();
    const unsubscribe = subscribeVoiceSettings(published);
    try {
      change("语音引擎", "subscription");
      expect(saved()).toMatchObject({ voiceEngine: "subscription", backend: "codex" });
      expect(saved()).not.toHaveProperty("realtimeFrontend");
      expect(select("语音引擎")).toHaveDisplayValue("Codex");
      expect(select("跨会话权限模式")).toHaveValue("read-only");
      expect(select("快捷切换 Codex 模型")).toHaveDisplayValue("跟随默认");
      await waitFor(() => expect(options("快捷切换 Codex 模型")).toEqual(["", "gpt-6-sol", "gpt-6-luna"]));
      expect(invoke).toHaveBeenCalledWith(voiceChannels.codexModels, { id: work.id });
      change("快捷切换思考深度", "ultra");
      expect(saved().reasoningEffort).toBe("ultra");
      change("快捷切换 Codex 模型", "gpt-6-luna");
      expect(saved()).toMatchObject({ codexModel: "gpt-6-luna", reasoningEffort: "auto" });
      expect(options("快捷切换思考深度")).toEqual(["auto", "low", "medium", "high"]);
      change("快捷切换思考深度", "high");
      expect(saved().reasoningEffort).toBe("high");
      expect(published).toHaveBeenCalledTimes(4);
      expect(published).toHaveBeenLastCalledWith(expect.objectContaining({ settings: expect.objectContaining(saved()) }));
    } finally {
      unsubscribe();
    }
    fireEvent.click(screen.getByRole("button", { name: "继续语音通话" }));
    await waitFor(() => expect(subscriptionClients[0]?.start).toHaveBeenCalledWith(work.id, expect.any(Array),
      "subscription", expect.objectContaining({ codexModel: "gpt-6-luna", reasoningEffort: "high" })));
    expect(liveKitClients[0].start).not.toHaveBeenCalled();
    change("语音引擎", "gemini-live");
    expect(saved()).toMatchObject({ voiceEngine: "local", realtimeFrontend: "gemini-live" });
    expect(screen.queryByRole("combobox", { name: /快捷切换/ })).toBeNull();
    expect(subscriptionClients[0].stop).not.toHaveBeenCalled();
    toggleSettings();
    expectSingleProvider(/Codex|ChatGPT|思考深度/);
  });

  it("switches a legacy mixed Gemini preference to one unified Codex settings card and back", async () => {
    localStorage.setItem(key, JSON.stringify({ voiceEngine: "subscription", realtimeFrontend: "gemini-live", backend: "codex" }));
    view({ companion: true, approvalControl: { mode: "full-auto", onChange: vi.fn() } });
    await screen.findByRole("button", { name: "继续语音通话" });
    toggleSettings();
    expectSingleProvider(/Codex|ChatGPT|思考深度/);
    change("通话引擎", "subscription");
    expect(await screen.findByText(/ChatGPT 已登录/)).toBeVisible();
    expectSingleProvider(/Gemini|OpenAI|Claude|Ollama|语音输入|语音输出/);
    expect(select("Codex 音色")).toBeEnabled();
    expect(screen.getByRole("button", { name: "试听音色" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "刷新状态" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "刷新模型列表" })).toBeEnabled();
    expect(options("Codex 模型")).toContain("gpt-6-luna");
    expect(options("思考深度")).toContain("ultra");
    fireEvent.click(screen.getByRole("button", { name: "保存设置" }));
    toggleSettings();
    expect(select("跨会话权限模式")).toHaveValue("full-auto");
    expect(select("语音引擎")).toHaveValue("subscription");
    expect(select("快捷切换 Codex 模型")).toBeVisible();
    expect(select("快捷切换思考深度")).toBeVisible();
    toggleSettings();
    change("通话引擎", "gemini-live");
    expectSingleProvider(/Codex|ChatGPT|思考深度/);
    fireEvent.click(screen.getByRole("button", { name: "保存设置" }));
    expect(saved()).toMatchObject({ voiceEngine: "local", realtimeFrontend: "gemini-live" });
  });

  it("keeps a disabled saved Gemini selection without falling through to a different call engine", async () => {
    localStorage.setItem(key, JSON.stringify({ voiceEngine: "subscription", realtimeFrontend: "gemini-live" }));
    const fallback = invoke.getMockImplementation() as (channel: string, payload?: unknown) => Promise<unknown>;
    invoke.mockImplementation((channel, payload) => channel === voiceFeatureChannels.get
      ? Promise.resolve({ ...defaultVoiceFeatureSettings, geminiLiveEnabled: false })
      : fallback(channel, payload));
    view({ companion: true });
    fireEvent.click(await screen.findByRole("button", { name: "继续语音通话" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Gemini Live 已关闭");
    expect(select("语音引擎")).toHaveValue("gemini-live");
    expect(liveKitClients[0].start).not.toHaveBeenCalled();
    expect(subscriptionClients).toHaveLength(0);
    change("语音引擎", "subscription");
    expect(options("语音引擎")).toEqual(["subscription"]);
    await waitFor(() => expect(select("快捷切换思考深度")).toBeEnabled());
  });

  it("repairs an unsupported saved effort and keeps unsaved model edits separate from quick changes", async () => {
    localStorage.setItem(key, JSON.stringify({ voiceEngine: "subscription", codexModel: "gpt-6-luna", reasoningEffort: "ultra" }));
    view({ companion: true });
    await waitFor(() => expect(saved().reasoningEffort).toBe("auto"));
    expect(select("快捷切换思考深度")).toHaveValue("auto");
    toggleSettings();
    change("Codex 模型", "gpt-6-sol");
    toggleSettings();
    expect(select("快捷切换 Codex 模型")).toHaveValue("gpt-6-luna");
    change("快捷切换思考深度", "high");
    expect(saved()).toMatchObject({ codexModel: "gpt-6-luna", reasoningEffort: "high" });
    toggleSettings();
    expect(select("Codex 模型")).toHaveValue("gpt-6-sol");
    expect(select("思考深度")).toHaveValue("high");
    await screen.findByText(/ChatGPT 已登录/);
  });

  it("adds only the permission pill when a regular sidebar receives approvalControl", async () => {
    const { container } = view({ approvalControl: { mode: "read-only", onChange: vi.fn() } });
    await ready(false);
    const card = container.querySelector<HTMLElement>(".local-voice-composer--card")!;
    expect(within(card).getAllByRole("combobox")).toEqual([select("跨会话权限模式")]);
    toggleSettings();
    expect(options("通话引擎")).toEqual(["gemini-live", "openai-api", "subscription", "local"]);
  });

  it.each(["local", "openai-api"])("keeps a saved %s available only until the companion switches providers", async (engine) => {
    localStorage.setItem(key, JSON.stringify({ voiceEngine: "local", realtimeFrontend: engine === "local" ? undefined : engine, backend: "codex" }));
    view({ companion: true });
    await screen.findByRole("button", { name: "继续语音通话" });
    expect(select("语音引擎")).toHaveValue(engine);
    expect(screen.queryByRole("combobox", { name: /快捷切换/ })).toBeNull();
    toggleSettings();
    expect(select("通话引擎")).toHaveValue(engine);
    if (engine === "openai-api") {
      expectSingleProvider(/Gemini|Codex|ChatGPT|Ollama|Claude/);
      expect(screen.getByLabelText("OpenAI API Key")).toBeVisible();
      expect(screen.getByRole("button", { name: "保存 Key" })).toBeDisabled();
      expect(select("思考深度")).toBeEnabled();
      expect(invoke).not.toHaveBeenCalledWith(voiceChannels.codexModels, expect.anything());
    } else {
      expect(select("选择后端")).toHaveValue("codex");
      expect(select("角色音色")).toBeVisible();
    }
    toggleSettings();
    change("语音引擎", "gemini-live");
    expect(options("语音引擎")).toEqual(["gemini-live", "subscription"]);
    toggleSettings();
    expect(options("通话引擎")).toEqual(["gemini-live", "subscription"]);
  });
});

describe("VoiceSidebar realtime extensions", () => {
  it("shows Gemini Live only after the feature switch is enabled", async () => {
    const fallback = invoke.getMockImplementation() as (channel: string, payload?: unknown) => Promise<unknown>;
    const disabledGemini = { ...defaultVoiceFeatureSettings, geminiLiveEnabled: false };
    invoke.mockImplementation(async (channel, payload) => {
      if (channel === voiceFeatureChannels.get) return disabledGemini;
      if (channel === voiceFeatureChannels.set) return { ...disabledGemini, ...payload };
      return fallback(channel, payload);
    });
    view();
    await ready(false);
    fireEvent.click(screen.getByRole("button", { name: "语音设置" }));
    await waitFor(() => expect(screen.queryByRole("option", { name: "Gemini Live" })).toBeNull());
    await act(async () => { await updateVoiceFeatureSettings({ geminiLiveEnabled: true }); });
    expect(await screen.findByRole("option", { name: "Gemini Live" })).toBeTruthy();
    expect(invoke).toHaveBeenCalledWith(voiceFeatureChannels.set, { geminiLiveEnabled: true });
  });

  it("keeps call settings and links to the plugin for permissions and runtime management", async () => {
    const fallback = invoke.getMockImplementation() as (channel: string, payload?: unknown) => Promise<unknown>;
    invoke.mockImplementation(async (channel, payload) => channel === voiceFeatureChannels.get
      ? { ...defaultVoiceFeatureSettings, geminiLiveEnabled: true, crossSessionReadEnabled: false, writeActionsEnabled: true }
      : fallback(channel, payload));
    const onOpenVoiceSettings = vi.fn();
    view({ onOpenVoiceSettings });
    await ready(false);
    expect(screen.queryByRole("button", { name: "在插件中配置 →" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "语音设置" }));
    expect(screen.getByRole("combobox", { name: "通话引擎" })).toBeTruthy();
    expect(screen.getByRole("combobox", { name: "角色音色" })).toBeTruthy();
    expect(screen.getByRole("combobox", { name: "思考深度" })).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "本地模型名称" })).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "语音识别常用词" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "权限、跨会话授权与本地运行时" })).toBeTruthy();
    expect(await screen.findByText("Gemini Live 已开启 · 跨会话只读 已关闭 · 动作写操作 已开启")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "语音功能与权限" })).toBeNull();
    expect(screen.queryByRole("switch", { name: "Gemini Live（灰度）" })).toBeNull();
    expect(screen.queryByRole("region", { name: /本地语音运行时/u })).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith(voiceRuntimeChannels.status);

    fireEvent.click(screen.getByRole("button", { name: "在插件中配置 →" }));
    expect(onOpenVoiceSettings).toHaveBeenCalledExactlyOnceWith();
  });

  it("attaches the Gemini port, appends transcript deltas, handles interruption and hangs up", async () => {
    let emitPort!: (event: { sessionId: string; port: MessagePort }) => void;
    let emitEvent!: (event: GeminiLiveEvent & { sessionId: string }) => void;
    const offPort = vi.fn();
    const offEvent = vi.fn();
    window.moshi.onGeminiLivePort = (listener) => { emitPort = listener; return offPort; };
    window.moshi.onGeminiLiveEvent = (listener) => { emitEvent = listener; return offEvent; };
    const port = { close: vi.fn() } as unknown as MessagePort;
    const fallback = invoke.getMockImplementation() as (channel: string, payload?: unknown) => Promise<unknown>;
    const sessionId = "gemini-session-from-main";
    invoke.mockImplementation(async (channel, payload) => {
      if (channel === voiceFeatureChannels.get) return { ...defaultVoiceFeatureSettings, geminiLiveEnabled: true };
      if (channel === voiceGeminiChannels.start) {
        emitPort({ sessionId, port });
        emitEvent({ sessionId, type: "started", model: "gemini-4-live", turnEpoch: 0, resumed: false });
        return { sessionId };
      }
      return fallback(channel, payload);
    });

    view();
    await ready(false);
    fireEvent.click(screen.getByRole("button", { name: "语音设置" }));
    await screen.findByRole("option", { name: "Gemini Live" });
    fireEvent.change(screen.getByRole("combobox", { name: "通话引擎" }), { target: { value: "gemini-live" } });
    fireEvent.click(screen.getByRole("button", { name: "保存设置" }));
    fireEvent.click(screen.getByRole("button", { name: "语音设置" }));
    fireEvent.click(screen.getByRole("button", { name: "继续语音通话" }));
    await screen.findByText("Gemini Live · 正在聆听");
    expect(invoke).toHaveBeenCalledWith(voiceGeminiChannels.start, { discussionId: work.id });
    expect(geminiAudioClients[0].options.port).toBe(port);
    expect(geminiAudioClients[0].start).toHaveBeenCalledOnce();
    expect(liveKitClients[0].start).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "切换输入方式" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "文字发送" }));
    typeDraft("发送给 Gemini");
    fireEvent.click(screen.getByRole("button", { name: "发送文字" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(voiceGeminiChannels.sendText, { sessionId, text: "发送给 Gemini" }));

    act(() => {
      emitEvent({ sessionId, type: "transcript", role: "user", text: "实时", turnEpoch: 0 });
      emitEvent({ sessionId, type: "transcript", role: "user", text: "转写", turnEpoch: 0, finished: true });
      emitEvent({ sessionId, type: "transcript", role: "assistant", text: "未完成回答", turnEpoch: 0 });
    });
    expect(screen.getByText("实时转写")).toBeTruthy();
    expect(screen.getByText("未完成回答")).toBeTruthy();
    act(() => {
      emitEvent({ sessionId, type: "interrupted", turnEpoch: 1 });
      emitEvent({ sessionId, type: "transcript", role: "assistant", text: "上一轮残留", turnEpoch: 0 });
      emitEvent({ sessionId: "other", type: "transcript", role: "user", text: "其他会话", turnEpoch: 1 });
    });
    expect(screen.queryByText("未完成回答")).toBeNull();
    expect(screen.queryByText("上一轮残留")).toBeNull();
    expect(screen.queryByText("其他会话")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "结束通话" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(voiceGeminiChannels.stop, { sessionId }));
    expect(geminiAudioClients[0].dispose).toHaveBeenCalledOnce();
    expect(offEvent).toHaveBeenCalledOnce();
    expect(offPort).toHaveBeenCalledOnce();
    expect(screen.getByText("实时转写")).toBeTruthy();
  });

  it("lists pending tasks in approve-each mode and submits each decision once", async () => {
    const proposal: ActionProposal = {
      id: "proposal-1", sessionId: work.id, action: "create_task",
      target: { kind: "board", id: "board" }, targetDisplayName: "项目任务板",
      params: { title: "补充语音测试" }, paramsHash: "hash", targetVersion: "1", level: "L2",
      neverAlwaysAllow: false, sourceAttribution: [], tainted: false, createdAt: Date.now(),
      expiresAt: Date.now() + 60_000, idempotencyKey: "key",
    };
    const next = { ...proposal, id: "proposal-2", params: { title: "取消测试任务" } };
    let push!: (proposals: unknown[]) => void;
    const off = vi.fn();
    window.moshi.onVoiceActionChanged = (listener) => { push = listener; return off; };
    let pending = [proposal, { ...proposal, sessionId: "other", params: { title: "其他讨论任务" } }];
    const fallback = invoke.getMockImplementation() as (channel: string, payload?: unknown) => Promise<unknown>;
    invoke.mockImplementation(async (channel, payload) => {
      if (channel === voiceFeatureChannels.get) return { ...defaultVoiceFeatureSettings, actionApprovalMode: "approve-each" };
      if (channel === voiceActionChannels.listProposals) return pending;
      if (channel === voiceActionChannels.approve || channel === voiceActionChannels.decline) {
        pending = pending.filter((item) => item.id !== payload.proposalId);
        return;
      }
      return fallback(channel, payload);
    });

    const sidebar = view();
    expect(await screen.findByText("补充语音测试")).toBeTruthy();
    expect(screen.queryByText("其他讨论任务")).toBeNull();
    const approve = screen.getByRole("button", { name: "允许一次" });
    fireEvent.click(approve);
    fireEvent.click(approve);
    await waitFor(() => expect(screen.queryByText("补充语音测试")).toBeNull());
    expect(invoke.mock.calls.filter(([channel]) => channel === voiceActionChannels.approve)).toEqual([
      [voiceActionChannels.approve, { proposalId: proposal.id, paramsHash: "hash" }],
    ]);
    act(() => { pending = [next]; push(pending); });
    expect(screen.getByText("取消测试任务")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
    await waitFor(() => expect(screen.queryByText("取消测试任务")).toBeNull());
    expect(invoke).toHaveBeenCalledWith(voiceActionChannels.decline, { proposalId: next.id, paramsHash: "hash" });
    expect(invoke.mock.calls.filter(([channel]) => channel === voiceActionChannels.listProposals)).toHaveLength(3);
    sidebar.unmount();
    expect(off).toHaveBeenCalledOnce();
  });
});

describe("VoiceSidebar", () => {
  it.each([
    ["zh-CN", "历史讨论", "语音设置", "收起侧栏", "返回讨论"],
    ["en", "Discussion history", "Voice settings", "Collapse sidebar", "Back to discussion"],
  ] as const)("uses concise %s hover hints and localized accessible names", async (language, history, settings, collapse, back) => {
    view({ language });
    await ready(false);
    expect(screen.getByRole("button", { name: history }).getAttribute("data-tooltip")).toBe(history);
    expect(screen.getByRole("button", { name: settings }).getAttribute("data-tooltip")).toBe(settings);
    expect(screen.getByRole("button", { name: collapse }).getAttribute("data-tooltip")).toBe(collapse);
    fireEvent.click(screen.getByRole("button", { name: history }));
    expect(screen.getByRole("button", { name: history }).getAttribute("data-tooltip")).toBe(back);
  });

  it("forwards the matching early speech while preserving the later complete response", async () => {
    const baseInvoke = invoke.getMockImplementation() as (channel: string, payload?: unknown) => Promise<unknown>;
    let finish!: (answer: { text: string; speech: string }) => void;
    let requestId = "";
    invoke.mockImplementation((channel, payload) => {
      if (channel !== voiceChannels.localAgentText) return baseInvoke(channel, payload);
      requestId = payload.requestId;
      return new Promise((resolve) => { finish = resolve; });
    });
    view();
    await ready();
    const options = liveKitClients[0].start.mock.calls[0][0];
    const onSpeech = vi.fn(async () => undefined);
    let result!: Promise<unknown>;
    act(() => { result = options.onReply({ messages: [{ role: "user", text: "解释一下" }] }, onSpeech); });
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    act(() => progressListener?.({ requestId: "old-turn", text: "", speech: "旧回答" }));
    expect(onSpeech).not.toHaveBeenCalled();
    act(() => progressListener?.({ requestId, text: "正在补充文字", speech: "先讲结论。" }));
    expect(onSpeech).toHaveBeenCalledExactlyOnceWith("先讲结论。");
    expect(screen.queryByText("完整分析尚待验证。")).toBeNull();
    await act(async () => {
      finish({ text: "完整分析尚待验证。", speech: "先讲结论。" });
      await result;
    });
    await screen.findByText("完整分析尚待验证。");
    act(() => progressListener?.({ requestId, text: "", speech: "迟到重复" }));
    expect(onSpeech).toHaveBeenCalledTimes(1);
  });
  it("keeps the full reply on screen while speaking only its conversational conclusion", async () => {
    const baseInvoke = invoke.getMockImplementation() as (channel: string, payload?: unknown) => Promise<unknown>;
    const full = "## 完整架构\n\n规划层决定执行路径，执行层处理数据。\n\n最后的风险：尚未验证远端。";
    const speech = "架构分为规划和执行两层。远端还没验证，这是下一步需要确认的。";
    invoke.mockImplementation((channel: string, payload?: any) => channel === voiceChannels.localAgentText
      ? Promise.resolve({ text: full, speech }) : baseInvoke(channel, payload));
    view();
    await ready();
    const options = liveKitClients[0].start.mock.calls[0][0];
    let reply: unknown;
    await act(async () => { reply = await options.onReply({ messages: [{ role: "user", text: "架构是什么样" }] }); });
    expect(reply).toEqual({ text: full, speech });
    await screen.findByRole("heading", { name: "完整架构" });
    expect(screen.getByText("最后的风险：尚未验证远端。")).toBeTruthy();
    await act(async () => options.onTranscript({ id: "short-spoken", role: "assistant", text: speech, final: true, startMs: 1, endMs: 2 }));
    expect(screen.queryByText(speech)).toBeNull();
    expect(screen.getByRole("heading", { name: "完整架构" })).toBeTruthy();
  });
  it("reads new terminal output on the next voice turn without restarting the discussion", async () => {
    let output = "old build failed";
    const reader = vi.fn(() => ({ terminalSnapshot: output, sessionRuntimeState: "working" as const }));
    view({ readTerminalContext: reader });
    await ready();
    const options = liveKitClients[0].start.mock.calls[0][0];
    output = "new build passed";
    await act(async () => { await options.onReply({ messages: [{ role: "user", text: "看看终端的新结果" }] }); });
    expect(reader).toHaveBeenLastCalledWith(expect.objectContaining({ hostId: "host", sessionId: "session-1" }));
    expect(invoke).toHaveBeenCalledWith(voiceChannels.localAgentText, expect.objectContaining({
      discussionId: "work", context: expect.objectContaining({ terminalSnapshot: "new build passed" }),
      messages: expect.arrayContaining([expect.objectContaining({ text: "下一步做什么？" })]),
    }));
    expect(createCount).toBe(0);
    expect(liveKitClients[0].start).toHaveBeenCalledTimes(1);
  });
  it("does not re-render the sidebar when a terminal read only brings a new capture time", async () => {
    const baseInvoke = invoke.getMockImplementation() as (channel: string, payload?: unknown) => Promise<unknown>;
    let reads = 0;
    invoke.mockImplementation(async (channel, payload) => {
      const value = await baseInvoke(channel, payload);
      if (channel !== voiceChannels.refreshContext) return value;
      reads += 1;
      return { ...(value as object), capturedAt: new Date(Date.UTC(2026, 9, 9, 4, 0, reads)).toISOString() };
    });
    let commits = 0;
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<Profiler id="voice" onRender={() => { commits += 1; }}>
      <VoiceSidebar visible source={{ hostId: "host", sessionId: "session-1", projectPath: "/repo" }} onClose={vi.fn()} onSendBack={vi.fn()}
        readTerminalContext={() => ({ terminalSnapshot: "build ok", sessionRuntimeState: "working" as const })} />
    </Profiler>);
    try {
      await ready(false);
      await waitFor(() => expect(reads).toBeGreaterThan(0));
      // One warm-up interval lets the first read land and any one-off timers settle.
      await act(async () => { await vi.advanceTimersByTimeAsync(1_600); });
      const [readsBefore, commitsBefore] = [reads, commits];
      for (let tick = 0; tick < 4; tick += 1) await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
      expect(reads - readsBefore).toBe(4);
      expect(commits - commitsBefore).toBe(0);
    } finally { vi.useRealTimers(); }
  });
  it("keeps reading the terminal on its interval while an answer reports progress, not on every progress line", async () => {
    const baseInvoke = invoke.getMockImplementation() as (channel: string, payload?: unknown) => Promise<unknown>;
    let requestId = "";
    invoke.mockImplementation((channel, payload) => {
      if (channel !== voiceChannels.localAgentText) return baseInvoke(channel, payload);
      requestId = payload.requestId;
      return new Promise(() => undefined);
    });
    view({ readTerminalContext: () => ({ terminalSnapshot: "build ok", sessionRuntimeState: "working" as const }) });
    await ready();
    const options = liveKitClients[0].start.mock.calls[0][0];
    act(() => { void options.onReply({ messages: [{ role: "user", text: "进展如何" }] }); });
    await waitFor(() => expect(requestId).not.toBe(""));
    const reads = (): number => invoke.mock.calls.filter(([channel]) => channel === voiceChannels.refreshContext).length;
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    const before = reads();
    for (const text of ["正在读取终端最新输出", "调用工具 list_tasks", "调用工具 open_documents", "正在组织回答", "正在校对"]) {
      await act(async () => {
        progressListener?.({ requestId, text });
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }
    expect(reads() - before).toBe(0);
  });
  it("answers a voice turn with the documents open now, not those open when the call started", async () => {
    const before = [{ path: "/repo/old.ts", kind: "file" as const, active: true }];
    const now = [{ path: "/repo/new.ts", kind: "file" as const, active: true }];
    const { rerender } = view({ openDocuments: before });
    await ready();
    const options = liveKitClients[0].start.mock.calls[0][0];
    rerender(<VoiceSidebar visible source={{ hostId: "host", sessionId: "session-1", projectPath: "/repo" }} onClose={vi.fn()} onSendBack={vi.fn()} openDocuments={now} />);
    await act(async () => { await options.onReply({ messages: [{ role: "user", text: "看看现在打开的文件" }] }); });
    expect(invoke.mock.calls.filter(([channel]) => channel === voiceChannels.localAgentText).at(-1)?.[1]).toEqual(expect.objectContaining({ openDocuments: now }));
  });

  it("refreshes queued text at execution time and preserves a newer draft", async () => {
    let output = "old result";
    view({ readTerminalContext: () => ({ terminalSnapshot: output, sessionRuntimeState: "working" }) });
    await ready(false);
    fireEvent.click(screen.getByRole("button", { name: "切换输入方式" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "文字发送" }));
    output = "terminal finished with new result";
    fireEvent.change(screen.getByRole("textbox", { name: "输入文字参与讨论" }), { target: { value: "读取新结果" } });
    fireEvent.click(screen.getByRole("button", { name: "发送文字" }));
    fireEvent.change(screen.getByRole("textbox", { name: "输入文字参与讨论" }), { target: { value: "next draft" } });
    await screen.findByText("本地回答");
    expect(invoke).toHaveBeenCalledWith(voiceChannels.localAgentText, expect.objectContaining({ context: expect.objectContaining({ terminalSnapshot: output }) }));
    expect((screen.getByRole("textbox", { name: "输入文字参与讨论" }) as HTMLTextAreaElement).value).toBe("next draft");
  });

  it("keeps a live subscription's terminal context synchronized without starting a new turn", async () => {
    localStorage.setItem("moshi-hub.local-voice.settings", JSON.stringify({ voiceEngine: "subscription", backend: "codex", voice: "vivian" }));
    let output: string | undefined = "before execution";
    view({ readTerminalContext: () => ({ terminalSnapshot: output, sessionRuntimeState: output ? "working" : "disconnected" }) });
    await ready(false);
    expect(screen.getByText("项目 · /repo")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "继续语音通话" }));
    await waitFor(() => expect(subscriptionClients[0]?.start).toHaveBeenCalled());
    output = "after execution";
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(voiceChannels.refreshContext, { id: "work", source: { hostId: "host", sessionId: "session-1", terminalSnapshot: output, sessionRuntimeState: "working" } }), { timeout: 2500 });
    output = undefined;
    fireEvent.click(screen.getByRole("button", { name: "刷新终端内容" }));
    await screen.findByText("终端未连接，当前保留的是旧快照");
    expect(invoke).toHaveBeenCalledWith(voiceChannels.refreshContext, { id: "work", source: { hostId: "host", sessionId: "session-1", terminalSnapshot: undefined, sessionRuntimeState: "disconnected", refreshProjectPath: true } });
    expect(subscriptionClients[0].start).toHaveBeenCalledTimes(1);
    expect(subscriptionClients[0].sendText).not.toHaveBeenCalled();
    expect(screen.getByText("下一步做什么？")).toBeTruthy();
  });

  it("restores each terminal session's active voice discussion after switching away and back", async () => {
    const sourceA = { hostId: "host", sessionId: "session-1", sessionName: "v5-local-voice", projectPath: "/repo" };
    const sourceB = { hostId: "host", sessionId: "session-2", sessionName: "another-session", projectPath: "/other" };
    const saved = [structuredClone(work)];
    const baseInvoke = invoke.getMockImplementation() as (channel: string, payload?: unknown) => Promise<unknown>;
    invoke.mockImplementation((channel: string, payload?: any) => {
      if (channel === voiceChannels.list) return Promise.resolve(structuredClone(saved));
      if (channel === voiceChannels.create) {
        createCount += 1;
        const discussion = { ...structuredClone(work), id: `new-${createCount}`, title: `新讨论 ${createCount}`,
          context: { ...structuredClone(work.context), source: payload.source, projectPath: payload.source?.projectPath }, messages: [] };
        saved.unshift(discussion);
        return Promise.resolve(structuredClone(discussion));
      }
      return baseInvoke(channel, payload);
    });
    const scoped = (source: typeof sourceA) => <VoiceSidebar key={`${source.hostId}:${source.sessionId}`} visible source={source} onClose={vi.fn()} onSendBack={vi.fn()} />;
    const { rerender } = render(scoped(sourceA));
    await screen.findByText("下一步做什么？");
    fireEvent.click(screen.getByRole("button", { name: "新建语音讨论" }));
    await waitFor(() => expect(createCount).toBe(1));
    expect(screen.queryByText("下一步做什么？")).toBeNull();

    rerender(scoped(sourceB));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(voiceChannels.create, { source: sourceB }));
    await screen.findByText("another-session");
    rerender(scoped(sourceA));
    await screen.findByText("v5-local-voice");
    expect(screen.queryByText("下一步做什么？")).toBeNull();
    expect(createCount).toBe(2);
    rerender(scoped(sourceB));
    await screen.findByText("another-session");
    expect(createCount).toBe(2);
  });

  it("cancels an active queued request when its terminal voice view is actually removed", async () => {
    const sourceA = { hostId: "host", sessionId: "session-1", projectPath: "/repo" };
    const sourceB = { hostId: "host", sessionId: "session-2", projectPath: "/other" };
    const baseInvoke = invoke.getMockImplementation() as (channel: string, payload?: unknown) => Promise<unknown>;
    invoke.mockImplementation((channel: string, payload?: any) =>
      channel === voiceChannels.localAgentText ? new Promise(() => undefined) : baseInvoke(channel, payload));
    const scoped = (source: typeof sourceA) => <VoiceSidebar key={`${source.hostId}:${source.sessionId}`} visible source={source} onClose={vi.fn()} onSendBack={vi.fn()} />;
    const { rerender } = render(scoped(sourceA));
    await screen.findByText("下一步做什么？");
    fireEvent.click(screen.getByRole("button", { name: "切换输入方式" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "文字发送" }));
    fireEvent.change(screen.getByRole("textbox", { name: "输入文字参与讨论" }), { target: { value: "检查项目" } });
    fireEvent.click(screen.getByRole("button", { name: "发送文字" }));
    await screen.findByRole("button", { name: "停止排队消息 1" });
    rerender(scoped(sourceB));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(voiceChannels.localCancel, expect.objectContaining({ requestId: expect.any(String) })));
    await waitFor(() => expect(invoke.mock.calls.some(([channel, payload]) => channel === voiceChannels.save
      && payload?.id === "work" && payload?.queue?.[0]?.status === "failed"
      && payload?.queue?.[0]?.text === "检查项目")).toBe(true));
  });

  it("starts the next call with saved settings, not unsaved edits", async () => {
    view();
    await ready(false);
    fireEvent.click(screen.getByRole("button", { name: "语音设置" }));
    fireEvent.change(screen.getByRole("combobox", { name: "通话引擎" }), { target: { value: "subscription" } });
    fireEvent.click(screen.getByRole("button", { name: "语音设置" }));
    fireEvent.click(screen.getByRole("button", { name: "继续语音通话" }));
    await waitFor(() => expect(liveKitClients[0]?.start).toHaveBeenCalled());
    expect(subscriptionClients).toHaveLength(0);
    expect(localStorage.getItem("moshi-hub.local-voice.settings")).toBeNull();
  });

  it("shows Codex subscription voices, saves a selection and previews it", async () => {
    view();
    await ready(false);
    fireEvent.click(screen.getByRole("button", { name: "语音设置" }));
    fireEvent.change(screen.getByRole("combobox", { name: "通话引擎" }), { target: { value: "subscription" } });
    const voice = await screen.findByRole("combobox", { name: "Codex 音色" });
    await waitFor(() => expect((voice as HTMLSelectElement).disabled).toBe(false));
    expect(screen.getByRole("option", { name: "Juniper" })).toBeTruthy();
    fireEvent.change(voice, { target: { value: "juniper" } });
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(voiceChannels.setVoice, { provider: "subscription", voice: "juniper" }));
    await waitFor(() => expect((voice as HTMLSelectElement).value).toBe("juniper"));
    fireEvent.click(screen.getByRole("button", { name: "试听音色" }));
    await waitFor(() => expect(auditions[0]?.start).toHaveBeenCalledWith("juniper"));
    fireEvent.click(screen.getByRole("button", { name: /停止试听/ }));
    await waitFor(() => expect(auditions[0]?.stop).toHaveBeenCalled());
    expect(invoke).toHaveBeenCalledWith(voiceChannels.config, { provider: "subscription" });
  });

  it("plays the preview again on the first click after the last one finished on its own", async () => {
    view();
    await ready(false);
    fireEvent.click(screen.getByRole("button", { name: "语音设置" }));
    fireEvent.change(screen.getByRole("combobox", { name: "通话引擎" }), { target: { value: "subscription" } });
    const voice = await screen.findByRole("combobox", { name: "Codex 音色" });
    await waitFor(() => expect((voice as HTMLSelectElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "试听音色" }));
    await waitFor(() => expect(auditions[0]?.start).toHaveBeenCalled());
    // The sample plays to its end: the audition reports idle without anyone pressing stop.
    act(() => auditions[0].callbacks.status("idle"));
    fireEvent.click(await screen.findByRole("button", { name: "试听音色" }));
    await waitFor(() => expect(auditions[1]?.start).toHaveBeenCalled());
  });

  it("starts Codex subscription voice only on click and keeps its transcript in the current discussion", async () => {
    view();
    await ready(false);
    fireEvent.click(screen.getByRole("button", { name: "语音设置" }));
    fireEvent.change(screen.getByRole("combobox", { name: "通话引擎" }), { target: { value: "subscription" } });
    await screen.findByText(/ChatGPT 已登录/);
    fireEvent.click(screen.getByRole("button", { name: "保存设置" }));
    expect(JSON.parse(localStorage.getItem("moshi-hub.local-voice.settings")!)).toMatchObject({ voiceEngine: "subscription", backend: "codex" });
    expect(screen.queryByRole("combobox", { name: "角色音色" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "语音设置" }));
    expect(subscriptionClients).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "继续语音通话" }));
    await waitFor(() => expect(subscriptionClients[0]?.start).toHaveBeenCalledWith("work", expect.arrayContaining([expect.objectContaining({ text: "下一步做什么？" })]), "subscription", expect.objectContaining({ reasoningEffort: "auto" })));
    expect(clients[0].prepare).not.toHaveBeenCalled();
    expect(liveKitClients[0].start).not.toHaveBeenCalled();
    act(() => subscriptionClients[0].callbacks.transcript({ role: "assistant", delta: "先检查计划。", startMs: 0, endMs: 200 }));
    expect(await screen.findByText("先检查计划。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "结束通话" }));
    await waitFor(() => expect(subscriptionClients[0].stop).toHaveBeenCalled());
    expect(subscriptionClients).toHaveLength(1);
  });

  it("does not open a subscription call that was still starting when the sidebar closed", async () => {
    const baseInvoke = invoke.getMockImplementation() as (channel: string, payload?: unknown) => Promise<unknown>;
    let releaseConfig: (() => void) | undefined;
    let holdConfig = false;
    invoke.mockImplementation((channel, payload) => {
      if (channel !== voiceChannels.config || !holdConfig) return baseInvoke(channel, payload);
      return new Promise((resolve) => { releaseConfig = () => resolve(baseInvoke(channel, payload)); });
    });
    const { unmount } = view();
    await ready(false);
    fireEvent.click(screen.getByRole("button", { name: "语音设置" }));
    fireEvent.change(screen.getByRole("combobox", { name: "通话引擎" }), { target: { value: "subscription" } });
    await screen.findByText(/ChatGPT 已登录/);
    fireEvent.click(screen.getByRole("button", { name: "保存设置" }));
    fireEvent.click(screen.getByRole("button", { name: "语音设置" }));
    holdConfig = true;
    fireEvent.click(screen.getByRole("button", { name: "继续语音通话" }));
    await waitFor(() => expect(releaseConfig).toBeTypeOf("function"));
    unmount();
    await act(async () => { releaseConfig?.(); await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(subscriptionClients).toHaveLength(0);
  });

  it("does not open a subscription call the user ended while it was still starting", async () => {
    const baseInvoke = invoke.getMockImplementation() as (channel: string, payload?: unknown) => Promise<unknown>;
    let releaseConfig: (() => void) | undefined;
    let holdConfig = false;
    invoke.mockImplementation((channel, payload) => {
      if (channel !== voiceChannels.config || !holdConfig) return baseInvoke(channel, payload);
      return new Promise((resolve) => { releaseConfig = () => resolve(baseInvoke(channel, payload)); });
    });
    view();
    await ready(false);
    fireEvent.click(screen.getByRole("button", { name: "语音设置" }));
    fireEvent.change(screen.getByRole("combobox", { name: "通话引擎" }), { target: { value: "subscription" } });
    await screen.findByText(/ChatGPT 已登录/);
    fireEvent.click(screen.getByRole("button", { name: "保存设置" }));
    fireEvent.click(screen.getByRole("button", { name: "语音设置" }));
    holdConfig = true;
    fireEvent.click(screen.getByRole("button", { name: "继续语音通话" }));
    await waitFor(() => expect(releaseConfig).toBeTypeOf("function"));
    fireEvent.click(screen.getByRole("button", { name: "切换输入方式" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /文字发送/ }));
    fireEvent.click(await screen.findByRole("button", { name: "结束通话" }));
    await act(async () => { releaseConfig?.(); await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(subscriptionClients).toHaveLength(0);
  });

  it("keeps typed messages in the active Codex voice discussion and sends them after each turn", async () => {
    view();
    await ready(false);
    fireEvent.click(screen.getByRole("button", { name: "语音设置" }));
    fireEvent.change(screen.getByRole("combobox", { name: "通话引擎" }), { target: { value: "subscription" } });
    fireEvent.click(screen.getByRole("button", { name: "保存设置" }));
    fireEvent.click(screen.getByRole("button", { name: "语音设置" }));
    fireEvent.click(screen.getByRole("button", { name: "继续语音通话" }));
    await waitFor(() => expect(subscriptionClients[0]?.start).toHaveBeenCalled());
    act(() => subscriptionClients[0].callbacks.turn?.(true));
    fireEvent.click(screen.getByRole("button", { name: "切换输入方式" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "文字发送" }));
    const input = screen.getByRole("textbox", { name: "输入文字参与讨论" });
    fireEvent.change(input, { target: { value: "先看架构" } });
    fireEvent.click(screen.getByRole("button", { name: "发送文字" }));
    fireEvent.change(input, { target: { value: "再看测试" } });
    fireEvent.click(screen.getByRole("button", { name: "发送文字" }));
    expect(subscriptionClients[0].sendText).not.toHaveBeenCalled();
    act(() => subscriptionClients[0].callbacks.transcript({ role: "assistant", delta: "正在解释", startMs: 0, endMs: 100 }));
    expect(subscriptionClients[0].sendText).not.toHaveBeenCalled();
    act(() => subscriptionClients[0].callbacks.turn?.(false));
    await waitFor(() => expect(subscriptionClients[0].sendText).toHaveBeenCalledTimes(1));
    expect(subscriptionClients[0].sendText).toHaveBeenNthCalledWith(1, "先看架构", expect.any(Array));
    act(() => subscriptionClients[0].callbacks.turn?.(false));
    await waitFor(() => expect(subscriptionClients[0].sendText).toHaveBeenCalledTimes(2));
    expect(subscriptionClients[0].sendText).toHaveBeenNthCalledWith(2, "再看测试", expect.any(Array));
    expect(invoke.mock.calls.some(([channel]) => channel === voiceChannels.chat || channel === voiceChannels.localAgentText)).toBe(false);
  });

  it("sends typed Codex voice messages while a linked terminal refresh is still pending", async () => {
    localStorage.setItem("moshi-hub.local-voice.settings", JSON.stringify({ voiceEngine: "subscription", backend: "codex", voice: "vivian" }));
    let holdRefresh = false;
    const baseInvoke = invoke.getMockImplementation() as (channel: string, payload?: unknown) => Promise<unknown>;
    invoke.mockImplementation((channel: string, payload?: unknown) =>
      channel === voiceChannels.refreshContext && holdRefresh
        ? new Promise(() => undefined)
        : baseInvoke(channel, payload));
    view({ readTerminalContext: () => ({ terminalSnapshot: "latest terminal result", sessionRuntimeState: "working" }) });
    await ready(false);
    fireEvent.click(screen.getByRole("button", { name: "继续语音通话" }));
    await waitFor(() => expect(subscriptionClients[0]?.start).toHaveBeenCalled());
    holdRefresh = true;
    fireEvent.click(screen.getByRole("button", { name: "刷新终端内容" }));
    await waitFor(() => expect(invoke.mock.calls.some(([channel, payload]) =>
      channel === voiceChannels.refreshContext && (payload as { source?: { refreshProjectPath?: boolean } })?.source?.refreshProjectPath)).toBe(true));
    fireEvent.click(screen.getByRole("button", { name: "切换输入方式" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "文字发送" }));
    fireEvent.change(screen.getByRole("textbox", { name: "输入文字参与讨论" }), { target: { value: "继续查看代码" } });
    fireEvent.click(screen.getByRole("button", { name: "发送文字" }));
    await waitFor(() => expect(subscriptionClients[0].sendText).toHaveBeenCalledWith("继续查看代码", expect.any(Array)));
    expect(screen.queryByText("发送失败")).toBeNull();
  });

  it("renders a Mermaid code fence from a saved Codex reply as a diagram", async () => {
    const saved = structuredClone(work);
    saved.messages.push({ id: "diagram", role: "assistant", text: "整体架构：\n\n```mermaid\nflowchart TB\nA --> B\n```\n\nQD 负责规划。", timestamp: 2, origin: "text", modelLabel: "Codex" });
    diagramRender.mockResolvedValue({ svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 500"><text>架构</text></svg>' });
    const baseInvoke = invoke.getMockImplementation() as (channel: string, payload?: unknown) => Promise<unknown>;
    invoke.mockImplementation((channel: string, payload?: unknown) => channel === voiceChannels.list
      ? Promise.resolve([saved]) : baseInvoke(channel, payload));
    view();
    await ready(false);
    const preview = await screen.findByRole("img", { name: "Mermaid 架构图" });
    expect(screen.getByText("QD 负责规划。")).toBeTruthy();
    expect(diagramRender).toHaveBeenCalledWith(expect.stringMatching(/^moshi-mermaid-/u), "flowchart TB\nA --> B");
    fireEvent.change(screen.getByRole("textbox", { name: "输入文字参与讨论" }), { target: { value: "继续讲解" } });
    expect(screen.getByRole("img", { name: "Mermaid 架构图" })).toBe(preview);
    expect(diagramRender).toHaveBeenCalledTimes(1);
  });
  it("does not start voice when reopening a discussion or returning after a dropped connection", async () => {
    const rendered = view();
    await ready(false);
    expect(liveKitClients[0].start).not.toHaveBeenCalled();
    const sidebar = (visible: boolean) => <VoiceSidebar visible={visible}
      source={{ hostId: "host", sessionId: "session-1", projectPath: "/repo" }}
      onClose={vi.fn()} onSendBack={vi.fn()} />;
    rendered.rerender(sidebar(false));
    rendered.rerender(sidebar(true));
    expect(liveKitClients[0].start).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "历史讨论" }));
    fireEvent.click(screen.getByRole("button", { name: "历史讨论" }));
    expect(liveKitClients[0].start).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "继续语音通话" }));
    await waitFor(() => expect(liveKitClients[0].start).toHaveBeenCalledTimes(1));
    const onState = liveKitClients[0].start.mock.calls[0][0].onState as (state: string) => void;
    act(() => onState("error"));
    expect(screen.getByText(/连接已断开/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "历史讨论" }));
    fireEvent.click(screen.getByRole("button", { name: "历史讨论" }));
    expect(liveKitClients[0].start).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "继续语音通话" }));
    await waitFor(() => expect(liveKitClients[0].start).toHaveBeenCalledTimes(2));
  });

  it("temporarily releases the microphone while hidden without stopping the running discussion", async () => {
    const rendered = view();
    await ready();
    const sidebar = (visible: boolean) => <VoiceSidebar visible={visible}
      source={{ hostId: "host", sessionId: "session-1", projectPath: "/repo" }}
      onClose={vi.fn()} onSendBack={vi.fn()} />;
    const stopsBeforeSwitch = liveKitClients[0].stop.mock.calls.length;
    const cancelsBeforeSwitch = invoke.mock.calls.filter(([channel]) => channel === voiceChannels.localCancel).length;

    rendered.rerender(sidebar(false));
    await waitFor(() => expect(liveKitClients[0].setMuted).toHaveBeenLastCalledWith(true));
    expect(liveKitClients[0].stop).toHaveBeenCalledTimes(stopsBeforeSwitch);
    expect(invoke.mock.calls.filter(([channel]) => channel === voiceChannels.localCancel)).toHaveLength(cancelsBeforeSwitch);

    rendered.rerender(sidebar(true));
    await waitFor(() => expect(liveKitClients[0].setMuted).toHaveBeenLastCalledWith(false));
    expect(liveKitClients[0].start).toHaveBeenCalledTimes(1);
  });

  it("opens only HTTP(S) Markdown links through the guarded external IPC", async () => {
    const saved = structuredClone(work);
    saved.messages.push({ id: "links", role: "assistant", text: "[safe](https://example.com/x) [script](javascript:alert(1)) [local](file:///tmp/private)", timestamp: 2, origin: "text" });
    const fallback = invoke.getMockImplementation() as (channel: string, payload?: unknown) => Promise<unknown>;
    invoke.mockImplementation((channel, payload) => channel === voiceChannels.list ? Promise.resolve([saved]) : fallback(channel, payload));
    view();
    await ready(false);
    const link = screen.getByRole("link", { name: "safe" });
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toContain("noopener");
    expect(screen.queryByRole("link", { name: "script" })).toBeNull();
    expect(screen.queryByRole("link", { name: "local" })).toBeNull();
    fireEvent.click(link);
    expect(invoke).toHaveBeenCalledWith(ipcChannels.externalOpen, { url: "https://example.com/x" });
  });

  it("keeps Markdown footnote links inside the discussion", async () => {
    const saved = structuredClone(work);
    saved.messages.push({ id: "footnote-1", role: "assistant", text: "First[^1]\n\n[^1]: First source", timestamp: 2, origin: "text" });
    saved.messages.push({ id: "footnote-2", role: "assistant", text: "Second[^1]\n\n[^1]: Second source", timestamp: 3, origin: "text" });
    const fallback = invoke.getMockImplementation() as (channel: string, payload?: unknown) => Promise<unknown>;
    invoke.mockImplementation((channel, payload) => channel === voiceChannels.list ? Promise.resolve([saved]) : fallback(channel, payload));
    const { container } = view();
    await ready(false);
    const markers = screen.getAllByRole("link", { name: "1" });
    expect(markers).toHaveLength(2);
    expect(markers[0].getAttribute("href")).not.toBe(markers[1].getAttribute("href"));
    for (const marker of markers) expect(container.querySelector(marker.getAttribute("href")!)?.tagName).toBe("LI");
    fireEvent.click(markers[0]);
    expect(invoke).not.toHaveBeenCalledWith(ipcChannels.externalOpen, expect.anything());
  });

  it("rejects model addresses containing URL parameters or a fragment", async () => {
    view();
    await ready(false);
    fireEvent.click(screen.getByRole("button", { name: "语音设置" }));
    fireEvent.change(screen.getByRole("textbox", { name: "模型接口地址" }), { target: { value: "http://localhost:11434/v1?token=private" } });
    fireEvent.click(screen.getByRole("button", { name: "保存设置" }));
    expect(localStorage.getItem("moshi-hub.local-voice.settings")).toBeNull();
    fireEvent.change(screen.getByRole("textbox", { name: "模型接口地址" }), { target: { value: "http://localhost:11434/v1#private" } });
    fireEvent.click(screen.getByRole("button", { name: "保存设置" }));
    expect(localStorage.getItem("moshi-hub.local-voice.settings")).toBeNull();
  });

  it("renders complete assistant Markdown instead of showing its source marks", async () => {
    const fallback = invoke.getMockImplementation() as (channel: string, payload?: unknown) => Promise<unknown>;
    const markdown = "### 整体架构\n\n**QD** 负责规划。\n\n```text\nQD -> QE\n```\n\n- Planner Hook\n- ExecutorStart";
    invoke.mockImplementation((channel: string, payload?: unknown) => channel === voiceChannels.list
      ? Promise.resolve([{ ...structuredClone(work), messages: [...work.messages, {
        id: "answer", role: "assistant", text: markdown, timestamp: 2, origin: "voice", modelLabel: "Codex",
      }] }]) : fallback(channel, payload));
    const { container } = view();
    await ready();
    expect(screen.getByRole("heading", { name: "整体架构" })).toBeTruthy();
    expect(container.querySelector(".local-voice-message__markdown strong")?.textContent).toBe("QD");
    expect(container.querySelector("pre code")?.textContent?.trim()).toBe("QD -> QE");
    expect(screen.getByText("Planner Hook").closest("li")).toBeTruthy();
    expect(screen.queryByText("**QD**", { exact: false })).toBeNull();
  });

  it("follows new voice transcript text to the bottom", async () => {
    view();
    await ready();
    const log = screen.getByRole("log");
    Object.defineProperty(log, "scrollHeight", { configurable: true, value: 900 });
    log.scrollTop = 0;
    const onTranscript = liveKitClients[0].start.mock.calls[0][0].onTranscript as (value: unknown) => void;
    await act(async () => onTranscript({ id: "spoken-1", role: "user", text: "先说一部分", final: false, startMs: 1, endMs: 2 }));
    await waitFor(() => expect(log.scrollTop).toBe(900));
    log.scrollTop = 20;
    await act(async () => onTranscript({ id: "spoken-1", role: "user", text: "先说一部分，再补充结尾", final: false, startMs: 1, endMs: 3 }));
    await waitFor(() => expect(log.scrollTop).toBe(900));
  });

  it("keeps custom voice fields collapsed until requested", async () => {
    view();
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "语音设置" }));
    const summary = screen.getByText("添加自定义音色");
    const details = summary.closest("details")!;
    expect(details.open).toBe(false);
    fireEvent.click(summary);
    expect(details.open).toBe(true);
    expect(screen.getByRole("textbox", { name: "新音色名称" })).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "录音对应的文字" })).toBeTruthy();
    fireEvent.click(summary);
    expect(details.open).toBe(false);
  });

  it("shows local speaker enrollment only while a call is connected", async () => {
    view();
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "语音设置" }));
    expect(await screen.findByRole("heading", { name: "只听我的声音" })).toBeTruthy();
    await waitFor(() => expect(liveKitClients[0].speakerControl).toHaveBeenCalledWith("status"));
    fireEvent.click(screen.getByRole("button", { name: "录制我的声纹" }));
    await waitFor(() => expect(liveKitClients[0].speakerControl).toHaveBeenCalledWith("enroll"));
  });

  it("does not overlap slow speaker status reads or apply a response after leaving settings", async () => {
    const status = deferred<{ available: boolean; enrolled: boolean; enabled: boolean; enrolling: boolean; samples: number; requiredSamples: number }>();
    const fallback = invoke.getMockImplementation() as (channel: string, payload?: any) => Promise<unknown>;
    invoke.mockImplementation((channel, payload) => channel === voiceChannels.localSpeakerStatus ? status.promise : fallback(channel, payload));
    view();
    await ready(false);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      fireEvent.click(screen.getByRole("button", { name: "语音设置" }));
      await act(async () => { await vi.advanceTimersByTimeAsync(4_600); });
      expect(invoke.mock.calls.filter(([channel]) => channel === voiceChannels.localSpeakerStatus)).toHaveLength(1);
      fireEvent.click(screen.getByRole("button", { name: "语音设置" }));
      await act(async () => status.resolve({ available: true, enrolled: false, enabled: false, enrolling: false, samples: 0, requiredSamples: 3 }));
      expect(screen.queryByRole("heading", { name: "只听我的声音" })).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it("keeps the speaker switch available after ending a call", async () => {
    const fallback = invoke.getMockImplementation() as (channel: string, payload?: any) => Promise<unknown>;
    let enabled = true;
    invoke.mockImplementation((channel: string, payload?: any) => {
      if (channel === voiceChannels.localSpeakerStatus) return Promise.resolve({ available: true, enrolled: true, enabled, enrolling: false, samples: 0, requiredSamples: 3 });
      if (channel === voiceChannels.localSpeakerControl) {
        enabled = payload.action === "enable";
        return Promise.resolve({ available: true, enrolled: true, enabled, enrolling: false, samples: 0, requiredSamples: 3 });
      }
      return fallback(channel, payload);
    });
    view();
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "结束通话" }));
    await screen.findByRole("button", { name: "继续语音通话" });
    fireEvent.click(screen.getByRole("button", { name: "语音设置" }));
    const toggle = await screen.findByRole("switch", { name: "只听我的声音" });
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
    fireEvent.click(toggle);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(voiceChannels.localSpeakerControl, { action: "disable" }));
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
  });

  it("starts enrollment when the unregistered speaker switch is clicked after a call", async () => {
    const fallback = invoke.getMockImplementation() as (channel: string, payload?: any) => Promise<unknown>;
    invoke.mockImplementation((channel: string, payload?: any) => channel === voiceChannels.localSpeakerStatus
      ? Promise.resolve({ available: true, enrolled: false, enabled: false, enrolling: false, samples: 0, requiredSamples: 3 })
      : fallback(channel, payload));
    view();
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "结束通话" }));
    await screen.findByRole("button", { name: "继续语音通话" });
    fireEvent.click(screen.getByRole("button", { name: "语音设置" }));
    const toggle = await screen.findByRole("switch", { name: "只听我的声音" });
    await waitFor(() => expect(toggle.hasAttribute("disabled")).toBe(false));
    fireEvent.click(toggle);
    await waitFor(() => expect(liveKitClients[0].start).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(liveKitClients[0].speakerControl).toHaveBeenCalledWith("enroll"));
    expect(screen.getByRole("heading", { name: "只听我的声音" })).toBeTruthy();
  });

  it("imports terms from a local dictionary file into the next call settings", async () => {
    view();
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "语音设置" }));
    const file = new File(["TypeScript\nPostgreSQL"], "terms.txt", { type: "text/plain" });
    Object.defineProperty(file, "text", { value: async () => "TypeScript\nPostgreSQL" });
    fireEvent.change(screen.getByLabelText("选择词典文件"), { target: { files: [file] } });
    await waitFor(() => expect((screen.getByRole("textbox", { name: "语音识别常用词" }) as HTMLTextAreaElement).value).toBe("TypeScript, PostgreSQL"));
    fireEvent.click(screen.getByRole("button", { name: "保存设置" }));
    expect(JSON.parse(localStorage.getItem("moshi-hub.local-voice.settings")!)).toMatchObject({ recognitionTerms: "TypeScript, PostgreSQL" });
  });

  it("saves a custom recognition model for the next voice call", async () => {
    view();
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "语音设置" }));
    fireEvent.change(screen.getByRole("textbox", { name: "语音识别模型" }), { target: { value: "/models/whisper-mlx" } });
    fireEvent.click(screen.getByRole("button", { name: "保存设置" }));
    expect(JSON.parse(localStorage.getItem("moshi-hub.local-voice.settings")!).recognitionModel).toBe("/models/whisper-mlx");
    fireEvent.click(screen.getByRole("button", { name: "语音设置" }));
    fireEvent.click(screen.getByRole("button", { name: "结束通话" }));
    fireEvent.click(await screen.findByRole("button", { name: "继续语音通话" }));
    await waitFor(() => expect(liveKitClients[0].start).toHaveBeenCalledTimes(2));
    expect(liveKitClients[0].start.mock.calls[1][0].recognitionModel).toBe("/models/whisper-mlx");
  });

  it("offers automatic transcript correction and applies its switch on the next call", async () => {
    view();
    await ready();
    const current = liveKitClients[0].start.mock.calls[0][0];
    expect(current.autoCorrection).toBe(true);
    await current.onCorrection("DataFuse 的架构");
    expect(invoke).toHaveBeenCalledWith(voiceChannels.localAgentText, expect.objectContaining({
      backend: "ollama", kind: "correction", messages: expect.arrayContaining([expect.objectContaining({ text: "DataFuse 的架构" })]),
    }));
    fireEvent.click(screen.getByRole("button", { name: "语音设置" }));
    const toggle = screen.getByRole("switch", { name: "语音自动纠错" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole("button", { name: "保存设置" }));
    expect(JSON.parse(localStorage.getItem("moshi-hub.local-voice.settings")!).autoCorrection).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "语音设置" }));
    fireEvent.click(screen.getByRole("button", { name: "结束通话" }));
    fireEvent.click(await screen.findByRole("button", { name: "继续语音通话" }));
    await waitFor(() => expect(liveKitClients[0].start).toHaveBeenCalledTimes(2));
    expect(liveKitClients[0].start.mock.calls[1][0].autoCorrection).toBe(false);
  });

  it("keeps the original transcript and stops retrying when the correction model fails", async () => {
    const fallback = invoke.getMockImplementation() as (channel: string, payload?: any) => Promise<unknown>;
    invoke.mockImplementation((channel: string, payload?: any) => channel === voiceChannels.localAgentText && payload?.kind === "correction"
      ? Promise.reject(new Error("model unavailable")) : fallback(channel, payload));
    view();
    await ready();
    const onCorrection = liveKitClients[0].start.mock.calls[0][0].onCorrection as (text: string) => Promise<{ text: string; speech?: string }>;
    await act(async () => {
      await expect(onCorrection("原始识别结果")).resolves.toBe("原始识别结果");
      await expect(onCorrection("下一句原始文本")).resolves.toBe("下一句原始文本");
    });
    expect(invoke.mock.calls.filter(([channel, payload]) => channel === voiceChannels.localAgentText && payload?.kind === "correction")).toHaveLength(1);
    expect((await screen.findByRole("alert")).textContent).toContain("本次通话将保留原始识别文本");
  });

  it("keeps reply progress while a concurrent correction finishes", async () => {
    const baseInvoke = invoke.getMockImplementation() as (channel: string, payload?: any) => Promise<unknown>;
    let replyId = "";
    let finishReply!: (value: { text: string }) => void;
    invoke.mockImplementation((channel, payload) => channel === voiceChannels.localAgentText && payload?.kind !== "correction"
      ? (replyId = payload.requestId, new Promise((resolve) => { finishReply = resolve; })) : baseInvoke(channel, payload));
    view();
    await ready();
    const options = liveKitClients[0].start.mock.calls[0][0];
    let reply!: Promise<unknown>;
    act(() => { reply = options.onReply({ messages: [{ role: "user", text: "回答问题" }] }); });
    await waitFor(() => expect(replyId).not.toBe(""));
    act(() => progressListener?.({ requestId: replyId, text: "正在读取文件" }));
    await waitFor(() => expect(screen.getByRole("status", { name: "模型运行状态" }).textContent).toContain("正在读取文件"));
    await act(async () => { await options.onCorrection("识别文本"); });
    expect(screen.getByRole("status", { name: "模型运行状态" }).textContent).toContain("正在读取文件");
    act(() => progressListener?.({ requestId: replyId, text: "正在写回答" }));
    expect(screen.getByRole("status", { name: "模型运行状态" }).textContent).toContain("正在写回答");
    await act(async () => { finishReply({ text: "回答完毕" }); await reply; });
    expect(screen.queryByRole("status", { name: "模型运行状态" })).toBeNull();
  });

  it("enters the call on open, keeps history available, and resumes the same discussion after ending", async () => {
    const { container } = view();
    await ready();
    expect(screen.getByRole("textbox", { name: "输入文字参与讨论" })).toBeTruthy();
    expect(container.querySelector(".local-voice-call")?.textContent).not.toContain("LiveKit");
    expect(container.querySelector(".local-voice-composer")?.textContent).not.toContain("Vivian");

    fireEvent.click(screen.getByRole("button", { name: "历史讨论" }));
    expect(screen.getByText(/当前通话仍在继续/)).toBeTruthy();
    expect(screen.getByText("实现本地语音")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "历史讨论" }));

    fireEvent.click(screen.getByRole("button", { name: "语音设置" }));
    expect(screen.getByText("通话中")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "语音设置" }));

    fireEvent.click(screen.getByRole("button", { name: "结束通话" }));
    await screen.findByRole("button", { name: "继续语音通话" });
    expect(screen.getByText("通话已结束 · 记录已保留")).toBeTruthy();
    expect(clients[0].stop).toHaveBeenCalled();
    expect(screen.getByRole("textbox", { name: "输入文字参与讨论" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "静音麦克风" })).toBeNull();
    expect(screen.getByRole("button", { name: "整理结论并带回" })).toBeTruthy();
    expect(container.querySelector(".local-voice-call")?.textContent).not.toContain("继续语音通话");

    fireEvent.click(screen.getByRole("button", { name: "语音设置" }));
    expect(screen.getByText("通话已结束")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "语音设置" }));

    fireEvent.click(screen.getByRole("button", { name: "继续语音通话" }));
    await waitFor(() => expect(liveKitClients[0].start).toHaveBeenCalledTimes(2));
    expect(liveKitClients[0].start).toHaveBeenLastCalledWith(expect.objectContaining({ discussionId: "work" }));
    expect(screen.getByText("下一步做什么？")).toBeTruthy();
    expect(invoke).not.toHaveBeenCalledWith(voiceChannels.create, expect.anything());
    expect(screen.getByRole("textbox", { name: "输入文字参与讨论" })).toBeTruthy();
  });

  it("confirms deletion of an older history item while keeping the current call", async () => {
    const older = { ...structuredClone(work), id: "older", title: "旧讨论", updatedAt: "2026-09-27T00:00:00.000Z" };
    const baseInvoke = invoke.getMockImplementation() as (channel: string, payload?: unknown) => Promise<unknown>;
    invoke.mockImplementation((channel: string, payload?: any) => channel === voiceChannels.list
      ? Promise.resolve([structuredClone(work), older]) : baseInvoke(channel, payload));
    view();
    await ready();
    const stopsBeforeDelete = liveKitClients[0].stop.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "历史讨论" }));
    expect(screen.getByRole("button", { name: "删除讨论：实现本地语音" }).hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "删除讨论：旧讨论" }));
    expect(invoke).not.toHaveBeenCalledWith(voiceChannels.delete, expect.anything());
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    fireEvent.click(screen.getByRole("button", { name: "删除讨论：旧讨论" }));
    fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(voiceChannels.delete, { id: "older" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "删除讨论：旧讨论" })).toBeNull());
    expect(screen.getByRole("button", { name: "删除讨论：实现本地语音" })).toBeTruthy();
    expect(liveKitClients[0].stop).toHaveBeenCalledTimes(stopsBeforeDelete);
  });

  it("switches to a previous discussion and continues with its own context and draft", async () => {
    const older = { ...structuredClone(work), id: "older", title: "旧讨论", draft: "原草稿", messages: [{ id: "old-question", role: "user" as const, text: "旧问题", timestamp: 1, origin: "text" as const }] };
    const baseInvoke = invoke.getMockImplementation() as (channel: string, payload?: unknown) => Promise<unknown>;
    invoke.mockImplementation((channel: string, payload?: any) => channel === voiceChannels.list
      ? Promise.resolve([structuredClone(work), older]) : baseInvoke(channel, payload));
    view();
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "历史讨论" }));
    const entry = [...document.querySelectorAll<HTMLButtonElement>(".local-voice-history__open")].find((button) => button.textContent?.includes("旧讨论"));
    expect(entry).toBeTruthy();
    fireEvent.click(entry!);
    await waitFor(() => expect(liveKitClients[0].stop).toHaveBeenCalled());
    expect(screen.getByText("旧问题")).toBeTruthy();
    expect((screen.getByRole("textbox", { name: "输入文字参与讨论" }) as HTMLInputElement).value).toBe("原草稿");
    expect(invoke).not.toHaveBeenCalledWith(voiceChannels.create, expect.anything());
    fireEvent.change(screen.getByRole("textbox", { name: "输入文字参与讨论" }), { target: { value: "继续旧问题" } });
    fireEvent.click(screen.getByRole("button", { name: "发送文字" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(voiceChannels.localAgentText, expect.objectContaining({
      discussionId: "older",
      messages: expect.arrayContaining([expect.objectContaining({ text: "旧问题" }), expect.objectContaining({ text: "继续旧问题" })]),
    })));
    await screen.findByText("本地回答");
    fireEvent.click(screen.getByRole("button", { name: "历史讨论" }));
    const current = [...document.querySelectorAll<HTMLButtonElement>(".local-voice-history__open")].find((button) => button.textContent?.includes("旧问题"));
    expect(current?.getAttribute("aria-current")).toBe("true");
  });

  it("stops local playback when a newer LiveKit reply starts speaking", async () => {
    view();
    await ready();
    const onState = liveKitClients[0].start.mock.calls[0][0].onState as (state: string) => void;
    act(() => onState("speaking"));
    await waitFor(() => expect(clients[0].stop).toHaveBeenCalledTimes(1));
  });

  it("clears all history after confirmation and leaves an empty state that can start a new discussion", async () => {
    view();
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "历史讨论" }));
    fireEvent.click(screen.getByRole("button", { name: "清空历史" }));
    expect(screen.getByText(/清空全部 1 条讨论/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(invoke).not.toHaveBeenCalledWith(voiceChannels.clear);
    fireEvent.click(screen.getByRole("button", { name: "清空历史" }));
    fireEvent.click(screen.getByRole("button", { name: "确认清空" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(voiceChannels.clear));
    await screen.findByText("还没有历史讨论。");
    expect(liveKitClients[0].stop).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "历史讨论" }));
    const voiceButton = document.querySelector<HTMLButtonElement>(".local-voice-primary");
    expect(voiceButton?.getAttribute("aria-label")).toBe("新建语音讨论");
    fireEvent.click(voiceButton!);
    await waitFor(() => expect(liveKitClients[0].start).toHaveBeenLastCalledWith(expect.objectContaining({ discussionId: "new-1" })));
  });

  it("deletes the ended current discussion and offers a fresh discussion", async () => {
    view();
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "结束通话" }));
    await screen.findByRole("button", { name: "继续语音通话" });
    fireEvent.click(screen.getByRole("button", { name: "历史讨论" }));
    fireEvent.click(screen.getByRole("button", { name: "删除讨论：实现本地语音" }));
    expect(invoke).not.toHaveBeenCalledWith(voiceChannels.delete, expect.anything());
    fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(voiceChannels.delete, { id: "work" }));
    await screen.findByText("还没有历史讨论。");
    fireEvent.click(screen.getByRole("button", { name: "历史讨论" }));
    expect(screen.getByText("还没有讨论，点击右上角＋新建。")).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "输入文字参与讨论" }).hasAttribute("disabled")).toBe(true);
  });

  it("keeps history visible when clearing fails", async () => {
    const baseInvoke = invoke.getMockImplementation() as (channel: string, payload?: unknown) => Promise<unknown>;
    invoke.mockImplementation((channel: string, payload?: any) => channel === voiceChannels.clear
      ? Promise.reject(new Error("磁盘写入失败")) : baseInvoke(channel, payload));
    view();
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "历史讨论" }));
    fireEvent.click(screen.getByRole("button", { name: "清空历史" }));
    fireEvent.click(screen.getByRole("button", { name: "确认清空" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("磁盘写入失败"));
    expect(screen.getByRole("button", { name: "删除讨论：实现本地语音" })).toBeTruthy();
  });

  it("shows adjacent voice fragments as one compact user turn", async () => {
    const discussion = structuredClone(work);
    discussion.messages = [
      { id: "old-notice", role: "assistant", text: "新的语音讨论已建立。上一段对话已保存在历史记录中。", timestamp: 0, origin: "text" },
      { id: "voice-1", role: "user", text: "我在检查这个问题", timestamp: 1000, origin: "voice" },
      { id: "voice-2", role: "user", text: "还需要看看布局", timestamp: 2000, origin: "voice" },
      { id: "reply", role: "assistant", text: "先检查侧栏的隐藏状态。", timestamp: 3000, origin: "voice" },
    ];
    invoke.mockImplementation(async (channel: string) => {
      if (channel === voiceChannels.list) return [discussion];
      return undefined;
    });
    const { container } = view();
    await ready();

    expect(container.querySelectorAll(".local-voice-message[data-role='user']")).toHaveLength(1);
    expect(screen.getByText("我在检查这个问题 还需要看看布局")).toBeTruthy();
    expect(screen.queryByText("新的语音讨论已建立。上一段对话已保存在历史记录中。")).toBeNull();
    expect(screen.getByText("先检查侧栏的隐藏状态。")).toBeTruthy();
  });

  it("switches backend and voice for the next turn in the same call", async () => {
    view();
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "语音设置" }));
    expect(screen.getByText(/当前使用 qwen3.8:latest · Vivian/)).toBeTruthy();

    fireEvent.change(screen.getByRole("combobox", { name: "选择后端" }), { target: { value: "claude" } });
    fireEvent.change(screen.getByRole("combobox", { name: "角色音色" }), { target: { value: "serena" } });
    fireEvent.change(screen.getByRole("combobox", { name: "缓冲策略" }), { target: { value: "fast" } });
    expect(screen.getByText(/当前使用 qwen3.8:latest · Vivian/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "保存设置" }));
    expect(JSON.parse(localStorage.getItem("moshi-hub.local-voice.settings")!)).toMatchObject({ backend: "claude", voice: "serena", playback: "fast" });
    expect(screen.getByText(/当前使用 Claude · Serena/)).toBeTruthy();
    const onReply = liveKitClients[0].start.mock.calls[0][0].onReply as (request: { messages: Array<{ role: "user"; text: string }> }) => Promise<{ text: string; speech?: string }>;
    await expect(onReply({ messages: [{ role: "user", text: "继续分析" }] })).resolves.toEqual({ text: "本地回答", speech: "本地回答" });
    expect(invoke).toHaveBeenCalledWith(voiceChannels.localAgentText, expect.objectContaining({
      backend: "claude", messages: expect.arrayContaining([expect.objectContaining({ text: "下一步做什么？" }), expect.objectContaining({ text: "继续分析" })]),
    }));
    expect(invoke.mock.calls.some(([channel]) => channel === voiceChannels.setProvider)).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "语音设置" }));
    fireEvent.click(screen.getByRole("button", { name: "结束通话" }));
    fireEvent.click(await screen.findByRole("button", { name: "继续语音通话" }));
    await waitFor(() => expect(liveKitClients[0].start).toHaveBeenLastCalledWith(expect.objectContaining({ voice: "serena" })));
    expect(clients[0].prepare).toHaveBeenLastCalledWith("serena", expect.any(Function));
    fireEvent.click(screen.getByRole("button", { name: "语音设置" }));
    expect(screen.getByText(/当前使用 Claude · Serena/)).toBeTruthy();
  });

  it("passes an earlier saved discussion from the same Session into a new voice turn", async () => {
    const older = structuredClone(work);
    older.id = "older";
    older.messages = [{ id: "past", role: "user", text: "DataFusion 架构讨论", timestamp: 0, origin: "voice" }];
    const baseInvoke = invoke.getMockImplementation() as (channel: string, payload?: unknown) => Promise<unknown>;
    invoke.mockImplementation((channel: string, payload?: unknown) => channel === voiceChannels.list
      ? Promise.resolve([structuredClone(work), older]) : baseInvoke(channel, payload));
    view();
    await ready();
    const onReply = liveKitClients[0].start.mock.calls[0][0].onReply as (request: { messages: Array<{ role: "user"; text: string }> }) => Promise<{ text: string; speech?: string }>;
    await onReply({ messages: [{ role: "user", text: "之前聊了什么？" }] });
    expect(invoke).toHaveBeenCalledWith(voiceChannels.localAgentText, expect.objectContaining({
      delivery: "voice",
      messages: expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining("DataFusion 架构讨论") })]),
    }));
  });

  it("shows real model progress only while a reply is pending", async () => {
    let complete!: (value: { text: string }) => void;
    const baseInvoke = invoke.getMockImplementation() as (channel: string, payload?: unknown) => Promise<unknown>;
    invoke.mockImplementation((channel: string, payload?: any) => channel === voiceChannels.localAgentText
      ? new Promise<{ text: string }>((resolve) => { complete = resolve; }) : baseInvoke(channel, payload));
    view();
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "切换输入方式" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "文字发送" }));
    fireEvent.change(screen.getByRole("textbox", { name: "输入文字参与讨论" }), { target: { value: "检查文件" } });
    fireEvent.click(screen.getByRole("button", { name: "发送文字" }));
    await waitFor(() => expect(complete).toBeTypeOf("function"));
    const request = invoke.mock.calls.find(([channel]) => channel === voiceChannels.localAgentText)?.[1];
    act(() => progressListener?.({ requestId: request.requestId, text: "正在读取文件" }));
    const activity = screen.getByRole("status", { name: "模型运行状态" });
    expect(activity.textContent).toContain("正在读取文件");
    expect(activity.querySelector(".local-voice-activity__spinner")).toBeTruthy();
    complete({ text: "检查完成" });
    await screen.findByText("检查完成");
    await waitFor(() => expect(screen.queryByRole("status", { name: "模型运行状态" })).toBeNull());
  });

  it("keeps one bottom stop control while a voice reply is running", async () => {
    let complete!: (value: { text: string }) => void;
    const baseInvoke = invoke.getMockImplementation() as (channel: string, payload?: unknown) => Promise<unknown>;
    invoke.mockImplementation((channel: string, payload?: any) => channel === voiceChannels.localAgentText
      ? new Promise<{ text: string }>((resolve) => { complete = resolve; }) : baseInvoke(channel, payload));
    const { container } = view();
    await ready();
    const options = liveKitClients[0].start.mock.calls[0][0];
    act(() => options.onState("thinking"));
    const reply = options.onReply({ messages: [{ role: "user", text: "检查文件" }] });
    await waitFor(() => expect(complete).toBeTypeOf("function"));
    expect(screen.getByRole("status", { name: "模型运行状态" })).toBeTruthy();
    expect(container.querySelectorAll(".local-voice-composer button[aria-label='结束通话']")).toHaveLength(1);
    expect(container.querySelector(".local-voice-composer .local-voice-stop")).toBeNull();
    expect(screen.getByRole("button", { name: "打断回答" })).toBeTruthy();
    const request = invoke.mock.calls.find(([channel]) => channel === voiceChannels.localAgentText)?.[1];
    fireEvent.click(screen.getByRole("button", { name: "打断回答" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(voiceChannels.localCancel, { requestId: request.requestId }));
    complete({ text: "完成" });
    await reply;
  });

  it("starts a separate discussion from the header and keeps the previous transcript in history", async () => {
    view();
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "新建语音讨论" }));
    await screen.findByRole("button", { name: "开始语音通话" });
    expect(liveKitClients[0].start).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "开始语音通话" }));
    await waitFor(() => expect(liveKitClients[0].start).toHaveBeenLastCalledWith(expect.objectContaining({ discussionId: "new-1" })));
    expect(liveKitClients[0].stop).toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledWith(voiceChannels.create, { source: { hostId: "host", sessionId: "session-1", projectPath: "/repo" } });
    expect(screen.queryByText("下一步做什么？")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "历史讨论" }));
    expect(screen.getByText("实现本地语音")).toBeTruthy();
  });

  it("saves reasoning depth and uses it on the next backend request", async () => {
    view();
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "语音设置" }));
    fireEvent.change(screen.getByRole("combobox", { name: "思考深度" }), { target: { value: "high" } });
    fireEvent.click(screen.getByRole("button", { name: "保存设置" }));
    const options = liveKitClients[0].start.mock.calls[0][0];
    await options.onReply({ messages: [{ role: "user", text: "分析方案" }] });
    expect(invoke).toHaveBeenCalledWith(voiceChannels.localAgentText, expect.objectContaining({ reasoningEffort: "high" }));
  });

  it("selects a Codex model and limits reasoning depth to that model", async () => {
    view();
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "语音设置" }));
    fireEvent.change(screen.getByRole("combobox", { name: "选择后端" }), { target: { value: "codex" } });
    await screen.findByRole("option", { name: "GPT-6 Luna · gpt-6-luna" });
    fireEvent.change(screen.getByRole("combobox", { name: "Codex 模型" }), { target: { value: "gpt-6-sol" } });
    fireEvent.change(screen.getByRole("combobox", { name: "思考深度" }), { target: { value: "ultra" } });
    fireEvent.change(screen.getByRole("combobox", { name: "Codex 模型" }), { target: { value: "gpt-6-luna" } });
    expect((screen.getByRole("combobox", { name: "思考深度" }) as HTMLSelectElement).value).toBe("auto");
    expect(screen.queryByRole("option", { name: "Ultra" })).toBeNull();
    fireEvent.change(screen.getByRole("combobox", { name: "思考深度" }), { target: { value: "high" } });
    fireEvent.click(screen.getByRole("button", { name: "保存设置" }));
    expect(JSON.parse(localStorage.getItem("moshi-hub.local-voice.settings")!)).toMatchObject({ codexModel: "gpt-6-luna", reasoningEffort: "high" });
    const options = liveKitClients[0].start.mock.calls[0][0];
    await options.onReply({ messages: [{ role: "user", text: "分析方案" }] });
    expect(invoke).toHaveBeenCalledWith(voiceChannels.chat, expect.objectContaining({ codexModel: "gpt-6-luna", reasoningEffort: "high" }));
  });

  it("lists imported custom voices alongside built-in Qwen voices", async () => {
    view();
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "语音设置" }));
    expect(screen.getByRole("option", { name: "Vivian" })).toBeTruthy();
    expect(screen.getByRole("option", { name: "我的声音" })).toBeTruthy();
  });

  it("switches the bottom action between voice and text in the same discussion", async () => {
    view();
    await ready();
    expect(screen.getByRole("button", { name: "结束通话" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "切换输入方式" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "文字发送" }));
    await waitFor(() => expect(liveKitClients[0].setMuted).toHaveBeenCalledWith(true));

    fireEvent.click(screen.getByRole("button", { name: "切换输入方式" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "语音通话" }));
    await waitFor(() => expect(liveKitClients[0].setMuted).toHaveBeenCalledWith(false));
    fireEvent.click(screen.getByRole("button", { name: "切换输入方式" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "文字发送" }));

    fireEvent.change(screen.getByRole("textbox", { name: "输入文字参与讨论" }), { target: { value: "继续讨论实现" } });
    fireEvent.click(screen.getByRole("button", { name: "发送文字" }));
    await screen.findByText("本地回答");
    expect(screen.getByText(OLLAMA_DISCUSSION_MODEL)).toBeTruthy();
    expect(invoke).toHaveBeenCalledWith(voiceChannels.localAgentText, expect.objectContaining({
      kind: "chat",
      messages: expect.arrayContaining([expect.objectContaining({ text: "继续讨论实现" })]),
    }));
    expect(clients[0].run).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "结束通话" }));
    await waitFor(() => expect(liveKitClients[0].stop).toHaveBeenCalled());
    fireEvent.change(screen.getByRole("textbox", { name: "输入文字参与讨论" }), { target: { value: "通话后继续打字" } });
    fireEvent.click(screen.getByRole("button", { name: "发送文字" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(voiceChannels.localAgentText, expect.objectContaining({
      messages: expect.arrayContaining([expect.objectContaining({ text: "通话后继续打字" })]),
    })));

    fireEvent.click(screen.getByRole("button", { name: "切换输入方式" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "语音通话" }));
    fireEvent.click(screen.getByRole("button", { name: "继续语音通话" }));
    await waitFor(() => expect(liveKitClients[0].start).toHaveBeenCalledTimes(2));
    expect(liveKitClients[0].start).toHaveBeenLastCalledWith(expect.objectContaining({ discussionId: "work" }));
    expect(screen.getByText("继续讨论实现")).toBeTruthy();
    expect(screen.getByText("通话后继续打字")).toBeTruthy();

    const resumed = liveKitClients[0].start.mock.lastCall?.[0];
    await resumed.onReply({ messages: [{ role: "user", text: "语音继续" }] });
    expect(invoke).toHaveBeenLastCalledWith(voiceChannels.localAgentText, expect.objectContaining({
      messages: expect.arrayContaining([
        expect.objectContaining({ text: "继续讨论实现", origin: "text" }),
        expect.objectContaining({ text: "通话后继续打字", origin: "text" }),
        expect.objectContaining({ text: "语音继续", origin: "voice" }),
      ]),
    }));
    expect(invoke).not.toHaveBeenCalledWith(voiceChannels.create, expect.anything());
  });

  it("restores the latest nonempty discussion when an earlier version left an empty call", async () => {
    const empty = { ...structuredClone(work), id: "empty", messages: [], updatedAt: "2026-09-29T12:00:00.000Z" };
    invoke.mockImplementation(async (channel: string) => {
      if (channel === voiceChannels.list) return [empty, structuredClone(work)];
      return undefined;
    });
    view();
    await ready();
    expect(screen.getByText("下一步做什么？")).toBeTruthy();
    expect(liveKitClients[0].start).toHaveBeenCalledWith(expect.objectContaining({ discussionId: "work" }));
  });

  it.each([
    { backend: "codex", label: "Codex", answer: "Codex 回答" },
    { backend: "claude", label: "Claude", answer: "本地回答" },
  ] as Array<{ backend: LocalVoiceBackend; label: string; answer: string }>)("shows $label as the reply author", async ({ backend, label, answer }) => {
    localStorage.setItem("moshi-hub.local-voice.settings", JSON.stringify({ backend, voice: "vivian", playback: "steady" }));
    view();
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "切换输入方式" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "文字发送" }));
    fireEvent.change(screen.getByRole("textbox", { name: "输入文字参与讨论" }), { target: { value: "模型是谁？" } });
    fireEvent.click(screen.getByRole("button", { name: "发送文字" }));
    await screen.findByText(answer);
    expect(within(screen.getByRole("log")).getByText(label)).toBeTruthy();
    expect(screen.queryByText("本地助手")).toBeNull();
  });

  it("queues, edits and withdraws messages while answering, then runs them in order", async () => {
    const replies: Array<{ resolve(value: { text: string }): void; reject(error: Error): void }> = [];
    const baseInvoke = invoke.getMockImplementation() as (channel: string, payload?: unknown) => Promise<unknown>;
    invoke.mockImplementation((channel: string, payload?: any) =>
      channel === voiceChannels.localAgentText && payload?.kind === "chat"
        ? new Promise<{ text: string }>((resolve, reject) => { replies.push({ resolve, reject }); })
        : baseInvoke(channel, payload));
    view();
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "切换输入方式" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "文字发送" }));
    fireEvent.change(screen.getByRole("textbox", { name: "输入文字参与讨论" }), { target: { value: "第一条" } });
    fireEvent.click(screen.getByRole("button", { name: "发送文字" }));
    await waitFor(() => expect(replies).toHaveLength(1));

    const input = screen.getByRole("textbox", { name: "输入文字参与讨论" }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "第二条待修改" } });
    expect(input.disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "加入队列" }));
    expect(screen.getByRole("list", { name: "待处理消息" }).querySelectorAll('[role="listitem"]')).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "编辑排队消息 2" }));
    fireEvent.change(screen.getByRole("textbox", { name: "编辑排队消息 2" }), { target: { value: "第二条已修改" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    fireEvent.change(input, { target: { value: "第三条要撤销" } });
    fireEvent.click(screen.getByRole("button", { name: "加入队列" }));
    fireEvent.click(screen.getByRole("button", { name: "撤销排队消息 3" }));
    expect(replies).toHaveLength(1);

    replies[0].resolve({ text: "第一条的回答" });
    await screen.findByText("第一条的回答");
    await waitFor(() => expect(replies).toHaveLength(2));
    const sent = invoke.mock.calls.filter(([channel, payload]) => channel === voiceChannels.localAgentText && payload?.kind === "chat");
    expect(sent[1][1].messages.map((message: { text: string }) => message.text)).toEqual([
      "下一步做什么？", "第一条", "第一条的回答", "第二条已修改",
    ]);
    replies[1].resolve({ text: "第二条的回答" });
    await screen.findByText("第二条的回答");
    expect(screen.queryByRole("list", { name: "待处理消息" })).toBeNull();
    expect(screen.queryByText("第三条要撤销")).toBeNull();
    expect(input.value).toBe("");
  });

  it("keeps a failed queued message editable and waits for an explicit retry", async () => {
    let fail!: (error: Error) => void;
    const first = new Promise<{ text: string }>((_resolve, reject) => { fail = reject; });
    const baseInvoke = invoke.getMockImplementation() as (channel: string, payload?: unknown) => Promise<unknown>;
    let calls = 0;
    invoke.mockImplementation((channel: string, payload?: any) => {
      if (channel === voiceChannels.localAgentText && payload?.kind === "chat") {
        calls += 1;
        return calls === 1 ? first : Promise.resolve({ text: "重试成功" });
      }
      return baseInvoke(channel, payload);
    });
    view();
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "切换输入方式" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "文字发送" }));
    fireEvent.change(screen.getByRole("textbox", { name: "输入文字参与讨论" }), { target: { value: "失败的消息" } });
    fireEvent.click(screen.getByRole("button", { name: "发送文字" }));
    await waitFor(() => expect(calls).toBe(1));
    fail(new Error("暂时不可用"));
    await screen.findByText("发送失败");
    expect(screen.getByText("发送失败").getAttribute("title")).toBe("暂时不可用");
    expect(calls).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: "编辑排队消息 1" }));
    fireEvent.change(screen.getByRole("textbox", { name: "编辑排队消息 1" }), { target: { value: "修正后的消息" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(calls).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await screen.findByText("重试成功");
    expect(calls).toBe(2);
  });

  it("stops a running queued message and keeps it available for retry", async () => {
    let rejectReply!: (error: Error) => void;
    const pending = new Promise<{ text: string }>((_resolve, reject) => { rejectReply = reject; });
    const baseInvoke = invoke.getMockImplementation() as (channel: string, payload?: unknown) => Promise<unknown>;
    invoke.mockImplementation((channel: string, payload?: any) => {
      if (channel === voiceChannels.localAgentText) return pending;
      if (channel === voiceChannels.localCancel) { rejectReply(new Error("已取消")); return Promise.resolve({ cancelled: true }); }
      return baseInvoke(channel, payload);
    });
    view();
    await ready(false);
    fireEvent.click(screen.getByRole("button", { name: "切换输入方式" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "文字发送" }));
    fireEvent.change(screen.getByRole("textbox", { name: "输入文字参与讨论" }), { target: { value: "需要较长时间的任务" } });
    fireEvent.click(screen.getByRole("button", { name: "发送文字" }));
    fireEvent.click(await screen.findByRole("button", { name: "停止排队消息 1" }));
    await screen.findAllByText("已停止执行。消息可编辑或重试。");
    expect(screen.getByText("发送失败")).toBeTruthy();
    expect(screen.getByRole("button", { name: "重试" })).toBeTruthy();
    expect(invoke).toHaveBeenCalledWith(voiceChannels.localCancel, expect.objectContaining({ requestId: expect.any(String) }));
  });

  it("restores a saved draft and continues a queued message after reopening", async () => {
    const saved = structuredClone(work);
    saved.draft = "还没发出的草稿";
    saved.queue = [{
      id: "saved-queue", text: "重开后继续", createdAt: 2,
      settings: { backend: "ollama", voice: "vivian", playback: "steady" }, status: "queued",
    }];
    let finish!: (value: { text: string }) => void;
    const pending = new Promise<{ text: string }>((resolve) => { finish = resolve; });
    const baseInvoke = invoke.getMockImplementation() as (channel: string, payload?: unknown) => Promise<unknown>;
    invoke.mockImplementation((channel: string, payload?: any) => {
      if (channel === voiceChannels.list) return Promise.resolve([saved]);
      if (channel === voiceChannels.localAgentText && payload?.kind === "chat") return pending;
      return baseInvoke(channel, payload);
    });
    view();
    await screen.findByText("v5-local-voice");
    expect((screen.getByRole("textbox", { name: "输入文字参与讨论" }) as HTMLInputElement).value).toBe("还没发出的草稿");
    await screen.findByText("重开后继续");
    expect(liveKitClients[0].start).not.toHaveBeenCalled();
    finish({ text: "恢复执行完成" });
    await screen.findByText("恢复执行完成");
    expect(screen.queryByRole("list", { name: "待处理消息" })).toBeNull();
  });

  it("lets the user review and edit the summary before filling the original terminal", async () => {
    const sendBack = vi.fn(async () => undefined);
    view({ onSendBack: sendBack });
    await ready();

    fireEvent.click(screen.getByRole("button", { name: "整理结论并带回" }));
    const editor = await screen.findByRole("textbox", { name: "讨论结论" }) as HTMLTextAreaElement;
    expect(editor.value).toBe("检查实现，然后运行测试。");
    fireEvent.change(editor, { target: { value: "先检查实现，再运行完整测试。" } });
    fireEvent.click(screen.getByRole("button", { name: "填入原终端" }));

    await waitFor(() => expect(sendBack).toHaveBeenCalledExactlyOnceWith("session-1", "先检查实现，再运行完整测试。"));
    expect(invoke.mock.calls.some(([channel]) => channel === voiceChannels.localAgentText)).toBe(true);
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

/** A renderer-facing IPC double with the same baseline and three-way merge rules as voice:save. */
function discussionIpc(initial: VoiceDiscussion[] = [structuredClone(work)]) {
  const stored = new Map(initial.map((item) => [item.id, structuredClone(item)]));
  const fallback = invoke.getMockImplementation() as (channel: string, payload?: any) => Promise<unknown>;
  const writes: Array<{ id: string; draft: string; base: VoiceDiscussion }> = [];
  let hold: ReturnType<typeof deferred<void>> | undefined;
  let rejectNext: Error | undefined;
  invoke.mockImplementation(async (channel, payload) => {
    if (channel === voiceChannels.list) return structuredClone([...stored.values()]);
    if (channel === voiceChannels.create) {
      const created = await fallback(channel, payload) as VoiceDiscussion;
      stored.set(created.id, structuredClone(created));
      return created;
    }
    if (channel !== voiceChannels.save) return fallback(channel, payload);
    if (!payload?.base) throw new Error("讨论保存基线缺失，请重新打开讨论。");
    writes.push(structuredClone(payload));
    if (hold) await hold.promise;
    if (rejectNext) { const error = rejectNext; rejectNext = undefined; throw error; }
    const previous = stored.get(payload.id)!;
    const merged = mergeDiscussionContent(discussionContent(previous), discussionContent(payload), discussionContent(payload.base));
    const result = { ...previous, ...merged, updatedAt: new Date().toISOString() };
    stored.set(payload.id, structuredClone(result));
    return structuredClone(result);
  });
  return {
    stored, writes,
    hold() { hold = deferred<void>(); return hold; },
    release() { hold = undefined; },
    fail(error = new Error("磁盘暂时不可用")) { rejectNext = error; },
  };
}

function typeDraft(text: string) {
  fireEvent.change(screen.getByRole("textbox", { name: "输入文字参与讨论" }), { target: { value: text } });
}

describe("VoiceSidebar discussion save IPC contract", () => {
  it("claims the saved head and retries a failed result write without dispatching it again", async () => {
    const ipc = discussionIpc();
    const fallback = invoke.getMockImplementation() as (channel: string, payload?: unknown) => Promise<unknown>;
    const claims: string[] = [];
    let outcome: VoiceQueueOutcome | undefined;
    invoke.mockImplementation(async (channel, payload) => {
      const stored = ipc.stored.get("work")!;
      if (channel === voiceChannels.queueClaim) {
        const [head] = stored.queue ?? [];
        expect(head).toEqual(payload.expected);
        expect(head.status).toBe("queued");
        head.status = "running";
        claims.push(head.id);
        return { discussion: structuredClone(stored), token: "claimed-head" };
      }
      if (channel === voiceChannels.queueFinish) {
        expect(payload.token).toBe("claimed-head");
        outcome = payload.outcome;
        throw new Error("磁盘暂时不可用");
      }
      if (channel === voiceChannels.queueRetryResult) {
        const head = stored.queue!.shift()!;
        expect(outcome).toMatchObject({ kind: "completed", reply: { text: "本地回答" } });
        stored.messages.push({ id: head.id, text: head.text, role: "user", origin: "text", timestamp: head.createdAt });
        if (outcome?.kind === "completed" && outcome.reply) stored.messages.push(outcome.reply);
        return structuredClone(stored);
      }
      if (channel === voiceChannels.save && stored.queue?.[0]?.status === "running") {
        expect(payload.queue[0]).toEqual(stored.queue[0]);
      }
      return fallback(channel, payload);
    });
    view();
    await ready(false);
    typeDraft("通过主进程队列发送");
    fireEvent.click(screen.getByRole("button", { name: "发送文字" }));
    const retry = await screen.findByRole("button", { name: "重试保存结果" });
    expect(screen.getByText("结果待保存")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "撤销排队消息 1" })).toBeNull();
    expect(screen.queryByText("本地回答")).toBeNull();
    typeDraft("保留这条新草稿");
    fireEvent.click(retry);
    expect(await screen.findByText("本地回答")).toBeTruthy();
    expect(claims).toHaveLength(1);
    expect(invoke.mock.calls.filter(([channel]) => channel === voiceChannels.localAgentText)).toHaveLength(1);
    expect(ipc.stored.get("work")?.queue).toEqual([]);
    expect((screen.getByRole("textbox", { name: "输入文字参与讨论" }) as HTMLInputElement).value).toBe("保留这条新草稿");
  });

  it("adopts a head claimed elsewhere without dispatching or offering to edit it", async () => {
    const initial = {
      ...structuredClone(work),
      queue: [{
        id: "remote-head", text: "其他窗口已认领", createdAt: 2, status: "queued" as const,
        settings: { backend: "ollama" as const, voice: "vivian" as const, playback: "steady" as const },
      }],
    };
    const ipc = discussionIpc([initial]);
    const fallback = invoke.getMockImplementation() as (channel: string, payload?: unknown) => Promise<unknown>;
    invoke.mockImplementation(async (channel, payload) => {
      if (channel !== voiceChannels.queueClaim) return fallback(channel, payload);
      const stored = ipc.stored.get(work.id)!;
      stored.queue![0].status = "running";
      return { discussion: structuredClone(stored) };
    });
    view();
    await ready(false);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(voiceChannels.queueClaim, { id: work.id, expected: initial.queue[0] }));
    expect(screen.getByText("正在执行")).toBeTruthy();
    expect(screen.getByText("其他窗口已认领")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "编辑排队消息 1" })).toBeNull();
    expect(invoke.mock.calls.some(([channel]) => channel === voiceChannels.localAgentText)).toBe(false);
  });

  it("saves a first draft with its read baseline", async () => {
    const ipc = discussionIpc();
    view();
    await ready(false);
    typeDraft("first draft");
    await waitFor(() => expect(ipc.stored.get("work")?.draft).toBe("first draft"));
    expect(ipc.writes[0].base).toMatchObject({ id: "work", messages: work.messages, draft: "" });
  });

  it("uses a newly created discussion as the first save baseline", async () => {
    const ipc = discussionIpc([]);
    view();
    await ready(false);
    typeDraft("new conversation draft");
    await waitFor(() => expect(ipc.stored.get("new-1")?.draft).toBe("new conversation draft"));
    expect(ipc.writes[0].base).toMatchObject({ id: "new-1", messages: [], draft: "" });
  });

  it("serializes fast edits and preserves later typing and the server's merged messages", async () => {
    const ipc = discussionIpc();
    const first = ipc.hold();
    view();
    await ready(false);
    typeDraft("first");
    await waitFor(() => expect(ipc.writes).toHaveLength(1));
    typeDraft("second");
    const external = ipc.stored.get("work")!;
    external.messages.push({ id: "phone", role: "assistant", text: "来自手机", origin: "text", timestamp: 2 });
    ipc.stored.set("work", structuredClone(external));
    expect(ipc.writes).toHaveLength(1);
    await act(async () => { first.resolve(); ipc.release(); });
    await waitFor(() => expect(ipc.stored.get("work")?.draft).toBe("second"));
    expect(ipc.writes[1].base).toMatchObject({ draft: "first", messages: expect.arrayContaining([expect.objectContaining({ id: "phone" })]) });
    expect(screen.getByText("来自手机")).toBeTruthy();
    expect((screen.getByRole("textbox", { name: "输入文字参与讨论" }) as HTMLInputElement).value).toBe("second");
  });

  it("keeps a remote queue addition when a local queue edit arrives during a save", async () => {
    const initial = structuredClone(work);
    initial.queue = [{ id: "local-queue", text: "old", createdAt: 1, settings: { backend: "ollama", voice: "vivian", playback: "steady" }, status: "failed" }];
    const ipc = discussionIpc([initial]);
    const first = ipc.hold();
    view();
    await ready(false);
    typeDraft("first");
    await waitFor(() => expect(ipc.writes).toHaveLength(1));
    const remote = ipc.stored.get("work")!;
    remote.queue!.push({ ...remote.queue![0], id: "phone-queue", text: "from phone" });
    ipc.stored.set("work", structuredClone(remote));
    fireEvent.click(screen.getByRole("button", { name: "编辑排队消息 1" }));
    fireEvent.change(screen.getByRole("textbox", { name: "编辑排队消息 1" }), { target: { value: "edited locally" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await act(async () => { first.resolve(); ipc.release(); });
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("存在冲突"));
    expect(ipc.stored.get("work")?.queue?.map((item) => item.id)).toEqual(["local-queue", "phone-queue"]);
  });

  it("reports a remote correction that conflicts with a newer local transcript", async () => {
    const initial = structuredClone(work);
    initial.messages.push({ id: "livekit-user-spoken-1", role: "user", text: "original", origin: "voice", timestamp: 2 });
    const ipc = discussionIpc([initial]);
    const first = ipc.hold();
    view();
    await ready();
    typeDraft("first");
    await waitFor(() => expect(ipc.writes).toHaveLength(1));
    const remote = ipc.stored.get("work")!;
    remote.messages[1].text = "phone correction";
    ipc.stored.set("work", structuredClone(remote));
    const onTranscript = liveKitClients[0].start.mock.calls[0][0].onTranscript as (value: unknown) => void;
    act(() => onTranscript({ id: "spoken-1", role: "user", text: "local correction", final: true, startMs: 1, endMs: 2 }));
    await act(async () => { first.resolve(); ipc.release(); });
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("存在冲突"));
    expect(ipc.stored.get("work")?.messages[1].text).toBe("phone correction");
    expect(screen.getByText("local correction")).toBeTruthy();
  });

  it("keeps refreshed context returned by the server after a draft save", async () => {
    const ipc = discussionIpc();
    const first = ipc.hold();
    view();
    await ready(false);
    typeDraft("first");
    await waitFor(() => expect(ipc.writes).toHaveLength(1));
    const remote = ipc.stored.get("work")!;
    remote.context = { ...remote.context, projectPath: "/updated-project" };
    ipc.stored.set("work", structuredClone(remote));
    await act(async () => { first.resolve(); ipc.release(); });
    expect(ipc.stored.get("work")?.context.projectPath).toBe("/updated-project");
    await screen.findByText("项目 · /updated-project");
  });

  it("shows a remote draft merged with a local voice transcript", async () => {
    const ipc = discussionIpc();
    const remote = ipc.stored.get("work")!;
    remote.draft = "phone draft";
    ipc.stored.set("work", structuredClone(remote));
    view();
    await ready();
    const onTranscript = liveKitClients[0].start.mock.calls[0][0].onTranscript as (value: unknown) => void;
    act(() => onTranscript({ id: "spoken-2", role: "user", text: "spoken locally", final: true, startMs: 1, endMs: 2 }));
    await waitFor(() => expect(ipc.stored.get("work")?.messages.some((message) => message.text === "spoken locally")).toBe(true));
    await waitFor(() => expect((screen.getByRole("textbox", { name: "输入文字参与讨论" }) as HTMLInputElement).value).toBe("phone draft"));
  });

  it("keeps independent discussion versions when switching and flushes the pending draft on unmount", async () => {
    const older = { ...structuredClone(work), id: "older", title: "旧讨论", draft: "old", messages: [{ id: "old-1", role: "user" as const, origin: "text" as const, text: "旧问题", timestamp: 1 }] };
    const ipc = discussionIpc([structuredClone(work), older]);
    const { unmount } = view();
    await ready(false);
    typeDraft("work draft");
    fireEvent.click(screen.getByRole("button", { name: "历史讨论" }));
    fireEvent.click(screen.getByRole("button", { name: /旧讨论.*条对话/ }));
    await waitFor(() => expect((screen.getByRole("textbox", { name: "输入文字参与讨论" }) as HTMLInputElement).value).toBe("old"));
    typeDraft("older draft");
    unmount();
    await waitFor(() => expect(ipc.stored.get("work")?.draft).toBe("work draft"));
    await waitFor(() => expect(ipc.stored.get("older")?.draft).toBe("older draft"));
    expect(ipc.writes.find((write) => write.id === "older")?.base.id).toBe("older");
  });

  it("queues an unmount flush behind the in-flight write and advances its baseline", async () => {
    const ipc = discussionIpc();
    const first = ipc.hold();
    const { unmount } = view();
    await ready(false);
    typeDraft("first draft");
    await waitFor(() => expect(ipc.writes).toHaveLength(1));
    typeDraft("closing draft");
    unmount();
    expect(ipc.writes).toHaveLength(1);
    await act(async () => { first.resolve(); ipc.release(); });
    await waitFor(() => expect(ipc.stored.get("work")?.draft).toBe("closing draft"));
    expect(ipc.writes[1].base.draft).toBe("first draft");
  });

  it("retries a transient failure using the last successful baseline and the latest text", async () => {
    const ipc = discussionIpc();
    ipc.fail();
    view();
    await ready(false);
    typeDraft("before failure");
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("本地记录保存失败"));
    typeDraft("after failure");
    await waitFor(() => expect(ipc.stored.get("work")?.draft).toBe("after failure"));
    expect(ipc.writes[0].base.draft).toBe("");
    expect(ipc.writes[1].base.draft).toBe("");
  });

  it("clears an earlier error when the queued newer write succeeds", async () => {
    const ipc = discussionIpc();
    const first = ipc.hold();
    ipc.fail();
    view();
    await ready(false);
    typeDraft("first");
    await waitFor(() => expect(ipc.writes).toHaveLength(1));
    typeDraft("newer");
    await act(async () => { first.resolve(); ipc.release(); });
    await waitFor(() => expect(ipc.stored.get("work")?.draft).toBe("newer"));
    await waitFor(() => expect(screen.queryByRole("button", { name: "重试保存" })).toBeNull());
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("offers retry after a transient failure without requiring another keystroke", async () => {
    const ipc = discussionIpc();
    ipc.fail();
    view();
    await ready(false);
    typeDraft("keep this draft");
    fireEvent.click(await screen.findByRole("button", { name: "重试保存" }));
    await waitFor(() => expect(ipc.stored.get("work")?.draft).toBe("keep this draft"));
    await waitFor(() => expect(screen.queryByRole("button", { name: "重试保存" })).toBeNull());
    expect(ipc.writes).toHaveLength(2);
  });

  it("keeps a failed save visible after switching to another discussion", async () => {
    const older = { ...structuredClone(work), id: "older", title: "旧讨论", messages: [{ id: "old-1", role: "user" as const, origin: "text" as const, text: "旧问题", timestamp: 1 }] };
    const ipc = discussionIpc([structuredClone(work), older]);
    ipc.fail();
    view();
    await ready(false);
    typeDraft("unsaved");
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("本地记录保存失败"));
    fireEvent.click(screen.getByRole("button", { name: "历史讨论" }));
    fireEvent.click(screen.getByRole("button", { name: /旧讨论.*条对话/ }));
    await waitFor(() => expect((screen.getByRole("textbox", { name: "输入文字参与讨论" }) as HTMLInputElement).value).toBe(""));
    expect(screen.getByRole("alert").textContent).toContain("本地记录保存失败");
    fireEvent.click(screen.getByRole("button", { name: "重试保存" }));
    await waitFor(() => expect(ipc.stored.get("work")?.draft).toBe("unsaved"));
  });

  it("keeps a conflicting local draft and shows the conflict without overwriting the remote draft", async () => {
    const ipc = discussionIpc();
    view();
    await ready(false);
    const remote = ipc.stored.get("work")!;
    remote.draft = "phone edit";
    ipc.stored.set("work", structuredClone(remote));
    typeDraft("local edit");
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("存在冲突"));
    expect(ipc.stored.get("work")?.draft).toBe("phone edit");
    expect((screen.getByRole("textbox", { name: "输入文字参与讨论" }) as HTMLInputElement).value).toBe("local edit");
  });
});

describe("VoiceSidebar kept mounted for several Sessions", () => {
  const managedReady = { mode: "managed", installed: true, installing: false, running: true, available: true, phase: "ready", detail: "", downloadedBytes: 0, endpoint: "http://127.0.0.1:8768", logPath: "/tmp/qwen.log" } as const;

  it("moves every sidebar to the managed service's voices when one of them switches the mode", async () => {
    const baseInvoke = invoke.getMockImplementation() as (channel: string, payload?: unknown) => Promise<unknown>;
    let runtime: unknown = undefined;
    invoke.mockImplementation((channel: string, payload?: unknown) => {
      if (channel === voiceChannels.qwenRuntimeMode) { runtime = managedReady; return Promise.resolve(runtime); }
      if (channel === voiceChannels.qwenRuntimeStatus) return Promise.resolve(runtime ?? { ...managedReady, mode: "external", running: false, phase: "idle" });
      return baseInvoke(channel, payload);
    });
    render(<>
      <VoiceSidebar visible source={{ hostId: "host", sessionId: "session-1", projectPath: "/repo" }} onClose={vi.fn()} onSendBack={vi.fn()} />
      <VoiceSidebar visible source={{ hostId: "host", sessionId: "session-2", projectPath: "/repo" }} onClose={vi.fn()} onSendBack={vi.fn()} />
    </>);
    await waitFor(() => expect(screen.getAllByRole("button", { name: "语音设置" })).toHaveLength(2));
    // The first sidebar switches the service to Moshi's own deployment.
    fireEvent.click(screen.getAllByRole("button", { name: "语音设置" })[0]);
    fireEvent.click(await screen.findByRole("button", { name: "ELO 部署" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(voiceChannels.qwenRuntimeMode, { mode: "managed" }));
    // A call in the other sidebar uses a voice the managed service has.
    const second = screen.getAllByRole("button", { name: /语音通话|新建语音讨论/u }).at(-1)!;
    await waitFor(() => expect(second.hasAttribute("disabled")).toBe(false));
    fireEvent.click(second);
    await waitFor(() => expect(clients.some((client) => client.prepare.mock.calls.length > 0)).toBe(true));
    const prepared = clients.flatMap((client) => client.prepare.mock.calls.map((call) => call[0]));
    expect(new Set(prepared)).toEqual(new Set(["vivian"]));
  });

  it("migrates an obsolete voice and preserves the saved model address", async () => {
    localStorage.setItem("moshi-hub.local-voice.settings", JSON.stringify({ voice: "obsolete-preset", backend: "ollama", localModelUrl: "http://localhost:11434/v1" }));
    view();
    await ready(false);
    fireEvent.click(screen.getByRole("button", { name: "语音设置" }));
    const voice = screen.getByRole("combobox", { name: "角色音色" }) as HTMLSelectElement;
    expect(voice.value).toBe("vivian");
    expect([...voice.options].map(({ value }) => value)).toEqual(["vivian", "serena", "ryan", "aiden", "custom_0123456789abcdef"]);
    fireEvent.change(screen.getByRole("textbox", { name: "模型接口地址" }), { target: { value: "http://draft-only:1234/v1?token=unsaved" } });
    act(() => publishQwenRuntime({ mode: "managed", installed: true, installing: false, running: true, available: true, phase: "ready", detail: "", downloadedBytes: 0, endpoint: "http://localhost:8768", logPath: "/tmp/qwen.log" }));
    await waitFor(() => expect(JSON.parse(localStorage.getItem("moshi-hub.local-voice.settings")!).voice).toBe("vivian"));
    expect(JSON.parse(localStorage.getItem("moshi-hub.local-voice.settings")!).localModelUrl).toBe("http://localhost:11434/v1");
    expect((screen.getByRole("textbox", { name: "模型接口地址" }) as HTMLInputElement).value).toContain("draft-only");
  });

  it("preserves an unsaved compatible voice when returning to the external service", async () => {
    localStorage.setItem("moshi-hub.local-voice.settings", JSON.stringify({ voice: "vivian", backend: "ollama" }));
    localStorage.setItem("moshi-hub.local-voice.external-voice", "obsolete-preset");
    view();
    await ready(false);
    fireEvent.click(screen.getByRole("button", { name: "语音设置" }));
    act(() => publishQwenRuntime({ ...managedReady }));
    await waitFor(() => expect((screen.getByRole("combobox", { name: "角色音色" }) as HTMLSelectElement).value).toBe("vivian"));
    fireEvent.change(screen.getByRole("combobox", { name: "角色音色" }), { target: { value: "serena" } });
    act(() => publishQwenRuntime({ ...managedReady, mode: "external", running: false, phase: "idle" }));
    await waitFor(() => expect(JSON.parse(localStorage.getItem("moshi-hub.local-voice.settings")!).voice).toBe("vivian"));
    expect(localStorage.getItem("moshi-hub.local-voice.external-voice")).toBeNull();
    expect((screen.getByRole("combobox", { name: "角色音色" }) as HTMLSelectElement).value).toBe("serena");
  });

  it("gives every sidebar the voice settings one of them saved", async () => {
    render(<>
      <VoiceSidebar visible source={{ hostId: "host", sessionId: "session-1", projectPath: "/repo" }} onClose={vi.fn()} onSendBack={vi.fn()} />
      <VoiceSidebar visible source={{ hostId: "host", sessionId: "session-2", projectPath: "/repo" }} onClose={vi.fn()} onSendBack={vi.fn()} />
    </>);
    await waitFor(() => expect(screen.getAllByRole("button", { name: "语音设置" })).toHaveLength(2));
    fireEvent.click(screen.getAllByRole("button", { name: "语音设置" })[0]);
    fireEvent.change(await screen.findByRole("combobox", { name: "角色音色" }), { target: { value: "serena" } });
    fireEvent.click(screen.getByRole("button", { name: "保存设置" }));
    // The second sidebar's settings now show the saved voice, so saving there can't write the old one back.
    fireEvent.click(screen.getAllByRole("button", { name: "语音设置" })[1]);
    await waitFor(() => expect(screen.getAllByRole("combobox", { name: "角色音色" }).map((select) => (select as HTMLSelectElement).value)).toEqual(["serena", "serena"]));
  });
});

describe("VoiceSidebar English localization", () => {
  it("renders live, history, settings, and review views in English without CJK leaks and exposes data-voice-settings-toggle", async () => {
    const englishDiscussion: VoiceDiscussion = {
      ...structuredClone(work),
      title: "Local voice architecture",
      messages: [
        { id: "m1", role: "user", text: "What should we check next?", timestamp: Date.parse("2026-09-28T10:15:00.000Z"), origin: "text" },
        { id: "m2", role: "assistant", text: "Let us verify the diagram:\n```mermaid\nflowchart LR\nA --> B\n```", timestamp: Date.parse("2026-09-28T10:16:00.000Z"), origin: "text", modelLabel: "Ollama" },
      ],
    };
    diagramRender.mockResolvedValue({ svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 400"><text>Flow</text></svg>' });
    const baseInvoke = invoke.getMockImplementation() as (channel: string, payload?: unknown) => Promise<unknown>;
    invoke.mockImplementation((channel: string, payload?: unknown) => {
      if (channel === voiceChannels.list) return Promise.resolve([structuredClone(englishDiscussion)]);
      if (channel === voiceChannels.localVoices) return Promise.resolve([{ id: "custom_0123456789abcdef", label: "My voice" }]);
      if (channel === voiceChannels.localAgentText) return Promise.resolve({ text: "Verify implementation and run tests." });
      if (channel === voiceChannels.qwenRuntimeStatus) {
        return Promise.resolve({
          mode: "external", installed: false, installing: false, running: false,
          available: true, phase: "idle", detail: "", downloadedBytes: 0,
          endpoint: "http://127.0.0.1:8768", port: 8768, externalPort: 8768, managedPort: 8768, logPath: "/tmp/qwen.log",
        });
      }
      if (channel === voiceChannels.localSpeakerStatus) {
        return Promise.resolve({ available: true, enrolled: false, enabled: false, enrolling: false, samples: 0, requiredSamples: 3 });
      }
      return baseInvoke(channel, payload);
    });

    const rendered = view({ language: "en", readTerminalContext: () => ({ terminalSnapshot: "npm test" }) });
    await screen.findByText("v5-local-voice");
    await screen.findByRole("img", { name: "Mermaid diagram" });

    // Live view has no CJK leaks and exposes the localized settings toggle selector.
    const settingsToggle = rendered.container.querySelector("button[data-voice-settings-toggle]") as HTMLButtonElement | null;
    expect(settingsToggle).toBeTruthy();
    expect(settingsToggle?.getAttribute("aria-label")).toBe("Voice settings");
    expect(settingsToggle?.classList.contains("active")).toBe(false);
    expect(productText(rendered.container)).not.toMatch(CJK);

    // Settings view sets .active on button[data-voice-settings-toggle] and renders cleanly in English.
    fireEvent.click(settingsToggle!);
    expect(rendered.container.querySelector("button.active[data-voice-settings-toggle]")).toBe(settingsToggle);
    await screen.findByRole("button", { name: "Save settings" });
    expect(productText(rendered.container)).not.toMatch(CJK);

    // Switch call engine to subscription voice to check subscription settings copy too.
    fireEvent.change(screen.getByRole("combobox", { name: "Call engine" }), { target: { value: "subscription" } });
    await screen.findByRole("button", { name: "Refresh status" });
    expect(productText(rendered.container)).not.toMatch(CJK);

    // History view renders cleanly in English.
    fireEvent.click(screen.getByRole("button", { name: "Discussion history" }));
    await screen.findByRole("button", { name: "Clear history" });
    expect(productText(rendered.container)).not.toMatch(CJK);

    // Review view renders cleanly in English.
    fireEvent.click(screen.getByRole("button", { name: "Discussion history" }));
    fireEvent.click(await screen.findByRole("button", { name: "Summarize and send back" }));
    await screen.findByRole("button", { name: "Insert into terminal" });
    expect(productText(rendered.container)).not.toMatch(CJK);
  });
});
