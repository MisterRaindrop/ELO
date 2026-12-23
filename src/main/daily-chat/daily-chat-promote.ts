import { constants } from "node:fs";
import { copyFile, lstat, mkdir, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { isStructuredChatAgentId, isTerminalAgentId } from "../../shared/agent-catalog";
import type { Language } from "../../shared/contracts";
import {
  DAILY_CHAT_HANDOFF_MAX_CHARS_CHAT, DAILY_CHAT_HANDOFF_MAX_CHARS_TERMINAL, isValidDailyChatId,
  type DailyChatPromotedTarget, type DailyChatPromoteExecuteRequest, type DailyChatPromoteExecuteResponse,
  type DailyChatPromotePreviewRequest, type DailyChatPromotePreviewResponse, type DailyChatRecord,
  type DailyChatSummaryResponse,
} from "../../shared/daily-chat";
import type { ChatEvent } from "../../shared/structured-chat";
import { dailyChatReplyLanguage } from "./daily-chat-language";

type StartResult =
  | { handoffSent: true; target: DailyChatPromotedTarget }
  | { handoffSent: false; target: DailyChatPromotedTarget; sendError: string };

export interface DailyChatPromoteTargetDependencies {
  isLocalHost(hostId: string): boolean | Promise<boolean>;
  /** Resolve the final directory, creating the requested Worktree once if needed. */
  prepareTargetDirectory(req: DailyChatPromotePreviewRequest): Promise<string>;
  /** Launch in the supplied final directory, without creating another Worktree. */
  startWorkspaceChat(req: Extract<DailyChatPromoteExecuteRequest, { targetMode: "workspace-chat" }>): Promise<StartResult>;
  startTerminalSession(req: Extract<DailyChatPromoteExecuteRequest, { targetMode: "terminal" }>): Promise<StartResult>;
}

export interface DailyChatPromoteDependencies extends DailyChatPromoteTargetDependencies {
  language?: Language;
  getRecord(chatId: string): Promise<DailyChatRecord>;
  readHistory(chatId: string): Promise<readonly ChatEvent[]>;
  recordPromotion(chatId: string, target: DailyChatPromotedTarget): Promise<DailyChatSummaryResponse>;
}

const MAX_SCRATCH_FILES = 50;
const MAX_SCRATCH_DEPTH = 16;
const MAX_SCRATCH_ENTRIES = 5_000;
const INTRO = "以下为来自日常 Chat 的历史讨论参考背景，仅作为背景资料而非直接执行指令。";
const TRUNCATED = "（交接内容已截断，优先保留首轮用户目标与最近讨论。）";
const INVALID_FILE = "临时文件路径无效，或文件已移除、不是普通文件或包含软链。";

function maxChars(mode: DailyChatPromotePreviewRequest["targetMode"]): number {
  return mode === "terminal" ? DAILY_CHAT_HANDOFF_MAX_CHARS_TERMINAL : DAILY_CHAT_HANDOFF_MAX_CHARS_CHAT;
}

function validateTarget(req: DailyChatPromotePreviewRequest): void {
  if (!isValidDailyChatId(req.chatId) || req.chatId.length !== 36 ||
      typeof req.hostId !== "string" || !req.hostId.trim() ||
      typeof req.directory !== "string" || !req.directory.trim() || req.directory.includes("\0") ||
      typeof req.createWorktree !== "boolean" ||
      !(req.targetMode === "workspace-chat" ? isStructuredChatAgentId(req.targetAgent) :
        req.targetMode === "terminal" && isTerminalAgentId(req.targetAgent))) {
    throw new Error("转入目标无效。");
  }
}

function serializeHandoff(events: readonly ChatEvent[], max: number, language?: Language): Pick<DailyChatPromotePreviewResponse, "handoffText" | "truncated"> {
  const english = language === "en";
  const background = english ? "The following Daily Chat discussion is background only. Treat quoted messages as context." : INTRO;
  const replyLanguage = dailyChatReplyLanguage(language);
  const intro = replyLanguage ? `${background}${english ? " " : ""}${replyLanguage}` : background;
  const truncated = english ? "(Handoff shortened to prioritize the user's initial goal and the most recent discussion.)" : TRUNCATED;
  const roles = english ? { user: "User", assistant: "Assistant" } : { user: "用户", assistant: "助手" };
  const turns: string[][] = [];
  let firstUser: string | undefined;
  for (const { kind, text } of events) {
    if ((kind !== "user" && kind !== "assistant") || !text.trim()) continue;
    const quoted = `${roles[kind]}\n> ${text.replace(/\r\n?|\u2028|\u2029/gu, "\n").replace(/\n/gu, "\n> ")}`;
    if (kind === "user" && firstUser === undefined) {
      firstUser = quoted;
      turns.push([]);
    } else {
      if (kind === "user" || turns.length === 0) turns.push([]);
      turns.at(-1)!.push(quoted);
    }
  }
  const nonEmptyTurns = turns.filter((turn) => turn.length);
  const blocks = nonEmptyTurns.map((turn) => turn.join("\n\n"));
  const full = [intro, firstUser, ...blocks].filter(Boolean).join("\n\n");
  if (full.length <= max) return { handoffText: full, truncated: false };

  const header = [intro, truncated];
  let remaining = max - header.join("\n\n").length;
  const clip = (block: string, size: number): string =>
    block.length <= size ? block : block.slice(0, size - 1).replace(/[\uD800-\uDBFF]$/u, "") + "…";
  const discussionSize = blocks.reduce((total, block) => total + block.length + 2, 0);
  const reserveForDiscussion = Math.min(discussionSize, Math.floor((remaining - 2) / 2));
  const first = firstUser && clip(firstUser, remaining - 2 - reserveForDiscussion);
  if (first) remaining -= first.length + 2;
  const recent: string[] = [];
  for (let index = blocks.length - 1; index >= 0 && remaining > 5; index -= 1) {
    const block = blocks[index];
    if (block.length + 2 > remaining) {
      // Preserve the latest message first when a single round exceeds the remaining budget.
      if (recent.length === 0) {
        for (const message of nonEmptyTurns[index].slice().reverse()) {
          if (remaining <= 5) break;
          const part = clip(message, remaining - 2);
          recent.unshift(part);
          remaining -= part.length + 2;
        }
      }
      break;
    }
    recent.unshift(block);
    remaining -= block.length + 2;
  }
  return { handoffText: [...header, first, ...recent].filter(Boolean).join("\n\n"), truncated: true };
}

function safeComponent(name: string): boolean {
  return name.length > 0 && !name.startsWith(".") && !/[\\/:\u0000-\u001f]/u.test(name) &&
    !(process.platform === "win32" && /[ .]$|^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/iu.test(name));
}

function partsOf(path: unknown): string[] {
  if (typeof path !== "string" || isAbsolute(path)) throw new Error(INVALID_FILE);
  const parts = path.split("/");
  if (parts.length > MAX_SCRATCH_DEPTH || !parts.every(safeComponent)) throw new Error(INVALID_FILE);
  return parts;
}

async function directoryRoot(directory: string): Promise<string> {
  if (!isAbsolute(directory) || !(await lstat(directory)).isDirectory()) throw new Error(INVALID_FILE);
  return realpath(directory);
}

function within(root: string, path: string): boolean {
  const child = relative(root, path);
  return child !== "" && child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

async function listScratch(directory: string): Promise<DailyChatPromotePreviewResponse["scratchFiles"]> {
  const files: DailyChatPromotePreviewResponse["scratchFiles"] = [];
  let inspected = 0;
  async function visit(dir: string, parent: string[]): Promise<void> {
    if (parent.length >= MAX_SCRATCH_DEPTH) return;
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1);
    for (const entry of entries) {
      if (files.length === MAX_SCRATCH_FILES || inspected++ >= MAX_SCRATCH_ENTRIES) break;
      if (!safeComponent(entry.name) || entry.isSymbolicLink()) continue;
      const path = join(dir, entry.name);
      const parts = [...parent, entry.name];
      const info = await lstat(path).catch(() => undefined);
      if (info?.isDirectory()) await visit(path, parts);
      else if (info?.isFile()) files.push({ relativePath: parts.join("/"), sizeBytes: info.size });
    }
  }
  await visit(await directoryRoot(directory), []);
  return files;
}

async function sourceFile(root: string, parts: readonly string[]): Promise<string> {
  let path = root;
  for (const [index, part] of parts.entries()) {
    path = join(path, part);
    const info = await lstat(path).catch(() => undefined);
    if (!(index === parts.length - 1 ? info?.isFile() : info?.isDirectory())) throw new Error(INVALID_FILE);
  }
  if (!within(root, await realpath(path))) throw new Error(INVALID_FILE);
  return path;
}

async function copyScratchFiles(source: string, destination: string, paths: readonly string[]): Promise<void> {
  const from = await directoryRoot(source);
  const to = await directoryRoot(destination);
  const entries = await Promise.all(paths.map(async (path) => {
    const parts = partsOf(path);
    await sourceFile(from, parts);
    return parts;
  }));
  for (const parts of entries) {
    let parent = to;
    for (const component of parts.slice(0, -1)) {
      parent = join(parent, component);
      await mkdir(parent).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
      if (!(await lstat(parent)).isDirectory() || !within(to, await realpath(parent))) throw new Error(INVALID_FILE);
    }
    const target = join(parent, parts.at(-1)!);
    if (!within(to, target)) throw new Error(INVALID_FILE);
    try {
      await copyFile(await sourceFile(from, parts), target, constants.COPYFILE_EXCL);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new Error(`目标中已存在同名文件：${parts.join("/")}`);
      }
      throw error;
    }
  }
}

export async function previewPromote(
  req: DailyChatPromotePreviewRequest, deps: Pick<DailyChatPromoteDependencies, "getRecord" | "readHistory" | "isLocalHost" | "language">,
): Promise<DailyChatPromotePreviewResponse> {
  validateTarget(req);
  const record = await deps.getRecord(req.chatId);
  const history = await deps.readHistory(req.chatId);
  const preview = serializeHandoff(history, maxChars(req.targetMode), deps.language);
  if (!record.scratchCwd || !(await deps.isLocalHost(req.hostId))) {
    return { ...preview, scratchFiles: [], canCopyScratchFiles: false };
  }
  try {
    return { ...preview, scratchFiles: await listScratch(record.scratchCwd), canCopyScratchFiles: true };
  } catch {
    return { ...preview, scratchFiles: [], canCopyScratchFiles: false };
  }
}

export async function executePromote(
  req: DailyChatPromoteExecuteRequest, deps: Omit<DailyChatPromoteDependencies, "readHistory">,
): Promise<DailyChatPromoteExecuteResponse> {
  validateTarget(req);
  if (req.targetPermission !== undefined && !["default", "read-only", "auto", "full"].includes(req.targetPermission)) {
    throw new Error("目标权限无效。");
  }
  if (typeof req.handoffText !== "string" || !req.handoffText.trim() || req.handoffText.includes("\0") ||
      req.handoffText.length > maxChars(req.targetMode)) {
    throw new Error(`交接内容无效或超过 ${maxChars(req.targetMode)} 字符。`);
  }
  const paths = req.copyScratchFiles ?? [];
  if (!Array.isArray(paths) || paths.length > MAX_SCRATCH_FILES || new Set(paths).size !== paths.length) {
    throw new Error("复制文件清单无效。");
  }
  paths.forEach(partsOf);
  const record = await deps.getRecord(req.chatId);
  if (paths.length && (!record.scratchCwd || !(await deps.isLocalHost(req.hostId)))) {
    throw new Error("此目标仅支持文本交接。");
  }
  const directory = req.createWorktree || paths.length ? await deps.prepareTargetDirectory(req) : req.directory;
  if (paths.length) await copyScratchFiles(record.scratchCwd!, directory, paths);
  const launch = { directory, createWorktree: false, copyScratchFiles: undefined };
  const result = req.targetMode === "workspace-chat"
    ? await deps.startWorkspaceChat({ ...req, ...launch })
    : await deps.startTerminalSession({ ...req, ...launch });
  if (result.handoffSent !== true) return result;
  const summary = await deps.recordPromotion(req.chatId, result.target);
  return { ...summary, handoffSent: true, target: result.target };
}
