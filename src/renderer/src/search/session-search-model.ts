// What the 对话搜索 page shows, apart from how: names, merged results, the status of each
// computer, and the command that continues a conversation in a terminal.
import type { HostSnapshot, Language } from "../../../shared/contracts";
import { isLocalHost } from "../../../shared/session-keeper";
import {
  AGENT_CONVERSATION_ID,
  LOCAL_SEARCH_SOURCE,
  hostSearchSource,
  type SessionSearchHit,
  type SessionSearchProblem,
  type SessionSearchResult,
  type SessionSearchSort,
  type SessionSearchSource,
} from "../../../shared/session-search";
import type { StructuredChatSummary } from "../../../shared/structured-chat";

export const thisMacName = (language: Language): string => language === "zh-CN" ? "这台 Mac" : "This Mac";

export function sourceName(source: Pick<SessionSearchSource, "local" | "label">, language: Language): string {
  return source.local ? thisMacName(language) : source.label;
}

/** A hit's identity in the list: one conversation on one computer. */
export const hitKey = (hit: Pick<SessionSearchHit, "source" | "agent" | "sessionId">): string => `${hit.source}|${hit.agent}|${hit.sessionId}`;

/**
 * Every computer's results as one list. Relevance on one computer cannot be compared with another's
 * (each index scores against its own conversations), so, as Orca merges its computers, results
 * take turns by computer in the computers' order, and by time when sorted by newest.
 */
export function mergeSearchResults(order: readonly string[], results: ReadonlyMap<string, SessionSearchResult>, sort: SessionSearchSort): SessionSearchHit[] {
  const lists = order.map((key) => results.get(key)?.hits ?? []).filter((hits) => hits.length > 0);
  let merged: SessionSearchHit[];
  if (sort === "newest") {
    merged = lists.flat().map((hit) => ({ hit, at: Date.parse(hit.updatedAt ?? "") || 0 }))
      .sort((a, b) => b.at - a.at)
      .map(({ hit }) => hit);
  } else {
    const rounds: SessionSearchHit[][] = [];
    for (const hits of lists) {
      for (const [at, hit] of hits.entries()) (rounds[at] ??= []).push(hit);
    }
    merged = rounds.flat();
  }
  // One row per conversation, the first (best) kept: a computer may answer with one conversation
  // twice (an older index, Codex keeping a thread in several files), and the list is keyed by it.
  const seen = new Set<string>();
  return merged.filter((hit) => {
    const key = hitKey(hit);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * The command that continues a conversation in a terminal, as Orca's history resumes one:
 * `claude --resume <id>` or `codex resume <id>` (the same conversation, not a copy; 打开 first
 * looks for a Moshi session already in it). Undefined for an id that is not a plain id.
 */
export function resumeCommand(hit: Pick<SessionSearchHit, "agent" | "sessionId">): string | undefined {
  if (!AGENT_CONVERSATION_ID.test(hit.sessionId)) return undefined;
  return hit.agent === "claude" ? `claude --resume ${hit.sessionId}` : `codex resume ${hit.sessionId}`;
}

/** The host a hit's conversation continues on: the host itself, or for this Mac its own host record. */
export function hostForSource(source: string, hosts: readonly HostSnapshot[], localUser: string | undefined): HostSnapshot | undefined {
  if (source === LOCAL_SEARCH_SOURCE) return hosts.find((entry) => isLocalHost(entry.host, localUser));
  return hosts.find((entry) => hostSearchSource(entry.host.id) === source);
}

/** A structured chat Moshi runs that is this conversation, so 打开 goes to its tab. */
export function chatForHit(hit: SessionSearchHit, chats: readonly StructuredChatSummary[], hosts: readonly HostSnapshot[], localUser: string | undefined): StructuredChatSummary | undefined {
  return chats.find((chat) => {
    if (chat.agent !== hit.agent || chat.agentSessionId !== hit.sessionId) return false;
    if (hit.source === LOCAL_SEARCH_SOURCE) {
      const host = hosts.find((entry) => entry.host.id === chat.hostId)?.host;
      return Boolean(host && isLocalHost(host, localUser));
    }
    return hostSearchSource(chat.hostId) === hit.source;
  });
}

export function projectName(cwd: string | undefined): string {
  if (!cwd) return "";
  const trimmed = cwd.replace(/\/+$/u, "");
  return trimmed.slice(trimmed.lastIndexOf("/") + 1) || cwd;
}

const relativeFormats = new Map<Language, Intl.RelativeTimeFormat>();
const dateFormats = new Map<Language, Intl.DateTimeFormat>();
export function relativeTime(value: string | undefined, language: Language, now = Date.now()): string {
  const at = value ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(at)) return "";
  let format = relativeFormats.get(language);
  if (!format) {
    format = new Intl.RelativeTimeFormat(language, { numeric: "auto" });
    relativeFormats.set(language, format);
  }
  const minutes = Math.round((at - now) / 60_000);
  if (Math.abs(minutes) < 60) return format.format(minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (Math.abs(hours) < 24) return format.format(hours, "hour");
  const days = Math.round(hours / 24);
  if (Math.abs(days) < 30) return format.format(days, "day");
  let dateFormat = dateFormats.get(language);
  if (!dateFormat) {
    dateFormat = new Intl.DateTimeFormat(language, { year: "numeric", month: "short", day: "numeric" });
    dateFormats.set(language, dateFormat);
  }
  return dateFormat.format(at);
}

export function problemText(problem: Pick<SessionSearchProblem, "code" | "detail">, language: Language): string {
  const zh = language === "zh-CN";
  switch (problem.code) {
    case "offline": return zh ? "离线" : "Offline";
    case "disconnected": return zh ? "未连接" : "Not connected";
    case "no-python": return zh ? "没有 python3，无法建立搜索索引" : "No python3, so no search index";
    case "no-sqlite": return zh ? "python3 缺少 sqlite3 模块，无法建立搜索索引" : "python3 has no sqlite3 module, so no search index";
    case "timeout": return zh ? "超时了，稍后再试" : "Timed out; try again shortly";
    case "write": return zh ? "写不进搜索索引（磁盘满了或只读），只能搜已有的部分" : "Cannot write the index (disk full or read-only); searching what is there";
    case "index": return zh ? "搜索索引读不出来，请在设置里清除后重建" : "The index cannot be read; clear it in Settings to rebuild";
    case "bad-output": return zh ? "返回的内容无法识别" : "Unrecognised answer";
    case "busy": return zh ? "另一个 ELO 正在更新这台电脑上的搜索索引，稍后再试" : "Another ELO is updating this computer's index; try again shortly";
    case "unsafe": return zh ? "~/.moshi/search 是符号链接或不是目录，为安全起见没有使用" : "~/.moshi/search is a symlink or not a directory, so it is not used";
    default: return problem.detail ? (zh ? `出错了：${problem.detail}` : `Failed: ${problem.detail}`) : (zh ? "出错了" : "Failed");
  }
}

/** One computer's index in a line, for 设置 and the page; undefined when there is nothing to say. */
export function indexStatusText(source: SessionSearchSource, language: Language): string | undefined {
  const zh = language === "zh-CN";
  if (!source.enabled) return undefined;
  if (source.problem) return problemText(source.problem, language);
  const status = source.status;
  if (!status) return source.indexing ? (zh ? "正在建立索引…" : "Building the index…") : (zh ? "已开启" : "On");
  if (!status.built) return source.indexing ? (zh ? "正在建立索引…" : "Building the index…") : (zh ? "还没有建立索引" : "No index yet");
  const sessions = (status.sessions ?? 0).toLocaleString(language);
  const messages = (status.messages ?? 0).toLocaleString(language);
  const line = (status.due ?? 0) > 0
    // Orca shows fractions of what has been found, never a percentage of an unknown total.
    ? zh ? `${sessions} 个会话 · ${messages} 条消息可搜索，还有 ${(status.due ?? 0).toLocaleString(language)} 个会话在建立索引` : `${sessions} sessions · ${messages} messages searchable, ${(status.due ?? 0).toLocaleString(language)} more being indexed`
    : zh ? `${sessions} 个会话 · ${messages} 条消息可搜索` : `${sessions} sessions · ${messages} messages searchable`;
  return status.mode === "like" ? `${line}${zh ? "（这台电脑的 SQLite 较旧，搜索会慢一些）" : " (older SQLite here: slower search)"}` : line;
}
