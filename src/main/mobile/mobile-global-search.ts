import { posix } from "node:path";

export interface GlobalSearchHit {
  id: string;
  kind: "session" | "message" | "project" | "command";
  title: string;
  subtitle: string;
  snippet?: string;
  sessionId?: string;
  messageId?: string;
  hostId?: string;
  directory?: string;
  agentType?: string;
  updatedAt?: string;
  score: number;
}

export interface GlobalSearchResponse {
  query: string;
  hits: GlobalSearchHit[];
}

interface SearchSession {
  id: string;
  hostID: string;
  name: string;
  directory?: string;
  agentType?: string;
  state?: string;
  lastActivityAt?: string;
  kind?: string;
}

interface SearchTranscript {
  entries?: Array<{ id: string; kind: string; text: string }>;
}

interface MobileGlobalSearchOptions {
  snapshot: () => { hosts?: Array<{ id: string; name?: string }>; sessions?: SearchSession[] };
  readSessionTranscript?: (sessionId: string) => Promise<SearchTranscript | undefined>;
  maxTranscriptSessions?: number;
}

const TRANSCRIPT_CONCURRENCY = 5;
const TRANSCRIPT_SEARCH_BUDGET_MS = 1_000;
const timedOut = Symbol("transcript timed out");

async function readWithTimeout(read: Promise<SearchTranscript | undefined>, timeoutMs: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read,
      new Promise<typeof timedOut>((resolve) => { timer = setTimeout(resolve, timeoutMs, timedOut); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function recency(timestamp?: string): number {
  const parsed = Date.parse(timestamp ?? "");
  return Number.isNaN(parsed) ? -Infinity : parsed;
}

function matchScore(pattern: RegExp, value: string | undefined, weight: number): number {
  const candidate = value?.replace(/\s+/gu, " ");
  const match = candidate === undefined ? null : pattern.exec(candidate);
  if (!match) return 0;
  if (match.index > 0) return weight;
  return weight + (match[0].length === candidate?.length ? 20 : 10);
}

function messageSnippet(text: string, index: number, matchLength: number): string {
  const width = 138;
  if (text.length <= width + 2) return text;
  const context = Math.max(0, Math.min(45, width - matchLength));
  const start = Math.min(Math.max(0, index - context), text.length - width);
  const end = start + width;
  const excerpt = text.slice(start, end).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/gu, "");
  return `${start > 0 ? "…" : ""}${excerpt}${end < text.length ? "…" : ""}`;
}

export class MobileGlobalSearch {
  private readonly inFlight = new Map<string, Promise<SearchTranscript | undefined>>();

  constructor(private readonly options: MobileGlobalSearchOptions) {}

  async search(value: unknown): Promise<GlobalSearchResponse> {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid global search request");
    const { query: rawQuery, limit: rawLimit = 25 } = value as Record<string, unknown>;
    const query = typeof rawQuery === "string" ? rawQuery.trim() : "";
    if (!query || query.length > 200 || query.includes("\0")) throw new Error("Invalid global search query");
    if (typeof rawLimit !== "number" || !Number.isFinite(rawLimit)) throw new Error("Invalid global search limit");
    const limit = Math.max(1, Math.min(50, Math.trunc(rawLimit)));
    const pattern = new RegExp(query.replace(/\s+/gu, " ").replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "iu");
    const { hosts = [], sessions = [] } = this.options.snapshot();
    const hostNames = new Map(hosts.map(({ id, name }) => [id, name]));
    const recent = [...sessions].sort((a, b) => recency(b.lastActivityAt) - recency(a.lastActivityAt));
    const hits: GlobalSearchHit[] = [];
    const projects = new Set<string>();

    for (const session of recent) {
      const { id, hostID: hostId, directory, name, agentType, lastActivityAt: updatedAt } = session;
      const hostName = hostNames.get(hostId) || hostId;
      const metadata = { hostId, directory, updatedAt };
      const score = Math.max(matchScore(pattern, name, 90), matchScore(pattern, directory, 65),
        matchScore(pattern, agentType, 60), matchScore(pattern, hostName, 50));
      if (score) {
        hits.push({ id: `session:${id}`, kind: "session", title: name, sessionId: id, agentType, ...metadata, score,
          subtitle: [hostName, directory, agentType].filter(Boolean).join(" · ") });
      }
      if (!directory) continue;
      const projectId = `project:${JSON.stringify([hostId, directory])}`;
      if (projects.has(projectId)) continue;
      projects.add(projectId);
      const title = posix.basename(directory) || directory;
      const projectScore = Math.max(matchScore(pattern, title, 80), matchScore(pattern, directory, 70));
      if (projectScore) hits.push({ id: projectId, kind: "project", title, subtitle: `${hostName} · ${directory}`, ...metadata, score: projectScore });
    }

    const results = hits.concat(await this.searchMessages(recent, pattern));
    results.sort((a, b) => b.score - a.score || recency(b.updatedAt) - recency(a.updatedAt) || a.id.localeCompare(b.id));
    return { query, hits: results.slice(0, limit) };
  }

  private async searchMessages(sessions: SearchSession[], pattern: RegExp): Promise<GlobalSearchHit[]> {
    const { readSessionTranscript, maxTranscriptSessions = 15 } = this.options;
    if (!readSessionTranscript) return [];
    const count = Math.max(0, Math.min(sessions.length, Math.trunc(maxTranscriptSessions)));
    let next = 0;
    const deadline = Date.now() + TRANSCRIPT_SEARCH_BUDGET_MS;
    const hits: GlobalSearchHit[] = [];

    const scan = async () => {
      while (next < count) {
        const { id: sessionId, hostID: hostId, name, directory, agentType, lastActivityAt: updatedAt } = sessions[next++];
        const remaining = deadline - Date.now();
        if (remaining <= 0) return;
        let read = this.inFlight.get(sessionId);
        if (!read) {
          // Keep timed-out reads in their slots until the host actually finishes them.
          if (this.inFlight.size >= TRANSCRIPT_CONCURRENCY) continue;
          read = Promise.resolve().then(() => readSessionTranscript(sessionId)).catch(() => undefined)
            .finally(() => { this.inFlight.delete(sessionId); });
          this.inFlight.set(sessionId, read);
        }
        const transcript = await readWithTimeout(read, remaining);
        if (transcript === timedOut) return;
        for (const entry of transcript?.entries ?? []) {
          if (entry.kind !== "user" && entry.kind !== "assistant") continue;
          const text = entry.text.replace(/\s+/gu, " ").trim();
          const match = pattern.exec(text);
          if (!match) continue;
          hits.push({ id: `message:${JSON.stringify([sessionId, entry.id])}`, kind: "message", title: name,
            subtitle: entry.kind === "user" ? "User message" : "Assistant message",
            snippet: messageSnippet(text, match.index, match[0].length), messageId: entry.id, sessionId,
            hostId, directory, agentType, updatedAt, score: match.index === 0 ? 40 : 35 });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(TRANSCRIPT_CONCURRENCY, count) }, scan));
    return hits;
  }
}
