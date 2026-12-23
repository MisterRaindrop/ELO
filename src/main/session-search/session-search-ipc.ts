import {
  AGENT_CONVERSATION_ID,
  SESSION_SEARCH_ANCHOR,
  sessionSearchAgents,
  sessionSearchChannels,
  type SessionSearchAgent,
} from "../../shared/session-search";
import type { SessionSearchService } from "./session-search-service";

type Json = Record<string, unknown>;
const object = (value: unknown): Json => value && typeof value === "object" && !Array.isArray(value) ? value as Json : {};
const SOURCE = /^(?:local|host:[^\s]{1,200})$/u;

function source(value: unknown): string {
  if (typeof value !== "string" || !SOURCE.test(value)) throw new Error("无效的电脑");
  return value;
}

function agent(value: unknown): SessionSearchAgent {
  if (value !== "claude" && value !== "codex") throw new Error("无效的 Agent");
  return value;
}

/** An id that goes into a host command (as an argument, and later into a resume command): a plain id only. */
function conversationId(value: unknown): string {
  if (typeof value !== "string" || !AGENT_CONVERSATION_ID.test(value)) throw new Error("无效的对话标识");
  return value;
}

/** An absolute path on the host, as an argument to its reader (never a shell word). */
function absolute(value: unknown, what: string): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || !value.startsWith("/") || value.length > 4_096 || value.includes("\0")) throw new Error(`无效的${what}`);
  return value;
}
const directory = (value: unknown): string | undefined => absolute(value, "目录");

/**
 * The window's calls for 对话搜索, each input checked before it reaches the service. They run
 * commands on every host and read this Mac's conversations, so register-ipc.ts keeps them out of
 * the phone's command registry (desktopOnlyChannels).
 */
export function sessionSearchIpcHandlers(service: SessionSearchService | undefined): Record<string, (value: unknown) => Promise<unknown>> {
  const need = (): SessionSearchService => {
    if (!service) throw new Error("这个版本没有对话搜索");
    return service;
  };
  return {
    [sessionSearchChannels.sources]: async (value) => need().list({ refresh: object(value).refresh === true }),
    [sessionSearchChannels.setEnabled]: async (value) => {
      const input = object(value);
      if (input.all === true) return need().setEnabled({ all: true });
      if (typeof input.enabled !== "boolean") throw new Error("无效的搜索设置");
      return need().setEnabled({ source: source(input.source), enabled: input.enabled });
    },
    [sessionSearchChannels.clear]: async (value) => need().clear(source(object(value).source)),
    [sessionSearchChannels.query]: async (value) => {
      const input = object(value);
      if (input.query !== undefined && typeof input.query !== "string") throw new Error("无效的搜索内容");
      const agents = Array.isArray(input.agents) ? input.agents.filter((item): item is SessionSearchAgent => sessionSearchAgents.includes(item as SessionSearchAgent)) : undefined;
      return need().query({
        source: source(input.source),
        query: typeof input.query === "string" ? input.query : "",
        ...(agents ? { agents } : {}),
        sort: input.sort === "newest" ? "newest" : "relevance",
      });
    },
    [sessionSearchChannels.context]: async (value) => {
      const input = object(value);
      const path = absolute(input.path, "记录路径");
      if (!path || typeof input.anchor !== "string" || !SESSION_SEARCH_ANCHOR.test(input.anchor) || typeof input.query !== "string") throw new Error("无效的搜索位置");
      return need().context({ source: source(input.source), agent: agent(input.agent), sessionId: conversationId(input.sessionId), path, anchor: input.anchor, query: input.query });
    },
    [sessionSearchChannels.transcript]: async (value) => {
      const input = object(value);
      const before = input.before === undefined ? undefined : object(input.before);
      if (before && (typeof before.identity !== "string" || before.identity.length > 128 || typeof before.start !== "number" || !Number.isSafeInteger(before.start) || before.start < 0)) {
        throw new Error("无效的记录位置");
      }
      const cwd = directory(input.cwd);
      const path = absolute(input.path, "记录路径");
      return need().transcript({
        source: source(input.source),
        agent: agent(input.agent),
        sessionId: conversationId(input.sessionId),
        ...(cwd ? { cwd } : {}),
        ...(path ? { path } : {}),
        ...(before ? { before: { identity: before.identity as string, start: before.start as number } } : {}),
      });
    },
    [sessionSearchChannels.locate]: async (value) => {
      const input = object(value);
      const cwd = directory(input.cwd);
      return need().locate({ source: source(input.source), agent: agent(input.agent), sessionId: conversationId(input.sessionId), ...(cwd ? { cwd } : {}) });
    },
  };
}
