// A KnowledgeHost over temp directories, for tests: each host id maps to a directory standing in for
// that host's home; remote reads behave like the Hub's (offset, maxBytes, UTF-8 cut kept for later).

import { open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { defaultKnowledgeSettings, type KnowledgeHost, type KnowledgeSettings, type McpHostStatus, type ModelStatus, type PluginHost, type RemoteEntry, type CompleteRequest } from "../host-api";

type Complete = KnowledgeHost["model"]["complete"];

export interface FakeHostOptions {
  dataDir: string;
  homes: Record<string, string>;
  hosts?: PluginHost[];
  settings?: Partial<KnowledgeSettings>;
  complete?: Complete;
  modelStatus?: ModelStatus;
  mcpStatus?: McpHostStatus;
}

export interface FakeHost extends KnowledgeHost {
  settingsValue: KnowledgeSettings;
  hostList: PluginHost[];
  secretStore: Map<string, string>;
  reads: { hostId: string; path: string; offset: number; bytes: number }[];
  modelCalls: CompleteRequest[];
  completeImpl: Complete;
  modelStatusValue: ModelStatus;
  mcpStatusValue: McpHostStatus;
  model: Required<KnowledgeHost["model"]>;
  mcp: NonNullable<KnowledgeHost["mcp"]>;
  failList: Set<string>;
  logs: string[];
}

export function createFakeHost(options: FakeHostOptions): FakeHost {
  const home = (hostId: string) => {
    const dir = options.homes[hostId];
    if (!dir) throw new Error(`unknown host ${hostId}`);
    return dir;
  };
  const expand = (hostId: string, path: string) => (path.startsWith("~/") ? join(home(hostId), path.slice(2)) : path);
  const fake: FakeHost = {
    settingsValue: { ...defaultKnowledgeSettings, collectHosts: Object.keys(options.homes), ...options.settings },
    hostList: options.hosts ?? Object.keys(options.homes).map((hostId, index) => ({ hostId, name: hostId, kind: index === 0 ? "local" : "ssh", connected: true })),
    secretStore: new Map(),
    reads: [],
    modelCalls: [],
    completeImpl: options.complete ?? (async () => JSON.stringify({ title: "摘要标题", did: ["做了事"], outcome: "success", problems: [], keyCommands: [] })),
    modelStatusValue: options.modelStatus ?? { ready: true, mode: "api", provider: "deepseek", model: "deepseek-chat", reasonCode: "ready" },
    mcpStatusValue: options.mcpStatus ?? { running: false, configured: false, mayWrite: false, scope: "read-only" },
    failList: new Set(),
    logs: [],
    hosts: { list: async () => fake.hostList.map((host) => ({ ...host })) },
    remote: {
      async list(request) {
        if (fake.failList.has(request.hostId)) throw new Error("ssh: connection refused");
        const root = expand(request.hostId, request.path);
        const entries: RemoteEntry[] = [];
        const walk = async (dir: string) => {
          let names: string[];
          try { names = await readdir(dir); } catch (error) {
            if (dir === root) throw error;
            return;
          }
          for (const name of names) {
            const path = join(dir, name);
            const info = await stat(path);
            if (info.isDirectory()) {
              if (request.recursive) await walk(path);
              continue;
            }
            if (request.sinceMtimeMs !== undefined && info.mtimeMs < request.sinceMtimeMs) continue;
            entries.push({ path, size: info.size, mtimeMs: info.mtimeMs, inode: info.ino, kind: "file" });
          }
        };
        await walk(root);
        return { entries, truncated: false };
      },
      async readFile(request) {
        if (fake.failList.has(request.hostId)) throw new Error("ssh: connection refused");
        const path = expand(request.hostId, request.path);
        const handle = await open(path, "r");
        try {
          const info = await handle.stat();
          const offset = request.offset ?? 0;
          const max = Math.min(request.maxBytes ?? 8 * 1024 * 1024, 8 * 1024 * 1024);
          const buffer = Buffer.alloc(Math.max(0, Math.min(max, info.size - offset)));
          const { bytesRead } = buffer.length ? await handle.read(buffer, 0, buffer.length, offset) : { bytesRead: 0 };
          let usable = bytesRead;
          // Leave a cut multi-byte character for the next call.
          if (offset + bytesRead < info.size) usable = completeUtf8(buffer.subarray(0, bytesRead));
          fake.reads.push({ hostId: request.hostId, path, offset, bytes: usable });
          return { data: buffer.subarray(0, usable).toString("utf8"), bytesRead: usable, size: info.size, mtimeMs: info.mtimeMs, inode: info.ino, eof: offset + usable >= info.size };
        } finally {
          await handle.close();
        }
      },
      async readWrittenFile(request) {
        const path = expand(request.hostId, request.path);
        const handle = await open(path, "r");
        try {
          const info = await handle.stat();
          const buffer = Buffer.alloc(Math.min(info.size, 1024 * 1024));
          await handle.read(buffer, 0, buffer.length, 0);
          return { data: buffer.toString("utf8"), bytesRead: buffer.length, size: info.size, mtimeMs: info.mtimeMs, inode: info.ino, eof: buffer.length >= info.size };
        } finally {
          await handle.close();
        }
      },
    },
    agents: { listSessions: async () => [] },
    storage: {
      dataDir: async () => options.dataDir,
      get: async () => undefined,
      set: async () => undefined,
    },
    secrets: {
      get: async (key) => fake.secretStore.get(key),
      set: async (key, value) => { fake.secretStore.set(key, value); },
      delete: async (key) => { fake.secretStore.delete(key); },
    },
    settings: { get: async () => ({ ...fake.settingsValue }) },
    model: {
      complete: async (request, options) => {
        options?.signal?.throwIfAborted();
        fake.modelCalls.push(request);
        return fake.completeImpl(request, options);
      },
      status: async () => ({ ...fake.modelStatusValue }),
    },
    mcp: { status: async () => ({ ...fake.mcpStatusValue }) },
    notifications: { show: async () => undefined },
    badge: { set: async () => undefined },
    log: (level, text) => { fake.logs.push(`${level}: ${text}`); },
  };
  return fake;
}

function completeUtf8(buffer: Buffer): number {
  let end = buffer.length;
  // Walk back over continuation bytes to the start of the last character.
  let start = end - 1;
  while (start >= 0 && start > end - 4 && (buffer[start] & 0xc0) === 0x80) start -= 1;
  if (start < 0) return end;
  const lead = buffer[start];
  const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  if (end - start < need) end = start;
  return end;
}
