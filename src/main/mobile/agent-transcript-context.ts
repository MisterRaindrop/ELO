import { inferModelContextWindow } from "../../shared/model-context-window";
import type { ChatContextUsage } from "../../shared/structured-chat";

type Row = Record<string, unknown>;
const object = (value: unknown): Row => value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

export function belongsToTranscript(agent: string, sessionID: unknown, record: Row): boolean {
  // Resumed Claude transcripts can carry the original session id on main-chain records.
  if (agent === "claude") return record.isSidechain !== true && !record.parent_tool_use_id;
  const id = agent === "antigravity"
    ? record.conversationId ?? record.conversation_id ?? record.sessionId ?? record.session_id
    : record.sessionId ?? (record.type === "session_meta" ? object(record.payload).id : undefined);
  return id === undefined || id === sessionID;
}

interface ContextSample {
  identity: string;
  model?: string;
  contextUsage?: ChatContextUsage;
  offset?: number;
}

function observe(sample: ContextSample, agent: string, row: Row): void {
  const payload = object(row.payload);
  const message = object(row.message);
  let usage: Row = {};
  let model: unknown;
  let window: number | undefined;
  let used: number | undefined;
  if (agent === "claude") {
    if (row.type === "system" && row.subtype === "compact_boundary") {
      const meta = object(row.compactMetadata ?? row.compact_metadata);
      used = count(meta.postTokens ?? meta.post_tokens);
      if (used === undefined) return;
    } else if (row.type === "assistant" && !row.isCompactSummary && !row.isMeta && message.model !== "<synthetic>") {
      model = message.model;
      usage = object(message.usage);
    } else return;
  } else if (agent === "codex") {
    if (row.type === "turn_context") model = payload.model;
    else if (row.type === "event_msg" && payload.type === "token_count") {
      const info = object(payload.info);
      model = info.model;
      usage = object(info.last_token_usage);
      window = count(info.model_context_window);
    } else return;
  } else if (agent === "antigravity") {
    if (row.type !== "PLANNER_RESPONSE" && row.type !== "USAGE" && row.source !== "MODEL") return;
    const meta = object(row.metadata);
    usage = object(row.usage ?? row.token_usage ?? meta.usage ?? meta.token_usage ?? row.usageMetadata ?? meta.usageMetadata ?? row);
    model = row.model ?? meta.model ?? usage.model;
    window = count(usage.context_window ?? row.context_window ?? usage.model_context_window ?? usage.maxTokens);
    if (row.tokens && typeof row.tokens === "object") {
      // Some Google transcripts use the Gemini CLI token layout. Here cached
      // input is a subset, while tool input and thoughts are separate.
      const tokens = object(row.tokens);
      const input = count(tokens.input);
      if (input !== undefined) {
        const cached = Math.min(count(tokens.cached) ?? 0, input);
        const thoughts = count(tokens.thoughts) ?? 0;
        usage = {
          input_tokens: input - cached + (count(tokens.tool) ?? 0), cached_input_tokens: cached,
          output_tokens: (count(tokens.output) ?? 0) + thoughts, reasoning_tokens: thoughts,
        };
      }
    } else if (count(usage.promptTokenCount) !== undefined) {
      const prompt = count(usage.promptTokenCount)!;
      const cached = Math.min(prompt, count(usage.cachedContentTokenCount) ?? 0);
      const thoughts = count(usage.thoughtsTokenCount) ?? 0;
      usage = {
        input_tokens: prompt - cached, cached_input_tokens: cached, total_tokens: usage.totalTokenCount,
        output_tokens: (count(usage.candidatesTokenCount) ?? 0) + thoughts, reasoning_tokens: thoughts,
      };
    }
  } else return;

  if (typeof model === "string" && model.length <= 256 && model.trim() && model !== "<synthetic>" && model !== sample.model) {
    sample.model = model;
    if (sample.contextUsage) sample.contextUsage = { ...sample.contextUsage, maxTokens: inferModelContextWindow(agent, model) };
  }
  const input = count(usage.input_tokens ?? usage.inputTokens);
  const read = count(usage.cache_read_input_tokens ?? usage.cache_read_tokens ?? usage.cached_input_tokens ?? usage.cachedInputTokens);
  const write = count(usage.cache_creation_input_tokens);
  const cached = read === undefined && write === undefined ? undefined : (read ?? 0) + (write ?? 0);
  const output = count(usage.output_tokens ?? usage.outputTokens);
  const reasoning = count(usage.reasoning_output_tokens ?? usage.reasoning_tokens ?? usage.thought_tokens ?? usage.thoughts_tokens);
  // Codex input already includes cache hits. Reasoning is a subset of output.
  if (agent !== "claude") used ??= count(usage.total_tokens ?? usage.totalTokens ?? usage.usedTokens);
  if (used === undefined && (input !== undefined || (agent !== "codex" && cached !== undefined))) {
    used = (input ?? 0) + (agent === "codex" ? 0 : cached ?? 0) + (output ?? 0);
  }
  if (used === undefined) return;
  sample.contextUsage = {
    usedTokens: used,
    maxTokens: window || inferModelContextWindow(agent, sample.model),
    ...(input !== undefined && { inputTokens: input }),
    ...(cached !== undefined && { cachedInputTokens: cached }),
    ...(output !== undefined && { outputTokens: output }),
    ...(reasoning !== undefined && { reasoningTokens: reasoning }),
  };
}

/** One current identity per host/pane. History paging must never move the live gauge backwards. */
export class TranscriptContextCache {
  private readonly samples = new Map<string, ContextSample>();

  read(key: string, identity: string, agent: string, page: Row, reset = false): Pick<ContextSample, "model" | "contextUsage"> {
    if (page.mode === "older") return {};
    const previous = this.samples.get(key);
    const sample: ContextSample = previous?.identity === identity && !reset && !page.reset ? { ...previous } : { identity };
    for (const item of Array.isArray(page.records) ? page.records : []) {
      const { offset, value } = object(item);
      const row = object(value);
      if (!belongsToTranscript(agent, page.agentSessionID, row)) continue;
      if (typeof offset === "number" && sample.offset !== undefined && offset < sample.offset) continue;
      observe(sample, agent, row);
      if (typeof offset === "number") sample.offset = offset;
    }
    this.samples.delete(key);
    this.samples.set(key, sample);
    if (this.samples.size > 200) this.samples.delete(this.samples.keys().next().value!);
    return {
      ...(sample.model && { model: sample.model }),
      ...(sample.contextUsage && { contextUsage: sample.contextUsage }),
    };
  }
}
