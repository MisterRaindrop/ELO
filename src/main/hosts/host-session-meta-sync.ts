import { createHash } from "node:crypto";
import type { HostSnapshot } from "../../shared/contracts";
import type { HostBinding, HostSessionMetaEntryV1, HostSessionMetaV1 } from "../../shared/uplink/contracts";
import type { ActivityInboxService } from "../activity/ActivityInboxService";
import type { ActivityAiSummaryService } from "../activity/activity-ai-summary";
import type { SessionTitleService } from "../activity/session-title-service";
import { BoundHostSync, type HostSyncTransport } from "./bound-host-sync";
import {
  boundHostSessionMeta, HOST_META_LIMIT, hostSessionConversationKey, mergeHostSessionMeta, mergeMetaEntry,
  sanitizeHostSessionMeta, type LocalEditTimes,
} from "./host-session-meta";
import { wireId } from "./host-uplink-store";

export type { HostSessionMetaEntryV1, HostSessionMetaV1 } from "../../shared/uplink/contracts";
export { hostSessionConversationKey, mergeHostSessionMeta } from "./host-session-meta";

const statePath = `set -eu
umask 077
dir="$HOME/.moshi/state"
file="$dir/host-session-meta.json"
test ! -L "$HOME/.moshi" && test ! -L "$dir" && test ! -L "$file" || exit 1`;

export const readHostSessionMetaScript = `${statePath}
if test -e "$file"; then
  test -f "$file" && test -s "$file" || exit 1
  test "$(wc -c < "$file")" -le ${HOST_META_LIMIT}
  head -c ${HOST_META_LIMIT + 1} "$file"
fi`;

// Compare the actual bytes that were read, including whitespace. A concurrent phone
// edit or Core summarization should result in another pull, never an unconditional overwrite.
export const writeHostSessionMetaScript = `${statePath}
mkdir -p "$dir"
chmod 0700 "$dir"
tmp=$(mktemp "$dir/.host-session-meta.XXXXXXXX")
trap 'rm -f "$tmp"' EXIT
cat > "$tmp"
test "$1" -le ${HOST_META_LIMIT} && test "$(wc -c < "$tmp")" -eq "$1" || exit 1
chmod 0600 "$tmp"
actual=missing
if test -e "$file"; then
  test -f "$file" && test "$(wc -c < "$file")" -le ${HOST_META_LIMIT} || exit 1
  if command -v sha256sum >/dev/null 2>&1; then actual=$(sha256sum < "$file")
  else actual=$(shasum -a 256 < "$file"); fi
  actual=\${actual%% *}
fi
if test "$actual" != "$2"; then printf changed; exit 0; fi
mv -f "$tmp" "$file"`;

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const epoch = new Date(0).toISOString();

export interface SessionMetaServices {
  titles: Pick<SessionTitleService, "getSnapshot" | "peekConversationId" | "hostTitle" | "importHostTitle">;
  summaries: Pick<ActivityAiSummaryService, "loadCachedSummaries" | "hostSummary" | "importHostSummary">;
  inbox: Pick<ActivityInboxService, "hostSessionMarks" | "importHostMarks">;
  redactionSecrets?(): Promise<readonly string[]>;
}

interface SessionContext {
  sessionId: string;
  key: string;
  conversationId?: string;
  eventId?: string;
}

export class HostSessionMetaSync extends BoundHostSync {
  private readonly prepared = new Map<string, Map<string, SessionContext>>();
  private readonly resolving = new Map<string, Pick<SessionContext, "conversationId" | "eventId">>();

  constructor(transport: HostSyncTransport, private readonly services: SessionMetaServices) {
    super(transport);
  }

  reconnect(hostId?: string) {
    if (hostId) this.prepared.delete(hostId);
    else this.prepared.clear();
    this.schedule(hostId);
  }

  /** Title probes and preview warming join the first pull, before spending an LLM request. */
  async prepare(sessionId: string, conversationId?: string, eventId?: string) {
    if (!this.transport.available()) return;
    const entry = this.transport.snapshot()?.hosts.find(({ sessions }) => sessions.some((s) => s.id === sessionId));
    if (entry?.runtimeState !== "online" || !this.transport.store.getCachedUplinkHostId(entry.host.id)) return;
    const session = entry.sessions.find((s) => s.id === sessionId);
    if (!session || session.cloud || session.hostId !== entry.host.id) return;
    const native = conversationId && !/^[a-f0-9]{64}$/u.test(conversationId)
      ? conversationId : this.services.titles.peekConversationId(sessionId);
    const key = hostSessionConversationKey(session, native);
    const id = entry.host.id;
    const ready = this.prepared.get(id)?.get(sessionId);
    if (!key || (ready?.key === key && (!eventId || ready.eventId === eventId))) return;
    const request = { conversationId: native, eventId: eventId ?? this.resolving.get(sessionId)?.eventId };
    this.resolving.set(sessionId, request);
    try {
      await this.flush(id);
      // A probe can discover the native ID or event after the in-flight pull collected its keys.
      const prepared = this.prepared.get(id)?.get(sessionId);
      if (prepared && (prepared.key !== key || (eventId && !prepared.eventId))) await this.flush(id);
    } finally {
      if (this.resolving.get(sessionId) === request) this.resolving.delete(sessionId);
    }
  }

  protected async sync({ host }: HostSnapshot, binding: HostBinding, current: () => boolean) {
    const { titles, summaries, inbox } = this.services;
    const hostId = wireId(binding.uplinkHostId);
    await Promise.all([titles.getSnapshot(), summaries.loadCachedSummaries()]);
    if (!current()) return;
    const remote = await this.transport.connect(host, binding, current);
    for (let attempt = 0; attempt < 3 && current(); attempt++) {
      const raw = await remote.run(["sh", "-c", readHostSessionMetaScript, "read-host-session-meta"], "", HOST_META_LIMIT);
      if (!current() || Buffer.byteLength(raw) > HOST_META_LIMIT) return;
      const empty: HostSessionMetaV1 = { v: 1, hostId, entries: {}, updatedAt: epoch };
      const pulled = raw ? sanitizeHostSessionMeta(JSON.parse(raw), hostId) : empty;
      const marks = await inbox.hostSessionMarks(host.id);
      const snapshot = this.transport.snapshot();
      if (!snapshot || !current()) return;
      const sessions = snapshot.hosts.find((e) => e.host.id === host.id)?.sessions ?? [];
      const others = new Set(snapshot.hosts.filter((e) => e.host.id !== host.id).flatMap((e) => e.sessions.map((s) => s.id)));
      const local: HostSessionMetaV1 = { ...empty, entries: {} };
      const contexts = new Map<string, SessionContext>();
      const times = new Map<string, LocalEditTimes>();
      for (const session of sessions) {
        const sessionId = session.id;
        if (session.hostId !== host.id || others.has(sessionId) || session.cloud) continue;
        const known = titles.peekConversationId(sessionId);
        const request = this.resolving.get(sessionId);
        const conversationId = request?.conversationId ?? known;
        const key = hostSessionConversationKey(session, conversationId);
        if (!key) continue;
        const inboxState = marks.get(sessionId);
        const context = { sessionId, key, conversationId, eventId: inboxState?.eventId ?? request?.eventId };
        contexts.set(sessionId, context);
        const switching = known && conversationId !== known;
        const title = switching ? undefined : titles.hostTitle(sessionId);
        const summary = summaries.hostSummary({ ...context, language: snapshot.language });
        const edit = switching ? undefined : inboxState?.marks;
        if (!title && !summary && !edit) continue;
        const updatedAt = new Date(Math.max(...[title, summary, edit].map((item) => item ? Date.parse(item.updatedAt) : 0))).toISOString();
        const value = { ...title, ...summary, ...edit, updatedAt };
        const previous = local.entries[key];
        local.entries[key] = previous ? mergeMetaEntry(previous, value) : value;
        times.set(key, { title: title?.updatedAt, summary: summary?.updatedAt, marks: edit?.updatedAt });
      }

      const merge = (secrets?: readonly string[]) => {
        const safe = sanitizeHostSessionMeta(local, hostId, secrets);
        return sanitizeHostSessionMeta(mergeHostSessionMeta(safe, pulled, times), hostId, secrets);
      };
      const merged = merge();
      // Ignore file-level timestamps and property ordering when no entry changed.
      const remoteHash = digest(JSON.stringify(pulled.entries));
      if (digest(JSON.stringify(merged.entries)) !== remoteHash) {
        try {
          // Check opaque provider keys before transfer. No Keychain access on a read-only pull.
          const safe = this.services.redactionSecrets ? merge(await this.services.redactionSecrets()) : merged;
          const outbound = boundHostSessionMeta(safe);
          if (!current()) return;
          if (digest(JSON.stringify(outbound.entries)) !== remoteHash) {
            const json = JSON.stringify(outbound);
            const result = await remote.run(["sh", "-c", writeHostSessionMetaScript, "write-host-session-meta",
              String(Buffer.byteLength(json)), raw ? digest(raw) : "missing"], json);
            if (result === "changed") continue;
          }
        } catch {
          // Still use the successful pull when the host is read-only, over quota, or Keychain is locked.
          // Local edits remain in their owning services for the next reconciliation.
        }
      }

      const imported = new Map<string, HostSessionMetaEntryV1>();
      for (const [id, context] of contexts) {
        if (!current()) return;
        const { key } = context;
        const source = pulled.entries[key];
        const meta = merged.entries[key];
        if (!source || !meta) continue;
        if (source.title === meta.title && source.titleSource === meta.titleSource &&
            (source.title || source.titleLocked === false || source.titleSource === "custom")) {
          await titles.importHostTitle(id, { ...meta, updatedAt: source.updatedAt }, context.conversationId);
        }
        if ((source.summarySource === "llm" && source.summary === meta.summary && source.progress === meta.progress) ||
            (source.titleSource === "llm" && source.title === meta.title)) {
          await summaries.importHostSummary({ ...context, language: snapshot.language }, meta);
        }
        if (source.archived !== undefined || source.readAt !== undefined) imported.set(id, meta);
      }
      if (!current()) return;
      if (imported.size) await inbox.importHostMarks(host.id, imported);
      this.prepared.set(host.id, contexts);
      return;
    }
  }
}
