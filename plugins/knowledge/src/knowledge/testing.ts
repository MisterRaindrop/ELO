// Fakes for tests: a KnowledgeHost over a temp dir with a scripted model, and an in-memory raw layer.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultKnowledgeSettings, type CompleteRequest, type KnowledgeHost, type KnowledgeSettings } from "../host-api";
import type { RawDocumentItem, RawLayerApi, RawRecord, SessionSummary } from "../raw-api";

export interface FakeHost extends KnowledgeHost {
  dataDirPath: string;
  modelCalls: CompleteRequest[];
  /** Answers handed out in order; a function gets the request. */
  modelAnswers: (string | ((request: CompleteRequest) => string))[];
  badgeValues: number[];
  notificationsShown: { title: string; body?: string }[];
  logs: string[];
  settingsValue: KnowledgeSettings;
  store: Map<string, unknown>;
  cleanup(): Promise<void>;
}

export async function createFakeHost(settings: Partial<KnowledgeSettings> = {}): Promise<FakeHost> {
  const dataDirPath = await mkdtemp(join(tmpdir(), "moshi-knowledge-test-"));
  const store = new Map<string, unknown>();
  const host: FakeHost = {
    dataDirPath,
    modelCalls: [],
    modelAnswers: [],
    badgeValues: [],
    notificationsShown: [],
    logs: [],
    store,
    settingsValue: { ...defaultKnowledgeSettings, ...settings },
    hosts: { list: async () => [] },
    remote: {
      list: async () => ({ entries: [], truncated: false }),
      readFile: async () => { throw new Error("no remote in tests"); },
      readWrittenFile: async () => { throw new Error("no remote in tests"); },
    },
    agents: { listSessions: async () => [] },
    storage: {
      dataDir: async () => dataDirPath,
      get: async <T,>(key: string) => store.get(key) as T | undefined,
      set: async (key: string, value: unknown) => { store.set(key, structuredClone(value)); },
    },
    secrets: { get: async () => undefined, set: async () => undefined, delete: async () => undefined },
    settings: { get: async () => host.settingsValue },
    model: {
      complete: async (request: CompleteRequest) => {
        host.modelCalls.push(request);
        const next = host.modelAnswers.shift();
        if (next === undefined) throw new Error("fake model: no answer scripted");
        return typeof next === "function" ? next(request) : next;
      },
    },
    notifications: { show: async (title: string, body?: string) => { host.notificationsShown.push({ title, body }); } },
    badge: { set: async (count: number) => { host.badgeValues.push(count); } },
    log: (level, message) => { host.logs.push(`${level}: ${message}`); },
    cleanup: () => rm(dataDirPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  };
  return host;
}

export interface FakeRaw extends RawLayerApi {
  sessions: SessionSummary[];
  records: Map<string, RawRecord[]>;
  documents: Map<string, { name: string; sessionId?: string; content: string }>;
  emitEnded(summary: SessionSummary): void;
  collectCalls: unknown[];
  handledDrafts: string[];
}

export function fakeSummary(overrides: Partial<SessionSummary> & { id: string }): SessionSummary {
  const [hostId = "local", agent = "claude", agentSessionId = overrides.id] = overrides.id.split("/");
  return {
    hostId,
    agent: agent === "codex" ? "codex" : "claude",
    agentSessionId,
    title: `会话 ${overrides.id}`,
    startedAt: Date.UTC(2026, 10, 18, 2),
    endedAt: Date.UTC(2026, 10, 18, 3),
    ended: true,
    outcome: "success",
    rawEvicted: false,
    documents: [],
    ...overrides,
  };
}

let recordLine = 0;
export function call(command: string, ts = 1): RawRecord {
  recordLine += 1;
  return { ts, role: "tool_call", tool: "Bash", command, text: command, source: { path: "/t.jsonl", line: recordLine } };
}
export function result(text: string, exitCode = 0, ts = 1): RawRecord {
  recordLine += 1;
  return { ts, role: "tool_result", text, exitCode, isError: exitCode !== 0, source: { path: "/t.jsonl", line: recordLine } };
}
export function said(role: "user" | "assistant", text: string, ts = 1): RawRecord {
  recordLine += 1;
  return { ts, role, text, source: { path: "/t.jsonl", line: recordLine } };
}

export function createFakeRaw(): FakeRaw {
  const listeners = new Set<(summary: SessionSummary) => void>();
  const raw: FakeRaw = {
    sessions: [],
    records: new Map(),
    documents: new Map(),
    collectCalls: [],
    handledDrafts: [],
    emitEnded(summary) {
      for (const listener of listeners) listener(summary);
    },
    async collect(options) {
      raw.collectCalls.push(options);
      return { changedSessions: 0, bytesRead: 0, errors: [] };
    },
    async listSessions(filter) {
      return raw.sessions
        .filter((summary) => (filter.from === undefined || summary.endedAt >= filter.from) && (filter.to === undefined || summary.startedAt < filter.to))
        .filter((summary) => (!filter.hostId || summary.hostId === filter.hostId) && (!filter.project || summary.project === filter.project))
        .sort((left, right) => right.endedAt - left.endedAt)
        .slice(0, filter.limit ?? 100);
    },
    async getSession(id) {
      return raw.sessions.find((summary) => summary.id === id);
    },
    async search(query, filter) {
      const hits = [];
      for (const [sessionId, records] of raw.records) {
        const index = records.findIndex((record) => record.text.includes(query));
        if (index >= 0) hits.push({ sessionId, recordIndex: index, ts: records[index].ts, snippet: records[index].text, inSummary: false });
      }
      return hits.slice(0, filter?.limit ?? 20);
    },
    async readSession(id, options) {
      const records = raw.records.get(id) ?? [];
      const start = options?.aroundIndex !== undefined ? Math.max(0, options.aroundIndex - 2) : 0;
      const out: RawRecord[] = [];
      let used = 0;
      let truncated = false;
      for (const record of records.slice(start)) {
        if (options?.maxChars !== undefined && used + record.text.length > options.maxChars && out.length > 0) {
          truncated = true;
          break;
        }
        used += record.text.length;
        out.push(record);
      }
      return { records: out, truncated };
    },
    async getDocument(id) {
      return raw.documents.get(id);
    },
    async saveDocument(document) {
      if (document.sessionId && !(await raw.getSession(document.sessionId))) throw new Error("找不到会话");
      const id = `doc-${raw.documents.size + 1}`;
      raw.documents.set(id, { ...document, name: await raw.redact(document.name), content: await raw.redact(document.content) });
      return { id };
    },
    async listDocuments({ limit = 30, offset = 0, origin } = {}) {
      const documents: RawDocumentItem[] = [];
      if (origin !== "collected") {
        for (const [id, doc] of [...raw.documents].reverse()) {
          const session = doc.sessionId ? await raw.getSession(doc.sessionId) : undefined;
          documents.push({
            id, name: doc.name, path: doc.name, size: Buffer.byteLength(doc.content), origin: "saved",
            sessionId: doc.sessionId ?? null, sessionTitle: session?.title ?? null, hostId: session?.hostId ?? null,
            createdAt: Date.UTC(2026, 10, 18), updatedAt: Date.UTC(2026, 10, 18),
          });
        }
      }
      return { documents: documents.slice(offset, offset + limit), total: documents.length };
    },
    async markDraftHandled(sessionId) {
      raw.handledDrafts.push(sessionId);
    },
    onSessionEnded(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async redact(text) {
      return text.replace(/sk-[A-Za-z0-9]{10,}/g, "[已脱敏:key:abcd1234]");
    },
  };
  return raw;
}
