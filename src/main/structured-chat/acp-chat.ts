// Generic ACP (Agent Client Protocol) connection for structured chats.
// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// Enables all ACP-capable catalog agents (Grok, Copilot, OpenCode, OpenCode 2, MiMo Code, Pi, OMP,
// Gemini, Antigravity, Goose, Kilocode, Kiro, Auggie, Cline, Cursor, Kimi, Qwen Code, Droid,
// Hermes, Devin, CodeBuddy) to run directly in Moshi's Chat UI on this Mac or over SSH.
import { createHash, randomUUID } from "node:crypto";
import type {
  ChatArtifact, ChatDecision, ChatPermissionInteraction, ChatQuestion, ChatQuestionAnswer,
} from "../../shared/chat-interaction";
import { resolveLaunchSelection } from "../../shared/agent-launch-selection";
import {
  type AcpConfigOption, isEffortConfigOption, isModelConfigOption, matchAcpEffort, normalizeEffortToken, parseAcpOptions,
} from "../agents/acp-options";
import { inferModelContextWindow } from "../../shared/model-context-window";
import { terminalAgent } from "../../shared/agent-catalog";
import type { NewSessionEffort, NewSessionPermission } from "../../shared/contracts";
import { needsRestartToApplyPermission } from "../../shared/structured-chat-capabilities";
import type {
  ChatContextUsage,
  ChatEvent,
  ChatImage,
  ChatLiveModelOption,
  ChatLiveOptions,
  ChatOptionState,
  ChatPlanStep,
  ChatSlashCommand,
  StructuredChatAgent,
} from "../../shared/structured-chat";
import { sanitizeNativeAgentTitle } from "../activity/activity-preview";
import { AcpError } from "../agents/acp-client";
import { autoModeShortcut } from "../executions/auto-mode";
import { readOnlyCommandVerdict } from "../executions/read-only";
import { withLoopbackNoProxy } from "../login-environment";
import { AgentProcess, type AgentExit, type AgentLaunch } from "./agent-process";
import { recentUserInstructions, StructuredChatAutoReviewer, type AutoReviewRequest } from "./auto-review";
import {
  promptId,
  toolInputText,
  type ChatConnection,
  type ChatSink,
  type ConnectionLaunch,
} from "./connection";
import type { FramedLine } from "./json-lines";
import { acpFileEdits, TurnActivityCollector } from "./turn-activity";

type JsonObject = Record<string, unknown>;

function isRecord(value: unknown): value is JsonObject {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function record(value: unknown): JsonObject {
  return isRecord(value) ? value : {};
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function mergeToolValue(previous: unknown, next: unknown): unknown {
  if (next == null) return previous;
  if (Array.isArray(previous) && Array.isArray(next)) {
    // ACP content and locations are snapshots. Keep omitted entries on sparse updates.
    if (!next.length) return previous;
    return previous.map((part, index) => {
      const patch = next[index];
      if (isRecord(part) && isRecord(patch) && part.type === patch.type) {
        return { ...part, ...patch, content: mergeToolValue(part.content, patch.content) };
      }
      return patch ?? part;
    }).concat(next.slice(previous.length));
  }
  if (!isRecord(previous) || !isRecord(next)) return next;
  const merged = { ...previous, ...next };
  const before = previous.ArtifactMetadata ?? previous.artifactMetadata;
  const after = next.ArtifactMetadata ?? next.artifactMetadata;
  if (isRecord(before) && isRecord(after)) {
    merged.ArtifactMetadata = { ...before, ...after };
    delete merged.artifactMetadata;
  }
  return merged;
}

function artifactFromTool(callID: string, input: unknown, output: unknown, content: unknown, locations: unknown): ChatArtifact | undefined {
  const parts = Array.isArray(content) ? content.map(record) : [record(content)];
  const nested = parts.map((part) => record(part.content));
  const sources = [record(input), record(output), ...parts, ...nested];
  const metadata: JsonObject = {};
  for (const source of sources) {
    const fields = record(source.ArtifactMetadata ?? source.artifactMetadata);
    for (const key of ["Title", "Summary", "Path", "Content", "UserFacing", "RequestFeedback"]) {
      const value = fields[key] ?? fields[key[0].toLowerCase() + key.slice(1)];
      if (value !== undefined) metadata[key] = value;
    }
  }
  if (!Object.keys(metadata).length) return undefined;
  const path = [...sources, metadata].map((source) => extractCallPaths({ rawInput: source })[0]).find(Boolean)
    ?? extractCallPaths({ locations })[0];
  const fileName = path?.split(/[\\/]/u).at(-1);
  const ext = fileName?.match(/\.([^.]+)$/u)?.[1]?.toLowerCase();
  const kind = ext === "html" || ext === "htm" ? "html" : ext === "md" ? "markdown"
    : ext === "diff" || ext === "patch" ? "diff" : "text";
  const mimeType = { html: "text/html", markdown: "text/markdown", diff: "text/x-diff", text: "text/plain" }[kind];
  const body = [...sources, metadata].map((item) => stringValue(item.Content ?? item.content)).find((value) => value !== undefined)
    ?? nested.map((part) => stringValue(part.text)).find((text) => text !== undefined)
    ?? stringValue(content) ?? stringValue(output);
  const summary = stringValue(metadata.Summary);
  const requestFeedback = metadata.RequestFeedback === true;
  const artifact: ChatArtifact = {
    id: `acp-artifact:${path || callID}`, revision: createHash("sha256").update(body ?? callID).digest("hex"),
    title: stringValue(metadata.Title) || fileName || summary || "Artifact",
    toolCallId: callID, fileName, path, mimeType, kind, summary,
    userFacing: metadata.UserFacing === true,
    requestFeedback, reviewState: requestFeedback ? "pending" : undefined,
  };
  if ((kind === "html" || kind === "markdown") && body !== undefined) {
    const bytes = Buffer.from(body);
    let end = Math.min(bytes.length, 256 * 1024);
    while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
    artifact.inlineContent = bytes.toString("utf8", 0, end);
    artifact.truncated = end < bytes.length;
  }
  return artifact;
}

function formField(
  id: string,
  schema: JsonObject,
  required: boolean,
  pairedOther?: { id: string; schema: JsonObject },
) {
  const multiple = schema.type === "array";
  const item = multiple ? record(schema.items) : schema;
  const values = new Map<string, unknown>();
  const options: Array<{ id: string; label: string; description?: string; recommended?: boolean }> = [];
  const add = (value: unknown, title?: unknown, description?: unknown): void => {
    const optionId = `option_${options.length}`;
    values.set(optionId, value);
    const rawLabel = stringValue(title) ?? String(value);
    const leadingRec = /^\s*(?:\(Recommended\)|\[Recommended\])\s+(.+)$/iu.exec(rawLabel);
    const trailingRec = !leadingRec ? /^(.+?)\s*(?:\(Recommended\)|\[Recommended\])\s*$/iu.exec(rawLabel) : null;
    const label = (leadingRec?.[1] ?? trailingRec?.[1] ?? rawLabel).trim();
    options.push({
      id: optionId,
      label,
      ...(stringValue(description) ? { description: stringValue(description) } : {}),
      ...(leadingRec || trailingRec ? { recommended: true } : {}),
    });
  };
  const variants = item.oneOf ?? item.anyOf;
  let freeform = false;
  if (Array.isArray(variants)) {
    for (const variant of variants.map(record)) {
      if (Object.hasOwn(variant, "const")) add(variant.const, variant.title, variant.description);
      else if (Array.isArray(variant.enum)) variant.enum.forEach((value) => add(value));
      else if (variant.type === "string") freeform = true;
    }
  } else if (Array.isArray(item.enum)) {
    const labels = Array.isArray(item.enumNames) ? item.enumNames : [];
    item.enum.forEach((value, index) => add(value, labels[index]));
  } else if (item.type === "boolean") {
    add(true, "是");
    add(false, "否");
  }
  const title = stringValue(schema.title) || id;
  const question: ChatQuestion = {
    id, header: title, question: stringValue(schema.description) || title,
    options, required,
    selection: multiple ? "multiple" : options.length ? "single" : "text",
    allowOther: Boolean(pairedOther) || !options.length || freeform || item.allowOther === true || schema.allowOther === true,
    isSecret: schema.format === "password" || schema.writeOnly === true || item.format === "password" || item.writeOnly === true,
    minSelections: finiteNonNeg(schema.minItems),
    maxSelections: finiteNonNeg(schema.maxItems),
    maxLength: finiteNonNeg(pairedOther?.schema.maxLength) ?? finiteNonNeg(schema.maxLength),
  };

  function decode(answer?: ChatQuestionAnswer): Array<[string, unknown]> {
    const missing = (): Array<[string, unknown]> => {
      if (required) throw new Error(`请回答必填项：${title}`);
      return [];
    };
    if (!answer || answer.skipped) return missing();
    if (!Array.isArray(answer.optionIds) || (answer.otherText != null && typeof answer.otherText !== "string")) {
      throw new Error("无效的表单回答");
    }
    const selected = answer.optionIds.map((key) => {
      if (!values.has(key)) throw new Error("无效的表单选项");
      return values.get(key);
    });
    const text = answer.otherText;
    let pairedOtherValue: string | undefined;
    if (text !== undefined && text !== "") {
      if (!question.allowOther) throw new Error("此题不允许自定义输入");
      if (pairedOther) {
        if ((typeof pairedOther.schema.maxLength === "number" && text.length > pairedOther.schema.maxLength)
          || (typeof pairedOther.schema.minLength === "number" && text.length < pairedOther.schema.minLength)) {
          throw new Error(`输入长度无效：${title}`);
        }
        pairedOtherValue = text;
      } else if (item.type === "number" || item.type === "integer") {
        const number = Number(text);
        if (!text.trim() || !Number.isFinite(number) || (item.type === "integer" && !Number.isInteger(number))
          || (typeof item.minimum === "number" && number < item.minimum)
          || (typeof item.maximum === "number" && number > item.maximum)) throw new Error(`数字无效：${title}`);
        selected.push(number);
      } else {
        if ((typeof item.maxLength === "number" && text.length > item.maxLength)
          || (typeof item.minLength === "number" && text.length < item.minLength)) throw new Error(`输入长度无效：${title}`);
        selected.push(text);
      }
    }
    const totalCount = selected.length + (pairedOtherValue !== undefined ? 1 : 0);
    if (!totalCount) return missing();
    if (multiple && selected.some((value) => typeof value !== "string")) {
      throw new Error("无效的数组选项");
    }
    if (totalCount < (question.minSelections ?? 0) || totalCount > (multiple ? question.maxSelections ?? Infinity : 1)
      || new Set(answer.optionIds).size !== answer.optionIds.length) throw new Error(`选择数量无效：${title}`);
    const entries: Array<[string, unknown]> = [];
    if (selected.length) entries.push([id, multiple ? selected : selected[0]]);
    if (pairedOther && pairedOtherValue !== undefined) entries.push([pairedOther.id, pairedOtherValue]);
    return entries;
  }
  return { question, decode };
}

function permissionPreview(call: JsonObject): Pick<ChatPermissionInteraction, "category" | "command" | "diffs" | "permissionsSummary"> {
  const raw = record(call.rawInput);
  const kind = String(call.kind ?? "").trim().toLowerCase();
  const extraPermissions = ["BypassSandbox", "bypassSandbox", "networkAccess", "network_access", "BypassApproval"]
    .filter((key) => raw[key] === true);
  const extras = raw.extraPermissions ?? raw.extra_permissions ?? raw.permissions ?? raw.ExtraPermissions;
  if (typeof extras === "string") extraPermissions.push(extras);
  else if (Array.isArray(extras)) extraPermissions.push(...extras.filter((item): item is string => typeof item === "string"));
  else if (isRecord(extras)) extraPermissions.push(...Object.keys(extras).filter((key) => extras[key]));
  if (kind === "execute" || kind === "command" || raw.CommandLine != null || raw.command != null || raw.cmd != null) {
    return { category: "command", command: { display: extractCommandString(call), cwd: extractCommandCwd(call), extraPermissions } };
  }
  const oldText = stringValue(raw.old_string ?? raw.TargetContent ?? raw.oldText);
  const newText = stringValue(raw.new_string ?? raw.ReplacementContent ?? raw.Content ?? raw.content ?? raw.newText);
  const unifiedDiff = stringValue(raw.patch ?? raw.diff ?? raw.Patch ?? raw.unifiedDiff);
  const paths = [...new Set(extractCallPaths(call))];
  const chunks = Array.isArray(raw.ReplacementChunks) ? raw.ReplacementChunks.map(record) : [];
  const patchPath = unifiedDiff?.match(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/mu)?.[1]
    ?? unifiedDiff?.match(/^\+\+\+ (?:b\/)?([^\n\t]+)/mu)?.[1];
  if (!paths.length && patchPath) paths.push(patchPath);
  if (chunks.length) {
    return {
      category: "fileChange",
      diffs: chunks.map((chunk) => ({
        path: paths[0] ?? "文件", kind: "modify",
        oldText: stringValue(chunk.TargetContent), newText: stringValue(chunk.ReplacementContent),
      })),
    };
  }
  if (["edit", "write", "delete", "move"].includes(kind) || oldText != null || newText != null || unifiedDiff) {
    return {
      category: "fileChange",
      diffs: (paths.length ? paths : ["文件"]).map((path) => ({
        path, oldText, newText, unifiedDiff,
        kind: kind === "delete" ? "delete" : kind === "move" ? "rename" : "modify",
      })),
    };
  }
  if (paths.length || extraPermissions.length || raw.permissions || ["permission", "permissions", "read", "search", "fetch"].includes(kind)) {
    return { category: "permissions", permissionsSummary: [{ scope: kind || "权限", entries: [...paths, ...extraPermissions] }] };
  }
  return { category: "generic" };
}

function permissionDecision(option: AcpPermissionOption): ChatDecision {
  const kind = option.kind ?? "";
  const scope = kind.endsWith("_always") ? "persistent" : kind.endsWith("_session") ? "session" : "once";
  const effect = kind.startsWith("allow") ? "allow" : /^(reject|deny)/u.test(kind) ? "deny" : "cancel";
  return {
    id: option.optionId, label: option.name ?? ACP_OPTION_LABELS[kind] ?? option.optionId,
    effect, scope, comment: "none", recommended: kind === "allow_once",
    ...(effect === "allow" && scope === "persistent" ? { requiresConfirmation: true } : {}),
  };
}

const ACP_OPTION_LABELS: Record<string, string> = {
  allow_once: "允许一次", allow_always: "始终允许", reject_once: "拒绝一次", reject_always: "始终拒绝",
};

type RpcWaiter = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
};

type AcpPermissionOption = { optionId: string; name?: string; kind?: string };
type AcpModeEntry = { id: string; name?: string };
type AcpModelEntry = { modelId: string; name?: string };
type PendingAcpPermission = {
  call: Record<string, unknown>;
  options: AcpPermissionOption[];
  resolve: (result: unknown) => void;
};

function parsePlanSteps(update: Record<string, unknown>): ChatPlanStep[] | undefined {
  const rawList = Array.isArray(update.entries)
    ? update.entries
    : Array.isArray(update.steps)
      ? update.steps
      : undefined;
  if (!rawList) return undefined;
  const steps: ChatPlanStep[] = [];
  for (const entry of rawList) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const title = typeof rec.content === "string"
      ? rec.content.trim()
      : typeof rec.title === "string"
        ? rec.title.trim()
        : typeof rec.step === "string"
          ? rec.step.trim()
          : "";
    if (!title) continue;
    const rawStatus = typeof rec.status === "string" ? rec.status.toLowerCase() : "pending";
    const status: ChatPlanStep["status"] = rawStatus === "completed" || rawStatus === "done"
      ? "completed"
      : rawStatus === "in_progress" || rawStatus === "running"
        ? "in_progress"
        : rawStatus === "failed" || rawStatus === "error"
          ? "failed"
          : rawStatus === "skipped" || rawStatus === "cancelled"
            ? "skipped"
            : "pending";
    steps.push({
      ...(typeof rec.id === "string" ? { id: rec.id } : {}),
      title,
      status,
    });
  }
  return steps;
}

const AGY_PLAN_TOOL = /^(?:run\s+)?update_steps$/iu;
const PLAN_INPUT_BYTES = 64 * 1024;

function boundedPlanObject(input: unknown): JsonObject | undefined {
  if (typeof input === "string") {
    if (Buffer.byteLength(input) > PLAN_INPUT_BYTES) return;
    try { input = JSON.parse(input); } catch { return; }
  }
  if (!isRecord(input)) return;
  // Reject deep or huge object input before serialization, even if the steps field is tiny.
  let remaining = PLAN_INPUT_BYTES;
  function fits(value: unknown, depth: number): boolean {
    if (depth > 8 || --remaining < 0) return false;
    if (typeof value === "string") return (remaining -= Buffer.byteLength(value)) >= 0;
    if (Array.isArray(value)) return value.length <= 64 && value.every(entry => fits(entry, depth + 1));
    if (isRecord(value)) {
      for (const key in value) {
        if (!Object.hasOwn(value, key)) continue;
        remaining -= Buffer.byteLength(key);
        if (!fits(value[key], depth + 1)) return false;
      }
    }
    return true;
  }
  return fits(input, 0) && Buffer.byteLength(JSON.stringify(input)) <= PLAN_INPUT_BYTES ? input : undefined;
}

/** An empty list is a valid reset. Malformed or partial calls must stay visible. */
export function parseAntigravitySteps(input: unknown): ChatPlanStep[] | undefined {
  const record = boundedPlanObject(input);
  if (!record) return;
  const entries = record.entries ?? record.steps;
  if (!Array.isArray(entries) || entries.length > 64) return;
  const steps = parsePlanSteps(record);
  return steps?.length === entries.length ? steps : undefined;
}

function parseAvailableCommands(update: Record<string, unknown>): ChatSlashCommand[] | undefined {
  const rawList = Array.isArray(update.availableCommands)
    ? update.availableCommands
    : Array.isArray(update.commands)
      ? update.commands
      : undefined;
  if (!rawList) return undefined;
  const commands: ChatSlashCommand[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const name = typeof rec.name === "string" ? rec.name.trim().replace(/^\/+/u, "") : "";
    if (!name) continue;
    const description = typeof rec.description === "string" && rec.description.trim() ? rec.description.trim() : undefined;
    const inputObj = rec.input && typeof rec.input === "object" ? rec.input as Record<string, unknown> : undefined;
    const inputHint = typeof inputObj?.hint === "string" && inputObj.hint.trim() ? inputObj.hint.trim() : undefined;
    commands.push({
      name,
      ...(description ? { description } : {}),
      ...(inputHint ? { inputHint } : {}),
    });
  }
  return commands;
}

const ACP_TOOL_KINDS = new Set(["execute", "read", "edit", "write", "delete", "move", "search", "fetch"]);

const MODE_PATTERNS: Record<NewSessionPermission, readonly RegExp[]> = {
  full: [
    /^(?:bypass|bypass[-_]?permissions|yolo|full|full[-_]?access)$/iu,
    /^(?:auto[-_]?approve|dangerously|unrestricted|dont[-_]?ask)$/iu,
  ],
  auto: [
    /^auto$/iu,
    /^(?:auto[-_]?edit|accept[-_]?edits|workspace[-_]?write|agent)$/iu,
  ],
  "read-only": [
    /^(?:plan|read[-_]?only|readonly)$/iu,
    /^(?:ask[-_]?only|chat)$/iu,
  ],
  default: [
    /^default$/iu,
    /^(?:normal|standard|ask|code)$/iu,
  ],
};

function findBestModeMatch<T>(
  entries: readonly T[],
  permission: NewSessionPermission,
  idOf: (entry: T) => string,
  nameOf: (entry: T) => string | undefined,
): T | undefined {
  for (const pattern of MODE_PATTERNS[permission]) {
    const byId = entries.find((entry) => pattern.test(idOf(entry)));
    if (byId) return byId;
    const byName = entries.find((entry) => {
      const name = nameOf(entry);
      return name ? pattern.test(name) : false;
    });
    if (byName) return byName;
  }
  return undefined;
}

export function buildAcpArgs(agent: StructuredChatAgent, launch: Pick<ConnectionLaunch, "permission" | "model">): string[] {
  const spec = terminalAgent(agent);
  const base = [...(spec.acp ?? ["acp"])];
  if (agent === "grok" && launch.permission === "full") {
    return ["agent", "--always-approve", "stdio"];
  }
  if (agent === "antigravity") {
    if (launch.permission === "full") return [...base, "--dangerously-skip-permissions"];
    if (launch.permission === "read-only") return [...base, "--sandbox"];
  }
  if (agent === "gemini" && launch.permission === "full") {
    const idx = base.indexOf("--approval-mode");
    if (idx >= 0 && idx + 1 < base.length) {
      const next = [...base];
      next[idx + 1] = "yolo";
      return next;
    }
    return [...base, "--yolo"];
  }
  if (launch.permission === "full") {
    if (agent === "qwen-code") return [...base, "--approval-mode", "yolo"];
    if (agent === "copilot") return [...base, "--yolo"];
    if (agent === "cline") return [...base, "--auto-approve", "true"];
    if (agent === "codebuddy") return [...base, "--dangerously-skip-permissions"];
  }
  if (agent === "omp" && launch.model) {
    return [...base, "--model", launch.model];
  }
  return base;
}

function acpProtocolEnv(agent: StructuredChatAgent, permission?: NewSessionPermission): Record<string, string> {
  const env: Record<string, string> = {};
  if (agent === "opencode" || agent === "opencode2") {
    env.OPENCODE_CLIENT = "acp";
    env.OPENCODE_ENABLE_QUESTION_TOOL = "false";
  }
  if (agent === "omp") {
    env.PI_NO_PTY = "1";
  }
  if (permission && permission !== "default") {
    const permEnv = terminalAgent(agent).permissionEnv?.[permission];
    if (permEnv) Object.assign(env, permEnv);
  }
  return env;
}

function buildLocalAcpEnv(
  agent: StructuredChatAgent,
  baseEnv: NodeJS.ProcessEnv | undefined,
  permission?: NewSessionPermission,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv ?? {})) {
    if (value !== undefined) env[key] = value;
  }
  Object.assign(env, acpProtocolEnv(agent, permission));
  return withLoopbackNoProxy(env);
}

function buildRemoteAcpEnv(
  agent: StructuredChatAgent,
  explicitEnv: Record<string, string> | undefined,
  permission?: NewSessionPermission,
): Record<string, string> {
  return {
    ...(explicitEnv ?? {}),
    ...acpProtocolEnv(agent, permission),
  };
}

function extractCommandString(call: Record<string, unknown>): string {
  const raw = call.rawInput;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    const candidate = rec.CommandLine ?? rec.command ?? rec.cmd;
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
    if (Array.isArray(candidate) && candidate.every((part) => typeof part === "string")) return candidate.join(" ").trim();
  }
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  if (typeof call.title === "string" && call.title.trim()) return call.title.trim();
  return "";
}

function extractCallPaths(call: Record<string, unknown>): string[] {
  const paths: string[] = [];
  const raw = call.rawInput;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    for (const key of ["file_path", "filePath", "path", "Path", "target_file", "targetFile", "TargetFile"]) {
      const value = rec[key];
      if (typeof value === "string" && value.trim()) paths.push(value.trim());
    }
  }
  if (Array.isArray(call.locations)) {
    for (const loc of call.locations) {
      if (loc && typeof loc === "object" && typeof (loc as { path?: unknown }).path === "string") {
        const value = (loc as { path: string }).path.trim();
        if (value) paths.push(value);
      }
    }
  }
  return paths;
}

function extractCommandCwd(call: Record<string, unknown>): string | undefined {
  const raw = call.rawInput;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    const candidate = rec.Cwd ?? rec.cwd ?? rec.workdir;
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return undefined;
}

function hasAcpExtraPermissions(call: Record<string, unknown>): boolean {
  const raw = call.rawInput;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const rec = raw as Record<string, unknown>;
  return rec.BypassSandbox === true || rec.bypassSandbox === true || rec.networkAccess === true;
}

function buildAcpAutoReviewRequest(
  call: Record<string, unknown>,
  cwd: string,
  agent: StructuredChatAgent,
  instructions: string[],
  reviewAction?: ConnectionLaunch["reviewAutoAction"],
): AutoReviewRequest {
  const kind = typeof call.kind === "string" ? call.kind.toLowerCase() : "";
  const title = typeof call.title === "string" ? call.title.toLowerCase() : "";
  const raw = call.rawInput && typeof call.rawInput === "object" && !Array.isArray(call.rawInput)
    ? call.rawInput as Record<string, unknown>
    : undefined;
  const hasCommand = Boolean(raw && (raw.CommandLine !== undefined || raw.command !== undefined || raw.cmd !== undefined));
  const paths = extractCallPaths(call);
  const locationsInput = paths.length > 0 ? { locations: paths.map((path) => ({ path })) } : undefined;
  const promptText = acpPermissionPromptText(call);
  const actionDescription = [promptText.title, promptText.detail].filter(Boolean).join("\n").slice(0, 2_000);

  const requestCwd = extractCommandCwd(call);
  const extraPermissions = hasAcpExtraPermissions(call);
  if (kind === "execute" || hasCommand || /^(?:run_command|bash|shell|exec_command|local_shell)$/u.test(title)) {
    const command = extractCommandString(call);
    return {
      tool: "Bash",
      shellCommand: command || undefined,
      requestCwd,
      hasExtraPermissions: extraPermissions,
      actionDescription: command || actionDescription,
      cwd,
      instructions,
      agent,
      reviewAction,
    };
  }
  if (kind === "read" || kind === "search" || /^(?:read|read_file|view_file|grep|grep_search|glob|find_by_name|list_dir|ls)$/u.test(title)) {
    return {
      tool: kind === "search" || /^(?:grep|grep_search|glob|find_by_name)$/u.test(title) ? "Grep" : "Read",
      toolInput: locationsInput,
      requestCwd,
      hasExtraPermissions: extraPermissions,
      actionDescription,
      cwd,
      instructions,
      agent,
      reviewAction,
    };
  }
  if (kind === "edit" || kind === "write" || kind === "move") {
    return {
      tool: "Edit",
      toolInput: locationsInput,
      requestCwd,
      hasExtraPermissions: extraPermissions,
      actionDescription,
      cwd,
      instructions,
      agent,
      reviewAction,
    };
  }
  return {
    tool: kind || title || undefined,
    toolInput: locationsInput,
    requestCwd,
    hasExtraPermissions: extraPermissions,
    actionDescription,
    cwd,
    instructions,
    agent,
    reviewAction,
  };
}

export function decideAcpPermission(
  call: Record<string, unknown>,
  permission: NewSessionPermission,
  cwd: string,
): "allow" | "reject" | "ask" {
  if (permission === "full") return "allow";
  if (permission === "default") return "ask";

  const kind = typeof call.kind === "string" ? call.kind.toLowerCase() : "";
  const title = typeof call.title === "string" ? call.title.toLowerCase() : "";
  const raw = call.rawInput && typeof call.rawInput === "object" && !Array.isArray(call.rawInput)
    ? call.rawInput as Record<string, unknown>
    : undefined;
  const hasCommand = Boolean(raw && (raw.CommandLine !== undefined || raw.command !== undefined || raw.cmd !== undefined));

  if (kind === "think") return "allow";

  if (permission === "read-only") {
    if (kind === "read" || kind === "search") return "allow";
    if (kind === "fetch" || kind === "delete" || kind === "edit" || kind === "write" || kind === "move") return "reject";
    if (kind === "execute" || hasCommand || /^(?:run_command|bash|shell|exec_command|local_shell)$/u.test(title)) {
      const command = extractCommandString(call);
      if (!command) return "reject";
      return readOnlyCommandVerdict(command).allowed ? "allow" : "reject";
    }
    if (/^(?:read|read_file|view_file|grep|grep_search|glob|find_by_name|list_dir|ls)$/u.test(title)) {
      return "allow";
    }
    return "ask";
  }

  // Auto mode: fast deterministic shortcut aligned with Claude Auto / Bot Auto (`autoModeShortcut`).
  // Anything returning "ask" here is evaluated silently by the LLM Auto classifier when wired.
  const request = buildAcpAutoReviewRequest(call, cwd, "antigravity", []);
  const shortcut = autoModeShortcut(
    request.tool,
    request.toolInput,
    cwd,
    request.shellCommand,
    {
      ...(request.requestCwd ? { requestCwd: request.requestCwd } : {}),
      ...(request.hasExtraPermissions ? { hasExtraPermissions: true } : {}),
    },
  );
  return shortcut === "allow" ? "allow" : "ask";
}

function selectAcpPermissionOption(
  options: readonly AcpPermissionOption[],
  decision: "allow" | "reject",
  permission: NewSessionPermission,
): unknown {
  if (decision === "allow") {
    const chosen = (permission === "full" ? options.find((opt) => opt.kind === "allow_always") : undefined)
      ?? options.find((opt) => opt.kind === "allow_once")
      ?? (permission === "full" ? options.find((opt) => opt.kind?.startsWith("allow")) : undefined);
    if (!chosen && permission !== "full") return undefined;
    return chosen ? { outcome: { outcome: "selected", optionId: chosen.optionId } } : { outcome: { outcome: "cancelled" } };
  }
  const rejected = options.find((opt) => opt.kind === "reject_once")
    ?? options.find((opt) => opt.kind === "reject_always")
    ?? options.find((opt) => opt.kind?.startsWith("reject"));
  return rejected ? { outcome: { outcome: "selected", optionId: rejected.optionId } } : { outcome: { outcome: "cancelled" } };
}

const ACP_PERMISSION_KIND_TITLES: Record<string, string> = {
  execute: "运行这条命令？",
  edit: "修改文件？",
  write: "写入文件？",
  delete: "删除文件？",
  move: "移动文件？",
  read: "读取文件？",
  search: "搜索工作区？",
  fetch: "访问网络资源？",
};

export function acpPermissionPromptText(call: Record<string, unknown>): { title: string; detail?: string } {
  const kind = typeof call.kind === "string" ? call.kind.toLowerCase() : "";
  const rawTitle = typeof call.title === "string" ? call.title.trim() : "";
  const rawDetail = call.rawInput !== undefined && call.rawInput !== null && call.rawInput !== ""
    ? toolInputText(call.rawInput).trim()
    : call.locations !== undefined
      ? toolInputText(call.locations).trim()
      : "";
  const kindTitle = ACP_PERMISSION_KIND_TITLES[kind];
  const titleDuplicatesDetail = Boolean(
    rawTitle && rawDetail && (rawTitle === rawDetail || rawDetail.includes(rawTitle) || rawTitle.includes(rawDetail)),
  );
  const titleIsShortLabel = Boolean(rawTitle && rawTitle.length <= 60 && !rawTitle.includes("\n") && !titleDuplicatesDetail);
  const title = kindTitle
    ? (titleIsShortLabel && kind !== "execute" ? rawTitle : kindTitle)
    : (titleIsShortLabel ? rawTitle : "工具权限请求");
  const detailSource = rawDetail || (rawTitle && rawTitle !== title ? rawTitle : "");
  const detail = detailSource && detailSource !== title ? detailSource.slice(0, 2_000) : undefined;
  return { title, ...(detail ? { detail } : {}) };
}

function finiteNonNeg(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
}

function extractAcpContextUsage(source: unknown): ChatContextUsage | undefined {
  if (!source || typeof source !== "object" || Array.isArray(source)) return undefined;
  const record = source as Record<string, unknown>;
  // Standard ACP usage_update: { sessionUpdate: "usage_update", used: number, size: number }
  const used = finiteNonNeg(record.used ?? record.usedTokens ?? record.used_tokens ?? record.totalTokens ?? record.total_tokens);
  const max = finiteNonNeg(record.size ?? record.maxTokens ?? record.max_tokens ?? record.contextWindow ?? record.context_window ?? record.modelContextWindow ?? record.model_context_window);
  const inputTokens = finiteNonNeg(record.inputTokens ?? record.input_tokens);
  const outputTokens = finiteNonNeg(record.outputTokens ?? record.output_tokens);
  const cachedInputTokens = finiteNonNeg(
    record.cachedInputTokens ?? record.cached_input_tokens
    ?? record.cachedReadTokens ?? record.cached_read_tokens
    ?? record.cacheReadInputTokens ?? record.cache_read_input_tokens,
  );
  const reasoningTokens = finiteNonNeg(record.reasoningTokens ?? record.reasoning_tokens ?? record.thoughtTokens ?? record.thought_tokens);
  const computedUsed = used ?? (inputTokens !== undefined ? inputTokens + (cachedInputTokens ?? 0) + (outputTokens ?? 0) : undefined);
  if (computedUsed === undefined) return undefined;
  return {
    usedTokens: computedUsed,
    ...(max !== undefined && max > 0 ? { maxTokens: max } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  };
}

function describeAcpExit(label: string, command: string, exit: AgentExit, remote: boolean): string {
  const tail = exit.stderr.trim().split("\n").filter(Boolean).slice(-3).join(" ").slice(-300);
  const code = (exit.error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT" && !remote) return `本机找不到 ${label}（${command}）`;
  if (exit.code === 127) return `${remote ? "这台主机" : "本机"}上找不到 ${label}（${command}）。请先安装，或确认登录 shell 的 PATH 里有它`;
  if (exit.code === 66) return "主机上没有这个目录";
  if (remote && exit.code === 69) return "这台主机上没有可用的 python3：Moshi 要靠它在断开时结束 Agent 和它启动的命令，所以没有启动";
  if (exit.error) return `${label} 没能启动：${exit.error.message}`;
  if (remote && exit.code === 255) return `SSH 连接断开${tail ? `：${tail}` : ""}`;
  const how = exit.signal ? `被信号 ${exit.signal} 结束` : `已退出（状态 ${exit.code ?? "未知"}）`;
  return `${label} ${how}${tail ? `：${tail}` : ""}`;
}

export class AcpChat implements ChatConnection {
  readonly launchPermission: NewSessionPermission;
  private readonly process: AgentProcess;
  private readonly calls = new Map<number, RpcWaiter>();
  private nextId = 0;
  private sessionId = "";
  private supportsFork = false;
  private nativeSession = false;
  /** Resolves true only for a successful session/load, false for session/new including optional resume fallback. */
  readonly sessionLoaded: Promise<boolean>;
  private closing = false;
  private finished = false;
  private readonly exitWaiters: Array<() => void> = [];
  private failure?: string;
  private replaying = false;
  private suppressReplay = false;
  private replayBuffer?: ChatEvent[];
  private activeUserId?: string;
  private activeUserText = "";
  private activeAssistantId?: string;
  private activeAssistantText = "";
  private assistantStart?: number;
  private thoughtStart?: number;
  private activeThinkingId?: string;
  private activeThinkingText = "";
  private pendingTitle?: { sessionId: unknown; title: string | null };
  // Map order is first observation, independent of the bounded tool metadata cache.
  private readonly planCalls = new Map<string, number>();
  private readonly plansByOrder = new Map<number, ChatPlanStep[]>();
  private currentPlan?: ChatPlanStep[];
  private readonly toolMeta = new Map<string, { toolName: string; rawKind: string; title: string; rawInput: unknown; locations: unknown; rawOutput: unknown; content: unknown }>();
  private readonly pendingCancels = new Set<() => void>();
  private readonly pendingPermissions = new Map<string, PendingAcpPermission>();
  private readonly autoReviewer = new StructuredChatAutoReviewer();
  private permission: NewSessionPermission;
  private availableModes: AcpModeEntry[] = [];
  private availableModels: AcpModelEntry[] = [];
  private currentModeId?: string;
  private readonly initialDefaultEffortByModel = new Map<string, string>();
  private currentModel?: string;
  private currentEffort?: NewSessionEffort | "auto";
  private lastContextMaxTokens?: number;
  private lastContextUsage?: ChatContextUsage;
  private commands = new Set<string>();
  private compacting = false;
  private configOptions: AcpConfigOption[] = [];
  private hasConfigOptions = false;
  private turnInFlight = false;
  readonly asyncTurnAcceptance = true;
  private turnSeq?: number;
  private turnAcceptedReported = false;
  private turnAnchorId?: string;
  private turnActivityCollector?: TurnActivityCollector;
  private interrupted = false;

  constructor(
    private readonly agent: StructuredChatAgent,
    private readonly launch: ConnectionLaunch,
    private readonly sink: ChatSink,
  ) {
    this.launchPermission = launch.permission ?? "default";
    this.permission = this.launchPermission;
    const spec = terminalAgent(agent);
    const args = buildAcpArgs(agent, launch);
    const processLaunch: AgentLaunch = launch.local
      ? {
          where: "local",
          cwd: launch.cwd,
          command: launch.executable ?? spec.launch[0],
          args,
          env: buildLocalAcpEnv(agent, launch.env, this.permission),
        }
      : {
          where: "remote",
          host: launch.host,
          cwd: launch.cwd,
          command: spec.launch[0],
          args,
          env: buildRemoteAcpEnv(agent, launch.explicitEnv, this.permission),
        };
    this.sink.activity("starting");
    this.process = AgentProcess.start(processLaunch, launch.process);
    this.process.on("line", (line: FramedLine) => this.onLine(line));
    this.process.once("exit", (exit: AgentExit) => this.finish(exit));
    this.sessionLoaded = this.bootstrap().catch((error: unknown) => {
      if (!this.finished && !this.closing) {
        this.failure = error instanceof Error ? error.message : String(error);
        this.process.stop(1_000);
      }
      throw error;
    });
    // Prevent unhandled rejection when caller awaits send() later or ignores startup failure.
    this.sessionLoaded.catch(() => undefined);
  }

  get ended(): boolean {
    return this.finished;
  }

  waitExit(timeoutMs = 5_000): Promise<void> {
    if (this.finished) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve();
      };
      const timer = timeoutMs > 0 ? setTimeout(done, timeoutMs) : undefined;
      this.exitWaiters.push(done);
    });
  }

  private writeJson(message: Record<string, unknown>): boolean {
    if (this.finished || this.closing) return false;
    return this.process.write(`${JSON.stringify(message)}\n`);
  }

  private rpcCall<T = unknown>(method: string, params: unknown, timeoutMs = 60_000): Promise<T> {
    if (this.finished || this.closing) return Promise.reject(new Error("ACP 连接已关闭"));
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs > 0
        ? setTimeout(() => {
            this.calls.delete(id);
            reject(new Error(`Agent 没有在 ${Math.round(timeoutMs / 1_000)} 秒内响应 ${method}`));
          }, timeoutMs)
        : undefined;
      this.calls.set(id, {
        resolve: (value) => {
          if (timer) clearTimeout(timer);
          resolve(value as T);
        },
        reject: (error) => {
          if (timer) clearTimeout(timer);
          reject(error);
        },
        timer,
      });
      if (!this.writeJson({ jsonrpc: "2.0", id, method, params })) {
        this.calls.delete(id);
        if (timer) clearTimeout(timer);
        reject(new Error("ACP 连接已关闭"));
      }
    });
  }

  private rpcNotify(method: string, params: unknown): void {
    if (!this.finished && !this.closing) {
      this.writeJson({ jsonrpc: "2.0", method, params });
    }
  }

  private onLine(line: FramedLine): void {
    if (this.finished || this.closing || line.kind !== "frame") return;
    const message = line.value as Record<string, unknown>;
    if (message.method === undefined && typeof message.id === "number") {
      const waiter = this.calls.get(message.id);
      if (!waiter) return;
      this.calls.delete(message.id);
      if (message.error && typeof message.error === "object") {
        const err = message.error as { message?: unknown; code?: number; data?: unknown };
        waiter.reject(new AcpError(String(err.message ?? "Agent 返回错误"), err.code, err.data));
      } else {
        waiter.resolve(message.result);
      }
      return;
    }
    if (typeof message.method !== "string") return;
    if (message.id === undefined) {
      this.handleNotification(
        message.method,
        message.params && typeof message.params === "object" ? message.params as Record<string, unknown> : undefined,
      );
      return;
    }
    const requestId = message.id;
    const method = message.method;
    const params = message.params && typeof message.params === "object" ? message.params as Record<string, unknown> : undefined;
    // Flush prompt replies synchronously, before close() ends stdin.
    let replied = false;
    const reply = (result: unknown): void => {
      if (!replied && !this.finished && !this.closing) {
        replied = true;
        this.writeJson({ jsonrpc: "2.0", id: requestId, result: result ?? null });
      }
    };
    void (async () => {
      try {
        reply(await this.handleRequest(method, params, reply));
      } catch (error) {
        const code = error instanceof AcpError && error.code !== undefined ? error.code : -32603;
        if (!this.finished && !this.closing) {
          this.writeJson({
            jsonrpc: "2.0",
            id: requestId,
            error: { code, message: error instanceof Error ? error.message : String(error) },
          });
        }
      }
    })();
  }

  private resetStreamingChunks(): void {
    this.activeUserId = undefined;
    this.activeUserText = "";
    this.activeAssistantId = undefined;
    this.activeAssistantText = "";
    this.activeThinkingId = undefined;
    this.activeThinkingText = "";
  }

  private async bootstrap(): Promise<boolean> {
    const initResult = await this.rpcCall<Record<string, unknown>>("initialize", {
      protocolVersion: 1,
      clientCapabilities: { elicitation: { form: {} } },
      clientInfo: { name: "moshi-hub", version: "1.0.0" },
    }, 60_000);
    const agentCaps = initResult?.agentCapabilities && typeof initResult.agentCapabilities === "object"
      ? initResult.agentCapabilities as Record<string, unknown>
      : undefined;
    const fork = record(agentCaps?.sessionCapabilities).fork ?? record(agentCaps?.session_capabilities).fork;
    this.supportsFork = fork === true || isRecord(fork);
    const supportsLoadSession = agentCaps?.loadSession !== false;

    let loaded = false;
    let sessionMeta: Record<string, unknown> | undefined;
    if (this.launch.resume) {
      if (this.launch.strictResume && !this.launch.resumeOptional && !supportsLoadSession) {
        throw new Error("当前 Agent 不支持恢复已有会话（loadSession 不可用），已保留原会话记录；你可以手动开启新上下文");
      }
      // If the in-memory timeline already holds prior history (same-process reconnect), skip
      // duplicating replayed updates; otherwise buffer and prepend them before any outgoing prompt.
      const hasPriorHistory = this.sink.timeline.events.some((event) => !event.pending && event.kind !== "notice");
      this.sessionId = this.launch.resume;
      this.replaying = true;
      this.suppressReplay = hasPriorHistory;
      this.replayBuffer = hasPriorHistory ? undefined : [];
      this.resetStreamingChunks();
      let loadError: unknown;
      try {
        const res = await this.rpcCall<Record<string, unknown>>("session/load", {
          sessionId: this.launch.resume,
          cwd: this.launch.cwd,
          mcpServers: [],
        }, 45_000);
        sessionMeta = res && typeof res === "object" ? res : undefined;
        const returnedId = typeof res?.sessionId === "string" && res.sessionId ? res.sessionId : this.launch.resume;
        if (this.launch.strictResume && !this.launch.resumeOptional && returnedId !== this.launch.resume) {
          throw new Error("Agent 恢复的会话标识与原会话不一致，已取消覆盖");
        }
        this.sessionId = returnedId;
        loaded = true;
      } catch (error) {
        loadError = error;
        this.sessionId = "";
      } finally {
        const replayed = loaded && this.replayBuffer && this.replayBuffer.length > 0 ? this.replayBuffer : undefined;
        this.replaying = false;
        this.suppressReplay = false;
        this.replayBuffer = undefined;
        this.resetStreamingChunks();
        if (replayed && !this.finished && !this.closing) {
          this.sink.timeline.prepend(replayed, [], undefined);
          if (this.agent === "antigravity" && this.currentPlan) this.sink.plan?.(this.currentPlan);
          this.sink.changed();
        }
      }
      if (!loaded && this.launch.strictResume && !this.launch.resumeOptional) {
        const detail = loadError instanceof Error ? loadError.message : String(loadError ?? "session/load 失败");
        throw new Error(`无法恢复原会话（${detail}），已保留原会话记录；你可以重试或开启新上下文`);
      }
    }

    if (!loaded) {
      this.resetPlan();
      this.pendingTitle = undefined;
      const res = await this.rpcCall<Record<string, unknown>>("session/new", {
        cwd: this.launch.cwd,
        mcpServers: [],
      }, 60_000);
      sessionMeta = res && typeof res === "object" ? res : undefined;
      this.sessionId = typeof res?.sessionId === "string" && res.sessionId ? res.sessionId : randomUUID();
    }

    this.captureSessionMeta(sessionMeta);
    this.nativeSession = loaded || typeof sessionMeta?.sessionId === "string" && !!sessionMeta.sessionId.trim();
    this.sink.session(this.sessionId);
    if (this.pendingTitle && (!this.pendingTitle.sessionId || this.pendingTitle.sessionId === this.sessionId)) {
      this.sink.sessionTitle?.(this.pendingTitle.title);
    }
    this.pendingTitle = undefined;
    this.sink.started?.();

    // A loaded session may already contain an override. Only fresh defaults are trustworthy.
    if (!loaded) this.rememberDefaultEffort();
    const selection = resolveLaunchSelection(this.agent, {
      model: this.launch.model, effort: this.launch.effort, mode: "normalize",
    });
    if (selection.ok && (this.launch.model || this.launch.effort)) {
      for (const notice of selection.notices) this.sink.notice(notice.message);
      try {
        const result = await this.applyOptionsInternal({ model: selection.canonicalModel, effort: selection.canonicalEffort });
        if (result.effortError) throw result.effortError;
      } catch (error) {
        this.sink.notice(`ACP 启动选项未完全生效：${error instanceof Error ? error.message : String(error)}`);
      }
    } else if (!selection.ok) {
      this.sink.notice(selection.error);
    }

    if (this.permission !== "default") {
      await this.syncAcpPermissionMode(this.permission);
    }

    if (!this.finished && !this.closing) this.sink.activity("idle");
    return loaded;
  }

  private captureSessionMeta(meta: Record<string, unknown> | undefined): void {
    if (!meta) return;
    const modes = meta.modes;
    if (modes && typeof modes === "object" && !Array.isArray(modes)) {
      const modesRecord = modes as Record<string, unknown>;
      if (typeof modesRecord.currentModeId === "string") this.currentModeId = modesRecord.currentModeId;
      if (Array.isArray(modesRecord.availableModes)) {
        this.availableModes = modesRecord.availableModes
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string"))
          .map((item) => ({ id: item.id as string, ...(typeof item.name === "string" ? { name: item.name } : {}) }));
      }
    }
    const rawConfigOptions = Array.isArray(meta.configOptions) ? meta.configOptions : undefined;
    if (rawConfigOptions) {
      this.hasConfigOptions = true;
      this.configOptions = parseAcpOptions(rawConfigOptions);
    }
    const models = meta.models;
    let modelFromModels: string | undefined;
    if (models && typeof models === "object" && !Array.isArray(models)) {
      const mrec = models as Record<string, unknown>;
      if (typeof mrec.currentModelId === "string") modelFromModels = mrec.currentModelId;
      if (Array.isArray(mrec.availableModels)) {
        this.availableModels = mrec.availableModels
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && typeof (item as { modelId?: unknown }).modelId === "string"))
          .map((item) => ({ modelId: item.modelId as string, ...(typeof item.name === "string" ? { name: item.name } : {}) }));
      }
    }
    const modelConfig = this.configOptions.find(isModelConfigOption);
    const effortConfig = this.configOptions.find(isEffortConfigOption);
    const detectedModel = modelConfig?.currentValue ?? modelFromModels;
    if (detectedModel) {
      const changed = detectedModel !== this.currentModel;
      if (changed && this.currentModel) this.lastContextMaxTokens = undefined;
      this.currentModel = detectedModel;
      this.sink.model(detectedModel);
      if (changed && this.lastContextUsage && !this.lastContextMaxTokens) {
        const { maxTokens: _previous, ...usage } = this.lastContextUsage;
        this.emitContextUsage(usage);
      }
    }
    const detectedEffort = normalizeEffortToken(effortConfig?.currentValue);
    if (detectedEffort) {
      this.currentEffort = detectedEffort;
      this.sink.effort?.(detectedEffort);
    } else if (rawConfigOptions && this.currentEffort && this.currentEffort !== "auto") {
      const supported = effortConfig?.options
        ? effortConfig.options.map((o) => normalizeEffortToken(o.value)).filter((v): v is NewSessionEffort | "auto" => Boolean(v))
        : [];
      if (!supported.includes(this.currentEffort)) {
        this.currentEffort = "auto";
        this.sink.effort?.("auto");
      }
    }
    this.emitLiveOptions();
  }

  private emitLiveOptions(): void {
    const modelConfig = this.configOptions.find(isModelConfigOption);
    const effortConfig = this.configOptions.find(isEffortConfigOption);
    const efforts = effortConfig
      ? [...new Set((effortConfig.options ?? []).map((o) => normalizeEffortToken(o.value)).filter((v): v is NewSessionEffort | "auto" => Boolean(v)))]
      : this.hasConfigOptions
        ? []
        : undefined;
    let models: ChatLiveModelOption[] | undefined;
    if (modelConfig?.options?.length) {
      models = modelConfig.options.map((opt) => ({
        id: opt.value,
        label: opt.name || opt.value,
        ...(opt.group ? { group: opt.group } : {}),
        ...(efforts !== undefined && opt.value === this.currentModel ? { supportedEfforts: efforts } : {}),
      }));
    } else if (this.availableModels.length > 0) {
      models = this.availableModels.map((entry) => ({
        id: entry.modelId,
        label: entry.name || entry.modelId,
        ...(efforts !== undefined && entry.modelId === this.currentModel ? { supportedEfforts: efforts } : {}),
      }));
    }
    if (!models?.length && efforts === undefined) return;
    const live: ChatLiveOptions = {
      ...(models?.length ? { models } : {}),
      ...(efforts !== undefined ? { efforts } : {}),
      ...(modelConfig ? { modelConfigId: modelConfig.id } : {}),
      ...(effortConfig ? { effortConfigId: effortConfig.id } : {}),
    };
    this.sink.liveOptions?.(live);
  }

  private rememberDefaultEffort(): void {
    const raw = this.configOptions.find(isEffortConfigOption)?.currentValue;
    const model = this.currentModel ?? "";
    if (raw && !this.initialDefaultEffortByModel.has(model)) this.initialDefaultEffortByModel.set(model, raw);
  }

  private async applyEffort(effort: NewSessionEffort | "auto", switched: boolean): Promise<ChatOptionState["effort"]> {
    const config = this.configOptions.find(isEffortConfigOption);
    if (!config) return undefined;
    let value: string | undefined;
    if (effort === "auto") {
      if (switched) return "applied";
      value = this.initialDefaultEffortByModel.get(this.currentModel ?? "");
      if (!value) {
        this.sink.notice("无法确认当前模型的默认思考深度，请新建会话恢复默认值");
        return "next_turn";
      }
      if (config.currentValue === value) return "applied";
    } else {
      value = matchAcpEffort(config, effort);
      if (!value) throw new Error(`当前模型不支持思考深度 ${effort}`);
    }
    const reply = await this.rpcCall<Record<string, unknown>>("session/set_config_option", {
      sessionId: this.sessionId, configId: config.id, value,
    }, 15_000);
    if (Array.isArray(reply?.configOptions)) {
      this.captureSessionMeta(reply);
      const confirmed = this.configOptions.find(isEffortConfigOption);
      if (!confirmed || (confirmed.currentValue && confirmed.currentValue !== value)) {
        throw new Error(`ACP 未确认思考深度 ${value}`);
      }
    } else {
      config.currentValue = value;
      this.currentEffort = normalizeEffortToken(value) ?? effort;
      this.sink.effort?.(this.currentEffort);
    }
    return "applied";
  }

  private async applyOptionsInternal(options: { model?: string; effort?: NewSessionEffort | "auto" }): Promise<{
    model?: string;
    effort?: NewSessionEffort | "auto";
    effortError?: Error;
    optionState?: ChatOptionState;
  }> {
    if (this.finished || this.closing || !this.sessionId) {
      throw new Error("ACP 连接已关闭");
    }
    const state: ChatOptionState = {};
    const switched = Boolean(options.model && options.model !== this.currentModel);
    if (options.model === "") {
      state.model = "next_turn";
    } else if (switched && options.model) {
      const modelConfig = this.configOptions.find(isModelConfigOption);
      const reply = modelConfig
        ? await this.rpcCall<Record<string, unknown>>("session/set_config_option", {
            sessionId: this.sessionId, configId: modelConfig.id, value: options.model,
          }, 15_000)
        : await this.rpcCall<Record<string, unknown>>("session/set_model", {
            sessionId: this.sessionId, modelId: options.model,
          }, 15_000);
      // Even an agent that never advertised its initial model can have sent a window on resume.
      if (options.model !== this.currentModel) this.lastContextMaxTokens = undefined;
      // Controls from the previous model cannot describe the new model's defaults.
      if (Array.isArray(reply?.configOptions)) {
        this.captureSessionMeta({ ...reply, models: { currentModelId: options.model } });
        const confirmed = this.configOptions.find(isModelConfigOption)?.currentValue;
        if (confirmed && confirmed !== options.model) throw new Error(`ACP 未确认模型 ${options.model}`);
        this.rememberDefaultEffort();
      } else {
        this.configOptions = this.configOptions.filter((option) => !isEffortConfigOption(option));
        if (modelConfig) modelConfig.currentValue = options.model;
        this.captureSessionMeta({ configOptions: this.configOptions, models: { currentModelId: options.model } });
      }
      state.model = "applied";
    } else if (options.model) {
      state.model = "applied";
    }
    let effortError: Error | undefined;
    if (options.effort !== undefined) {
      try {
        const status = await this.applyEffort(options.effort, switched);
        if (status) state.effort = status;
        else if (options.effort !== "auto") this.sink.notice("当前模型不支持设置思考深度，使用默认值");
      } catch (error) {
        if (!switched) throw error;
        effortError = error instanceof Error ? error : new Error(String(error));
      }
    }
    this.sink.optionState?.(state);
    this.sink.changed();
    return {
      ...(effortError ? { effortError } : {}),
      ...(this.currentModel ? { model: this.currentModel } : {}),
      ...(this.currentEffort ? { effort: this.currentEffort } : {}),
      optionState: state,
    };
  }

  async setOptions(options: { model?: string; effort?: NewSessionEffort | "auto" }): Promise<{
    model?: string;
    effort?: NewSessionEffort | "auto";
    effortError?: Error;
    optionState?: ChatOptionState;
  }> {
    await this.sessionLoaded;
    return this.applyOptionsInternal(options);
  }

  private emitContextUsage(raw: unknown): void {
    const parsed = extractAcpContextUsage(raw);
    if (!parsed) return;
    if (parsed.maxTokens !== undefined && parsed.maxTokens > 0) {
      this.lastContextMaxTokens = parsed.maxTokens;
    }
    const maxTokens = parsed.maxTokens ?? this.lastContextMaxTokens ?? inferModelContextWindow(this.agent, this.currentModel ?? this.launch.model);
    this.lastContextUsage = { ...parsed, maxTokens };
    this.sink.contextUsage?.(this.lastContextUsage);
  }

  private hasNativeAutoModeActive(): boolean {
    if (this.permission !== "auto") return false;
    if (this.currentModeId && /^auto$/iu.test(this.currentModeId)) return true;
    const modeConfig = this.configOptions.find((opt) =>
      opt.category === "mode" || /^(?:mode|approval[-_]?mode|permission[-_]?mode)$/iu.test(opt.id),
    );
    return Boolean(modeConfig?.currentValue && /^auto$/iu.test(modeConfig.currentValue));
  }

  private async syncAcpPermissionMode(permission: NewSessionPermission): Promise<boolean> {
    if (this.finished || this.closing || !this.sessionId) return true;
    const matchedMode = findBestModeMatch(this.availableModes, permission, (mode) => mode.id, (mode) => mode.name);
    if (matchedMode && matchedMode.id !== this.currentModeId) {
      try {
        await this.rpcCall("session/set_mode", {
          sessionId: this.sessionId,
          modeId: matchedMode.id,
        }, 15_000);
        this.currentModeId = matchedMode.id;
        return true;
      } catch {
        return false;
      }
    }
    const modeConfig = this.configOptions.find((opt) =>
      opt.category === "mode" || /^(?:mode|approval[-_]?mode|permission[-_]?mode)$/iu.test(opt.id),
    );
    const matchedOption = modeConfig?.options
      ? findBestModeMatch(modeConfig.options, permission, (opt) => opt.value, (opt) => opt.name)
      : undefined;
    if (modeConfig && matchedOption && matchedOption.value !== modeConfig.currentValue) {
      try {
        await this.rpcCall("session/set_config_option", {
          sessionId: this.sessionId,
          configId: modeConfig.id,
          value: matchedOption.value,
        }, 15_000);
        modeConfig.currentValue = matchedOption.value;
        return true;
      } catch {
        return false;
      }
    }
    return true;
  }

  async setPermission(permission: NewSessionPermission): Promise<{ applied: "immediate" | "next_restart" }> {
    this.permission = permission;
    if (needsRestartToApplyPermission(this.agent, this.launchPermission, permission)) {
      return { applied: "next_restart" };
    }
    let synced = true;
    if (!this.finished && !this.closing && this.sessionId) {
      synced = await this.syncAcpPermissionMode(permission);
    }
    // Re-evaluate any open permission cards so switching to Auto (client-reviewed) / Full
    // immediately unblocks the turn. When the ACP server runs its own native Auto mode, any
    // open permission prompt was already escalated by the agent and stays visible for the user.
    let changed = false;
    if (!this.hasNativeAutoModeActive()) {
      for (const [promptIdKey, pending] of [...this.pendingPermissions]) {
        const decision = decideAcpPermission(pending.call, permission, this.launch.cwd);
        if (decision !== "ask") {
          const result = selectAcpPermissionOption(pending.options, decision, permission);
          if (!result) continue;
          if (decision === "allow") this.autoReviewer.resetConsecutive();
          pending.resolve(result);
          changed = true;
          continue;
        }
        if (permission === "auto" && this.launch.reviewAutoAction) {
          const instructions = recentUserInstructions(this.sink.timeline.events);
          const request = buildAcpAutoReviewRequest(pending.call, this.launch.cwd, this.agent, instructions, this.launch.reviewAutoAction);
          void this.autoReviewer.evaluate(request).then((verdict) => {
            if (this.finished || this.closing || this.permission !== "auto" || this.hasNativeAutoModeActive() || !this.pendingPermissions.has(promptIdKey)) return;
            if (verdict.decision === "ask") return;
            const result = selectAcpPermissionOption(pending.options, verdict.decision === "allow" ? "allow" : "reject", "auto");
            if (!result) return;
            if (verdict.decision === "deny") {
              const summary = acpPermissionPromptText(pending.call);
              this.sink.notice(`Auto 拒绝了：${summary.detail ?? summary.title}${verdict.reason ? `（${verdict.reason}）` : ""}`);
            }
            pending.resolve(result);
            this.sink.changed();
          }).catch(() => undefined);
        }
      }
    }
    if (changed) this.sink.changed();
    if (!synced) return { applied: "next_restart" };
    return { applied: "immediate" };
  }

  /**
   * Dispatches `session/prompt` once the ACP session is ready and returns immediately so chat
   * creation and permission prompts never block on full turn completion.
   */
  async send(text: string, images: readonly ChatImage[], seq?: number): Promise<void> {
    await this.prompt(text, images, seq, false);
  }

  async compact(instructions?: string): Promise<boolean> {
    await this.sessionLoaded;
    const command = this.commands.has("compact") ? "compact" : this.commands.has("compress") ? "compress" : undefined;
    if (!command) return false;
    const focus = instructions?.trim();
    await this.prompt(focus ? `/${command} ${focus}` : `/${command}`, [], undefined, true);
    return true;
  }

  private async prompt(text: string, images: readonly ChatImage[], seq: number | undefined, compacting: boolean): Promise<void> {
    if (this.finished || this.closing) throw new Error("连接已关闭");
    await this.sessionLoaded;
    if (this.finished || this.closing || !this.sessionId) throw new Error("连接已关闭");
    if (this.turnInFlight) throw new Error("Agent 正在处理上一条消息，请等待完成后再发");

    const promptBlocks: Array<Record<string, unknown>> = [];
    if (text) promptBlocks.push({ type: "text", text });
    for (const image of images) {
      promptBlocks.push({ type: "image", mimeType: image.mimeType, data: image.data });
    }

    const id = ++this.nextId;
    let resolveTurn!: (value: unknown) => void;
    let rejectTurn!: (error: Error) => void;
    const turnPromise = new Promise<unknown>((resolve, reject) => {
      resolveTurn = resolve;
      rejectTurn = reject;
    });
    this.calls.set(id, { resolve: resolveTurn, reject: rejectTurn });

    if (!this.writeJson({
      jsonrpc: "2.0",
      id,
      method: "session/prompt",
      params: {
        sessionId: this.sessionId,
        prompt: promptBlocks,
      },
    })) {
      this.calls.delete(id);
      throw new Error("连接已关闭");
    }

    this.turnInFlight = true;
    this.compacting = compacting;
    this.turnSeq = seq;
    if (this.agent === "antigravity") {
      this.resetPlan();
      this.sink.plan?.(undefined);
    }
    this.turnAcceptedReported = false;
    this.turnAnchorId = randomUUID();
    this.turnActivityCollector = new TurnActivityCollector();
    this.interrupted = false;
    this.resetStreamingChunks();
    this.sink.activity("working");

    const completion = turnPromise.then(
      (result) => {
        this.turnInFlight = false;
        this.compacting = false;
        this.resetStreamingChunks();
        if (!this.finished && !this.closing) {
          if (!this.turnAcceptedReported) {
            this.turnAcceptedReported = true;
            this.sink.turnAccepted?.(seq);
          }
          const finalActivity = this.turnActivityCollector?.snapshot();
          if (finalActivity && this.turnAnchorId) {
            this.sink.turnActivity?.(`acp-turn:${this.turnAnchorId}`, finalActivity);
          }
          this.turnActivityCollector = undefined;
          this.turnAnchorId = undefined;
          const resultObj = result && typeof result === "object" ? result as Record<string, unknown> : undefined;
          this.emitContextUsage(resultObj?.usage ?? resultObj?.tokenUsage ?? resultObj);
          this.sink.activity("idle");
          this.sink.turnEnded?.({ kind: this.interrupted ? "interrupted" : "completed" }, seq);
        }
      },
      (error: unknown) => {
        this.turnInFlight = false;
        this.compacting = false;
        this.turnActivityCollector = undefined;
        this.turnAnchorId = undefined;
        this.resetStreamingChunks();
        if (!this.finished && !this.closing) {
          const message = error instanceof Error ? error.message : String(error);
          this.sink.activity("idle");
          this.sink.turnEnded?.(this.interrupted ? { kind: "interrupted" } : { kind: "failed", message }, seq);
        }
        if (compacting) throw error;
      },
    );
    if (compacting) {
      await completion;
      if (this.interrupted || this.finished || this.closing) throw new Error("上下文压缩已中断");
    }
  }

  async forkAtTurn(anchor: { eventId: string; turnId?: string; providerMessageId?: string }): Promise<{ sessionId: string } | undefined> {
    try {
      await this.sessionLoaded;
      if (!this.supportsFork || !this.nativeSession || !this.sessionId) return undefined;
      const result = await this.rpcCall<{ sessionId?: string }>("session/fork", {
        sessionId: this.sessionId,
        cwd: this.launch.cwd,
        ...(anchor.providerMessageId ? { messageId: anchor.providerMessageId } : {}),
      });
      const id = result?.sessionId;
      if (typeof id === "string" && id.trim() && id !== this.sessionId) return { sessionId: id };
    } catch {
      // The caller can still start a side chat from a summary.
    }
    return undefined;
  }

  async interrupt(): Promise<void> {
    this.interrupted = true;
    this.cancelPrompts();
    if (this.sessionId) {
      this.rpcNotify("session/cancel", { sessionId: this.sessionId });
    }
  }

  close(graceMs?: number): void {
    this.cancelPrompts();
    this.closing = true;
    this.cancelPending(new Error("ACP 连接已关闭"));
    this.process.stop(graceMs);
  }

  kill(): void {
    this.cancelPrompts();
    this.closing = true;
    this.cancelPending(new Error("ACP 连接已关闭"));
    this.process.kill();
  }

  private cancelPrompts(): void {
    const changed = this.pendingCancels.size > 0;
    for (const cancel of this.pendingCancels) cancel();
    this.pendingCancels.clear();
    if (changed) this.sink.changed();
  }

  private cancelPending(error: Error): void {
    for (const waiter of this.calls.values()) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.calls.clear();
  }

  private finish(exit: AgentExit): void {
    if (this.finished) return;
    this.finished = true;
    this.turnInFlight = false;
    const spec = terminalAgent(this.agent);
    const reason = this.closing
      ? undefined
      : this.failure ?? describeAcpExit(spec.label, spec.launch[0], exit, !this.launch.local);
    this.cancelPrompts();
    this.cancelPending(new Error(reason ?? "ACP 连接已关闭"));
    const waiters = this.exitWaiters.splice(0);
    for (const done of waiters) done();
    this.sink.ended(reason);
  }

  private recordTimelineEvent(event: ChatEvent): void {
    if (this.replaying) {
      if (this.suppressReplay || !this.replayBuffer) return;
      const existingIndex = this.replayBuffer.findIndex((item) => item.id === event.id);
      if (existingIndex >= 0) this.replayBuffer[existingIndex] = event;
      else this.replayBuffer.push(event);
      return;
    }
    this.sink.timeline.upsert(event);
    this.sink.changed();
  }

  private resetPlan(): void {
    this.planCalls.clear();
    this.plansByOrder.clear();
    this.currentPlan = undefined;
  }

  private syncPlan(callID: string, existing: boolean, steps: ChatPlanStep[] | undefined, failed: boolean): void {
    // A delayed update for an older turn may enrich its tool card, never this turn's plan.
    if (existing && !this.planCalls.has(callID)) return;
    const order = this.planCalls.get(callID) ?? this.planCalls.size;
    this.planCalls.set(callID, order);
    if (failed) {
      if (!this.plansByOrder.delete(order)) return;
    } else if (steps) {
      // Keep a bounded rollback history for failures, independent of non-plan tool churn.
      this.plansByOrder.set(order, steps);
      if (this.plansByOrder.size > 64) this.plansByOrder.delete(Math.min(...this.plansByOrder.keys()));
    } else return;
    const latest = this.plansByOrder.get(Math.max(...this.plansByOrder.keys()));
    if (this.currentPlan === latest || JSON.stringify(this.currentPlan) === JSON.stringify(latest)) return;
    this.currentPlan = latest;
    if (!this.replaying) this.sink.plan?.(latest?.length ? latest : undefined);
  }

  private handleNotification(method: string, params: Record<string, unknown> | undefined): void {
    if (this.finished || this.closing || method !== "session/update" || !params) return;
    if (this.sessionId && params.sessionId && params.sessionId !== this.sessionId) return;
    const update = (params.update && typeof params.update === "object" ? params.update : {}) as Record<string, unknown>;
    const kind = update.sessionUpdate;
    if (kind === "session_info_update") {
      const title = update.title === null ? null : sanitizeNativeAgentTitle(update.title);
      if (title === undefined) return;
      if (!this.nativeSession || this.replaying) this.pendingTitle = { sessionId: params.sessionId, title };
      else this.sink.sessionTitle?.(title);
      return;
    }
    // session/load replays transcript rows but also publishes the current session capabilities.
    if (kind === "available_commands_update") {
      const commands = parseAvailableCommands(update);
      if (commands) {
        this.commands = new Set(commands.map(({ name }) => name));
        this.sink.commands?.(commands);
        this.sink.changed();
      }
      return;
    }

    if (kind === "usage_update") {
      this.emitContextUsage(update);
      return;
    }

    if (kind === "current_mode_update" && typeof update.currentModeId === "string") {
      this.currentModeId = update.currentModeId;
      return;
    }

    if (kind === "config_option_update" && Array.isArray(update.configOptions)) {
      this.captureSessionMeta({ configOptions: update.configOptions });
      return;
    }

    if (this.replaying && this.suppressReplay) return;
    const nativeId = update.messageId ?? update.message_id ?? record(update._meta).messageId
      ?? record(update.content).messageId ?? params.messageId ?? record(params._meta).messageId;
    const providerMessageId = typeof nativeId === "string" && nativeId ? nativeId : undefined;
    // Session metadata can arrive independently, even for a prompt the provider then rejects.
    if (!this.replaying && this.turnInFlight && !this.turnAcceptedReported
      && (kind === "agent_message_chunk" || kind === "agent_thought_chunk" || kind === "thought_chunk"
        || kind === "tool_call" || kind === "tool_call_update" || kind === "plan")) {
      this.turnAcceptedReported = true;
      this.sink.turnAccepted?.(this.turnSeq);
    }
    const content = (update.content && typeof update.content === "object" ? update.content : {}) as Record<string, unknown>;

    if (kind === "plan") {
      if (!this.replaying) {
        const steps = parsePlanSteps(update);
        if (steps) {
          this.sink.plan?.(steps);
          this.sink.changed();
        }
      }
      return;
    }

    if (kind === "user_message_chunk") {
      // Always end any active assistant/thinking message so separated turns never concatenate.
      this.activeAssistantId = undefined;
      this.activeAssistantText = "";
      this.activeThinkingId = undefined;
      this.activeThinkingText = "";
      if (!this.replaying) {
        if (providerMessageId && this.turnInFlight && !this.compacting) {
          const user = [...this.sink.timeline.events].reverse().find((event) => event.kind === "user");
          if (user && !user.providerMessageId) {
            this.sink.timeline.upsert({ ...user, providerMessageId });
            this.sink.changed();
          }
        }
        return;
      }
      const chunkText = content.type === "text" && typeof content.text === "string"
        ? content.text
        : content.type === "image"
          ? "（图片）"
          : "";
      if (!chunkText) return;
      const previous = this.replayBuffer?.at(-1);
      const priorId = previous?.id === this.activeUserId ? previous?.providerMessageId : undefined;
      if (!this.activeUserId || (providerMessageId && priorId && providerMessageId !== priorId)) {
        this.resetPlan();
        this.activeUserId = `acp-user:${randomUUID()}`;
        this.activeUserText = "";
      }
      this.activeUserText += chunkText;
      this.recordTimelineEvent({
        id: this.activeUserId,
        providerMessageId: providerMessageId ?? priorId,
        kind: "user",
        text: this.activeUserText,
        at: new Date().toISOString(),
      });
      return;
    }

    if (kind === "agent_message_chunk" && content.type === "text" && typeof content.text === "string") {
      this.activeUserId = undefined;
      this.activeUserText = "";
      this.activeThinkingId = undefined;
      this.activeThinkingText = "";
      const previous = this.replaying ? this.replayBuffer?.at(-1) : this.sink.timeline.events.at(-1);
      const priorId = previous?.id === this.activeAssistantId ? previous?.providerMessageId : undefined;
      if (!this.activeAssistantId || (providerMessageId && priorId && providerMessageId !== priorId)) {
        this.assistantStart = this.replaying ? undefined : Date.now();
        this.activeAssistantId = `acp-assistant:${randomUUID()}`;
        this.activeAssistantText = "";
      }
      this.activeAssistantText += content.text;
      this.recordTimelineEvent({
        id: this.activeAssistantId,
        providerMessageId: providerMessageId ?? priorId,
        kind: "assistant",
        text: this.activeAssistantText,
        startedAt: this.assistantStart,
        at: new Date().toISOString(),
      });
      return;
    }

    if ((kind === "agent_thought_chunk" || kind === "thought_chunk") && content.type === "text" && typeof content.text === "string") {
      this.activeUserId = undefined;
      this.activeUserText = "";
      this.activeAssistantId = undefined;
      this.activeAssistantText = "";
      if (!this.activeThinkingId) {
        this.thoughtStart = this.replaying ? undefined : Date.now();
        this.activeThinkingId = `acp-thought:${randomUUID()}`;
        this.activeThinkingText = "";
      }
      this.activeThinkingText += content.text;
      this.recordTimelineEvent({
        id: this.activeThinkingId,
        kind: "thinking",
        text: this.activeThinkingText,
        startedAt: this.thoughtStart,
        at: new Date().toISOString(),
      });
      return;
    }

    if ((kind === "tool_call" || kind === "tool_call_update") && typeof update.toolCallId === "string") {
      const callID = update.toolCallId;
      const id = `acp-tool:${callID}`;
      const previous = this.replaying ? this.replayBuffer?.find((row) => row.id === id) : this.sink.timeline.get(id);
      const ended = previous?.toolStatus === "completed" || previous?.toolStatus === "failed";
      if (ended && update.rawInput == null && update.locations == null && update.content == null && !isRecord(update.rawOutput)
        && update.title == null && update.name == null && update.toolName == null
        && !(this.agent === "antigravity" && update.status === "failed" && previous.metaTool === "plan")) return;
      if (!previous) this.resetStreamingChunks();
      const prior = previous ? this.toolMeta.get(callID) : undefined;
      const rawKind = typeof update.kind === "string" ? update.kind.trim().toLowerCase() : prior?.rawKind ?? "";
      const title = typeof update.title === "string" ? update.title.trim() : prior?.title ?? previous?.name ?? "";
      const toolName = stringValue(update.name ?? update.toolName)?.trim() ?? prior?.toolName ?? "";
      const planTool = this.agent === "antigravity" && (AGY_PLAN_TOOL.test(toolName) || AGY_PLAN_TOOL.test(title));
      const before = prior?.rawInput ?? (planTool ? previous?.text : undefined);
      const rawInput = planTool && isRecord(update.rawInput) && typeof before === "string"
        ? mergeToolValue(boundedPlanObject(before), update.rawInput)
        : mergeToolValue(before, update.rawInput);
      const rawOutput = mergeToolValue(prior?.rawOutput, update.rawOutput);
      const toolContent = mergeToolValue(prior?.content, update.content);
      const locations = mergeToolValue(prior?.locations, update.locations);
      const name = planTool ? (AGY_PLAN_TOOL.test(title) ? title : "update_steps")
        : ACP_TOOL_KINDS.has(rawKind) ? rawKind : (title || toolName || rawKind || "Tool");
      const toolKind = ["write", "delete", "move"].includes(rawKind) ? "edit"
        : ACP_TOOL_KINDS.has(rawKind) ? rawKind : "other";
      const oversizedPlan = planTool && isRecord(rawInput) && !boundedPlanObject(rawInput);
      const input = oversizedPlan ? "[update_steps input exceeds limits]"
        : rawInput != null && rawInput !== "" ? toolInputText(rawInput)
        : locations != null ? toolInputText(locations)
          : ACP_TOOL_KINDS.has(rawKind) ? title : "";
      const status = update.status;
      const terminal = status === "completed" || status === "failed";
      const now = this.replaying ? undefined : Date.now();
      // Agy may attach metadata after completion. Bound retained inputs for late updates.
      this.toolMeta.delete(callID);
      this.toolMeta.set(callID, { toolName, rawKind, title, rawInput, locations, rawOutput, content: toolContent });
      if (this.toolMeta.size > 64) this.toolMeta.delete(this.toolMeta.keys().next().value!);
      const artifact = artifactFromTool(callID, rawInput, rawOutput, toolContent, locations);
      const artifacts = artifact ? [artifact] : previous?.artifacts;
      const failed = previous?.toolStatus === "failed" || status === "failed" && (!ended || planTool);
      const steps = planTool && !failed && !oversizedPlan ? parseAntigravitySteps(rawInput) : undefined;
      if (this.agent === "antigravity") this.syncPlan(callID, !!previous, steps, failed);
      const meta = steps && !artifacts?.length ? { metaTool: "plan" as const } : {};
      if (ended && previous.metaTool !== meta.metaTool) {
        const resultId = `acp-result:${callID}`;
        const result = this.replaying ? this.replayBuffer?.find(row => row.id === resultId) : this.sink.timeline.get(resultId);
        if (result) this.recordTimelineEvent({ ...result, failed, metaTool: meta.metaTool });
      }
      this.recordTimelineEvent({
        id, kind: "tool", name, callID, toolKind, ...meta,
        ...(artifacts ? { artifacts } : {}),
        text: input || previous?.text || "",
        startedAt: previous?.startedAt ?? now,
        toolStatus: failed ? "failed" : ended ? previous.toolStatus : terminal ? status : "running",
        ...(ended ? { endedAt: previous.endedAt } : terminal ? { endedAt: now } : {}),
        at: previous?.at ?? new Date().toISOString(),
      });
      if (terminal && !ended) {
        const result = rawOutput ?? toolContent;
        const text = typeof result === "string"
          ? result
          : Array.isArray(result)
            ? result.map((part) => (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : JSON.stringify(part))).join("\n")
            : result !== undefined ? JSON.stringify(result, null, 2) : (status === "failed" ? "Failed" : "Done");
        this.recordTimelineEvent({
          id: `acp-result:${callID}`, ...meta,
          kind: "result",
          name,
          callID,
          failed: status === "failed",
          text: text.slice(0, 16_000),
          at: new Date().toISOString(),
        });
      }
      if ((ended ? previous.toolStatus : status) === "completed" && !this.replaying && !planTool
        && (!ended || (this.agent === "antigravity" && this.turnInFlight && !!prior && this.planCalls.has(callID)))) {
        const edits = acpFileEdits(this.launch.cwd, name, rawInput, rawOutput ?? toolContent, locations);
        if (edits.length > 0) {
          this.turnActivityCollector ??= new TurnActivityCollector();
          this.turnAnchorId ??= randomUUID();
          this.turnActivityCollector.files(callID, edits);
          const snapshot = this.turnActivityCollector.snapshot();
          if (snapshot) this.sink.turnActivity?.(`acp-turn:${this.turnAnchorId}`, snapshot);
        }
      }
    }
  }

  private handleElicitation(params: JsonObject, reply?: (result: unknown) => void): Promise<unknown> | { action: "decline" } {
    if (params.mode === "url") {
      this.sink.notice("当前不支持 URL 表单，已拒绝此次请求。");
      this.sink.changed();
      return { action: "decline" };
    }
    const schema = record(params.requestedSchema);
    const properties = record(schema.properties);
    const required = new Set(Array.isArray(schema.required) ? schema.required : []);
    if ([...required].some((key) => typeof key !== "string" || !Object.hasOwn(properties, key))) return { action: "decline" };
    const propertyEntries = Object.entries(properties);
    const pairedOtherKeys = new Set<string>();
    const otherPairByBase = new Map<string, { id: string; schema: JsonObject }>();
    for (const [key, prop] of propertyEntries) {
      const otherKey = `${key}_other`;
      if (!Object.hasOwn(properties, otherKey) || required.has(otherKey)) continue;
      const baseSchema = record(prop);
      const otherSchema = record(properties[otherKey]);
      const baseItem = baseSchema.type === "array" ? record(baseSchema.items) : baseSchema;
      const baseHasChoices = Array.isArray(baseItem.oneOf) || Array.isArray(baseItem.anyOf)
        || Array.isArray(baseItem.enum) || baseItem.type === "boolean";
      const otherIsPlainString = otherSchema.type === "string"
        && !Array.isArray(otherSchema.oneOf)
        && !Array.isArray(otherSchema.anyOf)
        && !Array.isArray(otherSchema.enum);
      if (baseHasChoices && otherIsPlainString) {
        pairedOtherKeys.add(otherKey);
        otherPairByBase.set(key, { id: otherKey, schema: otherSchema });
      }
    }
    const fields = propertyEntries
      .filter(([key]) => !pairedOtherKeys.has(key))
      .map(([key, property]) => formField(key, record(property), required.has(key), otherPairByBase.get(key)));
    const validQuestionIds = new Set(fields.map((field) => field.question.id));
    const questions = fields.map((field) => field.question);
    const first = questions[0];
    if (!first || (params.mode != null && params.mode !== "form")) return { action: "decline" };
    const id = promptId();
    const title = stringValue(params.message) || stringValue(schema.title) || "请填写表单";
    const detail = [schema.title, schema.description].filter((value) => typeof value === "string" && value !== title).join("\n") || undefined;
    const single = questions.length === 1;
    return new Promise((resolve) => {
      const done = (result: unknown): void => {
        this.pendingCancels.delete(cancel);
        this.sink.prompts.remove(id);
        reply?.(result);
        resolve(result);
        this.sink.changed();
      };
      const cancel = (): void => done({ action: "cancel" });
      this.pendingCancels.add(cancel);
      this.sink.prompts.add({
        prompt: {
          id, kind: "question", title, detail,
          options: single ? first.options : [],
          allowsText: single && first.allowOther,
          multiSelect: single && first.selection === "multiple",
          interaction: {
            id, revision: 1, title, detail, source: { agent: this.agent, transport: "acp" },
            kind: "question", submission: "batch", questions,
            canSkip: questions.some((question) => !question.required), canDecline: true,
          },
        },
        answer: (optionIds, text, structured) => {
          if (!this.pendingCancels.has(cancel)) return;
          if (structured && structured.kind !== "question") throw new Error("无效的表单回答");
          if (structured?.action === "decline") {
            done({ action: "decline" });
            return { effect: "deny", answerLabel: "已拒绝填写" };
          }
          if (structured?.action === "cancel") {
            cancel();
            return { effect: "cancel", answerLabel: "已取消" };
          }
          if (!structured && !single) throw new Error("请使用支持多题表单的客户端");
          if (structured && structured.action != null && structured.action !== "accept") throw new Error("无效的表单操作");
          const answers = structured?.answers ?? [{ questionId: first.id, optionIds, otherText: text }];
          const byId = new Map(answers.map((answer) => [answer.questionId, answer]));
          if (byId.size !== answers.length || answers.some((answer) => !validQuestionIds.has(answer.questionId))) {
            throw new Error("表单问题重复或无效");
          }
          const content = Object.fromEntries(fields.flatMap(({ question, decode }) => decode(byId.get(question.id))));
          done({ action: "accept", content });
          return { effect: "allow", isSecret: questions.some((question) => question.isSecret) };
        },
      });
      this.sink.changed();
    });
  }

  private async handleRequest(method: string, params: Record<string, unknown> | undefined, reply?: (result: unknown) => void): Promise<unknown> {
    if (this.finished || this.closing) {
      throw new AcpError("ACP 连接已关闭", -32000);
    }
    if (method !== "session/request_permission" && method !== "elicitation/create") {
      throw new AcpError(`不支持的请求：${method}`, -32601);
    }
    if (typeof params?.sessionId === "string" && this.sessionId && params.sessionId !== this.sessionId) {
      throw new AcpError("权限请求的会话标识不匹配", -32602);
    }
    if (method === "elicitation/create") {
      if (this.interrupted) return { action: "cancel" };
      return this.handleElicitation(params ?? {}, reply);
    }
    if (this.interrupted) return { outcome: { outcome: "cancelled" } };
    const call = (params?.toolCall && typeof params.toolCall === "object" ? params.toolCall : {}) as Record<string, unknown>;
    const toolCallId = typeof call.toolCallId === "string" && call.toolCallId.trim() ? call.toolCallId.trim() : undefined;
    const rawOptions = Array.isArray(params?.options) ? params.options as Array<{ optionId?: string; name?: string; kind?: string }> : [];
    const options = rawOptions.filter((opt): opt is AcpPermissionOption => typeof opt?.optionId === "string" && opt.optionId.length > 0);

    if (options.length === 0) {
      return { outcome: { outcome: "cancelled" } };
    }

    // When the ACP agent runs its own native Auto mode (e.g. Antigravity's `auto` mode), safe
    // edits and sandboxed commands are already approved by the agent itself; any permission RPC
    // that still arrives was explicitly escalated for human review and must pop up immediately
    // rather than being swallowed by a second client-side LLM reviewer.
    const nativeAuto = this.hasNativeAutoModeActive();
    const decision = nativeAuto ? "ask" : decideAcpPermission(call, this.permission, this.launch.cwd);
    if (decision !== "ask") {
      if (decision === "allow") this.autoReviewer.resetConsecutive();
      const result = selectAcpPermissionOption(options, decision, this.permission);
      if (result) return result;
    }

    let handoffReason: string | undefined;
    if (!nativeAuto && decision === "ask" && this.permission === "auto" && this.launch.reviewAutoAction) {
      const instructions = recentUserInstructions(this.sink.timeline.events);
      const request = buildAcpAutoReviewRequest(call, this.launch.cwd, this.agent, instructions, this.launch.reviewAutoAction);
      const verdict = await this.autoReviewer.evaluate(request);
      if (this.finished || this.closing || this.interrupted) {
        return { outcome: { outcome: "cancelled" } };
      }
      const livePermission = this.permission as NewSessionPermission;
      if (livePermission === "full") {
        return selectAcpPermissionOption(options, "allow", "full");
      }
      if (livePermission === "read-only") {
        const ro = decideAcpPermission(call, "read-only", this.launch.cwd);
        const result = ro === "ask" ? undefined : selectAcpPermissionOption(options, ro, "read-only");
        if (result) return result;
      } else if (livePermission === "auto") {
        if (verdict.decision === "allow") {
          const result = selectAcpPermissionOption(options, "allow", "auto");
          if (result) return result;
        }
        if (verdict.decision === "deny") {
          const summary = acpPermissionPromptText(call);
          this.sink.notice(`Auto 拒绝了：${summary.detail ?? summary.title}${verdict.reason ? `（${verdict.reason}）` : ""}`);
          this.sink.changed();
          return selectAcpPermissionOption(options, "reject", "auto");
        }
        if (verdict.decision === "ask") handoffReason = verdict.handoffReason;
      }
    }

    const { title, detail: baseDetail } = acpPermissionPromptText(call);
    const detail = [handoffReason, baseDetail].filter(Boolean).join("\n\n") || undefined;
    const id = promptId();
    const decisions = options.map(permissionDecision);
    const promptOptions = decisions.map(({ id, label, recommended }) => ({ id, label, recommended }));

    return new Promise((resolve) => {
      let settled = false;
      const done = (result: unknown): void => {
        if (settled) return;
        settled = true;
        this.pendingCancels.delete(onCancel);
        this.pendingPermissions.delete(id);
        this.sink.prompts.remove(id);
        reply?.(result);
        resolve(result);
      };
      const onCancel = (): void => done({ outcome: { outcome: "cancelled" } });
      this.pendingCancels.add(onCancel);
      this.pendingPermissions.set(id, { call, options, resolve: done });
      this.sink.prompts.add({
        prompt: {
          id,
          kind: "permission",
          title,
          ...(detail ? { detail } : {}),
          ...(toolCallId ? { toolCallId } : {}),
          options: promptOptions,
          interaction: {
            id, revision: 1, title, detail, kind: "permission", decisions,
            source: { agent: this.agent, transport: "acp", toolCallId },
            ...permissionPreview(call),
          },
        },
        answer: (selected, _text, structured) => {
          if (settled) return;
          if (structured && structured.kind !== "permission") throw new Error("无效的权限回答");
          const chosen = structured?.decisionId ?? selected[0];
          const decision = decisions.find((item) => item.id === chosen);
          if (chosen !== undefined && !decision) throw new Error("无效的权限选项");
          this.autoReviewer.resetConsecutive();
          done(chosen ? { outcome: { outcome: "selected", optionId: chosen } } : { outcome: { outcome: "cancelled" } });
          this.sink.changed();
          return decision
            ? { effect: decision.effect, scope: decision.scope, answerLabel: decision.label }
            : { effect: "cancel", answerLabel: "已取消" };
        },
      });
      this.sink.changed();
    });
  }
}
