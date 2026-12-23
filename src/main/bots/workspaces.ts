import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { BotConversationRecord } from "../../shared/bot-contracts";

/** Marks a temporary workspace as one conversation's, so a directory with the same name is never taken over. */
export const WORKSPACE_MARKER = ".moshi-workspace";

/** Short, stable part of a conversation id: `group-6255f2a3-…` → `6255f2a3`. */
export function conversationShortId(conversationId: string): string {
  return conversationId.replace(/^(?:group|chat|thread)-/u, "").replace(/[^a-zA-Z0-9]/gu, "").slice(0, 8) || "chat";
}

/** Short, stable part of a Bot id: `bot-c02d9d2d-…` → `c02d9d2d`, `personal-assistant` → `personal`. */
export function botShortId(botId: string): string {
  return botId.replace(/^bot-/u, "").replace(/[^a-zA-Z0-9]/gu, "").slice(0, 8) || "bot";
}

/** `<name>-<id>`: readable in Finder, unique through the id; characters a path cannot hold become `-`. */
export function workspaceDirectoryName(conversation: Pick<BotConversationRecord, "id" | "name">): string {
  const name = conversation.name
    .replace(/[/\\:*?"<>|\0-\x1f]/gu, "-")
    .replace(/-{2,}/gu, "-")
    .replace(/^[.\s-]+|[.\s-]+$/gu, "")
    .slice(0, 40)
    .trim() || "对话";
  return `${name}-${conversationShortId(conversation.id)}`;
}

function markerOwner(directory: string): string | undefined {
  try {
    const value = JSON.parse(readFileSync(join(directory, WORKSPACE_MARKER), "utf8")) as { conversationId?: unknown };
    return typeof value.conversationId === "string" ? value.conversationId : undefined;
  } catch {
    return undefined;
  }
}

function claim(directory: string, conversationId: string): boolean {
  if (existsSync(directory)) {
    if (!statSync(directory).isDirectory()) return false;
    return markerOwner(directory) === conversationId;
  }
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, WORKSPACE_MARKER), `${JSON.stringify({ conversationId, note: "Moshi Hub 为这个对话创建的临时工作区" })}\n`);
  return true;
}

/**
 * The conversation's temporary workspace, created when missing. A path recorded earlier is kept
 * (recreated if the user deleted it); a new one is `<root>/<name>-<id>`, with `-2`, `-3`… when a
 * directory of that name belongs to something else.
 */
export function ensureTempWorkspace(root: string, conversation: Pick<BotConversationRecord, "id" | "name">, recorded?: string): string {
  if (recorded && claim(recorded, conversation.id)) return recorded;
  const base = join(root, workspaceDirectoryName(conversation));
  for (let attempt = 1; attempt <= 50; attempt += 1) {
    const candidate = attempt === 1 ? base : `${base}-${attempt}`;
    if (claim(candidate, conversation.id)) return candidate;
  }
  throw new Error(`无法在 ${root} 下为这个对话创建临时工作区`);
}

/** True when `directory` is a temporary workspace Moshi created for this conversation. */
export function isConversationWorkspace(directory: string, conversationId: string): boolean {
  return markerOwner(directory) === conversationId;
}

/** `~/x` and `~` expanded; anything else as given. */
export function expandHome(path: string): string {
  if (path === "~") return homedir();
  return path.startsWith("~/") ? resolve(homedir(), path.slice(2)) : path;
}
