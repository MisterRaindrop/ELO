import { z } from "zod";
import { sessionAgent } from "../../shared/activity-session";
import type { SessionRecord } from "../../shared/contracts";
import type { HostSessionMetaEntryV1 as Entry, HostSessionMetaV1 as Meta } from "../../shared/uplink/contracts";
import { createMobileTextRedactor } from "../mobile/mobile-credential-text";

export const HOST_META_LIMIT = 2 * 1024 * 1024;
const timestamp = z.iso.datetime({ offset: true });
const entrySchema = z.object({
  title: z.string().optional(),
  titleSource: z.enum(["custom", "native", "llm", "rule"]).optional(),
  titleLocked: z.boolean().optional(),
  summary: z.string().optional(),
  progress: z.string().optional(),
  summarySource: z.enum(["llm", "rule"]).optional(),
  summaryLanguage: z.enum(["zh", "en"]).optional(),
  contentHash: z.string().optional(),
  archived: z.boolean().optional(),
  archivedAt: timestamp.nullish(),
  readEventId: z.string().nullish(),
  readAt: timestamp.nullish(),
  updatedAt: timestamp,
});
const metaSchema = z.object({
  v: z.literal(1), hostId: z.string(), updatedAt: timestamp, entries: z.record(z.string(), entrySchema),
});

const defaultRedactor = createMobileTextRedactor();
const unsafe = /[\p{Cc}\p{Cf}\u2028\u2029]|(?:^|\s)(?:ssh-(?:rsa|ed25519|dss)|ecdsa-sha2-\S+)\s|(?:^|\s)[A-Z_][A-Z0-9_]*=|(?:^|\s)(?:user|assistant|system|developer):\s|["'](?:role|messages|transcript|apiKey|password|secret|token)["']\s*:|--(?:password|token|api-key)\s+\S|\bsk-[\w-]+/iu;

function safeText(value: string | undefined, max: number, redact = defaultRedactor): string | undefined {
  if (!value || value.length > 4096 || unsafe.test(value) || redact(value) !== value) return;
  return [...value.trim()].slice(0, max).join("") || undefined;
}

export function hostSessionConversationKey(
  session: SessionRecord & { conversationId?: string; agentSessionID?: string },
  nativeId = session.agentSessionID ?? session.conversationId,
): string | undefined {
  const agent = sessionAgent(session);
  const id = nativeId?.trim();
  if (id && (agent === "claude" || agent === "codex" || agent === "antigravity")) {
    return id.length <= 512 && !/\s/u.test(id) && safeText(id, 512) === id ? `${agent}:${id}` : undefined;
  }
  const remote = session.remoteSessionId?.trim();
  if (!remote || remote.length > 512 || safeText(remote, 512) !== remote) return;
  return `${session.provider === "moshi" ? "daemon" : "tmux"}:${remote}`;
}

/** Whitelist both downloaded and outgoing fields. Dropping unsafe titles must never become a rename-clear. */
export function sanitizeHostSessionMeta(input: unknown, hostId: string, secrets: readonly string[] = []): Meta {
  const meta = metaSchema.parse(input);
  if (meta.hostId !== hostId) throw new Error("Wrong session metadata host");
  const redact = createMobileTextRedactor(secrets);
  const entries: Meta["entries"] = {};
  for (const key of Object.keys(meta.entries).sort()) {
    if (!/^(?:claude|codex|antigravity|daemon|tmux):.+$/u.test(key) || safeText(key, 530, redact) !== key) continue;
    const entry = meta.entries[key];
    if (entry.title) {
      const title = safeText(entry.title, 80, redact);
      if (title) entry.title = title;
      else {
        delete entry.title;
        delete entry.titleSource;
        delete entry.titleLocked;
      }
    }
    for (const field of ["summary", "progress"] as const) {
      const value = safeText(entry[field], field === "summary" ? 512 : 100, redact);
      if (value) entry[field] = value;
      else delete entry[field];
    }
    if (entry.contentHash && (!/^[\w:-]{1,128}$/u.test(entry.contentHash) || !safeText(entry.contentHash, 128, redact))) {
      delete entry.contentHash;
    }
    if (entry.readEventId && (entry.readEventId.includes("s:[") || safeText(entry.readEventId, 512, redact) !== entry.readEventId)) {
      delete entry.readEventId;
    }
    entries[key] = entry;
  }
  return { ...meta, entries };
}

function latest(a: string, b: string) {
  return Date.parse(a) > Date.parse(b) ? a : b;
}

/** Match Core's size policy. Only evict archived entries when the actual encoded bytes exceed the cap. */
export function boundHostSessionMeta(meta: Meta): Meta {
  let size = Buffer.byteLength(JSON.stringify(meta));
  if (size <= HOST_META_LIMIT) return meta;
  const entries = { ...meta.entries };
  const archived = Object.entries(entries).filter(([, e]) => e.archived)
    .sort(([, a], [, b]) => Date.parse(a.archivedAt ?? a.updatedAt) - Date.parse(b.archivedAt ?? b.updatedAt));
  let count = Object.keys(entries).length;
  for (const [key, value] of archived) {
    delete entries[key];
    size -= Buffer.byteLength(JSON.stringify({ [key]: value })) - 2 + (--count ? 1 : 0);
    if (size <= HOST_META_LIMIT) return { ...meta, entries };
  }
  throw new Error("Session metadata size limit reached");
}

function chooseTitle(a: Entry, b: Entry, sameContent: boolean) {
  const cleared = (e: Entry) => !e.title && (e.titleLocked === false || e.titleSource === "custom");
  const newer = Date.parse(a.updatedAt) > Date.parse(b.updatedAt) ? a : b;
  if (cleared(a) || cleared(b)) {
    if (!a.title && !cleared(a)) return b;
    if (!b.title && !cleared(b)) return a;
    return newer;
  }
  if (a.titleSource === "custom" && b.titleSource === "custom") return newer;
  if (a.titleSource === "custom") return a;
  if (b.titleSource === "custom") return b;
  if (!a.title) return b;
  if (!b.title) return a;
  if (b.titleSource === "llm" && (sameContent || a.titleSource === "rule")) return b;
  if (a.titleSource === "llm" && b.titleSource === "rule") return a;
  return newer;
}

function chooseSummary(a: Entry, b: Entry, sameContent: boolean) {
  if (!a.summary && !a.progress) return b;
  if (!b.summary && !b.progress) return a;
  if (b.summarySource === "llm" && (sameContent || a.summarySource !== "llm")) return b;
  if (a.summarySource === "llm" && b.summarySource !== "llm") return a;
  return Date.parse(a.updatedAt) > Date.parse(b.updatedAt) ? a : b;
}

function chooseMark(a: Entry, b: Entry, field: "archivedAt" | "readAt") {
  const has = (entry: Entry) => entry[field] !== undefined ||
    (field === "archivedAt" ? entry.archived !== undefined : entry.readEventId !== undefined);
  if (!has(a)) return b;
  if (!has(b)) return a;
  return Date.parse(a[field] ?? a.updatedAt) > Date.parse(b[field] ?? b.updatedAt) ? a : b;
}

// Desktop has independent caches. Preserve their individual clocks until we
// have resolved conflicts against the single entry timestamp on the wire.
export interface LocalEditTimes {
  title?: string;
  summary?: string;
  marks?: string;
}

/** Remote is the stable tie breaker. Select each group together so a read cannot replace a rename. */
export function mergeMetaEntry(local: Entry, remote: Entry, times?: LocalEditTimes): Entry {
  const same = Boolean(local.contentHash && local.contentHash === remote.contentHash);
  const at = (updatedAt?: string) => updatedAt ? { ...local, updatedAt } : local;
  const titleEntry = chooseTitle(at(times?.title), remote, same);
  const { title, titleSource, titleLocked } = titleEntry;
  const summaryEntry = chooseSummary(at(times?.summary), remote, same);
  const { summary, progress, summarySource, summaryLanguage } = summaryEntry;
  const { archived, archivedAt } = chooseMark(at(times?.marks), remote, "archivedAt");
  const { readAt, readEventId } = chooseMark(at(times?.marks), remote, "readAt");
  const contentHash = summary || progress ? summaryEntry.contentHash : titleEntry.contentHash ?? remote.contentHash ?? local.contentHash;
  const merged: Entry = {
    title, titleSource, titleLocked, summary, progress, summarySource, summaryLanguage, contentHash,
    archived, archivedAt, readEventId, readAt, updatedAt: latest(local.updatedAt, remote.updatedAt),
  };
  for (const key of Object.keys(merged) as (keyof Entry)[]) if (merged[key] === undefined) delete merged[key];
  return merged;
}

export function mergeHostSessionMeta(local: Meta, remote: Meta, times?: ReadonlyMap<string, LocalEditTimes>): Meta {
  if (local.hostId !== remote.hostId) throw new Error("Wrong session metadata host");
  const entries: Meta["entries"] = {};
  let updatedAt = latest(local.updatedAt, remote.updatedAt);
  for (const key of [...new Set([...Object.keys(local.entries), ...Object.keys(remote.entries)])].sort()) {
    const a = local.entries[key];
    const b = remote.entries[key];
    const entry = a && b ? mergeMetaEntry(a, b, times?.get(key)) : { ...(a ?? b) };
    entries[key] = entry;
    updatedAt = latest(updatedAt, entry.updatedAt);
  }
  return { v: 1, hostId: local.hostId, updatedAt, entries };
}
