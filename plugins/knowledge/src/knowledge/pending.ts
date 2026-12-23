// The review queue: drafts of experience and skills waiting for the user, kept in
// `<dataDir>/pending/` (never in git). Rejected drafts leave hashes behind so the same thing is not
// proposed again.

import { randomUUID, createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { knowledgeError } from "../host-api";

export type PendingKind = "experience" | "skill";
export type PendingOrigin = "session-end" | "mcp" | "skills.discover" | "session-skill";

export interface PendingItem {
  id: string;
  kind: PendingKind;
  /** `update` replaces the entry `targetId` when approved; `create` adds a new one. */
  action: "create" | "update";
  targetId?: string;
  targetUpdatedAt?: number;
  /** Experience: the title. Skill: the one-line description. */
  title: string;
  /** Skills: the directory name. */
  name?: string;
  /** Markdown body (no front matter). */
  body: string;
  tags: string[];
  keywords?: string[];
  hosts: string[];
  project?: string;
  /** Session ids the draft came from. */
  sources: string[];
  /** Skills from `skills.discover`: the command-sequence signature. */
  signature?: string;
  /** Experiences from `session-end`: normalized fail->succeed command signature for fast dedup. */
  commandSignature?: string;
  origin: PendingOrigin;
  /** Who proposed it over MCP. */
  proposedBy?: string;
  /** Keys of the draft as first proposed, so a rejection after edits still covers the original. */
  originalKeys?: string[];
  createdAt: number;
  updatedAt: number;
  revision: number;
}

export type NewPendingItem = Omit<PendingItem, "id" | "createdAt" | "updatedAt" | "originalKeys" | "revision">;
type DuplicateFields = Pick<PendingItem, "kind" | "title" | "body" | "signature" | "name" | "project" | "action" | "targetId">;
type PendingPatch = Partial<Pick<PendingItem, "title" | "body" | "tags" | "keywords" | "name" | "project" | "hosts">>;

const MAX_DISMISSED = 5000;
const MAX_PENDING = 500;
const ID_PATTERN = /^[0-9a-f-]{36}$/;

export function isPendingId(id: string): boolean {
  return id.length === 36 && ID_PATTERN.test(id);
}

function missing<T>(value: T): (error: NodeJS.ErrnoException) => T {
  return (error) => {
    if (error.code === "ENOENT") return value;
    throw error;
  };
}

/** The text a rejection is remembered by: whitespace and case folded. */
export function normalizeForHash(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

function hash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** The hashes that identify a draft for "do not propose again". */
export function dismissalKeys(item: Pick<PendingItem, "kind" | "title" | "body" | "signature" | "name">): string[] {
  const keys = [hash(`body:${normalizeForHash(item.body)}`), hash(`title:${item.kind}:${normalizeForHash(item.title)}`)];
  if (item.signature) keys.push(hash(`signature:${item.signature}`));
  if (item.kind === "skill" && item.name) keys.push(hash(`skill-name:${normalizeForHash(item.name)}`));
  return keys;
}

function keysOf(item: PendingItem): string[] {
  return [...new Set([...dismissalKeys(item), ...(item.originalKeys ?? [])])];
}

export class PendingStore {
  private readonly itemsDir: string;
  private readonly dismissedFile: string;
  private dismissed: Set<string> | undefined;
  private cachedList: Promise<PendingItem[]> | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(readonly dir: string) {
    this.itemsDir = join(dir, "items");
    this.dismissedFile = join(dir, "dismissed.json");
  }

  async list(): Promise<PendingItem[]> {
    return structuredClone(await this.snapshot());
  }

  private snapshot(): Promise<PendingItem[]> {
    if (!this.cachedList) {
      const reading = this.readList().catch((error: unknown) => {
        if (this.cachedList === reading) this.cachedList = undefined;
        throw error;
      });
      this.cachedList = reading;
    }
    return this.cachedList;
  }

  private async readList(): Promise<PendingItem[]> {
    const names = await readdir(this.itemsDir).catch(missing([] as string[]));
    const items: PendingItem[] = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const item = await this.read(name.slice(0, -5));
      if (item) items.push(item);
    }
    return items.sort((left, right) => right.createdAt - left.createdAt);
  }

  async count(): Promise<number> {
    return (await this.snapshot()).length;
  }

  async get(id: string): Promise<PendingItem | undefined> {
    return this.read(id);
  }

  async isDismissed(item: Pick<PendingItem, "kind" | "title" | "body" | "signature" | "name">): Promise<boolean> {
    const dismissed = await this.loadDismissed();
    return dismissalKeys(item).some((key) => dismissed.has(key));
  }

  /** Is the same draft (by the same keys) already waiting? */
  private async findDuplicate(item: DuplicateFields): Promise<PendingItem | undefined> {
    const keys = new Set(dismissalKeys(item));
    for (const existing of await this.snapshot()) {
      if (existing.kind !== item.kind || existing.action !== item.action || existing.targetId !== item.targetId ||
          normalizeForHash(existing.project ?? "") !== normalizeForHash(item.project ?? "")) continue;
      if (keysOf(existing).some((key) => keys.has(key))) return existing;
    }
    return undefined;
  }

  async add(draft: NewPendingItem, signal?: AbortSignal): Promise<{ status: "added" | "duplicate"; item: PendingItem } | { status: "dismissed" }> {
    return this.serialize(async () => {
      signal?.throwIfAborted();
      if (await this.isDismissed(draft)) return { status: "dismissed" };
      signal?.throwIfAborted();
      const duplicate = await this.findDuplicate(draft);
      if (duplicate) {
        const merged = this.mergeInto(duplicate, draft.sources, draft.hosts);
        if (merged) {
          signal?.throwIfAborted();
          await this.write(merged);
          return { status: "duplicate", item: structuredClone(merged) };
        }
        return { status: "duplicate", item: structuredClone(duplicate) };
      }
      if ((await this.count()) >= MAX_PENDING) throw knowledgeError("queue_full", `The review queue is full (${MAX_PENDING} drafts). Review some drafts before submitting more.`);
      signal?.throwIfAborted();
      const now = Date.now();
      const item: PendingItem = { ...draft, id: randomUUID(), originalKeys: dismissalKeys(draft), createdAt: now, updatedAt: now, revision: 1 };
      await this.write(item);
      return { status: "added", item };
    });
  }

  async update(id: string, patch: PendingPatch): Promise<PendingItem> {
    this.cachedList = undefined;
    return this.serialize(async () => {
      const item = await this.get(id);
      if (!item) throw knowledgeError("not_found", "This pending draft is no longer available");
      const next: PendingItem = { ...item, ...definedOnly(patch), updatedAt: Date.now(), revision: item.revision + 1 };
      if (Object.hasOwn(patch, "keywords")) next.keywords = patch.keywords;
      await this.write(next);
      return next;
    });
  }

  async mergeSources(id: string, extraSources: string[], extraHosts: string[] = []): Promise<PendingItem | undefined> {
    this.cachedList = undefined;
    return this.serialize(async () => {
      const item = await this.get(id);
      if (!item) return undefined;
      const merged = this.mergeInto(item, extraSources, extraHosts);
      if (!merged) return structuredClone(item);
      await this.write(merged);
      return structuredClone(merged);
    });
  }

  private mergeInto(item: PendingItem, extraSources: string[], extraHosts: string[]): PendingItem | undefined {
    const nextSources = [...new Set([...item.sources, ...extraSources.filter(Boolean)])].slice(0, 50);
    const nextHosts = [...new Set([...item.hosts, ...extraHosts.filter(Boolean)])].slice(0, 50);
    const changed = nextSources.length !== item.sources.length || nextHosts.length !== item.hosts.length;
    if (!changed) return undefined;
    // Keep revision unchanged when only appending provenance so active panel edits do not hit false conflicts.
    return {
      ...item,
      sources: nextSources,
      hosts: nextHosts,
      updatedAt: Date.now(),
    };
  }

  async remove(id: string): Promise<void> {
    if (!isPendingId(id)) return;
    this.cachedList = undefined;
    await this.serialize(() => this.removeFile(id));
  }

  /** Drops the draft and remembers it (as first proposed and as last edited) so it is not proposed again. */
  async reject(id: string): Promise<PendingItem> {
    this.cachedList = undefined;
    return this.serialize(async () => {
      const item = await this.get(id);
      if (!item) throw knowledgeError("not_found", "This pending draft is no longer available");
      const dismissed = new Set(await this.loadDismissed());
      for (const key of keysOf(item)) dismissed.add(key);
      await this.saveDismissed(dismissed);
      await this.removeFile(id);
      return item;
    });
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async read(id: string): Promise<PendingItem | undefined> {
    if (!isPendingId(id)) return undefined;
    const text = await readFile(join(this.itemsDir, `${id}.json`), "utf8").catch(missing(undefined));
    if (!text) return undefined;
    try {
      const item = JSON.parse(text) as PendingItem;
      if (!item || item.id !== id) return undefined;
      if (!Number.isSafeInteger(item.revision) || item.revision < 1) item.revision = 1;
      return item;
    } catch {
      return undefined;
    }
  }

  private async write(item: PendingItem): Promise<void> {
    this.cachedList = undefined;
    try {
      await mkdir(this.itemsDir, { recursive: true });
      const file = join(this.itemsDir, `${item.id}.json`);
      const temp = `${file}.${process.pid}.tmp`;
      await writeFile(temp, JSON.stringify(item, null, 2), "utf8");
      await rename(temp, file);
    } finally {
      this.cachedList = undefined;
    }
  }

  private async removeFile(id: string): Promise<void> {
    try {
      await rm(join(this.itemsDir, `${id}.json`), { force: true });
    } finally {
      this.cachedList = undefined;
    }
  }

  private async loadDismissed(): Promise<Set<string>> {
    if (this.dismissed) return this.dismissed;
    const text = await readFile(this.dismissedFile, "utf8").catch(missing(undefined));
    let keys: string[] = [];
    if (text) {
      try {
        const parsed = JSON.parse(text) as { keys?: unknown };
        if (Array.isArray(parsed.keys)) keys = parsed.keys.filter((key): key is string => typeof key === "string");
      } catch {
        keys = [];
      }
    }
    this.dismissed ??= new Set(keys);
    return this.dismissed;
  }

  private async saveDismissed(keys: Set<string>): Promise<void> {
    let list = [...keys];
    if (list.length > MAX_DISMISSED) list = list.slice(list.length - MAX_DISMISSED);
    await mkdir(this.dir, { recursive: true });
    const temp = `${this.dismissedFile}.${process.pid}.tmp`;
    await writeFile(temp, JSON.stringify({ keys: list }), "utf8");
    await rename(temp, this.dismissedFile);
    this.dismissed = new Set(list);
  }
}

function definedOnly<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as Partial<T>;
}
