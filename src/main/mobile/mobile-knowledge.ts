import { z } from "zod";
import { type EntryKind, isSafeEntryId } from "../../../plugins/knowledge/src/knowledge/entries";
import { ACTIVITY_REDACTED } from "../../shared/activity";
import { hasUnsafeText } from "../../shared/bot-text-scan";
import { PluginCallError } from "../../shared/plugins/plugin-protocol";
import { createMobileTextRedactor } from "./mobile-credential-text";

export interface MobileKnowledgeStatus {
  available: boolean;
  pluginEnabled: boolean;
  workerRunning: boolean;
  pendingCount: number;
  entryCount: number;
  lastReportAt: string | null;
  reason: string | null;
}

export interface MobileKnowledgeEntry {
  id: string;
  title: string;
  kind: EntryKind;
  summary: string;
  body?: string;
  status: string;
  tags: string[];
  updatedAt?: string;
  source?: string;
  revision?: number;
}

export interface MobileKnowledgeReport {
  ok: boolean;
  title?: string;
  summary?: string;
  generatedAt?: string;
}

const draftPrefix = "draft:";
const draftId = /^(?:draft:)?[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/u;
const searchInput = z.strictObject({
  query: z.string().max(200).refine((query) => query.trim().length > 0 && !hasUnsafeText(query)).transform((query) => query.trim()),
  includeDrafts: z.boolean().default(false),
  limit: z.number().int().min(1).max(50).default(25),
});
const reviewInput = z.strictObject({
  id: z.string().max(200).regex(draftId),
  decision: z.enum(["approve", "reject"]),
  expectedRevision: z.number().int().nonnegative(),
});
const entryInput = z.strictObject({ id: z.string().refine(isPublicEntryId) });
const reportRange = z.enum(["1d", "7d"]);
const reportInput = z.strictObject({ range: reportRange.optional() }).optional();

type MaybePromise<T> = T | Promise<T>;
type Redact = ReturnType<typeof createMobileTextRedactor>;

export interface MobileKnowledgeDependencies {
  /** An idle worker may still be available because the plugin host can start it on demand. */
  getStatus(): MaybePromise<MobileKnowledgeStatus | null | undefined>;
  canRequest?(): boolean;
  getEntry(id: string): MaybePromise<MobileKnowledgeEntry>;
  listPending(): MaybePromise<readonly MobileKnowledgeEntry[]>;
  /** Map structured worker results to entries, using status "pending" for draft hits. */
  searchEntries(input: z.infer<typeof searchInput>): MaybePromise<readonly MobileKnowledgeEntry[]>;
  /** Receives the queue ID used by pending.approve and pending.reject. */
  reviewEntry(input: z.infer<typeof reviewInput>): MaybePromise<{ status: string }>;
  generateReport(range?: z.infer<typeof reportRange>): MaybePromise<MobileKnowledgeReport>;
  getProviderSecrets?(): MaybePromise<readonly string[]>;
}

const unavailableReason = "Knowledge base is unavailable.";

function parseInput<T>(schema: z.ZodType<T>, input: unknown, message: string): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new Error(message);
  return result.data;
}

function isAvailable(status: MobileKnowledgeStatus | null | undefined): boolean {
  return status?.pluginEnabled === true && status.available === true;
}

function isPublicEntryId(id: string): boolean {
  return (id.length <= 200 && draftId.test(id) || isSafeEntryId(id)) && !id.includes("%") && !hasUnsafeText(id);
}

function redactEntry(entry: MobileKnowledgeEntry, redact: Redact): MobileKnowledgeEntry[] {
  const { id, title, kind, summary, body, status, tags, updatedAt, source, revision } = entry;
  // Drafts use queue IDs. Saved entries use repo-relative IDs, including CJK slugs.
  if (!isPublicEntryId(id) || redact(id) !== id || redact(kind) !== kind) return [];
  return [{
    id, title: redact(title), kind, summary: redact(summary), status: redact(status), tags: tags.map(redact),
    ...(body === undefined ? {} : { body: redact(body) }),
    ...(updatedAt === undefined ? {} : { updatedAt: redact(updatedAt) }),
    ...(source === undefined ? {} : { source: redact(source) }),
    ...(revision !== undefined && Number.isSafeInteger(revision) && revision >= 0 ? { revision } : {}),
  }];
}

export function createMobileKnowledgeHandlers(deps: MobileKnowledgeDependencies) {
  async function readStatus() {
    try {
      return await deps.getStatus();
    } catch {
      return undefined;
    }
  }

  async function canRequest(): Promise<boolean> {
    try {
      return deps.canRequest?.() ?? isAvailable(await readStatus());
    } catch {
      return false;
    }
  }

  const getRedactor = async (): Promise<Redact> => {
    const redact = createMobileTextRedactor(await deps.getProviderSecrets?.());
    return (value) => redact(value.replace(/\r\n/gu, "\n")).split("\n")
      .map((line) => hasUnsafeText(line.replaceAll("\t", "")) ? ACTIVITY_REDACTED : line)
      .join("\n");
  };

  async function status(): Promise<MobileKnowledgeStatus> {
    const snapshot = await readStatus();
    const pluginEnabled = snapshot?.pluginEnabled === true;
    const workerRunning = snapshot?.workerRunning === true;
    const unavailable = {
      available: false, pluginEnabled, workerRunning, pendingCount: 0, entryCount: 0, lastReportAt: null, reason: unavailableReason,
    };
    if (!snapshot) return unavailable;

    try {
      const redact = await getRedactor();
      if (!isAvailable(snapshot)) {
        const reason = snapshot.reason || (pluginEnabled ? unavailableReason : "Knowledge base plugin is disabled.");
        return { ...unavailable, reason: redact(reason) };
      }
      return {
        available: true, pluginEnabled, workerRunning, pendingCount: snapshot.pendingCount, entryCount: snapshot.entryCount,
        lastReportAt: snapshot.lastReportAt === null ? null : redact(snapshot.lastReportAt),
        reason: snapshot.reason === null ? null : redact(snapshot.reason),
      };
    } catch {
      return unavailable;
    }
  }

  async function readEntries(load: () => MaybePromise<readonly MobileKnowledgeEntry[]>, errorMessage: string) {
    if (!await canRequest()) return { entries: [] };
    try {
      const redact = await getRedactor();
      return { entries: (await load()).flatMap((entry) => redactEntry(entry, redact)) };
    } catch (error) {
      if (error instanceof PluginCallError && error.code === "unavailable") return { entries: [] };
      throw new Error(errorMessage);
    }
  }

  function pending(): Promise<{ entries: MobileKnowledgeEntry[] }> {
    return readEntries(() => deps.listPending(), "Could not load pending knowledge drafts.");
  }

  async function search(input: unknown): Promise<{ entries: MobileKnowledgeEntry[] }> {
    const request = parseInput(searchInput, input, "Invalid knowledge search request.");
    const { entries } = await readEntries(async () => {
      const hits = await deps.searchEntries(request);
      return hits.filter((entry) => request.includeDrafts || (entry.status !== "pending" && !entry.id.startsWith(draftPrefix)));
    }, "Could not search the knowledge base.");
    return { entries: entries.slice(0, request.limit) };
  }

  async function entry(input: unknown): Promise<MobileKnowledgeEntry> {
    const { id } = parseInput(entryInput, input, "Invalid knowledge entry request.");
    if (!await canRequest()) throw new Error(unavailableReason);
    try {
      const redact = await getRedactor();
      if (redact(id) === id) {
        const [result] = redactEntry(await deps.getEntry(id), redact);
        if (result) return result;
      }
    } catch (error) {
      if (error instanceof PluginCallError && error.code === "unavailable") throw new Error(unavailableReason);
    }
    throw new Error("Could not load the knowledge entry.");
  }

  async function review(input: unknown): Promise<{ ok: true; id: string; status: string }> {
    const request = parseInput(reviewInput, input, "Invalid knowledge review request.");
    if (!await canRequest()) throw new Error(unavailableReason);
    const redact = await getRedactor().catch(() => { throw new Error(unavailableReason); });
    if (redact(request.id) !== request.id) throw new Error("Invalid knowledge review request.");

    try {
      const id = request.id.startsWith(draftPrefix) ? request.id.slice(draftPrefix.length) : request.id;
      const result = await deps.reviewEntry({ ...request, id });
      return { ok: true, id: request.id, status: redact(result.status) };
    } catch {
      throw new Error("Could not review the knowledge draft.");
    }
  }

  async function generateReport(input?: unknown): Promise<MobileKnowledgeReport> {
    const request = parseInput(reportInput, input, "Invalid work report request.");
    if (!await canRequest()) return { ok: false };
    try {
      const redact = await getRedactor();
      const { ok, title, summary, generatedAt } = await deps.generateReport(request?.range);
      return {
        ok,
        ...(title === undefined ? {} : { title: redact(title) }),
        ...(summary === undefined ? {} : { summary: redact(summary) }),
        ...(generatedAt === undefined ? {} : { generatedAt: redact(generatedAt) }),
      };
    } catch {
      return { ok: false };
    }
  }

  return { status, pending, search, entry, review, generateReport };
}
