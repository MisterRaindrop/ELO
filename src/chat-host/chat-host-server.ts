import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, realpathSync } from "node:fs";
import { lstat, mkdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { connect, createServer, type Server } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Duplex } from "node:stream";
import { z } from "zod";
import { findExecutable } from "../main/agents/agent-backend";
import { BrainModelCatalogService, type BrainModelCatalogDeps } from "../main/executions/BrainModelCatalog";
import { loginEnvironment } from "../main/login-environment";
import { LocalCommandRunner } from "../main/remote/local-runner";
import { DeliveryUnknownError } from "../main/structured-chat/connection";
import { JsonLineFramer, MAX_FRAME_BYTES } from "../main/structured-chat/json-lines";
import { StructuredChatLedger } from "../main/structured-chat/structured-chat-ledger";
import { StructuredChatService, summarizeChat, type StructuredChatServiceOptions } from "../main/structured-chat/structured-chat-service";
import { StructuredChatStore } from "../main/structured-chat/structured-chat-store";
import { terminalAgent } from "../shared/agent-catalog";
import type { HostRecord } from "../shared/contracts";
import type { ChatSnapshot, StructuredChatPatch, StructuredChatRecord, StructuredChatSummary } from "../shared/structured-chat";
import {
  CHAT_HOST_VERSION, MODEL_AGENTS, chatHostRequest, type ChatHostErrorCode, type ChatHostEvent, type ChatHostParams,
  type ChatHostRequest, type ChatHostResponse, type ChatHostResults, type ImportedChat, type RemoteChatAgent, type RemoteChatSummary,
} from "./chat-host-protocol";

interface HostOptions {
  dataDir: string;
  /** Omit when serving in-process duplex streams only. */
  socketPath?: string;
  roots?: readonly string[];
}
type AgentDependencies = Partial<Pick<StructuredChatServiceOptions, "connect" | "findExecutable" | "localEnvironment" | "records">>
  & Pick<BrainModelCatalogDeps, "readAntigravityModels">;

const localHost: HostRecord = {
  id: "local", displayName: "Local", address: "127.0.0.1", sshPort: 22, username: process.env.USER ?? "",
  authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "",
};

class RpcError extends Error {
  constructor(readonly code: ChatHostErrorCode, message: string) { super(message); }
}

function failure(id: string, error: unknown): ChatHostResponse {
  const message = error instanceof Error ? error.message : String(error);
  const code = error instanceof RpcError ? error.code
    : /找不到这段聊天|这段聊天已关闭/u.test(message) ? "not_found"
    : /无效|请选择|不支持|太长|太大|附件|请输入|一次最多|只能发送|绝对路径/u.test(message) ? "invalid_argument"
    : /队列已满|没有要继续|正在结束|需先重启|正在运行|未完成|冲突/u.test(message) ? "conflict"
    : /本机找不到|本机没有|不可用|已停止|Agent |记录读/u.test(message) ? "unavailable"
    : "internal";
  return { id, ok: false, error: { code, message } };
}

// Imported workspaces may currently be missing. Resolve every existing ancestor, including
// symlinks, and reject broken links rather than accepting them as missing directories.
function physicalPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || lstatSync(path, { throwIfNoEntry: false }) || dirname(path) === path) {
      throw new RpcError("invalid_argument", `Cannot resolve workspace path: ${path}`);
    }
    return join(physicalPath(dirname(path)), basename(path));
  }
}

function workspacePolicy(roots: readonly string[]) {
  if (roots.some((root) => !isAbsolute(root))) throw new RpcError("invalid_argument", "Workspace roots must be absolute");
  const allowed = roots.length ? [...roots, join(homedir(), ".moshi", "worktrees")].map(root => physicalPath(resolve(root))) : [];
  return (cwd: string) => {
    cwd = cwd.trim();
    if (!isAbsolute(cwd) || cwd.length > 4096 || /[\0\r\n]/u.test(cwd)) {
      throw new RpcError("invalid_argument", "Expected an absolute workspace path");
    }
    const path = resolve(cwd);
    if (allowed.length) {
      const actual = physicalPath(path);
      if (!allowed.some(root => {
        const rel = relative(root, actual);
        return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
      })) throw new RpcError("invalid_argument", "Workspace is outside the allowed roots");
    }
    return path;
  };
}

// The service chooses the final worktree cwd after checking out the requested revision.
// Check it before put() can persist the chat or the service can launch its first turn.
class HostStore extends StructuredChatStore {
  private additions = Promise.resolve();

  constructor(dataDirectory: string, private readonly workspace: (cwd: string) => string) {
    super({ dataDirectory });
  }

  override async put(record: StructuredChatRecord) {
    const [stored] = await this.add([record]);
    return stored;
  }

  // StructuredChatStore keeps the last 500 entries. Serialize creates with batch imports
  // so neither can silently evict a chat that the bridge already handed over to this host.
  add(records: StructuredChatRecord[]) {
    const work = this.additions.then(async () => {
      const rows = records.map(record => ({ ...record, cwd: this.workspace(record.cwd) }));
      const ids = new Set((await this.list()).map(record => record.id));
      for (const row of rows) ids.add(row.id);
      if (ids.size > 500) throw new RpcError("conflict", "Chat store capacity of 500 would be exceeded");
      const saved: StructuredChatRecord[] = [];
      for (const row of rows) saved.push(await super.put(row));
      return saved;
    });
    this.additions = work.then(() => {}, () => {});
    return work;
  }
}

class HostChatService extends StructuredChatService {
  rename(chatId: string, title: string) {
    return this.renameLocalChat(chatId, title);
  }
}

const metadata = z.object({ archived: z.boolean(), pinned: z.boolean(), lastPreview: z.string().optional() });
type Metadata = z.infer<typeof metadata>;

/** One writer for metadata changes and coalesced streaming previews. */
class ChatMetadata {
  private readonly values = new Map<string, Metadata>();
  private writes = Promise.resolve();
  private timer?: NodeJS.Timeout;

  constructor(private readonly path: string) {}

  async load() {
    const text = await readFile(this.path, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return "{}";
    });
    const stored = z.record(z.string(), metadata).parse(JSON.parse(text));
    for (const [id, entry] of Object.entries(stored)) this.values.set(id, entry);
  }

  summary(chat: StructuredChatSummary): RemoteChatSummary {
    const entry = this.values.get(chat.id);
    return { ...chat, archived: entry?.archived ?? false, pinned: entry?.pinned ?? false,
      ...(entry?.lastPreview ? { preview: entry.lastPreview } : {}) };
  }

  update(id: string, patch: Partial<Metadata>) {
    const prior = this.values.get(id);
    this.values.set(id, {
      archived: patch.archived ?? prior?.archived ?? false,
      pinned: patch.pinned ?? prior?.pinned ?? false,
      lastPreview: patch.lastPreview ?? prior?.lastPreview,
    });
  }

  remove(id: string) { this.values.delete(id); }

  preview(patch: StructuredChatPatch) {
    const rows = patch.reset?.events ?? patch.upsert;
    if (!rows?.length) return false;
    let last;
    for (let index = rows.length - 1; index >= 0; index--) {
      const row = rows[index];
      if ((row.kind === "assistant" || row.kind === "user") && row.text.trim()) {
        last = row;
        break;
      }
    }
    if (!last) return false;
    const lastPreview = last.text.trim().replace(/\s+/gu, " ").slice(0, 160);
    if (lastPreview === this.values.get(patch.chatId)?.lastPreview) return false;
    this.update(patch.chatId, { lastPreview });
    this.timer ??= setTimeout(() => {
      void this.save().catch(error => console.error("[elo-chat-host] preview write failed", error));
    }, 250).unref();
    return true;
  }

  save() {
    clearTimeout(this.timer);
    this.timer = undefined;
    const write = this.writes.then(async () => {
      const tmp = `${this.path}.${randomUUID()}.tmp`;
      try {
        await writeFile(tmp, JSON.stringify(Object.fromEntries(this.values)) + "\n", { flag: "wx", mode: 0o600 });
        await rename(tmp, this.path);
      } finally {
        await rm(tmp, { force: true });
      }
    });
    this.writes = write.catch(() => {});
    return write;
  }

  flush() { return this.timer ? this.save() : this.writes; }
}

// A competing healthy daemon may be serving live turns. Only ECONNREFUSED on the same
// socket inode permits stale socket removal. Never unlink a file, link or hung listener.
async function removeDeadSocket(path: string) {
  const initial = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!initial) return;
  if (!initial.isSocket()) throw new Error(`Refusing to replace non-socket: ${path}`);
  const stale = await new Promise<boolean>((accept, reject) => {
    const probe = connect(path);
    probe.setTimeout(1500, () => probe.destroy(new Error("Socket probe timed out")));
    probe.once("connect", () => { probe.destroy(); reject(new Error(`Chat host already listening on ${path}`)); });
    probe.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED" || error.code === "ENOENT") accept(error.code === "ECONNREFUSED");
      else reject(error);
    });
  });
  if (!stale) return;
  const current = await lstat(path);
  if (current.isSocket() && current.dev === initial.dev && current.ino === initial.ino) await unlink(path);
}

function writeFrame(peer: Duplex, line: string) {
  if (peer.destroyed || !peer.writable) return;
  // One slow subscriber must not retain an unbounded history of a running turn.
  if (peer.writableLength > MAX_FRAME_BYTES) peer.destroy();
  else peer.write(line + "\n");
}

// The service bounds timeline *characters*. UTF-8 and JSON escaping can put the same
// transcript over the transport's byte limit. Keep whole newest rows, with a real cursor
// for the next page. Never split or modify an event in the service's timeline.
function encodeFrame(frame: ChatHostResponse | ChatHostEvent): string | undefined {
  const wire = JSON.stringify(frame);
  let bytes = Buffer.byteLength(wire) + 1;
  if (bytes <= MAX_FRAME_BYTES) return wire;
  const snapshot = "event" in frame
    ? frame.event === "chat.patch" && frame.data.reset
    : frame.ok && "snapshot" in frame.result && frame.result.snapshot;
  if (!snapshot) return;
  let start = 0;
  while (bytes > MAX_FRAME_BYTES && start < snapshot.events.length) {
    bytes -= Buffer.byteLength(JSON.stringify(snapshot.events[start++])) + 1;
  }
  if (start === snapshot.events.length) return;
  const page = { ...snapshot, hasEarlier: true, events: snapshot.events.slice(start) };
  if ("event" in frame) return JSON.stringify({ ...frame, data: { ...frame.data, reset: page } });
  if (frame.ok) return JSON.stringify({ ...frame, result: { ...frame.result, snapshot: page } });
}

interface PublishedHead extends Pick<ChatSnapshot, "status" | "reason" | "prompt" | "lastTurn" | "recovery" | "effort" | "runningSummary"> {
  queuedId?: string;
  permissionPendingRestart?: boolean;
}

export class ChatHostServer {
  private readonly store: HostStore;
  private readonly ledger: StructuredChatLedger;
  private ledgerClosed = false;
  private readonly service: HostChatService;
  private readonly workspace: (cwd: string) => string;
  private readonly executable: StructuredChatServiceOptions["findExecutable"];
  private readonly environment: StructuredChatServiceOptions["localEnvironment"];
  private readonly peers = new Set<Duplex>();
  private readonly subscribers = new Set<Duplex>();
  private readonly pending = new Set<Promise<void>>();
  private readonly pendingSummaries = new Set<string>();
  private readonly heads = new Map<string, PublishedHead>();
  private readonly liveModels = new Map<string, NonNullable<RemoteChatAgent["models"]>>();
  private readonly readAntigravityModels: BrainModelCatalogDeps["readAntigravityModels"];
  private modelCatalog?: { paths: string; service: BrainModelCatalogService };
  private readonly revisions = new Map<string, number>();
  private imports = Promise.resolve();
  private listener?: Server;
  private closing?: Promise<void>;

  static async open(options: HostOptions, deps: AgentDependencies = {}) {
    const { dataDir, socketPath } = options;
    const workspace = workspacePolicy(options.roots ?? []);
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    if (socketPath) {
      if (Buffer.byteLength(socketPath) > (process.platform === "darwin" ? 103 : 107)) throw new Error("Socket path too long");
      await mkdir(dirname(socketPath), { recursive: true, mode: 0o700 });
      await removeDeadSocket(socketPath);
    }
    const meta = new ChatMetadata(join(dataDir, "chat-host-meta.json"));
    await meta.load();
    const host = new ChatHostServer(options, workspace, meta, deps);
    try {
      // Restore manual recovery prompts only. No conversation is reconnected until a send/recover.
      await host.service.resumeAfterRestart();
      if (socketPath) await host.listen(socketPath);
      return host;
    } catch (error) {
      await host.close();
      throw error;
    }
  }

  private constructor(options: HostOptions, workspace: (cwd: string) => string, private readonly meta: ChatMetadata, deps: AgentDependencies) {
    this.workspace = workspace;
    this.store = new HostStore(options.dataDir, workspace);
    this.ledger = new StructuredChatLedger(join(options.dataDir, "structured-chat-ledger.sqlite"));
    // The first node:sqlite releases have no isOpen accessor. This ledger stays open until close().
    if (this.ledger.db.isOpen === undefined) Object.defineProperty(this.ledger.db, "isOpen", { get: () => !this.ledgerClosed });
    const commands = new LocalCommandRunner(options.roots?.length
      ? { env: { ...process.env, MOSHI_HOME: join(homedir(), ".moshi") } } : {});
    this.executable = deps.findExecutable ?? (agent => findExecutable(terminalAgent(agent).launch[0],
      home => [join(home, ".local/bin"), join(home, ".npm-global/bin"), join(home, ".volta/bin")]));
    this.environment = deps.localEnvironment ?? loginEnvironment;
    this.readAntigravityModels = deps.readAntigravityModels;
    this.service = new HostChatService({
      store: this.store, ledger: this.ledger,
      host: async id => id === localHost.id ? localHost : undefined,
      isLocal: host => host.id === localHost.id,
      records: deps.records ?? commands, commands,
      findExecutable: this.executable,
      localEnvironment: this.environment,
      connect: deps.connect,
      runtimeSettingsFile: join(options.dataDir, "chat-runtime-settings.json"),
      runtimeSettings: () => ({ idleStopMinutes: 0, inheritShellEnvironment: true, autoName: true }),
      recovery: () => ({ resumeWorkOnRestart: false, autoContinueAfterUsageLimit: false }),
      publish: patch => this.onPatch(patch),
    });
    this.service.subscribeActivity(({ chatId }) => this.publishSummary(chatId));
  }

  private async listen(path: string) {
    const server = this.listener = createServer(peer => this.attach(peer));
    await new Promise<void>((accept, reject) => {
      server.once("error", reject);
      server.listen(path, () => {
        try {
          chmodSync(path, 0o600);
          server.off("error", reject);
          server.on("error", error => console.error("[elo-chat-host] socket error", error));
          accept();
        } catch (error) { reject(error); }
      });
    });
  }

  attach(peer: Duplex) {
    if (this.closing) { peer.destroy(); return; }
    this.peers.add(peer);
    const lines = new JsonLineFramer(line => {
      const work = this.handle(line.kind === "frame" ? line.value : undefined, peer).then(response => {
        const wire = encodeFrame(response) ?? encodeFrame(failure(response.id, new RpcError("unavailable", "Response exceeds 16 MiB")));
        if (wire) writeFrame(peer, wire);
        else peer.destroy();
      }).catch(() => { peer.destroy(); });
      this.pending.add(work);
      void work.finally(() => this.pending.delete(work));
    });
    peer.on("data", chunk => lines.push(chunk));
    peer.on("error", () => peer.destroy());
    peer.once("close", () => {
      this.peers.delete(peer);
      this.subscribers.delete(peer);
    });
  }

  private push(event: ChatHostEvent) {
    if (!this.subscribers.size) return;
    const wire = encodeFrame(event);
    if (!wire) {
      // An indivisible delta is too large. Reconnect for a paged snapshot.
      for (const peer of this.subscribers) peer.destroy();
      return;
    }
    for (const peer of this.subscribers) writeFrame(peer, wire);
  }

  private publishSummary(chatId: string) {
    if (!this.subscribers.size || this.pendingSummaries.has(chatId)) return;
    this.pendingSummaries.add(chatId);
    // Activity is reported immediately before its patch. Coalesce it with any new preview.
    queueMicrotask(() => {
      this.pendingSummaries.delete(chatId);
      if (!this.heads.has(chatId)) return;
      void this.summary(chatId).then(data => this.push({ event: "chat.summary", data })).catch(error => {
        if (!(error instanceof RpcError && error.code === "not_found")) console.error("[elo-chat-host] summary failed", error);
      });
    });
  }

  private onPatch(patch: StructuredChatPatch) {
    const { head, chatId } = patch;
    const previous = this.heads.get(chatId);
    const version = this.bump(chatId);
    this.push({ event: "chat.patch", data: { ...patch, version } });
    if (patch.removed) {
      this.heads.delete(chatId);
      return;
    }
    const { status, reason, prompt, lastTurn, recovery, effort, runningSummary, permissionPendingRestart } = head;
    this.heads.set(chatId, { status, reason, prompt, lastTurn, recovery, effort, runningSummary, permissionPendingRestart,
      queuedId: head.queuedMessages?.at(-1)?.id });
    if (head.liveOptions?.models?.length) {
      this.liveModels.set(head.agent, head.liveOptions.models.map(({ id, label, supportedEfforts }) =>
        ({ id, label, ...(supportedEfforts ? { supportedEfforts: [...supportedEfforts] } : {}) })));
    }
    if (this.meta.preview(patch)) this.publishSummary(chatId);
    if (head.prompt && head.prompt.id !== previous?.prompt?.id) {
      this.push({ event: "chat.prompt", data: { chatId, version, prompt: head.prompt } });
    }
    if (head.lastTurn && head.lastTurn !== previous?.lastTurn) {
      this.push({ event: "chat.turn_end", data: { chatId, version, lastTurn: head.lastTurn } });
    }
  }

  // Service versions restart at zero. Give each incarnation a fresh initial version, then
  // count patches and host-only summary mutations so polling clients also see renames/pins.
  private bump(chatId: string) {
    const version = (this.revisions.get(chatId) ?? Date.now()) + 1;
    this.revisions.set(chatId, version);
    return version;
  }

  private async summary(chatId: string) {
    const head = this.heads.get(chatId);
    if (head) {
      const record = await this.service.getRecord(chatId);
      if (record) return this.meta.summary(summarizeChat(record, head));
    }
    const chat = (await this.service.list()).find(chat => chat.id === chatId);
    if (!chat) throw new RpcError("not_found", "Chat not found");
    return this.meta.summary(chat);
  }

  private async models(refresh = false): Promise<ChatHostResults["models"]> {
    const paths = new Map(await Promise.all(MODEL_AGENTS.map(async agent =>
      [terminalAgent(agent).launch[0], await this.executable(agent)] as const)));
    // Keep probes local to this host and these executables. A replaced CLI must
    // never receive the previous binary's late discovery result.
    const key = JSON.stringify([...paths]);
    if (this.modelCatalog?.paths !== key) {
      this.modelCatalog = { paths: key, service: new BrainModelCatalogService({
        loginEnv: this.environment,
        findCli: async name => paths.get(name),
        readAntigravityModels: this.readAntigravityModels,
        manualAntigravity: true,
        antigravityTimeoutMs: 5_000,
      }) };
    }
    const catalog = await this.modelCatalog.service.mobileOptions(refresh);
    const agents = MODEL_AGENTS.map(id => {
      const spec = terminalAgent(id);
      const available = !!paths.get(spec.launch[0]);
      const rows = catalog.filter(row => row.provider === id && row.id);
      const defaultModel = rows.find(row => row.isDefault)?.id;
      const options = rows.map(({ id, label, supportedEfforts }) => ({ id, label, supportedEfforts: [...supportedEfforts] }));
      const models = this.liveModels.get(id) ?? options;
      return { id, available, label: spec.label, ...(defaultModel ? { defaultModel } : {}), ...(models.length ? { models } : {}) };
    });
    return catalog.some(row => row.discoveryPending) ? { agents, discoveryPending: true } : { agents };
  }

  private async importChats(chats: ImportedChat[]): Promise<ChatHostResults["import"]> {
    // Validate the whole batch before the first store mutation. Imports never call create/connect.
    const checked = chats.map(chat => ({ ...chat, cwd: this.workspace(chat.cwd) }));
    const known = await this.store.list();
    const ids = new Set(known.map(chat => chat.id));
    const sessions = new Map(known.filter(chat => chat.agentSessionId).map(chat => [`${chat.agent}:${chat.agentSessionId}`, chat.id]));
    const added: Array<ImportedChat & { id: string }> = [];
    const skipped: string[] = [];
    for (const input of checked) {
      const key = input.agentSessionId && `${input.agent}:${input.agentSessionId}`;
      const existing = key && sessions.get(key);
      if (existing || (input.id && (ids.has(input.id) || this.ledger.isDeleted(input.id)))) {
        skipped.push(input.id ?? existing!);
        continue;
      }
      const id = input.id ?? randomUUID();
      ids.add(id);
      if (key) sessions.set(key, id);
      added.push({ ...input, id });
    }
    if (!added.length) return { imported: [], skipped };
    await this.store.add(added.map(({ archived: _, pinned: _pinned, ...row }) => ({
      ...row, hostId: localHost.id, createdAt: row.createdAt ?? new Date().toISOString(),
    })));
    for (const { id, archived, pinned } of added) this.meta.update(id, { archived, pinned });
    await this.meta.save();
    const summaries = new Map((await this.service.list()).map(chat => [chat.id, chat]));
    const imported = added.flatMap(({ id }) => {
      const chat = summaries.get(id);
      return chat ? [this.meta.summary(chat)] : [];
    });
    for (const data of imported) this.push({ event: "chat.summary", data });
    return { imported, skipped };
  }

  private async snapshot({ chatId, afterVersion, beforeEventId, limit }: ChatHostParams<"snapshot">): Promise<ChatHostResults["snapshot"]> {
    if (!beforeEventId && afterVersion !== undefined && afterVersion === this.revisions.get(chatId)) {
      return { unchanged: true, chatId, version: afterVersion };
    }
    // Flush any coalesced live rows first. A missing native log still has a readable service
    // snapshot (including its diagnostic) and may be resumable by the provider.
    let page = await this.service.snapshot({ chatId }, { waitForHistory: true }).catch(error => {
      if (error instanceof Error && error.message.includes("Could not load chat history")) return this.service.snapshot({ chatId });
      throw error;
    });
    let version = this.revisions.get(chatId) ?? this.bump(chatId);
    let end = page.snapshot.events.length;
    if (beforeEventId) {
      end = page.snapshot.events.findIndex(row => row.id === beforeEventId);
      // A limit can leave earlier rows already in memory. Fetch only when the cursor
      // crosses the loaded window, never return the cursor row or any newer rows.
      while (page.snapshot.hasEarlier && (end < 1 || (limit !== undefined && end < limit))) {
        const previous = page.version;
        await this.service.loadEarlier({ chatId });
        page = await this.service.snapshot({ chatId });
        if (page.version === previous) break;
        end = page.snapshot.events.findIndex(row => row.id === beforeEventId);
      }
      if (end < 0) throw new RpcError("invalid_argument", "Unknown beforeEventId");
      version = this.revisions.get(chatId) ?? version;
    }
    const start = limit === undefined ? 0 : Math.max(0, end - limit);
    const snapshot: ChatSnapshot = {
      ...page.snapshot, events: page.snapshot.events.slice(start, end), hasEarlier: start > 0 || page.snapshot.hasEarlier,
    };
    return { unchanged: false, chatId, version, chat: await this.summary(chatId), snapshot };
  }

  private async send(params: ChatHostParams<"send">): Promise<ChatHostResults["send"]> {
    const { chatId, clientMessageId = randomUUID() } = params;
    const before = this.heads.get(chatId)?.queuedId;
    try {
      await this.service.send({ ...params, clientMessageId });
    } catch (error) {
      if (!(error instanceof DeliveryUnknownError)) throw error;
      return { chat: await this.summary(chatId), deliveryPending: true };
    }
    const after = this.heads.get(chatId)?.queuedId;
    const status = this.ledger.getSubmission(chatId, clientMessageId)?.status;
    return {
      chat: await this.summary(chatId),
      ...(!status && after && after !== before ? { queued: true } : {}),
      ...(status === "sent_unknown" || status === "not_sent" ? { deliveryPending: true } : {}),
    };
  }

  private async answer({ chatId, promptId, answer }: ChatHostParams<"answer">): Promise<ChatHostResults["answer"]> {
    // Let the service check the entire prompt queue, including prompts behind the visible one.
    // The check and answer happen synchronously together inside the service.
    try {
      await this.service.answer({ chatId, promptId, ...("kind" in answer ? { structured: answer } : answer) });
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("这个问题已经不在等回答了")) return { ok: true, alreadyResolved: true };
      throw error;
    }
    return { ok: true, chat: await this.summary(chatId) };
  }

  private async dispatch(request: ChatHostRequest, peer?: Duplex): Promise<ChatHostResults[keyof ChatHostResults]> {
    const { method, params } = request;
    switch (method) {
      case "ping": return {
        version: CHAT_HOST_VERSION, pid: process.pid, nodeVersion: process.version,
        chatCount: (await this.store.list()).length, busyCount: this.service.activeBusyChatCount(),
        idleStopMinutes: this.service.getRuntimeSettings().idleStopMinutes,
      };
      case "subscribe":
        if (peer) this.subscribers.add(peer);
        return { ok: true };
      case "list": {
        const chats = (await this.service.list()).map(chat => this.meta.summary(chat));
        return { chats: params.includeArchived ? chats : chats.filter(chat => !chat.archived) };
      }
      case "models": return this.models(params.refresh);
      case "runtime-settings": {
        if (!Object.keys(params).length) return this.service.getRuntimeSettings();
        const { autoNameConfirmed: _, ...settings } = await this.service.configureRuntimeAndPersist(params);
        return settings;
      }
      case "import": {
        // Two bridges may migrate the same native session concurrently.
        const run = this.imports.then(() => this.importChats(params.chats));
        this.imports = run.then(() => {}, () => {});
        return run;
      }
      case "create": {
        const requested = params.directory ?? params.cwd;
        const directory = this.workspace(requested ?? homedir());
        if (params.cwd !== undefined && directory !== this.workspace(params.cwd)) {
          throw new RpcError("invalid_argument", "Conflicting workspace directories");
        }
        const result = await this.service.create({ ...params, hostId: localHost.id, directory: requested === undefined ? undefined : directory });
        return { ...result, chat: this.meta.summary(result.chat) };
      }
    }

    const { chatId } = params;
    const record = await this.service.getRecord(chatId);
    if (!record) throw new RpcError("not_found", "Chat not found");
    switch (method) {
      case "snapshot": return this.snapshot(params);
      case "send":
        this.workspace(record.cwd);
        return this.send(params);
      case "answer": return this.answer(params);
      case "stop":
        await this.service.interrupt({ chatId });
        return { ok: true, chat: await this.summary(chatId) };
      case "compact":
      case "clear":
      case "rewind":
        this.workspace(record.cwd);
        if (method === "compact") await this.service.compactContext(params);
        else if (method === "clear") await this.service.clearContext(params);
        else await this.service.rewind(params);
        return { ok: true, chat: await this.summary(chatId) };
      case "options": {
        if (params.permission !== undefined) await this.service.setPermission(params);
        const options = await this.service.setOptions(params);
        const chat = await this.summary(chatId);
        return {
          ...options, chat, permission: chat.permission ?? "default",
          permissionPendingRestart: this.heads.get(chatId)?.permissionPendingRestart ?? false,
        };
      }
      case "rename": return { chat: this.meta.summary(await this.service.rename(chatId, params.title)) };
      case "archive": {
        this.meta.update(chatId, params);
        await this.meta.save();
        this.bump(chatId);
        const chat = await this.summary(chatId);
        this.push({ event: "chat.summary", data: chat });
        return { chat };
      }
      case "delete": {
        const prior = this.revisions.get(chatId);
        await this.service.close({ chatId, forget: true, waitExit: true });
        this.meta.remove(chatId);
        await this.meta.save();
        // A never-opened chat has no service timeline to emit its own removal patch.
        if (prior === this.revisions.get(chatId)) {
          this.push({ event: "chat.patch", data: {
            chatId, version: this.bump(chatId), removed: true,
            head: { agent: record.agent, status: "stopped", hasEarlier: false },
          } });
        }
        this.revisions.delete(chatId);
        return { ok: true, chatId };
      }
      case "recover":
        if (params.action !== "cancel") this.workspace(record.cwd);
        await this.service.recover(params);
        return { ok: true, chat: await this.summary(chatId) };
    }
  }

  async handle(input: unknown, peer?: Duplex): Promise<ChatHostResponse> {
    const object = input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : {};
    const id = typeof object.id === "string" ? object.id : "";
    try {
      if (this.closing) throw new RpcError("unavailable", "Chat host is shutting down");
      const parsed = chatHostRequest.safeParse({ params: {}, ...object });
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw new RpcError("invalid_argument", `${issue.path.join(".") || "request"}: ${issue.message}`);
      }
      return { id, ok: true, result: await this.dispatch(parsed.data, peer) };
    } catch (error) { return failure(id, error); }
  }

  close() {
    return this.closing ??= this.shutdown();
  }

  private async shutdown() {
    for (const peer of this.peers) peer.destroy();
    try {
      await Promise.all([this.service.closeAll(), Promise.allSettled(this.pending)]);
      await Promise.all([this.store.flush(), this.meta.flush()]);
    } finally {
      this.ledger.close();
      this.ledgerClosed = true;
      if (this.listener?.listening) await new Promise<void>(done => this.listener!.close(() => done()));
    }
  }
}
