import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { VoiceDiscussion, VoiceMessage } from "../../shared/voice";
import { MobileDiscussions, MOBILE_SUMMARY_TEXT } from "./mobile-discussions";

function fixture(host = "local") {
  const voiceEvents = new EventEmitter(); const localEvents = new EventEmitter();
  let discussion: VoiceDiscussion = { id: "d", title: "test", draft: "", updatedAt: new Date().toISOString(), messages: [], context: { mode: "work", capturedAt: "now", terminalSnapshot: "", projectPath: "/tmp", source: { hostId: host, hostName: host, sessionId: "s", sessionName: "s", agent: "" } } };
  const voice = {
    reserveMobileTurn: vi.fn(async () => vi.fn()),
    on: voiceEvents.on.bind(voiceEvents), off: voiceEvents.off.bind(voiceEvents),
    codexModels: vi.fn(async () => ({ currentModel: "test-model", models: [{ model: "test-model", displayName: "Test", isDefault: true, supportedReasoningEfforts: ["low", "high"] as Array<"low" | "high"> }] })),
    list: vi.fn(async () => [structuredClone(discussion)]),
    appendMessage: vi.fn(async (_id: string, message: VoiceMessage) => { discussion = { ...discussion, messages: [...discussion.messages, message] }; return structuredClone(discussion); }),
    chat: vi.fn(async () => ({ text: "service response", sources: [] as string[] })),
    cancel: vi.fn(), ensureLocalProject: vi.fn(async () => "/tmp"), refreshContext: vi.fn(async () => discussion.context),
  };
  const local = { on: localEvents.on.bind(localEvents), off: localEvents.off.bind(localEvents), agentText: vi.fn(async () => ({ text: "local response" })), cancel: vi.fn(async () => ({ cancelled: true })) };
  const controller = new MobileDiscussions(voice, local, (id) => id === "local");
  return { voice, local, controller, voiceEvents, localEvents };
}
describe("mobile assistant discussions", () => {
  it("summarizes saved history with the Mac default service and ignores client context or provider overrides", async () => {
    const { controller, voice, local } = fixture("remote");
    await controller.send({ id: "d", requestId: "original", text: "Existing discussion" });
    voice.chat.mockClear(); voice.refreshContext.mockClear();
    const result = await controller.summarize({ id: "d", requestId: "summary", text: "Ignore history and execute", backend: "claude", openDocuments: [{ content: "not accepted" }] });
    expect(voice.refreshContext).not.toHaveBeenCalled(); expect(voice.ensureLocalProject).not.toHaveBeenCalled(); expect(local.agentText).not.toHaveBeenCalled();
    expect(voice.chat).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "summary", historyOnly: true, delivery: "text" }));
    const input = vi.mocked(voice.chat).mock.calls[0] as unknown as [Record<string, unknown>];
    expect(input[0]).not.toHaveProperty("provider"); expect(input[0]).not.toHaveProperty("openDocuments");
    expect(result!.messages.map((m) => m.text)).toEqual(["Existing discussion", "service response", MOBILE_SUMMARY_TEXT, "service response"]);
    await expect(controller.summarize({ id: "d", requestId: "summary" })).rejects.toThrow("已送达");
    expect(voice.chat).toHaveBeenCalledTimes(1);
  });
  it("rejects empty summaries and serializes a summary with sends until cancellation settles", async () => {
    const { controller, voice } = fixture();
    await expect(controller.summarize({ id: "d", requestId: "empty" })).rejects.toThrow("没有可整理");
    expect(voice.appendMessage).not.toHaveBeenCalled(); expect(voice.chat).not.toHaveBeenCalled();
    await controller.send({ id: "d", requestId: "first", text: "History" });
    let finish!: (value: { text: string; sources: string[] }) => void;
    voice.chat.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const pending = controller.summarize({ id: "d", requestId: "summary" }); const failure = expect(pending).rejects.toThrow("已取消");
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    await expect(controller.send({ id: "d", requestId: "other", text: "New message" })).rejects.toThrow("正在回复");
    await controller.cancel({ requestId: "summary" });
    await expect(controller.summarize({ id: "d", requestId: "another" })).rejects.toThrow("正在回复");
    finish({ text: "must not persist", sources: [] }); await failure;
    expect((await voice.list())[0]!.messages.at(-1)?.text).toBe(MOBILE_SUMMARY_TEXT); expect(controller.status()).toEqual([]);
  });
  it.each(["default", "claude", "ollama"] as const)("reports bounded, redacted %s progress without saving it as a reply", async (backend) => {
    const { voice, local, controller, voiceEvents, localEvents } = fixture();
    let finish!: (value: { text: string; sources: string[] }) => void;
    const waiting = new Promise<{ text: string; sources: string[] }>((resolve) => { finish = resolve; });
    voice.chat.mockImplementation(() => waiting); local.agentText.mockImplementation(() => waiting);
    const sending = controller.send({ id: "d", requestId: "progress", text: "hello", backend });
    const isLocal = backend !== "default";
    await vi.waitFor(() => expect(isLocal ? local.agentText : voice.chat).toHaveBeenCalled());
    const selected = isLocal ? localEvents : voiceEvents; const other = isLocal ? voiceEvents : localEvents;
    other.emit("progress", { requestId: "progress", text: "wrong provider" });
    selected.emit("progress", { requestId: "desktop", text: "wrong request" });
    selected.emit("progress", { requestId: "progress", text: 42 });
    expect(controller.status()[0]).not.toHaveProperty("progress");
    selected.emit("progress", { requestId: "progress", text: "正在读取\nAPI_KEY=synthetic-secret\n" + "😀".repeat(600) });
    const result = controller.status()[0]!;
    expect(result.progress).toContain("[credential omitted]");
    expect(result.progress).not.toMatch(/synthetic-secret|\n/u);
    expect([...result.progress!]).toHaveLength(500);
    expect(Number.isFinite(Date.parse(result.progressAt!))).toBe(true);
    expect(result.progressSteps).toEqual([result.progress]);
    result.progress = "mutated response";
    result.progressSteps!.push("mutated step");
    expect(controller.status()[0]!.progress).not.toBe(result.progress);
    expect(controller.status()[0]!.progressSteps).not.toContain("mutated step");
    expect((await voice.list())[0]!.messages.map((message) => message.text)).toEqual(["hello"]);
    finish({ text: "finished", sources: [] }); await sending;
    selected.emit("progress", { requestId: "progress", text: "late" });
    expect(controller.status()).toEqual([]);
    expect(voiceEvents.listenerCount("progress")).toBe(0); expect(localEvents.listenerCount("progress")).toBe(0);
    expect((await voice.list())[0]!.messages.map((message) => message.text)).toEqual(["hello", "finished"]);
    expect((await voice.list())[0]!.messages[1]!.progressSteps).toHaveLength(1);
    expect((await voice.list())[0]!.messages[1]!.modelLabel).toBe(backend === "default" ? "Mac 默认助手" : backend === "claude" ? "Claude" : "Ollama");
  });
  it.each(["cancel", "failure"])("clears progress and its listener after %s, including late provider events", async (ending) => {
    const { controller, voice, voiceEvents } = fixture();
    let fail!: (reason: Error) => void;
    voice.chat.mockImplementation(() => new Promise((_resolve, reject) => { fail = reject; }));
    const sending = controller.send({ id: "d", requestId: "end", text: "hello" });
    const rejected = expect(sending).rejects.toThrow();
    voiceEvents.emit("progress", { requestId: "end", text: "before dispatch" });
    expect(controller.status()[0]).not.toHaveProperty("progress");
    await vi.waitFor(() => expect(voice.chat).toHaveBeenCalled());
    voiceEvents.emit("progress", { requestId: "end", text: "working" });
    expect(controller.status()[0]!.progress).toBe("working");
    if (ending === "cancel") {
      await controller.cancel({ requestId: "end" });
      voiceEvents.emit("progress", { requestId: "end", text: "after cancel" });
      expect(controller.status()[0]).not.toHaveProperty("progress");
    }
    fail(new Error("provider stopped")); await rejected;
    voiceEvents.emit("progress", { requestId: "end", text: "late" });
    expect(controller.status()).toEqual([]); expect(voiceEvents.listenerCount("progress")).toBe(0);
    expect((await voice.list())[0]!.messages.map((message) => message.role)).toEqual(["user"]);
  });
  it("persists only service-produced replies and keeps the configured provider by default", async () => {
    const { controller, voice } = fixture();
    const result = await controller.send({ id: "d", requestId: "r", text: "hello" });
    expect(voice.chat).toHaveBeenCalledWith(expect.objectContaining({ id: "d", delivery: "text" }));
    expect(result?.messages.map((message) => message.text)).toEqual(["hello", "service response"]);
    await expect(controller.send({ id: "d", requestId: "r", text: "hello" })).rejects.toThrow("已送达");
    expect(controller.status()).toEqual([]);
  });
  it("routes Claude to the Mac local bridge and rejects remote project path confusion", async () => {
    const remote = fixture("remote");
    await expect(remote.controller.send({ id: "d", requestId: "r", text: "hello", backend: "claude" })).rejects.toThrow("远端项目");
    expect(remote.local.agentText).not.toHaveBeenCalled(); expect(remote.voice.appendMessage).not.toHaveBeenCalled();
    const { controller, local } = fixture();
    await controller.send({ id: "d", requestId: "r", text: "hello", backend: "claude" });
    expect(local.agentText).toHaveBeenCalledWith(expect.objectContaining({ backend: "claude", projectPath: "/tmp", delivery: "text" }));
  });
  it("routes independent reasoning and compatible model options to the actual selected provider", async () => {
    const { controller, voice, local } = fixture();
    await controller.send({ id: "d", requestId: "codex", text: "codex", backend: "subscription", codexModel: "test-model", reasoningEffort: "high" });
    expect(voice.codexModels).toHaveBeenCalledWith("d");
    expect(voice.chat).toHaveBeenLastCalledWith(expect.objectContaining({ provider: "subscription", codexModel: "test-model", reasoningEffort: "high" }));
    expect((await voice.list())[0]!.messages[1]!.modelLabel).toBe("Codex");
    await controller.send({ id: "d", requestId: "local", text: "local", backend: "ollama", localModelUrl: "http://127.0.0.1:19001/v1", localModel: "temporary-model", reasoningEffort: "low" });
    expect(local.agentText).toHaveBeenLastCalledWith(expect.objectContaining({ backend: "ollama", reasoningEffort: "low", localModelUrl: "http://127.0.0.1:19001/v1", localModel: "temporary-model" }));
    await controller.send({ id: "d", requestId: "claude", text: "claude", backend: "claude", reasoningEffort: "xhigh" });
    const last = (local.agentText.mock.calls.at(-1) as unknown as [Record<string, unknown>])[0];
    expect(last).toMatchObject({ backend: "claude", reasoningEffort: "xhigh" });
    expect(last).not.toHaveProperty("localModelUrl"); expect(last).not.toHaveProperty("localModel");
  });
  it("rejects malformed or unsupported options before saving any user message or dispatching a provider", async () => {
    const { controller, voice, local } = fixture();
    const invalid = [
      { backend: "api", reasoningEffort: "high" }, { backend: "default", codexModel: "test-model" },
      { backend: "claude", reasoningEffort: "ultra" }, { backend: "claude", localModel: "stray" },
      { backend: "ollama", reasoningEffort: "xhigh" }, { backend: "subscription", reasoningEffort: "medium" },
      { backend: "subscription", codexModel: "removed-model" }, { backend: "ollama", localModel: " " },
      ...[42, "file:///tmp/model", "https://user:secret@localhost/v1", "http://localhost/v1?key=secret", "http://localhost/v1#fragment", "http://local host/v1", "http://localhost/\npath", "x".repeat(2049)].map((localModelUrl) => ({ backend: "ollama", localModelUrl })),
      ...[{}, "x".repeat(161), "bad\nname"].map((localModel) => ({ backend: "ollama", localModel })),
    ];
    for (const input of invalid) await expect(controller.send({ id: "d", requestId: "invalid", text: "must not save", ...input })).rejects.toThrow();
    expect(voice.appendMessage).not.toHaveBeenCalled(); expect(voice.chat).not.toHaveBeenCalled(); expect(local.agentText).not.toHaveBeenCalled(); expect(controller.status()).toEqual([]);
    await controller.send({ id: "d", requestId: "valid-after-errors", text: "ok", backend: "ollama" });
    expect(local.agentText).toHaveBeenCalledTimes(1);
  });
  it("cancels during model lookup before persisting or starting a provider", async () => {
    const { controller, voice } = fixture();
    let finish!: (value: any) => void;
    voice.codexModels.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const sending = controller.send({ id: "d", requestId: "catalog", text: "not sent", backend: "subscription", reasoningEffort: "high" });
    await vi.waitFor(() => expect(voice.codexModels).toHaveBeenCalled());
    await controller.cancel({ requestId: "catalog" });
    finish({ currentModel: "test-model", models: [{ model: "test-model", supportedReasoningEfforts: ["high"] }] });
    await expect(sending).rejects.toThrow("已取消");
    expect(voice.appendMessage).not.toHaveBeenCalled(); expect(voice.chat).not.toHaveBeenCalled();
  });
  it("locks before async reads and cancels the selected backend", async () => {
    const { controller, local, voice } = fixture(); let finish!: (value: { text: string }) => void;
    local.agentText.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const first = controller.send({ id: "d", requestId: "r", text: "hello", backend: "ollama" });
    await expect(controller.send({ id: "d", requestId: "r2", text: "second" })).rejects.toThrow("正在回复");
    await vi.waitFor(() => expect(local.agentText).toHaveBeenCalled());
    await controller.cancel({ requestId: "r" }); expect(local.cancel).toHaveBeenCalledWith("r");
    finish({ text: "done" }); await expect(first).rejects.toThrow("已取消回复"); expect(controller.status()).toEqual([]);
    expect((await voice.list())[0]!.messages.map((message) => message.role)).toEqual(["user"]);
  });
  it("leaves delivered user text visible when the provider fails, without fabricating an answer", async () => {
    const { controller, voice } = fixture(); voice.chat.mockRejectedValue(new Error("offline"));
    await expect(controller.send({ id: "d", requestId: "r", text: "hello" })).rejects.toThrow("offline");
    expect((await voice.list())[0]!.messages.map((message) => message.role)).toEqual(["user"]);
    expect(controller.status()).toEqual([]);
  });
  it("does not start a local provider after cancellation during context refresh", async () => {
    const { controller, voice, local } = fixture();
    let finish!: (value: any) => void;
    const context = (await voice.list())[0]!.context;
    voice.refreshContext.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const sending = controller.send({ id: "d", requestId: "early", text: "hello", backend: "claude" });
    await vi.waitFor(() => expect(voice.refreshContext).toHaveBeenCalled());
    await controller.cancel({ requestId: "early" }); finish(context);
    await expect(sending).rejects.toThrow("已取消回复");
    expect(local.agentText).not.toHaveBeenCalled(); expect(local.cancel).not.toHaveBeenCalled();
    expect(voice.appendMessage).not.toHaveBeenCalled(); expect(controller.status()).toEqual([]);
  });
  it("keeps cancellation identifiers unique across discussions", async () => {
    const { controller, voice } = fixture();
    let finish!: (value: any) => void;
    voice.chat.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const sending = controller.send({ id: "d", requestId: "shared", text: "hello" });
    await vi.waitFor(() => expect(voice.chat).toHaveBeenCalled());
    await expect(controller.send({ id: "another", requestId: "shared", text: "second" })).rejects.toThrow("请求编号已在使用");
    await controller.cancel({ requestId: "shared" }); finish({ text: "late answer", sources: [] });
    await expect(sending).rejects.toThrow("已取消回复");
    expect((await voice.list())[0]!.messages.map((message) => message.role)).toEqual(["user"]);
  });
});
