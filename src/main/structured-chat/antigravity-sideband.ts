import { randomUUID } from "node:crypto";
import { lstat, realpath, type FileHandle } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { BrainCalls, brainMessage, isDaemonCommand, taskOutcome, transcriptName } from "../../daemon/terminal/antigravity-tasks";
import type {
  ChatRunningItem, ChatRunningItemStep, ChatRunningSummary,
  StructuredChatRunningItemDetail, StructuredChatRunningItemsResult,
} from "../../shared/structured-chat";
import { redactSecrets } from "../../shared/secret-policy";
import { openContainedFile, resolveContainedPath } from "../security/safe-file";

export { antigravityBrainRoot } from "../../daemon/terminal/antigravity-tasks";

const BYTES = 64 * 1024;
const MAX_ITEMS = 64;
const MAX_LINES = 200;
const CHILD_GRACE_MS = 15_000;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu;
const TASK = /^task-\d{1,10}$/u;
const LOGS = [".system_generated", "logs"];
const MAX_RECORD = 4 * BYTES;
const unavailable = () => new Error("运行项已失效或暂时无法读取");
type Fields = Record<string, unknown>;

export interface AntigravityTurn {
  chatId: string;
  hostId: string;
  accountId?: string;
  agentSessionId: string;
  generation: number;
  segmentSeq: number;
  turnSeq: number;
}

interface Cursor {
  offset: number;
  identity?: string;
  pending?: Buffer;
  skip?: boolean;
}

interface Item {
  info: ChatRunningItem;
  child?: Cursor;
  steps: ChatRunningItemStep[];
  verified: boolean;
  logIdentity?: string;
}

interface Watch {
  turn: AntigravityTurn;
  root: string;
  main: Cursor;
  since: number;
  calls: BrainCalls<string>;
  catchingUp?: boolean;
  items: Map<string, Item>;
  revision: number;
  signature: string;
  changed: (summary: ChatRunningSummary | undefined) => void;
  finished?: () => void;
  active: boolean;
  turnEnded: boolean;
  lastProgressAt: number;
  nextChild: number;
}

function matches(a: AntigravityTurn, b: AntigravityTurn): boolean {
  return a.chatId === b.chatId && a.hostId === b.hostId && a.accountId === b.accountId
    && a.agentSessionId === b.agentSessionId && a.generation === b.generation
    && a.segmentSeq === b.segmentSeq && a.turnSeq === b.turnSeq;
}

function clean(text: string, max = 160): string {
  return redactSecrets(text.replace(/\x1b\[[0-9;?]*[a-z]/giu, "").replace(/[\p{Cc}\p{Cf}]/gu, " ")).trim().slice(0, max);
}

function taskDescription(lines: readonly string[]): string | undefined {
  const prefix = "Task Description:";
  for (const line of lines) {
    if (line.startsWith("Task logs are available at:")) break;
    if (!line.startsWith(prefix)) continue;
    // Reject oversized lines intact so truncation cannot split a credential before redaction.
    if (line.length > 2048) return;
    const rawDesc = line.slice(prefix.length).replace(/file:\/\/\S*/giu, " ").replace(/\s+/gu, " ");
    const detail = clean(rawDesc, 120);
    // ANSI removal can reveal a previously obscured URI.
    return /file:\/\//iu.test(detail) ? undefined : detail;
  }
}

function object(value: unknown): value is Fields {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length <= 64;
}

function time(row: Fields): number | undefined {
  if (typeof row.created_at !== "string" || row.created_at.length > 40) return;
  const n = Date.parse(row.created_at);
  return Number.isFinite(n) ? n : undefined;
}

/** Feed only complete UTF-8 records. A split multibyte sequence stays in the byte buffer. */
async function consume(handle: FileHandle, size: number, cursor: Cursor, visit: (row: Fields) => void): Promise<void> {
  if (cursor.offset >= size) return;
  const bytes = Buffer.alloc(Math.min(size - cursor.offset, BYTES));
  const { bytesRead } = await handle.read(bytes, 0, bytes.length, cursor.offset);
  cursor.offset += bytesRead;
  const chunk = bytes.subarray(0, bytesRead);
  const data = cursor.pending ? Buffer.concat([cursor.pending, chunk]) : chunk;
  let start = 0;
  for (let end = data.indexOf(10); end >= 0; end = data.indexOf(10, start)) {
    const line = data.subarray(start, end);
    start = end + 1;
    if (cursor.skip || line.length > MAX_RECORD) { cursor.skip = false; continue; }
    try {
      const row: unknown = JSON.parse(line.toString("utf8"));
      if (object(row) && Number.isSafeInteger(row.step_index) && (row.step_index as number) >= 0) visit(row);
    } catch { /* Skip corrupt records without exposing their contents. */ }
  }
  if (data.length - start > MAX_RECORD) cursor.skip = true;
  cursor.pending = !cursor.skip && start < data.length ? Buffer.from(data.subarray(start)) : undefined;
}

function publicItems(watch: Watch): ChatRunningItem[] {
  return [...watch.items.values()].filter(item => item.verified).map(item => ({ ...item.info }));
}

/** One scheduler for the process, no dependency on any ACP result, no log reads until inspection. */
export class AntigravitySideband {
  private readonly watches = new Map<string, Watch>();
  private readonly busy = new Set<string>();
  private timer?: ReturnType<typeof setTimeout>;
  private polling?: Promise<void>;
  private revision = 0;
  private readonly now: () => number;
  private readonly staleTimeoutMs: number;

  constructor({ now = Date.now, staleTimeoutMs = 30 * 60_000 }: { now?: () => number; staleTimeoutMs?: number } = {}) {
    this.now = now;
    this.staleTimeoutMs = staleTimeoutMs;
  }

  private async file<T>(root: string, parts: string[],
    read: (handle: FileHandle, size: number, identity: string) => Promise<T>, transcript = false): Promise<T> {
    const key = join(root, ...parts);
    if (this.busy.size >= 6 || this.busy.has(key)) throw unavailable();
    this.busy.add(key);
    try {
      if (!(await lstat(root)).isDirectory()) throw unavailable();
      const canonical = await realpath(root);
      const base = join(canonical, ...parts);
      const path = transcript ? join(base, await transcriptName(base)) : base;
      // Fixed components only. Reject links even to another session within the same Brain.
      const expected = await lstat(path);
      if (!expected.isFile() || expected.nlink !== 1 || (process.getuid && expected.uid !== process.getuid())
        || await resolveContainedPath(canonical, path) !== path) throw unavailable();
      const handle = await openContainedFile(canonical, path, expected);
      try {
        if (await resolveContainedPath(canonical, path) !== path) throw unavailable();
        const current = await lstat(path);
        if (current.dev !== expected.dev || current.ino !== expected.ino || current.nlink !== 1) throw unavailable();
        return await read(handle, current.size, current.dev + ":" + current.ino);
      } finally { await handle.close(); }
    } finally { this.busy.delete(key); }
  }

  private async transcript<T>(root: string, id: string,
    read: (handle: FileHandle, size: number, identity: string) => Promise<T>): Promise<T> {
    return this.file(root, [id, ...LOGS], read, true);
  }

  /** Capture EOF before session/prompt. A missing transcript will be discovered during polling. */
  async position(root: string, id: string): Promise<Cursor | undefined> {
    if (!UUID.test(id)) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // A slow or unavailable Brain must not block delivery or set up an unbounded file queue.
      return await Promise.race([
        this.transcript(root, id, async (_handle, offset, identity) => ({ offset, identity })),
        new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 75); }),
      ]);
    } catch { return undefined; }
    finally { clearTimeout(timer); }
  }

  start(turn: AntigravityTurn, root: string, changed: Watch["changed"], since = this.now(), position?: Cursor,
    finished?: Watch["finished"]): void {
    this.revoke(turn.chatId);
    if (!UUID.test(turn.agentSessionId) || !isAbsolute(root) || basename(root) !== "brain") return;
    this.watches.set(turn.chatId, {
      turn: { ...turn }, root, main: position ? { ...position } : { offset: 0 }, changed, since: Math.floor(since / 1000) * 1000,
      calls: new BrainCalls(), items: new Map(), signature: "[]", revision: 0, active: true, nextChild: 0,
      turnEnded: false, lastProgressAt: this.now(), finished,
    });
    this.schedule();
  }

  /** Includes the final read and the short verification grace for a newly created child. */
  isActive(chatId: string): boolean {
    return this.watches.get(chatId)?.active === true;
  }

  private schedule(): void {
    if (this.timer || this.polling || ![...this.watches.values()].some(w => w.active)) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.poll();
    }, 1500);
    this.timer.unref();
  }

  private publish(watch: Watch): void {
    if (this.watches.get(watch.turn.chatId) !== watch) return;
    const items = publicItems(watch);
    const signature = JSON.stringify(items);
    if (signature === watch.signature) return;
    watch.signature = signature;
    watch.revision = ++this.revision;
    const live = items.filter(item => item.status === "running");
    watch.changed(items.length ? {
      revision: watch.revision, totalCount: items.length,
      backgroundTaskCount: live.filter(item => item.kind === "background_task").length,
      subagentCount: live.filter(item => item.kind === "subagent").length,
    } : undefined);
  }

  poll(): Promise<void> {
    if (this.polling) return this.polling;
    return this.pollWatches([...this.watches.values()].filter(watch => watch.active));
  }

  /** ACP can finish before the next scheduled Brain read, including before task discovery. */
  async onTurnEnded(chatId: string): Promise<void> {
    const watch = this.watches.get(chatId);
    if (!watch?.active) return;
    // A preceding poll may already have captured EOF. Serialize a fresh read with all other polls.
    while (this.polling) await this.polling;
    if (!watch.active || this.watches.get(chatId) !== watch || watch.turnEnded) return;
    watch.turnEnded = true;
    watch.lastProgressAt = this.now();
    await this.pollWatches([watch]);
  }

  private pollWatches(todo: Watch[]): Promise<void> {
    const worker = async () => {
      for (let watch = todo.shift(); watch; watch = todo.shift()) {
        if (!watch.active) continue;
        const signature = watch.signature;
        try { await this.readWatch(watch); } catch {
          // An unreadable parent no longer authorizes disk access via previous registrations.
          if (watch.active && watch.items.size) {
            watch.items.clear();
            watch.calls.clear();
            watch.main = { offset: 0 };
          }
        }
        if (!watch.active) continue;
        if (watch.turnEnded) {
          const now = this.now();
          for (const [id, item] of watch.items) {
            if (!item.verified && now - item.info.startedAt! >= CHILD_GRACE_MS) watch.items.delete(id);
          }
          const awaitingResult = watch.calls.pending && now - watch.lastProgressAt < CHILD_GRACE_MS;
          if (!watch.catchingUp && !awaitingResult && ![...watch.items.values()].some(item => item.info.status === "running")) {
            // finish publishes the final statuses and rotated inspection IDs together.
            this.finish(watch.turn.chatId);
            continue;
          }
        }
        this.publish(watch);
        if (!watch.active || !watch.turnEnded) continue;
        const now = this.now();
        if (watch.signature !== signature) watch.lastProgressAt = now;
        if (now - watch.lastProgressAt >= this.staleTimeoutMs) this.finish(watch.turn.chatId);
      }
    };
    this.polling = Promise.all([worker(), worker(), worker()]).then(() => undefined).finally(() => {
      this.polling = undefined;
      this.schedule();
    });
    return this.polling;
  }

  private async readWatch(watch: Watch): Promise<void> {
    const main = watch.main;
    await this.transcript(watch.root, watch.turn.agentSessionId, async (file, size, identity) => {
      if (!watch.active) return;
      if (main.identity !== identity || main.offset > size) {
        // On rotation forget untrusted pending bytes and every authorization from the old file.
        watch.calls.clear();
        watch.items.clear();
        // A new file can already contain more than one read budget at the first poll.
        // Start at byte zero and catch up incrementally rather than skipping its creation events.
        Object.assign(main, { offset: 0, identity, pending: undefined, skip: false });
      }
      const before = main.offset;
      // Bound a final burst to four chunks even if the transcript is much larger.
      for (let i = 0; watch.active && i < (watch.turnEnded ? 4 : 1) && main.offset < size; i++) {
        await consume(file, size, main, row => { if (watch.active) this.discover(watch, row); });
      }
      // ACP may end while a large burst is still being drained, or between
      // two writes of a JSON line. Keep the scheduler alive until EOF or timeout.
      watch.catchingUp = main.offset < size || !!main.pending;
      if (main.offset > before) watch.lastProgressAt = this.now();
    });
    const children = [...watch.items.values()].filter(item => item.child && (item.info.status === "running" || !item.verified));
    for (let i = 0; watch.active && i < Math.min(3, children.length); i++) {
      const item = children[watch.nextChild++ % children.length];
      try { await this.readChild(watch, item); } catch { /* May not have been created yet. */ }
    }
  }

  // Completed rows must not permanently block task 65 in a long turn.
  private reserveItem(watch: Watch, id: string): boolean {
    if (watch.items.has(id)) return false;
    if (watch.items.size < MAX_ITEMS) return true;
    const finished = [...watch.items.values()].find(item => item.info.status !== "running");
    if (!finished) return false;
    watch.items.delete(finished.info.id);
    return true;
  }

  private discover(watch: Watch, row: Fields): void {
    const index = row.step_index as number;
    const parent = watch.turn.agentSessionId;
    const at = time(row);
    if (at === undefined || at < watch.since) return;
    if (row.type === "CHECKPOINT" || (row.type === "SYSTEM_MESSAGE" && row.source === "SYSTEM")) watch.calls.skip(index);
    const notice = brainMessage(row);
    if (notice) {
      const child = watch.items.get(notice.sender);
      if (child?.info.kind === "subagent" && child.info.status === "running") {
        child.info.status = "completed";
        child.info.updatedAt = child.info.endedAt = at;
        return;
      }
      if (!notice.sender.startsWith(parent + "/")) return;
      const task = notice.sender.slice(parent.length + 1);
      const item = watch.items.get(task);
      const outcome = taskOutcome(notice);
      if (!TASK.test(task) || !item || item.info.status !== "running" || !outcome) return;
      item.info.status = outcome;
      item.info.updatedAt = item.info.endedAt = at;
      return;
    }
    if (row.source !== "MODEL") return;
    if (row.type === "PLANNER_RESPONSE") {
      if (!Array.isArray(row.tool_calls) || row.tool_calls.length > MAX_ITEMS) { watch.calls.clear(); return; }
      watch.calls.plan(index, row.tool_calls.map(call => {
        if (!object(call)) return;
        if (call.name === "invoke_subagent") return call.name;
        if (call.name === "run_command" && !isDaemonCommand(call.args)) return call.name;
      }));
      return;
    }
    if (row.type !== "GENERIC") return;
    const call = watch.calls.take(index);
    if (typeof row.content !== "string") return;
    const body = row.content.replace(/^Created At: [\dT:.+Z-]+\r?\n(?:Completed At: [\dT:.+Z-]+\r?\n)?/u, "");
    if (call === "run_command" && row.status === "RUNNING") {
      const id = "task-" + index;
      const [heading, ...lines] = body.split("\n", MAX_LINES + 1);
      if (!TASK.test(id) || heading.trimEnd() !==
        "Tool is running as a background task with task id: " + parent + "/" + id || !this.reserveItem(watch, id)) return;
      const detail = taskDescription(lines);
      watch.items.set(id, {
        verified: true, steps: [],
        info: {
          id, inspectId: randomUUID(), kind: "background_task", title: clean(id),
          ...(detail ? { detail } : {}), status: "running", startedAt: at,
        },
      });
    }
    if (call === "invoke_subagent" && row.status === "DONE") {
      // The JSON object is followed by prose. Ignore every URI, including logAbsoluteUri.
      const encoded = /^Created the following subagent:\s*(\{[^{}]{1,8192}\})/u.exec(body);
      if (!encoded) return;
      const child: unknown = JSON.parse(encoded[1]);
      if (!object(child) || typeof child.conversationId !== "string") return;
      const id = child.conversationId;
      if (!UUID.test(id) || id === parent || !this.reserveItem(watch, id)) return;
      watch.items.set(id, {
        verified: false, steps: [], child: { offset: 0 },
        info: { id, inspectId: randomUUID(), kind: "subagent", title: clean("Subagent " + id.slice(0, 8)), status: "running", startedAt: at },
      });
    }
  }

  private async readChild(watch: Watch, item: Item): Promise<void> {
    const cursor = item.child!;
    const info = item.info;
    await this.transcript(watch.root, info.id, async (file, size, identity) => {
      if (!watch.active) return;
      if (cursor.identity !== identity || cursor.offset > size) {
        item.verified = false;
        item.steps = [];
        info.inspectId = randomUUID();
        info.stepCount = 0;
        delete info.detail;
        Object.assign(cursor, { identity, offset: 0, pending: undefined, skip: false });
      }
      const before = cursor.offset;
      await consume(file, size, cursor, row => {
        if (!watch.active) return;
        const index = row.step_index as number;
        const at = time(row);
        if (!item.verified) {
          if (index !== 0 || brainMessage(row)?.sender !== watch.turn.agentSessionId
            || at === undefined || at < info.startedAt! - 1000) return;
          item.verified = true;
        }
        if (index < (info.stepCount ?? 0)) return;
        info.stepCount = index + 1;
        // Deliberately omit the prompt, raw content, thinking, arguments and command output.
        if (row.source !== "MODEL" || row.type !== "PLANNER_RESPONSE") return;
        const calls = Array.isArray(row.tool_calls) ? row.tool_calls.slice(0, 6) : [];
        const names = calls.flatMap(call => object(call) && typeof call.name === "string" && /^[\w.-]{1,64}$/u.test(call.name)
          ? [clean(call.name)] : []);
        const label = clean(names.join(", ") || "Agent response");
        const status = typeof row.status === "string" && /^(?:RUNNING|DONE|FAILED|CANCELLED)$/u.test(row.status)
          ? clean(row.status) : undefined;
        item.steps.push({ label, status, ...(at !== undefined ? { at: new Date(at).toISOString() } : {}) });
        if (item.steps.length > MAX_LINES) item.steps.shift();
        info.detail = label;
        if (info.status === "running") info.updatedAt = at;
      });
      if (cursor.offset > before) watch.lastProgressAt = this.now();
    });
  }

  list(turn: AntigravityTurn): StructuredChatRunningItemsResult {
    const watch = this.watches.get(turn.chatId);
    if (!watch || !matches(turn, watch.turn)) return { chatId: turn.chatId, revision: 0, items: [] };
    return { chatId: turn.chatId, revision: watch.revision, items: publicItems(watch) };
  }

  async inspect(turn: AntigravityTurn, inspectId: string, tailLines = 80): Promise<StructuredChatRunningItemDetail> {
    const watch = this.watches.get(turn.chatId);
    if (!watch || !matches(turn, watch.turn) || !UUID.test(inspectId)) throw unavailable();
    const item = [...watch.items.values()].find(value => value.verified && value.info.inspectId === inspectId);
    if (!item) throw unavailable();
    const { id, kind, title, status, startedAt, endedAt, updatedAt } = item.info;
    const result: StructuredChatRunningItemDetail = { chatId: turn.chatId, inspectId, kind, title, status, startedAt, endedAt, updatedAt };
    const lines = Number.isSafeInteger(tailLines) ? Math.min(MAX_LINES, Math.max(1, tailLines)) : 80;
    if (kind === "subagent") {
      result.steps = item.steps.slice(-lines).map(step => ({ ...step }));
      result.truncated = item.steps.length > lines;
      return result;
    }
    if (!TASK.test(id) || !watch.active) throw unavailable();
    try {
      await this.file(watch.root, [turn.agentSessionId, ".system_generated", "tasks", id + ".log"], async (file, size, identity) => {
        if (item.logIdentity && item.logIdentity !== identity) throw unavailable();
        item.logIdentity = identity;
        const offset = Math.max(0, size - BYTES);
        const data = Buffer.alloc(size - offset);
        const { bytesRead } = await file.read(data, 0, data.length, offset);
        // Redact before slicing lines: PEMs and some other credentials span multiple lines.
        const text = data.subarray(0, bytesRead).toString("utf8");
        const block = redactSecrets(text)
          .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*$/gu, "[private key omitted]")
          .replace(/^[\s\S]*?-----END [^-]*PRIVATE KEY-----/u, "[private key omitted]");
        const rows = block.split(/\r?\n/u);
        if (offset) rows.shift(); // Never show potentially unredactable half-credentials.
        if (!rows.at(-1)) rows.pop();
        let truncated = offset > 0 || rows.length > lines;
        const safe: string[] = [];
        let left = BYTES;
        for (const row of rows.slice(-lines).reverse()) {
          const line = clean(row, 2048);
          if (row.length > 2048) truncated = true;
          const length = Buffer.byteLength(line) + (safe.length ? 1 : 0);
          if (length > left) { truncated = true; break; }
          safe.push(line);
          left -= length;
        }
        result.logTail = safe.reverse().join("\n");
        result.truncated = truncated;
      });
    } catch { throw unavailable(); }
    if (this.watches.get(turn.chatId) !== watch || !watch.active || watch.items.get(id) !== item || item.info.inspectId !== inspectId) {
      throw unavailable();
    }
    return result;
  }

  finish(chatId: string): void {
    const watch = this.watches.get(chatId);
    if (!watch?.active) return;
    watch.active = false;
    watch.calls.clear();
    watch.main.pending = undefined;
    for (const { info, child } of watch.items.values()) {
      if (child) child.pending = undefined;
      if (info.status === "running") info.status = "unknown";
      info.inspectId = randomUUID();
    }
    this.publish(watch);
    this.stopIfIdle();
    if (this.watches.get(chatId) === watch) watch.finished?.();
  }

  revoke(chatId: string): void {
    const watch = this.watches.get(chatId);
    if (!watch) return;
    watch.active = false;
    this.watches.delete(chatId);
    this.stopIfIdle();
  }

  private stopIfIdle(): void {
    if (![...this.watches.values()].some(w => w.active)) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}
