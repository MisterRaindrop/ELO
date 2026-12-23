// Review flow: drafts go into the pending queue, the user approves (written + committed) or rejects
// (remembered, never proposed again). This is the only way experience and skills enter the repo.

import { redactSecretLines } from "../../../../src/shared/bot-text-scan";
import { knowledgeError, type KnowledgeHost } from "../host-api";
import type { RawLayerApi } from "../raw-api";
import { projectSegment, slugify, type EntryKind, type KnowledgeEntry } from "./entries";
import type { PendingStore, NewPendingItem, PendingItem } from "./pending";
import type { CommitOutcome, KnowledgeRepo } from "./repo";
import { normalizeSearchText, searchEntries, type KnowledgeSearchHit } from "./search";

export const MAX_TITLE_CHARS = 200;
export const MAX_BODY_CHARS = 100_000;
export const MAX_TAGS = 12;
export const MAX_KEYWORDS = 16;
export const DRAFT_ID_PATTERN = /^draft:[0-9a-f-]{36}$/;

export type ProposeResult =
  | { status: "added"; item: PendingItem }
  | { status: "dismissed" | "duplicate" | "exists"; message: string; item?: PendingItem };

export interface PendingEdits {
  title?: string;
  body?: string;
  tags?: string[];
  keywords?: string[];
  name?: string;
  project?: string;
}

export interface SessionProposalOptions {
  target?: KnowledgeEntry;
  project?: string;
  keywords?: string[];
  proposedBy?: string;
}

type DraftContent = Pick<PendingItem, "title" | "body" | "tags" | "keywords" | "name" | "project">;
type ReviewFailure = { id: string; error: string; errorCode?: string };
type Approval = { entry: KnowledgeEntry; outcome: CommitOutcome };

export function cleanTags(tags: unknown): string[] {
  if (!Array.isArray(tags)) return [];
  const cleaned = tags
    .filter((tag): tag is string => typeof tag === "string")
    .map((tag) => tag.replace(/[\r\n,]+/g, " ").trim().slice(0, 30));
  return [...new Set(cleaned.filter(Boolean))].slice(0, MAX_TAGS);
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/** Validates panel edits without changing text that still needs to be redacted. */
export function validateEdits(input: unknown): PendingEdits {
  if (!input || typeof input !== "object") return {};
  const record = input as Record<string, unknown>;
  const edits: PendingEdits = {};
  if (record.title !== undefined) {
    if (typeof record.title !== "string" || !record.title.trim()) throw knowledgeError("invalid_edits", "Title is required");
    edits.title = record.title;
  }
  if (record.body !== undefined) {
    if (typeof record.body !== "string" || !record.body.trim()) throw knowledgeError("invalid_edits", "Body is required");
    edits.body = record.body;
  }
  if (record.tags !== undefined) edits.tags = strings(record.tags);
  if (record.keywords !== undefined) {
    if (!Array.isArray(record.keywords) || record.keywords.some((keyword) => typeof keyword !== "string")) {
      throw knowledgeError("invalid_edits", "Keywords must be an array of strings");
    }
    edits.keywords = record.keywords;
  }
  if (record.name !== undefined) {
    if (typeof record.name !== "string" || !record.name.trim()) throw knowledgeError("invalid_edits", "Skill name is required");
    edits.name = record.name;
  }
  if (record.project !== undefined) {
    if (typeof record.project !== "string") throw knowledgeError("invalid_edits", "Project must be a string");
    edits.project = record.project;
  }
  return edits;
}

export class KnowledgeService {
  private decisions: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly host: KnowledgeHost,
    private readonly raw: RawLayerApi,
    readonly repo: KnowledgeRepo,
    readonly pending: PendingStore,
    private readonly now: () => number = Date.now,
  ) {}

  /** Puts a masked draft in review unless it was rejected before or is already waiting. */
  async propose(draft: NewPendingItem): Promise<ProposeResult> {
    const rawSources = [...new Set(draft.sources.filter((source) => typeof source === "string" && source))].slice(0, 50);
    const rawHosts = [...new Set(draft.hosts.filter((hostId) => typeof hostId === "string" && hostId))].slice(0, 50);
    const [fields, sources, hosts, proposedBy] = await Promise.all([
      this.redactFields(draft),
      this.sanitizeSources(rawSources),
      Promise.all(rawHosts.map((hostId) => this.raw.redact(hostId))),
      draft.proposedBy === undefined ? undefined : this.raw.redact(draft.proposedBy),
    ]);
    const item: NewPendingItem = {
      ...draft,
      ...fields,
      sources: [...new Set(sources.filter(Boolean))].slice(0, 50),
      hosts: [...new Set(hosts.filter(Boolean))].slice(0, 50),
      ...(proposedBy === undefined ? {} : { proposedBy: proposedBy.slice(0, 200) }),
    };
    if (!item.title || !item.body.trim()) return { status: "dismissed", message: "A title and body are required" };
    return this.decide(async () => {
      if (item.action === "update") {
        const target = item.targetId ? await this.repo.get(item.targetId) : undefined;
        if (!target || target.kind !== item.kind || (item.targetUpdatedAt !== undefined && item.targetUpdatedAt !== target.updated)) {
          throw knowledgeError("conflict", "The target entry changed. Create a new draft.");
        }
        item.targetId = target.id;
        item.targetUpdatedAt = target.updated;
        if (item.project === undefined && target.project) item.project = (await this.raw.redact(target.project)).trim().slice(0, 500);
      } else {
        item.targetId = undefined;
        item.targetUpdatedAt = undefined;
      }
      if (item.action === "create" && item.kind === "skill" && item.signature) {
        const skills = await this.repo.list({ kind: "skill" });
        if (skills.some((skill) => skill.signature === item.signature)) return { status: "exists", message: "A skill already exists for this workflow" };
      }
      const result = await this.pending.add(item);
      if (result.status === "dismissed") return { status: "dismissed", message: "This content was previously rejected" };
      if (result.status === "duplicate") {
        return { status: "duplicate", message: "This content is already pending review", item: await this.redactItem(result.item) };
      }
      await this.refreshBadge();
      return { status: "added", item: result.item };
    });
  }

  async listPending(): Promise<PendingItem[]> {
    return this.redactItems(await this.pending.list());
  }

  async getPending(id: string): Promise<PendingItem | undefined> {
    const item = await this.pending.get(id);
    return item && this.redactItem(item);
  }

  async mergePendingSources(id: string, rawSources: string[], rawHosts: string[] = []): Promise<PendingItem | undefined> {
    const cleanSources = await this.sanitizeSources([...new Set(rawSources.filter((s) => typeof s === "string" && s))].slice(0, 50));
    const cleanHosts = await Promise.all([...new Set(rawHosts.filter((h) => typeof h === "string" && h))].slice(0, 50).map((h) => this.raw.redact(h)));
    return this.decide(async () => {
      const merged = await this.pending.mergeSources(id, cleanSources.filter(Boolean), cleanHosts.filter(Boolean));
      return merged && this.redactItem(merged);
    });
  }

  async readDraft(draftId: string, options: { includeMcpPending?: boolean } = {}): Promise<PendingItem | undefined> {
    if (!DRAFT_ID_PATTERN.test(draftId)) return undefined;
    const item = await this.getPending(draftId.slice("draft:".length));
    if (!item || (!options.includeMcpPending && item.origin === "mcp")) return undefined;
    return item;
  }

  async searchKnowledge(query: string, options: { kind?: EntryKind; project?: string; limit?: number; includePending?: boolean; includeMcpPending?: boolean; redactSaved?: boolean } = {}): Promise<KnowledgeSearchHit[]> {
    const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 20)));
    const hits = await this.repo.search(query, {
      ...options, limit,
      ...(options.redactSaved ? { redactBody: async (body) => redactSecretLines(await this.raw.redact(body)) } : {}),
    });
    if (!options.includePending || options.kind === "report" || hits.length >= limit) return hits;
    const pending = (await this.pending.list()).filter((item) =>
      (options.includeMcpPending || item.origin !== "mcp") && (!options.kind || item.kind === options.kind));
    const drafts = await this.redactItems(pending);
    const byId = new Map(drafts.map((item) => [`draft:${item.id}`, item]));
    const entries: KnowledgeEntry[] = drafts.map((item) => ({
      ...item,
      id: `draft:${item.id}`,
      path: "",
      created: item.createdAt,
      updated: item.updatedAt,
      status: "pending",
    }));
    // Keep the best matching draft for each update target, in a separate row with its draft id.
    const targets = new Set<string>();
    for (const hit of searchEntries(entries, query, { project: options.project, limit: drafts.length })) {
      const item = byId.get(hit.id);
      if (!item) continue;
      if (item.action === "update" && item.targetId) {
        if (targets.has(item.targetId)) continue;
        targets.add(item.targetId);
      }
      hits.push({
        ...hit,
        score: hit.score * 0.5,
        isPending: true,
        pendingId: item.id,
        pendingAction: item.action,
        targetId: item.targetId,
      });
      if (hits.length === limit) break;
    }
    return hits;
  }

  updatePending(id: string, rawEdits: unknown, expectedRevision?: number): Promise<PendingItem> {
    return this.decide(async () => {
      const item = await this.requirePending(id, expectedRevision);
      if (await this.repo.committedPending(id)) {
        await this.pending.remove(id);
        await this.refreshBadge();
        throw new Error("This draft was already saved to the knowledge layer. Refresh the review list.");
      }
      return this.saveEdits(item, validateEdits(rawEdits));
    });
  }

  /** The panel's existing save handler uses this name. */
  update(id: string, rawEdits: unknown, expectedRevision?: number): Promise<PendingItem> {
    return this.updatePending(id, rawEdits, expectedRevision);
  }

  approve(id: string, rawEdits?: unknown, expectedRevision?: number): Promise<Approval> {
    return this.decide(async () => {
      const result = await this.approveOnce(id, validateEdits(rawEdits), expectedRevision);
      const push = await this.pushApproved();
      await this.refreshBadge();
      return { entry: result.entry, outcome: { ...result.outcome, ...push } };
    });
  }

  approveBatch(items: Array<{ id: string; expectedRevision?: number; edits?: unknown }>): Promise<{
    succeeded: Array<{ id: string; entryId: string; path: string }>;
    failed: ReviewFailure[];
    pushed: boolean;
    pushError?: string;
  }> {
    return this.decide(async () => {
      const succeeded: Array<{ id: string; entryId: string; path: string }> = [];
      const failed: ReviewFailure[] = [];
      for (const { id, expectedRevision, edits } of items) {
        try {
          const { entry } = await this.approveOnce(id, validateEdits(edits), expectedRevision);
          succeeded.push({ id, entryId: entry.id, path: entry.path });
        } catch (error) {
          failed.push(this.reviewFailure(id, error));
        }
      }
      const push = succeeded.length > 0 ? await this.pushApproved() : { pushed: false };
      await this.refreshBadge();
      return { succeeded, failed, ...push };
    });
  }

  reject(id: string, expectedRevision?: number): Promise<PendingItem> {
    return this.decide(async () => {
      const item = await this.rejectOnce(id, expectedRevision);
      await this.refreshBadge();
      return this.redactItem(item);
    });
  }

  rejectBatch(ids: string[]): Promise<{ succeeded: string[]; failed: ReviewFailure[] }> {
    return this.decide(async () => {
      const succeeded: string[] = [];
      const failed: ReviewFailure[] = [];
      for (const id of ids) {
        try {
          await this.rejectOnce(id);
          succeeded.push(id);
        } catch (error) {
          failed.push(this.reviewFailure(id, error));
        }
      }
      await this.refreshBadge();
      return { succeeded, failed };
    });
  }

  async refreshBadge(): Promise<number> {
    const count = await this.pending.count();
    try {
      await this.host.badge.set(count);
    } catch (error) {
      this.host.log("warn", `Failed to update the badge: ${this.errorMessage(error)}`);
    }
    return count;
  }

  private decide<T>(task: () => Promise<T>): Promise<T> {
    const run = this.decisions.then(task);
    this.decisions = run.catch(() => undefined);
    return run;
  }

  private async pushApproved(): Promise<Pick<CommitOutcome, "pushed" | "pushError">> {
    const outcome = await this.repo.pushIfConfigured().catch((error: unknown) => ({ pushed: false, pushError: this.errorMessage(error) }));
    if (outcome.pushError) this.host.log("warn", `Knowledge Base push failed: ${outcome.pushError}`);
    return outcome;
  }

  private reviewFailure(id: string, error: unknown): ReviewFailure {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    const errorCode = typeof code === "string" && /^[a-z][a-z_]{0,63}$/u.test(code) && code !== "action_failed" ? code : undefined;
    return { id, error: this.errorMessage(error), ...(errorCode ? { errorCode } : {}) };
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  private async requirePending(id: string, expectedRevision?: number): Promise<PendingItem> {
    const item = await this.pending.get(id);
    if (!item) throw knowledgeError("not_found", "This pending draft is no longer available");
    this.checkRevision(item, expectedRevision);
    return item;
  }

  private checkRevision(item: PendingItem, expectedRevision?: number): void {
    if (expectedRevision !== undefined && item.revision !== expectedRevision) throw knowledgeError("conflict", "The draft revision changed. Reload and try again.");
  }

  private async rejectOnce(id: string, expectedRevision?: number): Promise<PendingItem> {
    await this.requirePending(id, expectedRevision);
    if (await this.repo.committedPending(id)) {
      await this.pending.remove(id);
      throw new Error("This draft was already saved to the knowledge layer. Refresh the review list.");
    }
    return this.pending.reject(id);
  }

  private async saveEdits(item: PendingItem, edits: PendingEdits): Promise<PendingItem> {
    // An invalid or fully masked replacement must not be mistaken for an explicit [].
    const clean = await this.redactFields({ ...item, ...edits });
    if (edits.keywords?.length && clean.keywords === undefined) clean.keywords = await this.redactKeywords(item.keywords);
    return this.pending.update(item.id, clean);
  }

  private async redactFields(fields: DraftContent): Promise<DraftContent> {
    const redact = (value: string) => this.raw.redact(value);
    const [title, body, name, project, tags, keywords] = await Promise.all([
      redact(fields.title), redact(fields.body),
      fields.name === undefined ? undefined : redact(fields.name),
      fields.project === undefined ? undefined : redact(fields.project),
      Promise.all(strings(fields.tags).map(redact)),
      this.redactKeywords(fields.keywords),
    ]);
    return {
      title: title.trim().slice(0, MAX_TITLE_CHARS),
      body: body.slice(0, MAX_BODY_CHARS),
      name: name?.trim() ? slugify(name, 40) : undefined,
      project: project?.trim().slice(0, 500),
      tags: cleanTags(tags),
      keywords,
    };
  }

  private async redactKeywords(keywords: string[] | undefined): Promise<string[] | undefined> {
    if (keywords === undefined) return undefined;
    if (keywords.length === 0) return [];
    const values = strings(keywords);
    const clean = new Map<string, string>();
    for (let start = 0; start < values.length && clean.size < MAX_KEYWORDS; start += MAX_KEYWORDS) {
      const masked = await Promise.all(values.slice(start, start + MAX_KEYWORDS).map((keyword) => this.raw.redact(keyword)));
      for (const keyword of masked) {
        if (keyword.includes("[已脱敏:")) continue;
        const display = keyword.replace(/\s+/g, " ").trim().slice(0, 120);
        const key = normalizeSearchText(display);
        if (key && !clean.has(key)) clean.set(key, display);
        if (clean.size === MAX_KEYWORDS) break;
      }
    }
    return clean.size > 0 ? [...clean.values()] : undefined;
  }

  /** Preserves real internal session IDs while still redacting untrusted strings. */
  private async sanitizeSources(sources: string[]): Promise<string[]> {
    return Promise.all(sources.map(async (source) => {
      const existing = await this.raw.getSession(source).catch(() => undefined);
      if (existing) return source;
      return this.raw.redact(source);
    }));
  }

  private async redactItem(item: PendingItem): Promise<PendingItem> {
    const [fields, sources, hosts, proposedBy] = await Promise.all([
      this.redactFields(item),
      this.sanitizeSources(item.sources),
      Promise.all(item.hosts.map((hostId) => this.raw.redact(hostId))),
      item.proposedBy === undefined ? undefined : this.raw.redact(item.proposedBy),
    ]);
    return {
      ...item,
      ...fields,
      sources: [...new Set(sources.filter(Boolean))].slice(0, 50),
      hosts: [...new Set(hosts.filter(Boolean))].slice(0, 50),
      ...(proposedBy === undefined ? {} : { proposedBy: proposedBy.slice(0, 200) }),
    };
  }

  private async redactItems(items: PendingItem[]): Promise<PendingItem[]> {
    const redacted: PendingItem[] = [];
    for (let index = 0; index < items.length; index += 16) {
      redacted.push(...await Promise.all(items.slice(index, index + 16).map((item) => this.redactItem(item))));
    }
    return redacted;
  }

  private async approveOnce(id: string, edits: PendingEdits, expectedRevision?: number): Promise<Approval> {
    let item = await this.requirePending(id);
    const recorded = await this.repo.committedPending(id);
    if (recorded) {
      await this.pending.remove(id);
      const { entry, ...outcome } = recorded;
      return { entry, outcome };
    }
    this.checkRevision(item, expectedRevision);
    const target = item.action === "update" && item.targetId ? await this.repo.get(item.targetId) : undefined;
    if (item.action === "update") {
      // Legacy drafts have no saved baseline. Accept only targets unchanged since the draft was made.
      const sameVersion = target && (item.targetUpdatedAt === undefined
        ? target.updated < item.createdAt : target.updated === item.targetUpdatedAt);
      if (!target || target.kind !== item.kind || !sameVersion) throw knowledgeError("conflict", "The target entry changed. Create a new draft.");
    }
    if (Object.keys(edits).length > 0) item = await this.saveEdits(item, edits);
    const draft = await this.entryFor(await this.redactItem(item), target);
    const isNew = !target;
    const kind = item.kind === "skill" ? "skill" : "lesson";
    const message = (final: KnowledgeEntry) => `${isNew ? "Add" : "Update"} ${kind}: ${item.kind === "skill" ? final.name : final.title}`;
    const { entry, ...outcome } = await this.repo.writeEntry(draft, message, { newId: isNew, push: false, pendingId: id, expectedUpdatedAt: target?.updated });
    await this.pending.remove(id);
    return { entry, outcome };
  }

  private async entryFor(item: PendingItem, target: KnowledgeEntry | undefined): Promise<KnowledgeEntry> {
    const now = target ? Math.max(this.now(), target.updated + 1) : this.now();
    const skill = item.kind === "skill";
    const project = item.project ?? target?.project;
    const name = skill ? target?.name ?? target?.id.slice("skills/".length) ?? slugify(item.name || item.title, 40) : undefined;
    const id = target?.id ?? (skill ? `skills/${name}` : `experience/${projectSegment(project)}/${slugify(item.title)}`);
    const keywords = item.keywords?.length ? [...item.keywords, ...(target?.keywords ?? [])] : item.keywords ?? target?.keywords;
    const fields = await this.redactFields({
      ...item,
      project,
      name,
      tags: item.tags.length ? item.tags : target?.tags ?? [],
      keywords,
    });
    const publishedSources = await Promise.all([...new Set([...(target?.sources ?? []), ...item.sources])].map((source) => this.raw.redact(source)));
    return {
      ...target,
      ...fields,
      id,
      kind: item.kind,
      path: target?.path ?? (skill ? `${id}/SKILL.md` : `${id}.md`),
      project: fields.project || undefined,
      description: skill ? fields.title : undefined,
      hosts: [...new Set([...(target?.hosts ?? []), ...item.hosts])],
      sources: [...new Set(publishedSources.filter(Boolean))].slice(0, 50),
      signature: item.signature ?? target?.signature,
      proposedBy: item.proposedBy ?? target?.proposedBy,
      status: "active",
      created: target?.created ?? now,
      updated: now,
    };
  }
}
