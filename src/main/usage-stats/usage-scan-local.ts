/*
 * The record rules follow Orca (https://github.com/stablyai/orca): which Claude rows carry usage
 * and how repeated streamed rows are keyed (src/main/claude-usage/transcript-record-parser.ts), and how
 * Codex token_count events become increments (src/main/codex-usage/codex-usage-record-parser.ts).
 * Orca reads only this machine; here the same rules also run as a Python script on hosts
 * (usage-scan-script.ts), and both answer in the protocol of usage-scan-protocol.ts.
 *
 * MIT License
 *
 * Copyright (c) 2026 Lovecast Inc.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import { createHash } from "node:crypto";
import { open, readdir, readFile, stat, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { UsageProvider } from "../../shared/usage-stats";
import {
  CODEX_LONG_CONTEXT_THRESHOLD_TOKENS,
  codexUsageEventKey,
  normalizeCodexRawUsage,
  resolveCodexUsageDelta,
  type CodexRawUsage,
} from "./codex-pricing";
import { GOOGLE_LONG_CONTEXT_THRESHOLD_TOKENS } from "./google-pricing";
import {
  USAGE_SCAN_LINE_LIMIT,
  USAGE_SCAN_MAX_FILES,
  USAGE_SCAN_PENDING_LIMIT,
  USAGE_SCAN_STRING_LIMIT,
  USAGE_SCAN_VERSION,
  type ClaudeFileContext,
  type ClaudeUsageTuple,
  type CodexFileContext,
  type CodexUsageTuple,
  type GoogleFileContext,
  type GoogleUsageTuple,
  type KnownUsageFile,
  type UsageFileContext,
  type UsageRecordTuple,
  type UsageScanFile,
  type UsageScanRequest,
  type UsageScanResponse,
} from "./usage-scan-protocol";

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const num = (value: unknown): number => typeof value === "number" && Number.isFinite(value) ? value : 0;
/** Orca's extractString: a trimmed, non-empty string (cut to the string limit, so no id grows an answer unbounded). */
const text = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().slice(0, USAGE_SCAN_STRING_LIMIT);
  return trimmed ? trimmed : null;
};
export const usageKey = (raw: string): string => createHash("sha1").update(raw, "utf8").digest("hex").slice(0, 16);
const toUtf8Safe = (value: string): string => Buffer.from(value, "utf8").toString("utf8");
const googleKey = (raw: string): string => createHash("sha1").update(toUtf8Safe(raw), "utf8").digest("hex").slice(0, 16);
const googleNum = (value: unknown): number => Math.max(0, Math.trunc(num(value)));
const googleText = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const wellFormed = toUtf8Safe(trimmed);
  if (wellFormed.length <= USAGE_SCAN_STRING_LIMIT) return wellFormed;
  return Array.from(wellFormed).slice(0, USAGE_SCAN_STRING_LIMIT).join("");
};
const safeInt = (value: unknown): number | null =>
  typeof value === "number" && Number.isInteger(value) && Math.abs(value) <= 9007199254740991 ? value : null;
const firstDirectory = (value: unknown): string | null => {
  if (!Array.isArray(value)) return null;
  for (const item of value) {
    const dir = googleText(item);
    if (dir) return dir;
  }
  return null;
};
const WHOLE_JSON_LIMIT = 64 * 1024 * 1024;

const STAMP = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.\d+)?(Z|[+-]\d\d:?\d\d)?$/u;
/** ISO 8601 as Claude Code and Codex write it, to epoch seconds; a time without a zone is UTC. */
export function parseUsageStamp(value: unknown): number | null {
  const match = typeof value === "string" ? STAMP.exec(value) : null;
  if (!match) return null;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
  if (year < 1970 || month < 1 || month > 12) return null;
  let at = Date.UTC(year, month - 1, day, hour, minute, second) / 1000;
  const zone = match[7];
  if (zone && zone !== "Z") {
    const digits = zone.slice(1).replace(":", "");
    at -= (zone[0] === "+" ? 1 : -1) * (Number(digits.slice(0, 2)) * 3600 + Number(digits.slice(2)) * 60);
  }
  return at;
}

/** Every string in a JSON value, in order (a tool call's input, a tool result's output). */
function texts(value: unknown, depth = 0, into: string[] = []): string[] {
  if (depth > 20) return into;
  if (typeof value === "string") into.push(value);
  else if (Array.isArray(value)) for (const item of value) texts(item, depth + 1, into);
  else if (isRecord(value)) for (const item of Object.values(value)) texts(item, depth + 1, into);
  return into;
}

const PR_URL = /https?:\/\/[A-Za-z0-9.-]+(?::[0-9]+)?\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[0-9]+/gu;
const EXIT_CODE = /(?:"exit_code"\s*:\s*|Process exited with code |Exit code:\s*)(-?[0-9]+)/gu;
const runsPrCreate = (value: unknown): boolean => texts(value).some((item) => item.includes("gh pr create") && !item.includes("--dry-run"));
/** The pull request a `gh pr create` printed, unless it failed (non-zero exit, or the PR already existed). */
function createdPullRequest(output: unknown): string | null {
  const body = texts(output).join("\n");
  if (body.includes("already exists")) return null;
  for (const match of body.matchAll(EXIT_CODE)) if (Number(match[1]) !== 0) return null;
  const urls = (body.match(PR_URL) ?? []).filter((url) => url.length <= 300);
  return urls.length ? urls[urls.length - 1] : null;
}
function remember(pending: string[], id: string): void {
  if (!pending.includes(id)) pending.push(id);
  while (pending.length > USAGE_SCAN_PENDING_LIMIT) pending.shift();
}

function extractCodexModel(value: unknown): string | null {
  if (!isRecord(value)) return null;
  const direct = text(value.model) ?? text(value.model_name);
  if (direct) return direct;
  if (isRecord(value.info)) {
    const info = value.info;
    const infoDirect = text(info.model) ?? text(info.model_name);
    if (infoDirect) return infoDirect;
    if (isRecord(info.metadata)) {
      const metadataModel = text(info.metadata.model);
      if (metadataModel) return metadataModel;
    }
  }
  return isRecord(value.metadata) ? text(value.metadata.model) : null;
}

/** The saved parse state at the offset, or a fresh one; anything malformed starts fresh. */
export function fileContext(agent: UsageProvider, saved: unknown, fallback: string): UsageFileContext {
  const value = isRecord(saved) ? saved : {};
  const pending = Array.isArray(value.pr) ? value.pr.filter((item): item is string => typeof item === "string").slice(-USAGE_SCAN_PENDING_LIMIT) : [];
  let context: ClaudeFileContext | CodexFileContext | GoogleFileContext = {};
  if (agent === "codex") {
    const optional = (name: string): string | null => typeof value[name] === "string" ? value[name] as string : null;
    const prev = value.prev;
    const valid = Array.isArray(prev) && prev.length === 5 && prev.every((item) => typeof item === "number");
    context = {
      sid: typeof value.sid === "string" && value.sid ? value.sid : fallback,
      scwd: optional("scwd"), cwd: optional("cwd"), model: optional("model"), turn: optional("turn"),
      prev: valid ? [...prev] as CodexFileContext["prev"] : null,
    };
  }
  if (agent === "google") {
    const gctx = context as GoogleFileContext;
    const mi = safeInt(value.mi);
    if (mi !== null && mi >= 0) gctx.mi = mi;
    const sid = googleText(value.sid);
    if (sid !== null) gctx.sid = sid;
    const cwd = googleText(value.cwd);
    if (cwd !== null) gctx.cwd = cwd;
    const ts = googleText(value.ts);
    if (ts !== null) gctx.ts = ts;
  }
  if (pending.length) context.pr = pending;
  return context;
}

/** One file's round: what it adds, interning strings into the response's table. */
class FileRound {
  readonly records: UsageRecordTuple[] = [];
  readonly prs: Array<[string, number]> = [];
  private readonly turns = new Map<string, ClaudeUsageTuple>();
  private readonly events = new Set<string>();

  constructor(
    readonly agent: UsageProvider,
    readonly fallbackSession: string,
    readonly context: UsageFileContext,
    private readonly intern: (value: string | null) => number,
    private readonly grow: (bytes: number) => void,
  ) {}

  private pending(): string[] {
    this.context.pr ??= [];
    return this.context.pr;
  }

  private addPullRequest(url: string | null, ts: number | null): void {
    if (url === null || ts === null || this.prs.some(([known]) => known === url)) return;
    this.prs.push([url, ts]);
    this.grow(JSON.stringify(url).length + 16);
  }

  line(line: Buffer): void {
    if (this.agent === "claude") this.claudeLine(line);
    else if (this.agent === "codex") this.codexLine(line);
    else this.googleLine(line);
  }

  async googleJson(
    doc: Json,
    startIndex: number,
    spent: () => boolean,
    breathe: () => Promise<void>,
  ): Promise<{ nextIndex: number; completed: boolean }> {
    const messages = doc.messages as unknown[];
    const session = googleText(doc.sessionId) ?? this.fallbackSession;
    const cwd = googleText(doc.cwd) ?? googleText(doc.workingDirectory) ?? firstDirectory(doc.directories);
    const docTs = googleText(doc.lastUpdated) ?? googleText(doc.startTime);
    let index = startIndex;
    for (; index < messages.length; index++) {
      if (index > startIndex && spent()) return { nextIndex: index, completed: false };
      const msg = messages[index];
      if (!isRecord(msg) || !isRecord(msg.tokens)) {
        await breathe();
        continue;
      }
      const tokens = msg.tokens;
      const rawInput = googleNum(tokens.input);
      const rawCached = googleNum(tokens.cached);
      const cached = Math.min(rawCached, rawInput);
      const toolTokens = googleNum(tokens.tool);
      const newInput = Math.max(rawInput - cached, 0) + toolTokens;
      const thoughts = googleNum(tokens.thoughts);
      const output = googleNum(tokens.output) + thoughts;
      const total = newInput + cached + output;
      if (total <= 0) {
        await breathe();
        continue;
      }
      const tsStr = googleText(msg.timestamp) ?? docTs;
      if (!tsStr) {
        await breathe();
        continue;
      }
      const ts = parseUsageStamp(tsStr);
      const model = googleText(msg.model);
      const long = newInput + cached > GOOGLE_LONG_CONTEXT_THRESHOLD_TOKENS ? 1 : 0;
      const msgId = googleText(msg.id);
      const key = googleKey(msgId ? `gemini:${session}:${msgId}` : `gemini:${session}:${tsStr}:${index}`);
      if (!this.events.has(key)) {
        this.events.add(key);
        const tuple: GoogleUsageTuple = [
          key, ts, this.intern(session), this.intern(model), this.intern(cwd),
          newInput, cached, output, thoughts, total, long,
        ];
        this.records.push(tuple);
        this.grow(JSON.stringify(tuple).length + 1);
      }
      await breathe();
    }
    return { nextIndex: index, completed: true };
  }

  private googleLine(line: Buffer): void {
    if (!line.includes("input_tokens") && !line.includes("output_tokens") && !line.includes("tokens")
      && !line.includes("sessionId") && !line.includes("$set") && !line.includes("directories")) return;
    let value: unknown;
    try { value = JSON.parse(line.toString("utf8")); } catch { return; }
    if (!isRecord(value)) return;
    const gctx = this.context as GoogleFileContext;
    if (isRecord(value.$set)) {
      const patch = value.$set;
      gctx.cwd = googleText(patch.cwd) ?? googleText(patch.workingDirectory) ?? firstDirectory(patch.directories) ?? gctx.cwd ?? null;
      gctx.ts = googleText(patch.lastUpdated) ?? googleText(patch.startTime) ?? gctx.ts ?? null;
      return;
    }
    if (typeof value.sessionId === "string" && !isRecord(value.tokens) && value.input_tokens === undefined && value.output_tokens === undefined) {
      gctx.sid = googleText(value.sessionId) ?? gctx.sid ?? null;
      gctx.cwd = googleText(value.cwd) ?? googleText(value.workingDirectory) ?? firstDirectory(value.directories) ?? gctx.cwd ?? null;
      gctx.ts = googleText(value.lastUpdated) ?? googleText(value.startTime) ?? gctx.ts ?? null;
      return;
    }
    if (isRecord(value.tokens)) {
      const tokens = value.tokens;
      const rawInput = googleNum(tokens.input);
      const rawCached = googleNum(tokens.cached);
      const cached = Math.min(rawCached, rawInput);
      const toolTokens = googleNum(tokens.tool);
      const newInput = Math.max(rawInput - cached, 0) + toolTokens;
      const thoughts = googleNum(tokens.thoughts);
      const output = googleNum(tokens.output) + thoughts;
      const total = newInput + cached + output;
      if (total <= 0) return;
      const tsStr = googleText(value.timestamp) ?? gctx.ts ?? null;
      if (!tsStr) return;
      const ts = parseUsageStamp(tsStr);
      const session = gctx.sid ?? this.fallbackSession;
      const model = googleText(value.model);
      const cwd = gctx.cwd ?? null;
      const long = newInput + cached > GOOGLE_LONG_CONTEXT_THRESHOLD_TOKENS ? 1 : 0;
      const msgId = googleText(value.id);
      const key = googleKey(msgId ? `gemini:${session}:${msgId}` : `gemini:${session}:${tsStr}:${newInput}:${cached}:${output}`);
      if (this.events.has(key)) return;
      this.events.add(key);
      const tuple: GoogleUsageTuple = [
        key, ts, this.intern(session), this.intern(model), this.intern(cwd),
        newInput, cached, output, thoughts, total, long,
      ];
      this.records.push(tuple);
      this.grow(JSON.stringify(tuple).length + 1);
      return;
    }
    const input = googleNum(value.input_tokens);
    const cached = googleNum(value.cache_read_tokens ?? value.cached_input_tokens);
    const output = googleNum(value.output_tokens);
    const reasoning = Math.min(googleNum(value.reasoning_tokens ?? value.thought_tokens ?? value.thoughts_tokens), output);
    const total = input + cached + output;
    if (total <= 0) return;
    const tsStr = googleText(value.created_at) ?? googleText(value.timestamp);
    if (!tsStr) return;
    const ts = parseUsageStamp(tsStr);
    const session = googleText(value.conversation_id) ?? googleText(value.session_id) ?? googleText(value.sessionId) ?? this.fallbackSession;
    const model = googleText(value.model);
    const cwd = googleText(value.cwd) ?? gctx.cwd ?? null;
    const long = input + cached > GOOGLE_LONG_CONTEXT_THRESHOLD_TOKENS ? 1 : 0;
    const step = safeInt(value.step_index);
    const rawKey = step !== null ? `agy:${session}:${step}` : `agy:${session}:${tsStr}:${input}:${cached}:${output}`;
    const key = googleKey(rawKey);
    if (this.events.has(key)) return;
    this.events.add(key);
    const tuple: GoogleUsageTuple = [
      key, ts, this.intern(session), this.intern(model), this.intern(cwd),
      input, cached, output, reasoning, total, long,
    ];
    this.records.push(tuple);
    this.grow(JSON.stringify(tuple).length + 1);
  }

  private claudeLine(line: Buffer): void {
    const pending = this.context.pr ?? [];
    const wantsTurn = line.includes("assistant");
    const wantsCall = line.includes("gh pr create");
    const wantsResult = pending.length > 0 && line.includes("/pull/");
    if (!wantsTurn && !wantsCall && !wantsResult) return;
    let value: unknown;
    try { value = JSON.parse(line.toString("utf8")); } catch { return; }
    if (!isRecord(value)) return;
    const message = isRecord(value.message) ? value.message : {};
    if (value.type === "assistant") {
      this.claudeTurn(value, message);
      if (wantsCall && Array.isArray(message.content)) {
        for (const block of message.content) {
          if (isRecord(block) && block.type === "tool_use" && text(block.id) && runsPrCreate(block.input)) remember(this.pending(), text(block.id)!);
        }
      }
    } else if (value.type === "user" && wantsResult && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (!isRecord(block) || block.type !== "tool_result") continue;
        const id = text(block.tool_use_id);
        const at = id === null ? -1 : pending.indexOf(id);
        if (at < 0) continue;
        pending.splice(at, 1);
        if (block.is_error === true) continue;
        this.addPullRequest(createdPullRequest(block.content), parseUsageStamp(value.timestamp));
      }
    }
  }

  private claudeTurn(value: Json, message: Json): void {
    const session = typeof value.sessionId === "string" && value.sessionId ? value.sessionId : this.fallbackSession;
    if (typeof value.timestamp !== "string" || !value.timestamp) return;
    const usage = isRecord(message.usage) ? message.usage : {};
    const input = num(usage.input_tokens);
    const output = num(usage.output_tokens);
    const cacheRead = num(usage.cache_read_input_tokens);
    const cacheWrite = num(usage.cache_creation_input_tokens);
    // Keep the implied 5-minute remainder non-negative on partial rows.
    const cacheWrite1h = Math.min(num(isRecord(usage.cache_creation) ? usage.cache_creation.ephemeral_1h_input_tokens : undefined), cacheWrite);
    if (input + output + cacheRead + cacheWrite <= 0) return;
    // Streamed content blocks repeat the message's usage; forks copy rows into other files.
    const messageId = text(message.id);
    const requestId = text(value.requestId);
    const uuid = text(value.uuid);
    const raw = messageId && requestId ? `${messageId}:${requestId}` : messageId ? `msg:${messageId}` : uuid ? `uuid:${uuid}` : null;
    const key = raw === null ? null : usageKey(raw);
    const repeated = key === null ? undefined : this.turns.get(key);
    if (repeated) {
      // A later row of the same message can carry more complete usage; the first keeps its attribution.
      repeated[5] = Math.max(repeated[5], input);
      repeated[6] = Math.max(repeated[6], output);
      repeated[7] = Math.max(repeated[7], cacheRead);
      repeated[8] = Math.max(repeated[8], cacheWrite);
      repeated[9] = Math.max(repeated[9], cacheWrite1h);
      return;
    }
    const tuple: ClaudeUsageTuple = [
      key, parseUsageStamp(value.timestamp), this.intern(session),
      this.intern(typeof message.model === "string" ? message.model : null),
      this.intern(typeof value.cwd === "string" ? value.cwd : null),
      input, output, cacheRead, cacheWrite, cacheWrite1h,
    ];
    if (key !== null) this.turns.set(key, tuple);
    this.records.push(tuple);
    this.grow(JSON.stringify(tuple).length + 1);
  }

  private codexLine(line: Buffer): void {
    const context = this.context as CodexFileContext;
    const pending = context.pr ?? [];
    const wantsUsage = line.includes("session_meta") || line.includes("turn_context") || line.includes("token_count");
    const wantsCall = line.includes("gh pr create");
    const wantsResult = pending.length > 0 && line.includes("/pull/");
    if (!wantsUsage && !wantsCall && !wantsResult) return;
    let value: unknown;
    try { value = JSON.parse(line.toString("utf8")); } catch { return; }
    if (!isRecord(value) || !value.type || !isRecord(value.payload)) return;
    const payload = value.payload;
    if (value.type === "session_meta") {
      context.sid = text(payload.id) ?? context.sid;
      context.scwd = text(payload.cwd);
      if (!context.cwd && context.scwd) context.cwd = context.scwd;
    } else if (value.type === "turn_context") {
      context.turn = text(payload.turn_id);
      context.cwd = text(payload.cwd) ?? context.cwd ?? context.scwd;
      context.model = extractCodexModel(payload) ?? context.model;
    } else if (value.type === "event_msg" && payload.type === "token_count") {
      this.codexEvent(context, value, payload);
    } else if (value.type === "response_item") {
      const call = text(payload.call_id);
      if (call === null) return;
      if (wantsCall && ["function_call", "custom_tool_call", "local_shell_call"].includes(String(payload.type)) && runsPrCreate(payload)) {
        remember(this.pending(), call);
      } else if (wantsResult && ["function_call_output", "custom_tool_call_output"].includes(String(payload.type)) && pending.includes(call)) {
        pending.splice(pending.indexOf(call), 1);
        this.addPullRequest(createdPullRequest(payload.output), parseUsageStamp(value.timestamp));
      }
    }
  }

  private codexEvent(context: CodexFileContext, value: Json, payload: Json): void {
    if (typeof value.timestamp !== "string" || !value.timestamp || !isRecord(payload.info)) return;
    const totalUsage = normalizeCodexRawUsage(payload.info.total_token_usage);
    const lastUsage = normalizeCodexRawUsage(payload.info.last_token_usage);
    const previous: CodexRawUsage | null = context.prev
      ? { inputTokens: context.prev[0], cachedInputTokens: context.prev[1], outputTokens: context.prev[2], reasoningOutputTokens: context.prev[3], totalTokens: context.prev[4] }
      : null;
    const resolved = resolveCodexUsageDelta(totalUsage, lastUsage, previous);
    if (!resolved) return;
    const totals = (usage: CodexRawUsage | null): CodexFileContext["prev"] => usage
      ? [usage.inputTokens, usage.cachedInputTokens, usage.outputTokens, usage.reasoningOutputTokens, usage.totalTokens]
      : null;
    if (resolved.kind === "baseline") {
      context.prev = totals(resolved.nextTotals);
      return;
    }
    const delta = { ...resolved.delta, cachedInputTokens: Math.min(resolved.delta.cachedInputTokens, resolved.delta.inputTokens) };
    if (delta.inputTokens === 0 && delta.cachedInputTokens === 0 && delta.outputTokens === 0 && delta.reasoningOutputTokens === 0 && delta.totalTokens === 0) return;
    context.prev = totals(resolved.nextTotals);
    // Price long context per request; total-only deltas may span several requests.
    const long = lastUsage !== null && delta.inputTokens > CODEX_LONG_CONTEXT_THRESHOLD_TOKENS;
    // Fork copies rewrite timestamps but keep turn ids; last-only deltas need the timestamp to stay distinct.
    const key = usageKey(codexUsageEventKey(totalUsage && context.turn ? context.turn : value.timestamp, totalUsage, lastUsage));
    if (this.events.has(key)) return;
    this.events.add(key);
    const tuple: CodexUsageTuple = [
      key, parseUsageStamp(value.timestamp), this.intern(context.sid),
      this.intern(extractCodexModel(payload) ?? context.model), this.intern(context.cwd ?? context.scwd),
      delta.inputTokens, delta.cachedInputTokens, delta.outputTokens, delta.reasoningOutputTokens, delta.totalTokens, long ? 1 : 0,
    ];
    this.records.push(tuple);
    this.grow(JSON.stringify(tuple).length + 1);
  }
}

export interface LocalUsageScanOptions {
  /** Defaults to this user's home. */
  home?: string;
  /** CLAUDE_CONFIG_DIR and CODEX_HOME are honoured as on a host. */
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  lineLimit?: number;
}

/** The record directories of each Agent, as the host script finds them. */
export function usageRoots(agents: readonly UsageProvider[], home: string, env: NodeJS.ProcessEnv): Array<[UsageProvider, string]> {
  const roots: Array<[UsageProvider, string]> = [];
  if (agents.includes("claude")) {
    const base = env.CLAUDE_CONFIG_DIR || join(home, ".claude");
    roots.push(["claude", join(base, "projects")], ["claude", join(base, "transcripts")]);
  }
  if (agents.includes("codex")) roots.push(["codex", join(env.CODEX_HOME || join(home, ".codex"), "sessions")]);
  if (agents.includes("google")) {
    const geminiBase = env.GEMINI_CONFIG_DIR || join(home, ".gemini");
    const geminiCliBase = env.GEMINI_CLI_HOME ? join(env.GEMINI_CLI_HOME, ".gemini") : geminiBase;
    const agyBase = env.ANTIGRAVITY_HOME || join(geminiBase, "antigravity-cli");
    const agyIdeBase = join(geminiBase, "antigravity");
    const added = new Set<string>();
    for (const dir of [join(agyBase, "brain"), join(agyIdeBase, "brain"), join(geminiCliBase, "tmp")]) {
      if (!added.has(dir)) {
        added.add(dir);
        roots.push(["google", dir]);
      }
    }
  }
  return roots;
}

function isUsageRecordFile(agent: UsageProvider, directory: string, name: string): boolean {
  if (agent === "google") {
    if (name === "transcript.jsonl") return true;
    if (basename(directory) === "chats") {
      return name.endsWith(".jsonl") || (name.startsWith("session-") && name.endsWith(".json"));
    }
    return false;
  }
  return name.endsWith(".jsonl");
}

function fallbackSessionId(agent: UsageProvider, filePath: string): string {
  if (agent === "google") {
    if (filePath.endsWith(".json")) return basename(filePath, ".json");
    const name = basename(filePath);
    if (name !== "transcript.jsonl") return basename(filePath, ".jsonl");
    const parts = filePath.split(/[/\\]/u).filter(Boolean);
    if (parts.length >= 4 && parts[parts.length - 1] === "transcript.jsonl" && parts[parts.length - 2] === "logs" && parts[parts.length - 3] === ".system_generated") {
      return parts[parts.length - 4]!;
    }
    if (parts.length >= 2) return parts[parts.length - 2]!;
  }
  return basename(filePath, ".jsonl");
}

async function readAt(handle: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(buffer, filled, length - filled, position + filled);
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  return buffer.subarray(0, filled);
}

/** A digest of the file's head and of the bytes just before `offset`: a replaced or rewritten file no longer matches. */
async function evidence(handle: FileHandle, offset: number): Promise<string> {
  const hash = createHash("sha1");
  hash.update(await readAt(handle, 0, Math.min(offset, 1024)));
  const start = Math.max(0, offset - 256);
  hash.update(await readAt(handle, start, offset - start));
  return hash.digest("hex").slice(0, 16);
}

/** Matches Python `urllib.parse.unquote(..., encoding="utf-8", errors="replace")` per valid %XX run. */
function percentDecodeUtf8(value: string): string {
  return value.replace(/(?:%[0-9a-fA-F]{2})+/gu, (match) => {
    const bytes = new Uint8Array(match.length / 3);
    for (let index = 0; index < bytes.length; index++) {
      bytes[index] = Number.parseInt(match.slice(index * 3 + 1, index * 3 + 3), 16);
    }
    return Buffer.from(bytes).toString("utf8");
  });
}

function workspacePathFromUri(value: unknown): string | null {
  const raw = googleText(value);
  if (!raw) return null;
  if (raw.startsWith("file://")) {
    let rest = raw.slice("file://".length);
    const cut = rest.search(/[?#]/u);
    if (cut >= 0) rest = rest.slice(0, cut);
    let encodedPath: string;
    if (rest.startsWith("/")) {
      encodedPath = rest;
    } else {
      const slash = rest.indexOf("/");
      if (slash < 0) return null;
      encodedPath = rest.slice(slash);
    }
    const cleaned = googleText(percentDecodeUtf8(encodedPath));
    return cleaned && cleaned.startsWith("/") ? cleaned : null;
  }
  return raw.startsWith("/") ? raw : null;
}

const HISTORY_JSONL_LIMIT = 16 * 1024 * 1024;

/** Read-only lookup of Antigravity conversationId -> workspace directory from conversation_summaries.db and history.jsonl. */
async function loadAntigravityWorkspaces(home: string, env: NodeJS.ProcessEnv): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const geminiBase = env.GEMINI_CONFIG_DIR || join(home, ".gemini");
  const agHomes = new Set([env.ANTIGRAVITY_HOME || join(geminiBase, "antigravity-cli"), join(geminiBase, "antigravity")]);
  for (const agHome of agHomes) {
    const dbPath = join(agHome, "conversation_summaries.db");
    try {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const rows = db.prepare("SELECT conversation_id, workspace_uris FROM conversation_summaries").all() as Array<{ conversation_id?: unknown; workspace_uris?: unknown }>;
        for (const row of rows) {
          const cid = googleText(row.conversation_id);
          const urisRaw = typeof row.workspace_uris === "string" ? row.workspace_uris : null;
          if (!cid || !urisRaw) continue;
          try {
            const uris = JSON.parse(urisRaw) as unknown;
            if (Array.isArray(uris)) {
              for (const uri of uris) {
                const dir = workspacePathFromUri(uri);
                if (dir) { map.set(cid, dir); break; }
              }
            }
          } catch { /* ignore malformed uri list */ }
        }
      } finally {
        db.close();
      }
    } catch { /* missing or unreadable db */ }
    const historyPath = join(agHome, "history.jsonl");
    try {
      const info = await stat(historyPath);
      if (info.isFile() && info.size > 0 && info.size <= HISTORY_JSONL_LIMIT) {
        const content = await readFile(historyPath, "utf8");
        for (const line of content.split("\n")) {
          if (!line.includes("conversationId") || !line.includes("workspace")) continue;
          try {
            const parsed = JSON.parse(line) as unknown;
            if (!isRecord(parsed)) continue;
            const cid = googleText(parsed.conversationId);
            const dir = workspacePathFromUri(parsed.workspace);
            if (cid && dir) map.set(cid, dir);
          } catch { /* ignore malformed line */ }
        }
      }
    } catch { /* missing history.jsonl */ }
  }
  return map;
}

/**
 * One scan round on this Mac, in Node: the same answer the host script gives for the same files.
 * Reads only, never writes; yields to the event loop as it goes so the window stays responsive.
 */
export async function scanUsageLocally(request: UsageScanRequest, options: LocalUsageScanOptions = {}): Promise<UsageScanResponse> {
  const now = options.now ?? Date.now;
  const deadline = now() + Math.min(Math.max(request.seconds, 1), 600) * 1000;
  const maxBytes = Math.max(request.maxBytes, 1000);
  const lineLimit = options.lineLimit ?? USAGE_SCAN_LINE_LIMIT;
  const wholeJsonLimit = options.lineLimit ?? WHOLE_JSON_LIMIT;
  const agents = request.agents.filter((agent) => agent === "claude" || agent === "codex" || agent === "google");
  const strings: string[] = [];
  const stringIndex = new Map<string, number>();
  let estimate = 0;
  const grow = (bytes: number): void => { estimate += bytes; };
  const intern = (value: string | null): number => {
    if (value === null) return -1;
    const cut = value.length <= USAGE_SCAN_STRING_LIMIT ? value : Array.from(value).slice(0, USAGE_SCAN_STRING_LIMIT).join("");
    let index = stringIndex.get(cut);
    if (index === undefined) {
      index = strings.length;
      strings.push(cut);
      stringIndex.set(cut, index);
      grow(JSON.stringify(cut).length + 1);
    }
    return index;
  };
  let lastYield = now();
  const breathe = async (): Promise<void> => {
    if (now() - lastYield < 12) return;
    await new Promise((resolve) => setImmediate(resolve));
    lastYield = now();
  };
  const spent = (): boolean => estimate >= maxBytes || now() > deadline;

  const resolvedHome = options.home ?? homedir();
  const resolvedEnv = options.env ?? process.env;
  const agWorkspaces = agents.includes("google") ? await loadAntigravityWorkspaces(resolvedHome, resolvedEnv) : new Map<string, string>();
  // List the record directories; symlinks are not followed below a root.
  const found: Array<[UsageProvider, string]> = [];
  const seen = new Set<string>();
  let walked = true;
  let listedAll = true;
  for (const [agent, root] of usageRoots(agents, resolvedHome, resolvedEnv)) {
    const stack = [root];
    while (stack.length > 0 && walked) {
      if (now() > deadline) { walked = false; break; }
      const directory = stack.pop()!;
      const entries = await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
        // Not listed (permissions, I/O): no file under it may be called gone this round.
        if (error.code !== "ENOENT" && error.code !== "ENOTDIR") listedAll = false;
        return [];
      });
      for (const entry of entries) {
        if (found.length >= USAGE_SCAN_MAX_FILES || now() > deadline) { walked = false; break; }
        const full = join(directory, entry.name);
        if (entry.isDirectory()) stack.push(full);
        else if (entry.isFile() && isUsageRecordFile(agent, directory, entry.name) && !seen.has(full)) {
          seen.add(full);
          found.push([agent, full]);
        }
      }
      await breathe();
    }
    if (!walked) break;
  }
  found.sort((left, right) => (left[1] < right[1] ? -1 : left[1] > right[1] ? 1 : 0));

  const known = new Map<string, [number, KnownUsageFile]>();
  request.known.forEach((entry, index) => {
    if (Array.isArray(entry) && entry.length >= 8 && typeof entry[0] === "string") known.set(entry[0], [index, entry]);
  });
  const files: UsageScanFile[] = [];
  let stopped = false;
  let skipped = 0;
  let unreadable = 0;
  for (const [agent, path] of found) {
    if (spent()) { stopped = true; break; }
    let handle: FileHandle;
    try { handle = await open(path, "r"); } catch { unreadable++; continue; }
    try {
      const info = await handle.stat({ bigint: true });
      if (!info.isFile()) continue;
      const ident = `${info.dev}:${info.ino}`;
      const size = Number(info.size);
      // The later of mtime and ctime: a rewrite that restores the mtime still changes the ctime.
      const mtime = Number((info.mtimeNs > info.ctimeNs ? info.mtimeNs : info.ctimeNs) / 1_000_000n);
      const previous = known.get(path)?.[1];
      const unchanged = previous !== undefined && previous[1] === ident && previous[2] === size && previous[3] === mtime;
      const fallback = fallbackSessionId(agent, path);
      const resolvedCwd = agent === "google" && basename(path) === "transcript.jsonl" ? (agWorkspaces.get(fallback) ?? null) : null;
      const prevCtx = previous && isRecord(previous[7]) ? previous[7] : null;
      const needsCwdBackfill = resolvedCwd !== null && (!prevCtx || !googleText(prevCtx.cwd));
      if (unchanged && previous[6] === true && !needsCwdBackfill) continue;
      const isWholeJson = agent === "google" && path.endsWith(".json");
      let offset = 0;
      let saved: unknown = null;
      let startMessageIndex = 0;
      if (isWholeJson) {
        if (size === 0) continue;
        if (size > wholeJsonLimit) {
          skipped++;
          continue;
        }
        const rawDoc = await readAt(handle, 0, size);
        let parsedDoc: unknown;
        try { parsedDoc = JSON.parse(rawDoc.toString("utf8")); } catch { unreadable++; continue; }
        if (!isRecord(parsedDoc) || !Array.isArray(parsedDoc.messages)) { unreadable++; continue; }
        const prevMi = prevCtx ? safeInt(prevCtx.mi) : null;
        if (unchanged && previous && previous[6] === false && prevMi !== null && prevMi >= 0
          && Number.isSafeInteger(previous[4]) && previous[4] >= 0 && previous[4] <= size
          && (await evidence(handle, previous[4])) === previous[5]) {
          offset = previous[4];
          saved = previous[7];
          startMessageIndex = prevMi;
        }
        const round = new FileRound(agent, fallback, fileContext(agent, saved, fallback), intern, grow);
        const start = offset;
        const { nextIndex, completed } = await round.googleJson(parsedDoc, startMessageIndex, spent, breathe);
        const position = completed ? size : Math.min(nextIndex, Math.max(size - 1, 0));
        if (!completed) {
          stopped = true;
          if (position <= start) break;
          (round.context as GoogleFileContext).mi = nextIndex;
        } else {
          delete (round.context as GoogleFileContext).mi;
        }
        const entry: UsageScanFile = {
          p: path, a: agent, i: ident, s: size, m: mtime, from: start, o: position,
          ev: await evidence(handle, position), e: completed, c: round.context,
          r: round.records, pr: round.prs,
        };
        grow(300 + JSON.stringify(path).length + JSON.stringify(entry.c).length);
        files.push(entry);
        if (stopped) break;
        continue;
      }
      // Resumed only where the file is as left (a round that stopped early) or has grown; a file
      // changed without growing was rewritten and is read again from the start.
      if (!needsCwdBackfill && previous && previous[1] === ident && Number.isSafeInteger(previous[4]) && previous[4] >= 0 && previous[4] <= size
        && (unchanged || size > previous[2]) && (await evidence(handle, previous[4])) === previous[5]) {
        offset = previous[4];
        saved = previous[7];
      }
      const ctx = fileContext(agent, saved, fallback);
      if (agent === "google" && resolvedCwd !== null && !(ctx as GoogleFileContext).cwd) {
        (ctx as GoogleFileContext).cwd = resolvedCwd;
      }
      const round = new FileRound(agent, fallback, ctx, intern, grow);
      const start = offset;
      let position = offset;
      let complete = false;
      // Whole lines only, and only up to the size seen at the start: an append after it waits for the next round.
      let pending: Buffer[] = [];
      let pendingLength = 0;
      let oversized = false;
      let readPosition = offset;
      reading: while (true) {
        if (readPosition >= size) { complete = true; break; }
        // A long line is not read past the round's time either.
        if (pendingLength > 0 && now() > deadline) { stopped = true; break; }
        const chunk = await readAt(handle, readPosition, Math.min(1 << 20, size - readPosition));
        if (chunk.length === 0) { complete = true; break; }
        readPosition += chunk.length;
        let from = 0;
        while (from < chunk.length) {
          const newline = chunk.indexOf(10, from);
          if (newline < 0) {
            pendingLength += chunk.length - from;
            if (!oversized) pending.push(chunk.subarray(from));
            if (pendingLength > lineLimit) { oversized = true; pending = []; }
            break;
          }
          const piece = chunk.subarray(from, newline + 1);
          from = newline + 1;
          const length = pendingLength + piece.length;
          if (spent()) { stopped = true; break reading; }
          if (oversized || length > lineLimit) {
            // A line longer than the limit (tool output, never a usage record in practice) is passed over unread.
            skipped++;
          } else {
            round.line(pending.length ? Buffer.concat([...pending, piece]) : piece);
          }
          position += length;
          pending = [];
          pendingLength = 0;
          oversized = false;
          await breathe();
        }
      }
      const entry: UsageScanFile = {
        p: path, a: agent, i: ident, s: size, m: mtime, from: start, o: position,
        ev: await evidence(handle, position), e: complete && !stopped, c: round.context,
        r: round.records, pr: round.prs,
      };
      grow(300 + JSON.stringify(path).length + JSON.stringify(entry.c).length);
      files.push(entry);
    } catch {
      unreadable++;
    } finally {
      await handle.close();
    }
    if (stopped) break;
  }
  const paths = new Set(found.map(([, path]) => path));
  const gone = walked && listedAll ? [...known.values()].filter(([, entry]) => !paths.has(entry[0])).map(([index]) => index).sort((a, b) => a - b) : [];
  return { v: USAGE_SCAN_VERSION, t: strings, f: files, g: gone, x: stopped || !walked, w: walked, n: skipped, u: unreadable };
}
