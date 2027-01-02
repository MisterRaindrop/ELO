import { z } from "zod";
import { isStructuredChatAgentId, structuredChatAgentIds, terminalAgent, type StructuredChatAgentId } from "../shared/agent-catalog";
import type { ChatAttachmentPayload } from "../shared/attachments";
import type { BrainModelOption } from "../shared/bot-contracts";
import { NEW_SESSION_EFFORTS, type NewSessionPermission } from "../shared/contracts";
import type {
  ChatImage, ChatInteractionAnswer, ChatPrompt, ChatTargetSelection, CreateStructuredChatResult,
  SetStructuredChatOptionsResult, StructuredChatPatch, StructuredChatRuntimeSettings,
  StructuredChatSnapshotResult, StructuredChatSummary, StructuredChatTurnResult,
} from "../shared/structured-chat";
import { AGENT_SESSION_ID } from "../main/structured-chat/structured-chat-store";

export const CHAT_HOST_VERSION = "1";
export const MODEL_AGENTS = ["antigravity", "claude", "codex", "gemini", "opencode"] as const;

export interface RemoteChatSummary extends StructuredChatSummary {
  archived: boolean;
  pinned: boolean;
  preview?: string;
}

export interface RemoteChatAgent {
  id: StructuredChatAgentId;
  available: boolean;
  label: string;
  defaultModel?: string;
  models?: Array<{ id: string; label: string; supportedEfforts?: string[]; variants?: Record<string, string> }>;
}

/** Use the same CLI defaults and effort variants on the Mac and in the standalone chat host. */
export function remoteChatAgents(installed: readonly string[], catalog: readonly BrainModelOption[]): RemoteChatAgent[] {
  const ids = new Set<StructuredChatAgentId>(MODEL_AGENTS);
  for (const id of installed) {
    if (isStructuredChatAgentId(id)) ids.add(id);
  }
  return Array.from(ids, (id) => {
    const rows = catalog.filter((row) => row.provider === id);
    const defaultModel = rows.find((row) => row.isDefault && row.id)?.id;
    const models = rows.map(({ id, label, supportedEfforts, variants }) => ({
      id, label, supportedEfforts: [...supportedEfforts], ...(variants ? { variants: { ...variants } } : {}),
    }));
    return { id, label: terminalAgent(id).label, available: installed.includes(id), ...(defaultModel ? { defaultModel } : {}), models };
  });
}

const singleLine = z.string().trim().min(1).max(200).regex(/^[^\0\r\n]+$/u);
const chatId = z.object({ chatId: singleLine });
const agent = z.enum(structuredChatAgentIds);
const effort = z.enum(NEW_SESSION_EFFORTS);
const permission = z.enum(["default", "read-only", "auto", "full"]);
const model = z.string().regex(/^[A-Za-z0-9._:/-]{1,160}$/u);
const flags = { archived: z.boolean().optional(), pinned: z.boolean().optional() };
const selection = {
  model: z.union([model, z.literal("")]).optional(),
  effort: z.union([effort, z.literal("auto")]).optional(),
};

// StructuredChatService checks individual images, attachments, and provider-specific answers.
const media = {
  images: z.custom<ChatImage[]>(Array.isArray).optional(),
  attachments: z.custom<ChatAttachmentPayload[]>(Array.isArray).optional(),
};
const answer = z.union([
  z.custom<ChatInteractionAnswer>((value) => typeof value === "object" && value !== null && "kind" in value),
  z.strictObject({ optionIds: z.array(z.string()).optional(), text: z.string().optional(), structured: z.unknown().optional() }),
]);
const importedChat = z.object({
  id: singleLine.optional(), cwd: z.string(), agent, agentSessionId: z.string().regex(AGENT_SESSION_ID).optional(),
  title: singleLine, createdAt: singleLine.max(64).optional(), updatedAt: singleLine.max(64).optional(),
  model: model.optional(), effort: effort.optional(), permission: permission.optional(), ...flags,
});
export type ImportedChat = z.infer<typeof importedChat>;

function rpc<M extends string, P extends z.ZodType>(method: M, params: P) {
  return z.object({ id: z.string().min(1), method: z.literal(method), params });
}

export const chatHostRequest = z.discriminatedUnion("method", [
  rpc("ping", z.object({})),
  rpc("subscribe", z.object({})),
  rpc("list", z.object({ includeArchived: z.boolean().optional() })),
  rpc("models", z.object({ refresh: z.boolean().optional() })),
  rpc("snapshot", chatId.extend({
    afterVersion: z.int().nonnegative().optional(), beforeEventId: z.string().min(1).optional(), limit: z.int().positive().optional(),
  })),
  // Leave worktree and launch options intact for parseStartSessionInput in the service.
  rpc("create", z.looseObject({
    agent, directory: z.string().optional(), cwd: z.string().optional(), permission: permission.optional(), ...selection, ...media,
    prompt: z.string().optional(), title: z.string().optional(), deferDelivery: z.boolean().optional(),
  })),
  rpc("send", chatId.extend({
    text: z.string(), ...media, mode: z.enum(["queue", "steer"]).optional(),
    clientMessageId: z.string().trim().min(1).max(128).optional(),
    target: z.object({
      agent, ...selection, accountId: z.string().optional(), confirmedRelaxation: z.boolean().optional(),
    } satisfies Record<keyof ChatTargetSelection, z.ZodType>).optional(),
  })),
  rpc("answer", chatId.extend({ promptId: z.string().min(1), answer })),
  rpc("stop", chatId),
  rpc("compact", chatId.extend({ instructions: z.string().max(2_000).optional() })),
  rpc("clear", chatId),
  rpc("rewind", chatId.extend({ upToEventId: z.string().trim().min(1) })),
  rpc("options", chatId.extend({ ...selection, permission: permission.optional() })),
  rpc("rename", chatId.extend({ title: singleLine })),
  rpc("archive", chatId.extend(flags)),
  rpc("delete", chatId),
  rpc("recover", chatId.extend({ action: z.enum(["now", "cancel"]).optional() })),
  rpc("runtime-settings", z.object({
    idleStopMinutes: z.number().nonnegative().optional(), inheritShellEnvironment: z.boolean().optional(),
    autoName: z.boolean().optional(), queueFollowUps: z.boolean().optional(),
  })),
  rpc("import", z.object({ chats: z.array(importedChat) })),
]);

export type ChatHostRequest = z.infer<typeof chatHostRequest>;
export type ChatHostParams<M extends ChatHostRequest["method"]> = Extract<ChatHostRequest, { method: M }>["params"];

type WithChat = { chat: RemoteChatSummary };
type Ok = { ok: true };
export interface ChatHostResults {
  ping: { version: string; pid: number; nodeVersion: string; chatCount: number; busyCount: number; idleStopMinutes: number };
  subscribe: Ok;
  list: { chats: RemoteChatSummary[] };
  models: { agents: RemoteChatAgent[]; discoveryPending?: true };
  snapshot: { unchanged: true; chatId: string; version: number } | ({ unchanged: false } & WithChat & StructuredChatSnapshotResult);
  create: Omit<CreateStructuredChatResult, "chat"> & WithChat;
  send: WithChat & { queued?: boolean; deliveryPending?: boolean };
  answer: Ok & { alreadyResolved?: boolean; chat?: RemoteChatSummary };
  stop: Ok & Partial<WithChat>;
  compact: Ok & WithChat;
  clear: Ok & WithChat;
  rewind: Ok & WithChat;
  options: SetStructuredChatOptionsResult & { permission?: NewSessionPermission; permissionPendingRestart?: boolean } & Partial<WithChat>;
  rename: WithChat;
  archive: WithChat;
  delete: Ok & { chatId: string };
  recover: Ok & Partial<WithChat>;
  "runtime-settings": StructuredChatRuntimeSettings;
  import: { imported: RemoteChatSummary[]; skipped: string[] };
}

export type ChatHostErrorCode = "not_found" | "invalid_argument" | "unavailable" | "conflict" | "internal";
export type ChatHostResponse =
  | { id: string; ok: true; result: ChatHostResults[keyof ChatHostResults] }
  | { id: string; ok: false; error: { code: ChatHostErrorCode; message: string } };

export type ChatHostEvent =
  | { event: "chat.summary"; data: RemoteChatSummary }
  | { event: "chat.patch"; data: StructuredChatPatch }
  | { event: "chat.prompt"; data: { chatId: string; version: number; prompt: ChatPrompt } }
  | { event: "chat.turn_end"; data: { chatId: string; version: number; lastTurn: StructuredChatTurnResult } };
