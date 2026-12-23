import { spawn, type ChildProcess } from "node:child_process";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { completedSpeech, type DiscussionReply } from "../../shared/spoken-reply";
import type { Language } from "../../shared/contracts";
import { voiceSpokenReplyInstructions, parseVoiceSpokenReply } from "./voice-language";
import { readCompletionStream } from "./completion-stream";

import {
  OLLAMA_DISCUSSION_MODEL,
  DEFAULT_LOCAL_MODEL_URL,
  redactVoiceSecrets,
  type LocalAgentTextRequest,
  type LocalVoiceEvent,
  type LocalVoicePayload,
  type LocalVoicePrepareRequest,
  type LocalVoiceOption,
  type LocalVoiceRole,
  type LocalVoiceRunRequest,
  type VoiceMessage,
} from "../../shared/voice";

const DEFAULT_BASE_URL = "http://127.0.0.1:8768";
const MAX_EVENT_BUFFER = 8 * 1024 * 1024;
const DEFAULT_CORRECTION_TERMS = "Codex, Ollama, Claude, LiveKit, MLX, Qwen, PostgreSQL, Git, CI";

function isLocalVoiceId(value: unknown): value is LocalVoiceRole {
  return typeof value === "string" && /^(?:vivian|serena|ryan|aiden|custom_[0-9a-f]{16})$/u.test(value);
}

export function normalizeLocalVoiceId(value: string): LocalVoiceRole {
  return isLocalVoiceId(value) ? value : "vivian";
}

interface BridgeOptions {
  baseUrl?: string;
  /** Dynamic endpoint for the Qwen server when the configured port changes at runtime. */
  qwenUrl?: () => string | undefined;
  /** The access token of the Qwen server Moshi started; a server started by hand needs none. */
  qwenToken?: () => string | undefined;
  language?: () => Language;
  fetch?: typeof fetch;
  claudeCandidates?: string[];
  approveClaude?: (request: ClaudeApprovalRequest, signal?: AbortSignal) => Promise<boolean>;
  spawnClaude?: typeof spawn;
}

export interface ClaudeApprovalRequest {
  tool: string;
  detail: string;
  cwd: string;
}

interface ActiveRequest {
  controller: AbortController;
  child?: ChildProcess;
  speech?: boolean;
}

function requestId(value: unknown, language: Language): string {
  if (typeof value !== "string" || !value || value.length > 160) throw new Error(language === "en" ? "Invalid local voice request ID." : "本地语音请求编号无效。");
  return value;
}

function cleanText(value: unknown, limit: number, language: Language): string {
  if (typeof value !== "string" || !value.trim() || value.length > limit) throw new Error(language === "en" ? "Local voice text is invalid or too long." : "本地语音文本无效或过长。");
  return redactVoiceSecrets(value.trim());
}

function correctedTranscript(original: string, output: string): string {
  const candidate = output.trim().replace(/^[“"](.+)[”"]$/su, "$1").trim();
  if (!candidate || candidate.includes("\n") || /^(?:校对|修改|识别结果|更正|corrected(?: transcript)?|correction)\s*[:：]/iu.test(candidate)) return original;
  if (candidate.length > original.length * 1.5 + 12 || candidate.length < original.length * 0.55) return original;
  const negations = (text: string): number => (text.match(/[不没无未别]|\b(?:not|no|never|without|cannot)\b|n['’]t\b/giu) ?? []).length;
  if (negations(candidate) !== negations(original)) return original;
  const numbers = (text: string): string => (text.match(/[0-9０-９]+/gu) ?? []).join("|");
  if (numbers(candidate) !== numbers(original)) return original;
  const left = [...original];
  const right = [...candidate];
  const row = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i++) {
    let previous = row[0];
    row[0] = i;
    for (let j = 1; j <= right.length; j++) {
      const above = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (left[i - 1] === right[j - 1] ? 0 : 1));
      previous = above;
    }
  }
  return row[right.length] <= Math.max(2, Math.ceil(left.length * 0.4)) ? candidate : original;
}

async function responseError(response: Response, language: Language): Promise<string> {
  try {
    const value = await response.json() as { error?: unknown };
    if (typeof value.error === "string" && value.error.trim()) return value.error;
  } catch { /* Fall back to the status below. */ }
  return language === "en" ? `Local voice service returned HTTP ${response.status}` : `本地语音服务返回 ${response.status}`;
}

export class LocalVoiceBridge extends EventEmitter {
  private readonly baseUrl: string;
  private readonly qwenUrl?: () => string | undefined;
  private readonly fetcher: typeof fetch;
  private readonly qwenToken: () => string | undefined;
  private readonly language: () => Language;
  private readonly requests = new Map<string, ActiveRequest>();
  private readonly claudeCandidates: string[];
  private readonly approveClaude?: BridgeOptions["approveClaude"];
  private readonly spawnClaude: typeof spawn;
  private ollamaWarmups = new Map<string, Promise<void>>();

  private progress(id: string, text: string): void { this.emit("progress", { requestId: id, text }); }

  constructor(options: BridgeOptions = {}) {
    super();
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/u, "");
    this.qwenUrl = options.qwenUrl;
    this.fetcher = options.fetch ?? fetch;
    this.qwenToken = options.qwenToken ?? (() => undefined);
    this.language = options.language ?? (() => "zh-CN");
    this.approveClaude = options.approveClaude;
    this.spawnClaude = options.spawnClaude ?? spawn;
    this.claudeCandidates = options.claudeCandidates ?? [
      process.env.CLAUDE_PATH ?? "",
      join(homedir(), ".local/bin/claude"),
      "/opt/homebrew/bin/claude",
      "/usr/local/bin/claude",
    ];
  }

  private text(zh: string, en: string): string { return this.language() === "en" ? en : zh; }

  private endpoint(): string {
    return (this.qwenUrl?.() || this.baseUrl).replace(/\/+$/u, "");
  }

  /** A request to the Qwen server, carrying Moshi's token when it has one. */
  private qwen(path: string, init: RequestInit = {}): Promise<Response> {
    const token = this.qwenToken();
    return this.fetcher(`${this.endpoint()}${path}`, token ? { ...init, headers: { ...init.headers as Record<string, string>, "X-Moshi-Token": token } } : init);
  }

  async health(): Promise<{ available: boolean; endpoint: string; error?: string }> {
    const endpoint = this.endpoint();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2_500);
    try {
      const response = await this.qwen("/", { signal: controller.signal });
      await response.body?.cancel().catch(() => undefined);
      // One request: the voice list's own errors belong to voices(), where the phone shows them.
      return { available: response.ok, endpoint, ...(!response.ok ? { error: `HTTP ${response.status}` } : {}) };
    } catch (error) {
      return { available: false, endpoint, error: error instanceof Error ? error.message : this.text("无法连接", "Unable to connect") };
    } finally {
      clearTimeout(timer);
    }
  }

  async voices(): Promise<LocalVoiceOption[]> {
    const response = await this.qwen("/api/voices", { signal: AbortSignal.timeout(4_000) });
    if (!response.ok) throw new Error(await responseError(response, this.language()));
    const value = await response.json().catch(() => undefined) as { voices?: LocalVoiceOption[] } | undefined;
    // A list that answers but isn't one means another program holds the port.
    if (!Array.isArray(value?.voices)) throw new Error(this.text("端口上不是兼容的 Qwen 语音服务", "The service on this port is not compatible with Qwen voice."));
    const voices = new Map<LocalVoiceRole, LocalVoiceOption>();
    for (const voice of value.voices) {
      if (!isLocalVoiceId(voice?.id) || typeof voice.label !== "string" || !voice.label.trim() || voice.label.length > 80) continue;
      voices.set(voice.id, { id: voice.id, label: voice.id === "vivian" ? "Vivian" : voice.label });
    }
    return [...voices.values()];
  }

  async importVoice(label: string, sourceText: string, audio: Uint8Array): Promise<LocalVoiceOption> {
    if (!label.trim() || label.length > 30 || !sourceText.trim() || sourceText.length > 300 || audio.length > 20 * 1024 * 1024) throw new Error(this.text("自定义音色名称、文字或录音大小无效。", "The custom voice name, transcript, or recording size is invalid."));
    const response = await this.qwen("/api/import-voice", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ label: label.trim(), source_text: sourceText.trim(), audio: Buffer.from(audio).toString("base64") }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(await responseError(response, this.language()));
    const value = await response.json() as LocalVoiceOption;
    if (!isLocalVoiceId(value?.id) || !value.id.startsWith("custom_")) {
      throw new Error(this.text("语音服务返回了无效音色编号。", "The voice service returned an invalid custom voice ID."));
    }
    return value;
  }

  async warmupOllama(input?: { localModelUrl?: string; localModel?: string }): Promise<void> {
    if (input?.localModelUrl && input.localModelUrl.replace(/\/+$/u, "") !== DEFAULT_LOCAL_MODEL_URL) return;
    const model = this.localModel(input?.localModel);
    if (!this.ollamaWarmups.has(model)) {
      const pending = (async () => {
        const response = await this.fetcher("http://127.0.0.1:11434/api/generate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model, prompt: "", stream: false, keep_alive: "1h" }),
          signal: AbortSignal.timeout(90_000),
        });
        if (!response.ok) throw new Error(this.text(`Ollama 预热失败：${response.status}`, `Ollama warmup returned HTTP ${response.status}.`));
        await response.body?.cancel();
      })().finally(() => {
        // A later call must refresh Ollama's keep_alive after the prior hour.
        this.ollamaWarmups.delete(model);
      });
      this.ollamaWarmups.set(model, pending);
    }
    return this.ollamaWarmups.get(model);
  }

  async prepare(input: LocalVoicePrepareRequest): Promise<{ target: string; warmup_s: number; reused: boolean }> {
    if (typeof input?.target !== "string" || !input.target) throw new Error(this.text("请选择有效音色。", "Select a valid voice."));
    const response = await this.qwen("/api/prepare", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target: normalizeLocalVoiceId(input.target) }),
      signal: AbortSignal.timeout(180_000),
    });
    if (!response.ok) throw new Error(await responseError(response, this.language()));
    return await response.json() as { target: string; warmup_s: number; reused: boolean };
  }

  async run(input: LocalVoiceRunRequest): Promise<void> {
    const id = requestId(input?.requestId, this.language());
    if (this.requests.has(id)) throw new Error(this.text("本地语音请求正在运行。", "The local voice request is already running."));
    if (typeof input?.target !== "string" || !input.target) throw new Error(this.text("请选择有效音色。", "Select a valid voice."));
    if (input.mode !== "direct" && input.mode !== "reply") throw new Error(this.text("本地语音模式无效。", "Invalid local voice mode."));
    const text = cleanText(input.text, 220, this.language());
    const controller = new AbortController();
    this.requests.set(id, { controller, speech: true });
    try {
      const response = await this.qwen("/api/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ target: normalizeLocalVoiceId(input.target), text, mode: input.mode }),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(await responseError(response, this.language()));
      if (!response.body) throw new Error(this.text("本地语音服务没有返回音频流。", "The local voice service returned no audio stream."));
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let finished = false;
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        if (buffer.length > MAX_EVENT_BUFFER) throw new Error(this.text("本地语音事件流过大。", "The local voice event stream is too large."));
        let boundary = buffer.indexOf("\n\n");
        while (boundary >= 0) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          for (const line of block.split("\n")) {
            if (!line.startsWith("data: ")) continue;
            const event = JSON.parse(line.slice(6)) as LocalVoicePayload;
            if (event.type === "done" || event.type === "cancelled" || event.type === "error") finished = true;
            this.emit("event", { ...event, requestId: id } as LocalVoiceEvent);
          }
          boundary = buffer.indexOf("\n\n");
        }
      }
      // The renderer waits for a final event; a cut-off stream must not leave it hanging.
      if (!finished && !controller.signal.aborted) throw new Error(this.text("本地语音服务提前结束了音频流，请重试。", "The local voice service closed the audio stream early. Try again."));
    } catch (error) {
      if (!controller.signal.aborted) {
        const message = error instanceof Error ? error.message : this.text("本地语音失败。", "Local voice failed.");
        this.emit("event", { requestId: id, type: "error", message } satisfies LocalVoiceEvent);
        throw error;
      }
    } finally {
      this.requests.delete(id);
    }
  }

  async cancel(idValue: unknown): Promise<{ cancelled: boolean }> {
    const id = requestId(idValue, this.language());
    const active = this.requests.get(id);
    if (!active) return { cancelled: false };
    active.controller.abort();
    active.child?.kill("SIGTERM");
    this.requests.delete(id);
    // Text requests belong to their process/fetch. Cancelling one must not
    // stop a separate speech run through the shared Qwen endpoint.
    if (active.speech) {
      const response = await this.qwen("/api/cancel", { method: "POST", signal: AbortSignal.timeout(4_000) });
      await response.body?.cancel();
    }
    return { cancelled: true };
  }

  async agentText(input: LocalAgentTextRequest): Promise<DiscussionReply> {
    const id = requestId(input?.requestId, this.language());
    if (!input || !["ollama", "claude"].includes(input.backend) || !["chat", "summary", "correction"].includes(input.kind)
      || (input.kind === "correction" && input.backend !== "ollama")) throw new Error(this.text("本地 Agent 请求无效。", "Invalid local agent request."));
    if (input.delivery !== undefined && input.delivery !== "voice" && input.delivery !== "text") throw new Error(this.text("本地 Agent 输出方式无效。", "Invalid local agent output mode."));
    if (input.reasoningEffort !== undefined
      && !(input.backend === "ollama" ? ["auto", "low", "medium", "high"] : ["auto", "low", "medium", "high", "xhigh", "max"]).includes(input.reasoningEffort)) {
      throw new Error(this.text("所选后端不支持该思考深度。", "The selected backend does not support this reasoning effort."));
    }
    if (this.requests.has(id)) throw new Error(this.text("本地 Agent 请求正在运行。", "The local agent request is already running."));
    if (input.backend === "ollama") return this.ollamaText(id, input);
    const controller = new AbortController();
    this.requests.set(id, { controller });
    try { return await this.claudeText(id, input, controller); }
    finally { if (this.requests.get(id)?.controller === controller) this.requests.delete(id); }
  }

  private async claudeText(id: string, input: LocalAgentTextRequest, controller: AbortController): Promise<DiscussionReply> {
    this.progress(id, this.text("正在启动 Claude", "Starting Claude"));
    const executable = await this.findClaude();
    const cwd = await this.localDirectory(input.projectPath);
    controller.signal.throwIfAborted();
    const messages = this.recentMessages(input.messages);
    const prompt = [
      input.kind === "summary"
        ? this.text("用用户的语言把讨论整理成给原终端助手的实施说明，包含目标、结论、待验证点和下一步。", "Write a short handoff in the user's language for the linked terminal assistant. Include the goal, conclusions, open questions, and next steps.")
        : this.text("在 ELO 的语音讨论中，用用户的语言完成最后一个请求。讲解时先读取文件核实；实现时可用原生工具，并遵守 Claude 的权限审批。", "Answer the last request in the user's language. Read files before explaining. For implementation requests, use native tools subject to Claude's approval requirements."),
      this.text("侧栏讨论与原终端独立。不要声称已发送内容；用户只要求讨论或讲解时不要修改文件。", "This discussion is separate from the linked terminal. Do not claim to have sent anything there. Keep explanations and reviews read-only."),
      ...(input.delivery === "voice" ? [this.callInstructions(), voiceSpokenReplyInstructions(this.language())] : []),
      `${this.text("讨论上下文：", "Discussion context: ")}${JSON.stringify(input.context)}`,
      `${this.text("当前打开的文件（临时参考）：", "Open files (temporary reference): ")}${redactVoiceSecrets(JSON.stringify(input.openDocuments ?? []).slice(0, 24_000))}`,
      `${this.text("最近对话：", "Recent messages: ")}${JSON.stringify(messages.map(({ role, text }) => ({ role, text })))}`,
    ].join("\n");
    const child = this.spawnClaude(executable, [
      "--print",
      ...(input.reasoningEffort && input.reasoningEffort !== "auto" ? ["--effort", input.reasoningEffort] : []),
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--verbose",
      "--permission-mode", "manual",
      "--permission-prompts", "host",
      "--no-session-persistence",
    ], { cwd, env: process.env, stdio: ["pipe", "pipe", "pipe"] });
    this.requests.set(id, { controller, child });
    child.stdin?.write(`${JSON.stringify({ type: "user", message: { role: "user", content: prompt } })}\n`);
    let stdout = "";
    let outputBuffer = "";
    let finalText = "";
    let stderr = "";
    let resultError = "";
    const timer = setTimeout(() => controller.abort(new Error(this.text("Claude 回答超时。", "The Claude reply timed out."))), 600_000);
    const stop = (): void => { child.kill("SIGTERM"); };
    controller.signal.addEventListener("abort", stop, { once: true });
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      outputBuffer = (outputBuffer + chunk).slice(-400_000);
      let end = outputBuffer.indexOf("\n");
      while (end >= 0) {
        const line = outputBuffer.slice(0, end);
        outputBuffer = outputBuffer.slice(end + 1);
        try {
          const event = JSON.parse(line) as { type?: string; result?: string; is_error?: boolean; message?: { content?: Array<{ type?: string; name?: string }> }; request_id?: string; request?: { subtype?: string; tool_name?: string; input?: Record<string, unknown> } };
          if (event.type === "result" && typeof event.result === "string") {
            if (event.is_error) resultError = event.result;
            else finalText = event.result;
          }
          if (event.type === "control_request" && typeof event.request_id === "string") {
            void (async () => {
              const tool = event.request?.tool_name ?? this.text("未知操作", "Unknown operation");
              const detail = JSON.stringify(event.request?.input ?? {}).slice(0, 3500);
              this.progress(id, `等待你确认 ${tool}`);
              const allowed = event.request?.subtype === "can_use_tool" && !!this.approveClaude
                ? await this.approveClaude({ tool, detail, cwd }, controller.signal).catch(() => false) : false;
              if (!child.stdin?.writable || controller.signal.aborted) return;
              const response = allowed
                ? { behavior: "allow", updatedInput: event.request?.input ?? {} }
                : { behavior: "deny", message: this.text("用户未批准这项操作。", "The user declined this operation.") };
              child.stdin.write(`${JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: event.request_id, response } })}\n`);
            })();
          }
          if (event.type === "assistant") for (const part of event.message?.content ?? []) {
            if (part.type === "tool_use") this.progress(id, this.toolStatus(part.name));
          }
          if (event.type === "user" && event.message?.content?.some((part) => part.type === "tool_result")) this.progress(id, this.text("正在整理读取结果", "Putting together the results"));
          if (event.type === "system") this.progress(id, this.text("Claude 已连接", "Claude connected"));
        } catch { stdout = (stdout + line).slice(-400_000); }
        end = outputBuffer.indexOf("\n");
      }
    });
    child.stderr?.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-20_000); });
    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
      controller.signal.throwIfAborted();
      if (code !== 0 || resultError) throw new Error((resultError || stderr).trim().slice(-800) || this.text(`Claude 退出码 ${code}`, `Claude exited with code ${code}.`));
      const text = redactVoiceSecrets((finalText || stdout).trim());
      if (!text) throw new Error(this.text("Claude 没有返回可朗读的回答。", "Claude returned no spoken reply."));
      return input.delivery === "voice" ? parseVoiceSpokenReply(text, this.language()) : { text };
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener("abort", stop);
    }
  }

  private callInstructions(): string {
    return this.text("当前是 LiveKit 语音通话，口头答复会由本地 Qwen 合成并播放。听不到声音时应视为播放故障。",
      "The user is on a LiveKit call. Local Qwen speaks the reply. If the user cannot hear it, treat it as a playback issue.");
  }

  dispose(): void {
    for (const active of this.requests.values()) {
      active.controller.abort();
      active.child?.kill("SIGTERM");
    }
    this.requests.clear();
  }

  private recentMessages(value: unknown): VoiceMessage[] {
    if (!Array.isArray(value)) throw new Error(this.text("对话记录无效。", "Invalid conversation history."));
    const picked: VoiceMessage[] = [];
    let budget = 28_000;
    for (const message of (value as VoiceMessage[]).slice(-70).reverse()) {
      if (budget <= 0) break;
      if (!message || typeof message.text !== "string") throw new Error(this.text("对话记录无效。", "Invalid conversation history."));
      if (!message.text.trim()) continue;
      const text = cleanText(message.text.slice(-Math.min(8_000, budget)), 8_000, this.language());
      picked.unshift({ ...message, text });
      budget -= text.length;
    }
    return picked;
  }

  private async ollamaText(id: string, input: LocalAgentTextRequest): Promise<DiscussionReply> {
    // Validate before registering the id, so a rejected request never stays "running".
    const messages = this.recentMessages(input.messages);
    const correction = input.kind === "correction";
    const original = correction ? messages.at(-1)?.text ?? "" : "";
    if (correction && (original.length < 4 || original.length > 800)) return { text: original };
    const task = input.kind === "summary"
      ? this.text("用用户的语言把讨论整理成简短的实施说明，包含目标、结论、待验证点和下一步。", "Write a short implementation handoff in the user's language. Include the goal, conclusions, open questions, and next steps.")
      : input.delivery === "voice" ? voiceSpokenReplyInstructions(this.language())
      : this.text("根据最近对话，用用户的语言回答最后一个问题。一到三句口语，不要 Markdown。", "Use the recent conversation to answer the last question in the user's language. Use one to three conversational sentences without Markdown.");
    const effort = input.reasoningEffort && input.reasoningEffort !== "auto" ? input.reasoningEffort : undefined;
    if (effort && !["low", "medium", "high"].includes(effort)) throw new Error(this.text("本地兼容模型只提供低、中、高三档思考深度。", "Local compatible models support low, medium, and high reasoning effort."));
    const controller = new AbortController();
    this.requests.set(id, { controller });
    let correctionTimedOut = false;
    const timeout = correction ? setTimeout(() => {
      correctionTimedOut = true;
      controller.abort(new Error(this.text("语音校对超时", "Transcript correction timed out")));
    }, 3_000) : undefined;
    try {
      const url = this.localModelUrl(input.localModelUrl);
      const model = this.localModel(input.localModel);
      this.progress(id, correction ? this.text("正在校对语音", "Correcting the transcript") : this.text(`正在连接 ${model}`, `Connecting to ${model}`));
      const parsedUrl = new URL(url);
      const nativeOllama = (correction || (input.delivery === "voice" && !effort)) && parsedUrl.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(parsedUrl.hostname)
        && parsedUrl.port === "11434" && parsedUrl.pathname === "/v1";
      const terms = `${String(input.recognitionTerms ?? "").slice(0, 240)}, ${DEFAULT_CORRECTION_TERMS}`;
      const correctionMessages = [
        { role: "system", content: this.text(
          `只校对语音识别文本，保留原语言。仅修正明显的同音错字、技术名词和标点；保留原意、语气、否定词、数字和不确定内容。不要回答问题，不要扩写或解释，只输出校对后的原句。常用技术词：${terms}`,
          `Correct the transcript in its original language. Fix clear sound-alike errors, technical terms, and punctuation. Preserve meaning, tone, negations, numbers, and uncertainty. Return only the corrected transcript. Common technical terms: ${terms}`,
        ) },
        { role: "user", content: `${this.text("最近讨论（仅供识别专有名词）：", "Recent messages (for identifying proper nouns): ")}${JSON.stringify(messages.slice(-5, -1).map(({ text }) => text.slice(0, 200)))}\n${this.text("待校对：", "Transcript: ")}${original}` },
      ];
      const chatMessages = [
        { role: "system", content: [task, ...(input.delivery === "voice" ? [this.callInstructions()] : []),
          `${this.text("只做只读分析，不执行命令。参考上下文：", "Perform read-only analysis without running commands. Reference context: ")}${JSON.stringify(input.context)}`,
          `${this.text("当前打开文件（临时参考）：", "Open files (temporary reference): ")}${redactVoiceSecrets(JSON.stringify(input.openDocuments ?? []).slice(0, 24_000))}`,
        ].join("\n") },
        ...messages.map(({ role, text }) => ({ role, content: text })),
      ];
      const response = await this.fetcher(nativeOllama ? `${parsedUrl.origin}/api/chat` : `${url}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(nativeOllama ? {
          model, stream: !correction, think: false, keep_alive: "1h",
          options: { ...(correction ? { temperature: 0 } : {}), num_predict: correction ? 220 : 2400 },
          messages: correction ? correctionMessages : chatMessages,
        } : {
          model, stream: input.delivery === "voice" && !correction,
          ...(effort ? { reasoning_effort: effort } : {}),
          temperature: correction ? 0 : undefined,
          messages: correction ? correctionMessages : chatMessages,
          max_tokens: input.kind === "summary" ? 800 : correction ? 220 : input.delivery === "voice" ? 2400 : 280,
        }),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(await responseError(response, this.language()));
      if (!correction) this.progress(id, this.text("正在整理回答", "Writing the reply"));
      let content: unknown;
      if (response.headers.get("content-type")?.includes("text/event-stream")
        || response.headers.get("content-type")?.includes("ndjson")) {
        let sent = false;
        content = await readCompletionStream(response, (answer) => {
          if (sent) return;
          const speech = completedSpeech(redactVoiceSecrets(answer));
          if (input.delivery === "voice" && speech && !sent && !controller.signal.aborted) {
            sent = true;
            this.emit("progress", { requestId: id, text: this.text("口头答复已就绪，正在补充完整文字", "Spoken reply ready. Writing the full answer."), speech });
          }
        }, response.headers.get("content-type")?.includes("ndjson"), this.language());
      } else {
        const value = await response.json() as { message?: { content?: unknown }; choices?: Array<{ message?: { content?: unknown } }> };
        content = nativeOllama ? value.message?.content : value.choices?.[0]?.message?.content;
      }
      const text = typeof content === "string" ? redactVoiceSecrets(content.trim()) : "";
      if (!text) throw new Error(correction ? this.text("本地模型没有返回校对文字。", "The local model returned no corrected transcript.") : this.text("本地模型没有返回回答。", "The local model returned no reply."));
      return correction ? { text: correctedTranscript(original, text) } : input.delivery === "voice" ? parseVoiceSpokenReply(text, this.language()) : { text };
    } catch (error) {
      if (correctionTimedOut) return { text: original };
      throw error;
    } finally {
      if (timeout) clearTimeout(timeout);
      this.requests.delete(id);
    }
  }

  private localModelUrl(value?: string): string {
    const raw = (value || DEFAULT_LOCAL_MODEL_URL).trim();
    let url: URL;
    try { url = new URL(raw); } catch { throw new Error(this.text("模型地址无效，请填写 OpenAI 兼容接口的 /v1 地址。", "Enter a valid /v1 URL for the OpenAI-compatible endpoint.")); }
    if (!["http:", "https:"].includes(url.protocol) || !url.hostname || url.username || url.password || url.search || url.hash) {
      throw new Error(this.text("模型地址无效，请填写 OpenAI 兼容接口的 /v1 地址。", "Enter a valid /v1 URL for the OpenAI-compatible endpoint."));
    }
    return url.href.replace(/\/+$/u, "");
  }

  private localModel(value?: string): string {
    const model = (value || OLLAMA_DISCUSSION_MODEL).trim();
    if (!model || model.length > 160) throw new Error(this.text("本地模型名称无效。", "Invalid local model name."));
    return model;
  }

  private toolStatus(name?: string): string {
    return name === "Read" ? this.text("正在读取文件", "Reading files") : name === "Glob" ? this.text("正在查找文件", "Finding files") : name === "Grep" ? this.text("正在搜索代码", "Searching code") : this.text("正在使用工具", "Using a tool");
  }

  private async findClaude(): Promise<string> {
    for (const candidate of this.claudeCandidates) {
      if (!candidate) continue;
      try { await access(candidate, constants.X_OK); return candidate; }
      catch { /* Try the next known location. */ }
    }
    throw new Error(this.text("没有找到本机 Claude CLI。请先安装并登录 Claude Code。", "Install and sign in to Claude Code on this Mac first."));
  }

  private async localDirectory(projectPath?: string): Promise<string> {
    if (!projectPath) return homedir();
    try {
      if ((await stat(projectPath)).isDirectory()) return projectPath;
    } catch { /* Remote paths are not local directories. */ }
    throw new Error(this.text("当前项目不在本机，暂时不能使用本机 Claude 读取该项目。请选择 Ollama 或 Codex。", "This project is on a remote host. Select Ollama or Codex to discuss it."));
  }
}
