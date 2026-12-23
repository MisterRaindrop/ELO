import type { VoiceService } from "../voice/voice-service";
import type { LocalVoiceBridge } from "../voice/local-voice-bridge";
import { DEFAULT_LOCAL_MODEL_URL, OLLAMA_DISCUSSION_MODEL, redactVoiceSecrets, type VoiceProgressEvent, type VoiceMessage, type LocalVoiceReasoningEffort } from "../../shared/voice";

type Backend = "default" | "subscription" | "api" | "claude" | "ollama";
export const MOBILE_SUMMARY_TEXT = "整理讨论结论：目标、已有结论、待验证点和下一步。";
type ProgressSource = {
  on?(event: "progress", listener: (event: VoiceProgressEvent) => void): unknown;
  off?(event: "progress", listener: (event: VoiceProgressEvent) => void): unknown;
};
type Run = { id: string; requestId: string; backend: Backend; cancelled: boolean; started: boolean; progress?: string; progressAt?: string; progressSteps?: string[] };
export class MobileDiscussions {
  private active = new Map<string, Run>();
  constructor(private voice: Pick<VoiceService, "list" | "appendMessage" | "chat" | "cancel" | "ensureLocalProject" | "refreshContext" | "codexModels" | "reserveMobileTurn"> & ProgressSource,
    private local: Pick<LocalVoiceBridge, "agentText" | "cancel"> & ProgressSource,
    private isLocalHost: (id: string) => boolean) {}
  options() { return { localModelUrl: DEFAULT_LOCAL_MODEL_URL, localModel: OLLAMA_DISCUSSION_MODEL }; }
  private async validateOptions(input: { id: string; codexModel?: unknown; reasoningEffort?: unknown; localModelUrl?: unknown; localModel?: unknown }, backend: Backend) {
    const effort = input.reasoningEffort;
    const allowed = backend === "subscription" ? ["auto", "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]
      : backend === "claude" ? ["auto", "low", "medium", "high", "xhigh", "max"] : backend === "ollama" ? ["auto", "low", "medium", "high"] : ["auto"];
    if (effort !== undefined && (typeof effort !== "string" || !allowed.includes(effort))) throw new Error("所选助手不支持该思考深度。");
    if (input.codexModel !== undefined && (backend !== "subscription" || typeof input.codexModel !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/u.test(input.codexModel))) throw new Error("Codex 模型无效。");
    if (backend !== "ollama" && (input.localModel !== undefined || input.localModelUrl !== undefined)) throw new Error("模型地址和名称只用于 Ollama。");
    if (input.localModelUrl !== undefined) {
      if (typeof input.localModelUrl !== "string" || input.localModelUrl.length > 2048) throw new Error("模型地址无效。");
      let url: URL;
      try { url = new URL(input.localModelUrl); } catch { throw new Error("模型地址无效。"); }
      if (!/^https?:$/u.test(url.protocol) || !url.hostname || url.username || url.password || url.search || url.hash || /[\u0000-\u0020\u007f]/u.test(input.localModelUrl)) throw new Error("模型地址无效，不可包含凭据、查询参数或空白。");
    }
    if (input.localModel !== undefined && (typeof input.localModel !== "string" || !input.localModel.trim() || input.localModel.length > 160 || /[\u0000-\u001f\u007f]/u.test(input.localModel))) throw new Error("模型名称无效。");
    // Validate against this discussion's actual Mac catalog before saving user text.
    if (backend === "subscription" && (input.codexModel || effort && effort !== "auto")) {
      const catalog = await this.voice.codexModels(input.id);
      const selected = catalog.models.find((model) => model.model === (input.codexModel ?? catalog.currentModel));
      if (!selected) throw new Error("模型已不可用，请刷新 Mac 模型列表。");
      if (effort && effort !== "auto" && !selected.supportedReasoningEfforts.includes(effort as LocalVoiceReasoningEffort)) throw new Error("该 Codex 模型不支持所选思考深度，请重新选择。");
    }
  }
  status() { return [...this.active.values()].map(({ id, requestId, backend, cancelled, progress, progressAt, progressSteps }) => ({ id, requestId, backend, cancelled, ...(progress && !cancelled ? { progress, progressAt, progressSteps: [...(progressSteps ?? [])] } : {}) })); }
  async cancel(value: unknown) {
    const input = value as { requestId?: string };
    const run = [...this.active.values()].find((item) => item.requestId === input?.requestId);
    if (!run) throw new Error("运行已结束或不存在");
    run.cancelled = true;
    delete run.progress; delete run.progressAt; delete run.progressSteps;
    // A provider cannot cancel a request that has not been dispatched yet.
    // Keep the discussion locked until outstanding work has actually settled.
    if (run.started) {
      if (run.backend === "claude" || run.backend === "ollama") await this.local.cancel(run.requestId);
      else this.voice.cancel(run.requestId);
    }
    return { cancelled: true };
  }
  summarize(value: unknown) {
    const input = value as { id?: unknown; requestId?: unknown } | null;
    // A summary always uses the Mac's configured subscription/API service.
    // Never accept a client prompt, project, tools or provider overrides here.
    return this.run({ id: input?.id, requestId: input?.requestId, text: MOBILE_SUMMARY_TEXT }, "summary");
  }
  send(value: unknown) { return this.run(value, "chat"); }
  private async run(value: unknown, kind: "chat" | "summary") {
    const input = value as { id: string; text: string; requestId: string; backend?: Backend; codexModel?: string; reasoningEffort?: LocalVoiceReasoningEffort; localModelUrl?: string; localModel?: string };
    if (typeof input?.id !== "string" || typeof input.text !== "string" || !input.text.trim() || input.text.length > 16_000 || typeof input.requestId !== "string" || !input.requestId || input.requestId.length > 100) throw new Error("消息内容无效");
    const backend = input.backend ?? "default";
    if (!["default", "subscription", "api", "claude", "ollama"].includes(backend)) throw new Error("助手类型无效");
    if (this.active.has(input.id)) throw new Error("这个讨论正在回复，请等待完成或取消。");
    if ([...this.active.values()].some((run) => run.requestId === input.requestId)) throw new Error("请求编号已在使用");
    const run: Run = { id: input.id, requestId: input.requestId, backend, cancelled: false, started: false };
    const checkCancelled = () => { if (run.cancelled) throw new Error("已取消回复。"); };
    this.active.set(input.id, run);
    // Subscribe only for this in-flight provider call; desktop/other requests
    // cannot populate this run, and every exit removes the listener.
    const source = backend === "claude" || backend === "ollama" ? this.local : this.voice;
    const progress = (event: VoiceProgressEvent) => {
      if (!run.started || run.cancelled || this.active.get(input.id) !== run || event?.requestId !== run.requestId || typeof event.text !== "string") return;
      const text = [...redactVoiceSecrets(event.text).replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ").trim()].slice(0, 500).join("");
      if (text) {
        run.progress = text; run.progressAt = new Date().toISOString();
        if (run.progressSteps?.at(-1) !== text) run.progressSteps = [...(run.progressSteps ?? []), text].slice(-24);
      }
    };
    const subscribed = !!source.on && !!source.off;
    if (subscribed) source.on!("progress", progress);
    let release: (() => void) | undefined;
    try {
      release = await this.voice.reserveMobileTurn(input.id); checkCancelled();
      await this.validateOptions(input, backend); checkCancelled();
      let discussion = (await this.voice.list()).find((item) => item.id === input.id);
      checkCancelled();
      if (!discussion) throw new Error("讨论不存在");
      if (discussion.messages.some((message) => message.id === input.requestId)) throw new Error("此消息已送达，请检查讨论记录后继续。");
      if (kind === "summary" && !discussion.messages.length) throw new Error("还没有可整理的讨论记录。");
      const source = discussion.context.source;
      if (backend === "claude" && source && !this.isLocalHost(source.hostId)) throw new Error("Claude 在 Mac 本机运行。远端项目请使用 Codex，或选择 Mac 上的项目。");
      if (source && kind !== "summary") discussion = { ...discussion, context: await this.voice.refreshContext(input.id, { hostId: source.hostId, sessionId: source.sessionId }) };
      checkCancelled();
      discussion = await this.voice.appendMessage(input.id, { id: input.requestId, role: "user", text: input.text.trim(), timestamp: Date.now(), origin: "text" });
      const messages: VoiceMessage[] = discussion.messages;
      checkCancelled();
      let reply: { text: string };
      if (backend === "claude" || backend === "ollama") {
        const projectPath = backend === "claude" ? await this.voice.ensureLocalProject(input.id, messages) : discussion.context.projectPath;
        checkCancelled(); run.started = true;
        reply = await this.local.agentText({ discussionId: input.id, requestId: input.requestId, backend, kind: "chat", delivery: "text", messages, context: discussion.context, projectPath, reasoningEffort: input.reasoningEffort,
          ...(backend === "ollama" ? { localModelUrl: input.localModelUrl, localModel: input.localModel } : {}) });
      } else {
        run.started = true;
        reply = await this.voice.chat({ id: input.id, requestId: input.requestId, messages, kind, delivery: "text", ...(kind === "summary" ? { historyOnly: true } : {}),
          ...(backend === "default" ? {} : { provider: backend }), ...(backend === "subscription" ? { codexModel: input.codexModel, reasoningEffort: input.reasoningEffort } : {}) });
      }
      checkCancelled();
      const current = (await this.voice.list()).find((item) => item.id === input.id);
      checkCancelled();
      if (!current) throw new Error("讨论已删除");
      const modelLabel = backend === "subscription" ? "Codex" : backend === "claude" ? "Claude" : backend === "ollama" ? "Ollama" : backend === "api" ? "API 助手" : "Mac 默认助手";
      await this.voice.appendMessage(input.id, { id: `${input.requestId}-reply`, role: "assistant", text: reply.text, timestamp: Date.now(), origin: "text", modelLabel, progressSteps: run.progressSteps });
      return (await this.voice.list()).find((item) => item.id === input.id);
    } finally {
      release?.();
      if (subscribed) source.off!("progress", progress);
      this.active.delete(input.id);
    }
  }
}
