import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import type { Language, SessionRecord, SessionRuntimeState } from "../../shared/contracts";
import type { HostSessionMetaEntryV1 } from "../../shared/uplink/contracts";
import { withTerminalActivity } from "../../shared/session-turn-state";
import {
  activityAttentionCount, activityCanArchive, activityCanUnarchive, activityEventId, activityInHostScope, activitySearchText,
  applyActivityMarks, buildActivityThreads, groupActivityByShelf, inboxPriorityRank, noActivityMarks,
  normalizeActivityMarks, reconcileActivityMarks,
  type ActivityEventRef, type ActivityMarks, type ActivityMarksUpdate, type ActivitySources,
  type ActivityTerminalObservations, type ActivityThread, type InboxMarkAction,
} from "../../shared/activity-inbox";
import type { ActivityAiSummaryService } from "./activity-ai-summary";

type InboxSources = Omit<ActivitySources, "marks" | "now" | "notes" | "unreadCompleted" | "completions">;
type InboxThreads = { threads: ActivityThread[]; language: Language };
type PeekAiSummary = ActivityAiSummaryService["peekCached"];
type PeekAiTitle = ActivityAiSummaryService["peekTitle"];
type PeekSessionTitle = (sessionId: string) => string | undefined;
type SessionMarks = Pick<HostSessionMetaEntryV1, "archived" | "archivedAt" | "readAt" | "readEventId" | "updatedAt">;
type InboxSummary = {
  summaryTitle?: string;
  summaryText?: string;
  summaryProgress?: string;
  summarySource?: "llm" | "rule";
};
type InboxSession = SessionRecord & {
  model?: string;
  gitBranch?: string;
  programStatus?: { model?: string };
  hookState?: { model?: string };
};
const sourcesForThread = {
  session: "session", chat: "structured_chat", "daily-chat": "daily_chat", bot: "bot", access: "connector_access",
} as const;
const publicStates = {
  waiting: "waiting", working: "running", failed: "failed", done: "completed", interrupted: "interrupted", idle: "idle", unknown: "unknown",
} as const;

const noObservations: ActivityTerminalObservations = { completions: {}, unreadCompleted: [], runtimes: {} };
const actions = new Set<InboxMarkAction>(["markRead", "markUnread", "markAllRead", "archive", "unarchive", "archiveAll"]);
const runtimeStates = new Set(["unknown", "ready", "connecting", "working", "idle", "completed", "waiting", "failed", "disconnected", "unavailable"]);
const aiSummaryAgents = new Set(["claude", "codex", "antigravity"]);
const MAX_WARMED_EVENTS = 500;
const MAX_WARM_PER_PASS = 8;
const WARM_RETRY_COOLDOWN_MS = 60_000;

function eventRef(value: unknown): ActivityEventRef {
  const ref = value as Partial<ActivityEventRef> | null;
  if (!ref || typeof ref.threadKey !== "string" || !ref.threadKey || ref.threadKey.length > 512
    || typeof ref.eventId !== "string" || ref.eventId.length > 65_536) throw new Error("Invalid Inbox event reference");
  return { threadKey: ref.threadKey, eventId: ref.eventId };
}

function migrateMarks(existing: ActivityMarks, incoming: ActivityMarks, edited: ReadonlySet<string>): ActivityMarks {
  // Baselines created by background observation do not take precedence over
  // legacy marks. Actual user edits, including removals, do.
  const replace = new Set([...Object.keys(incoming.reads), ...Object.keys(incoming.unread), ...Object.keys(incoming.settled ?? {})]
    .filter((key) => !edited.has(key)));
  const merge = <T>(before?: Readonly<Record<string, T>>, legacy?: Readonly<Record<string, T>>) => Object.fromEntries([
    ...Object.entries(before ?? {}).filter(([key]) => !replace.has(key)),
    ...Object.entries(legacy ?? {}).filter(([key]) => replace.has(key)),
  ]);
  return normalizeActivityMarks({
    reads: merge(existing.reads, incoming.reads),
    readAt: merge(existing.readAt, incoming.readAt),
    unread: merge(existing.unread, incoming.unread),
    settled: merge(existing.settled, incoming.settled),
  });
}

function publicItem(
  thread: ActivityThread,
  language: Language,
  peekSessionTitle?: PeekSessionTitle,
  peekAiSummary?: PeekAiSummary,
  peekAiTitle?: PeekAiTitle,
  botDirectConversationId?: (botId: string) => string | undefined,
) {
  const { key, shelf, title, detail, at, unread, bell, settled, row, chat, request } = thread;
  const session = thread.session as InboxSession | undefined;
  const titleKey = thread.kind === "session" ? session?.id
    : thread.kind === "chat" && chat ? `chat:${chat.id}` : undefined;
  const canonicalTitle = titleKey ? peekSessionTitle?.(titleKey)?.trim() || undefined : undefined;
  // The desktop preview uses the thread event and omits it for eventless threads.
  const summary = titleKey && (thread.status === "done" || thread.status === "failed" || thread.status === "interrupted")
    ? peekAiSummary?.({ sessionId: titleKey, language, eventId: thread.event }) : undefined;
  const lockedTitle = !summary && titleKey && (thread.status === "working" || thread.status === "waiting")
    ? peekAiTitle?.({ sessionId: titleKey, language })?.trim() || undefined : undefined;
  const aiTitle = summary?.title?.trim() || lockedTitle;
  const summaryTitle = canonicalTitle ?? aiTitle;
  const summaryFields: InboxSummary = {
    ...(summaryTitle ? { summaryTitle } : {}),
    ...(summary?.summary ? { summaryText: summary.summary } : {}),
    ...(summary?.progress ? { summaryProgress: summary.progress } : {}),
    ...(summary ? { summarySource: "llm" } : {}),
  };
  const model = [session?.model, session?.programStatus?.model, session?.hookState?.model]
    .find((value) => typeof value === "string" && value.trim())?.trim();
  const branch = session?.gitBranch;
  const gitBranch = typeof branch === "string" && branch.trim() ? branch : session?.worktree?.branch;
  const canReviewDiff = thread.kind === "session" && Boolean(session && (thread.directoryPath || thread.directory || session.cwd))
    && ["done", "waiting", "failed", "working"].includes(thread.status);
  const permissionSeq = session?.hookState?.state === "waiting_permission"
    ? session.hookState.permissionSeq ?? session.hookState.seq : undefined;
  const canApprove = Boolean(request || row?.approvalId || permissionSeq !== undefined);
  return {
    threadKey: key, eventId: activityEventId(thread), bucket: shelf, source: sourcesForThread[thread.kind],
    hostId: thread.hostId, hostName: thread.hostName, sessionId: session?.id ?? row?.sessionId,
    chatId: chat?.id ?? thread.dailyChatId,
    botConversationId: row?.conversationId ?? (request ? botDirectConversationId?.(request.botId) : undefined),
    accessRequestId: request?.id, executionId: row?.executionId, approvalId: row?.approvalId, itemUid: row?.itemUid,
    title, detail, directory: thread.directoryPath, agentType: thread.agent, state: publicStates[thread.status],
    ...summaryFields,
    ...(model ? { model } : {}),
    ...(gitBranch ? { gitBranch } : {}),
    canReviewDiff,
    waitingKind: thread.waitingKind === "approval" ? "permission" : thread.waitingKind === "generic" ? "waiting" : thread.waitingKind,
    searchText: [
      activitySearchText(thread, language), summaryTitle?.toLowerCase(),
      aiTitle !== summaryTitle ? aiTitle?.toLowerCase() : undefined, summary?.summary?.toLowerCase(),
    ].filter(Boolean).join(" "),
    priority: shelf === "inbox" ? inboxPriorityRank(thread) : 0, timestamp: at,
    unread, bell, archived: settled, canApprove, permissionSeq,
    actions: ["open", unread || bell ? "markRead" : "markUnread",
      ...(activityCanArchive(thread) ? ["archive"] : []), ...(activityCanUnarchive(thread) ? ["unarchive"] : []),
      ...(canApprove ? ["approve", "deny"] : []),
    ],
  };
}

/** The marks file is committed before it is published to any device. */
export class ActivityInboxService {
  private marks = noActivityMarks;
  // Reconciliation creates automatic read/settled baselines. Only explicit edits
  // (including removals) take part in cross-device last-writer-wins comparisons.
  private sessionMarks = new Map<string, SessionMarks>();
  private loaded = false;
  private migrated = false;
  private preMigrationEdits = new Set<string>();
  private revision = 0;
  private waiting: Promise<unknown> = Promise.resolve();
  private observed: ActivityTerminalObservations = noObservations;
  private readonly phoneNotes = new Map<string, { cwd?: string; bell?: boolean; bellAt?: number }>();
  private readonly phoneStates = new Map<string, SessionRuntimeState>();
  private readonly phoneCompletions = new Map<string, number>();
  private readonly warmedEvents = new Set<string>();
  private readonly warmingEvents = new Set<string>();
  private readonly warmFailedAt = new Map<string, number>();
  private reconcileQueued = false;
  private publishTerminalChanges = false;
  private readonly file: string;

  constructor(private readonly options: {
    dataDirectory: string;
    sources: () => InboxSources | Promise<InboxSources>;
    publish: (update: ActivityMarksUpdate) => void;
    onSessionMarksChanged?: (hostId: string) => void;
    now?: () => number;
    loadCachedSummaries?: ActivityAiSummaryService["loadCachedSummaries"];
    peekSessionTitle?: PeekSessionTitle;
    peekAiSummary?: PeekAiSummary;
    peekAiTitle?: PeekAiTitle;
    isAiSummaryEnabled?: () => boolean;
    warmAiSummary?: (input: { hostId: string; sessionId: string; eventId: string; language: Language }) => Promise<unknown> | void;
    botDirectConversationId?: (botId: string) => string | undefined;
  }) {
    this.file = join(options.dataDirectory, "activity-inbox-marks.json");
  }

  desktopMarks(legacy: unknown) {
    return this.serial(async () => {
      if (!this.migrated && legacy !== undefined) {
        await this.commit(migrateMarks(this.marks, normalizeActivityMarks(legacy), this.preMigrationEdits), true);
      }
      return this.update();
    });
  }

  observeDesktop(value: unknown) {
    return this.serial(async () => {
      const input = value as Partial<ActivityTerminalObservations> | null;
      const entries = (record: unknown) => record && typeof record === "object" && !Array.isArray(record)
        ? Object.entries(record).slice(0, 10_000) : [];
      const next: ActivityTerminalObservations = {
        notes: Object.fromEntries(entries(input?.notes).flatMap(([id, raw]) => {
          const note = raw as NonNullable<ActivityTerminalObservations["notes"]>[string] | null;
          return note ? [[id, {
            ...(typeof note.cwd === "string" ? { cwd: note.cwd.slice(0, 4096) } : {}),
            ...(typeof note.bell === "boolean" ? { bell: note.bell } : {}),
            ...(Number.isSafeInteger(note.bellAt) ? { bellAt: note.bellAt } : {}),
          }]] : [];
        })),
        completions: Object.fromEntries(entries(input?.completions).filter(([, at]) => Number.isSafeInteger(at) && at > 0)),
        unreadCompleted: Array.isArray(input?.unreadCompleted) ? input.unreadCompleted.filter((id) => typeof id === "string").slice(0, 10_000) : [],
        runtimes: Object.fromEntries(entries(input?.runtimes).filter(([, state]) => runtimeStates.has(state))),
      };
      if (JSON.stringify(next) !== JSON.stringify(this.observed)) {
        for (const [id, runtime] of Object.entries(next.runtimes)) {
          if (runtime === this.observed.runtimes[id]) continue;
          if (runtime === "working" || (next.completions[id] ?? 0) > (this.phoneCompletions.get(id) ?? 0)) {
            this.phoneCompletions.delete(id);
            this.phoneStates.delete(id);
          }
        }
        this.observed = next;
        await this.threads();
        this.publish();
      }
      return this.update();
    });
  }

  terminalState(sessionId: string, state: SessionRuntimeState) {
    this.phoneStates.set(sessionId, state);
    if (state === "completed") this.phoneCompletions.set(sessionId, this.now());
    if (state === "working") this.phoneCompletions.delete(sessionId);
    this.sourceChanged(true);
  }

  terminalClosed(sessionId: string) {
    if (this.phoneStates.get(sessionId) !== "completed") this.phoneStates.delete(sessionId);
    this.sourceChanged(true);
  }

  terminalBell(sessionId: string) {
    const previous = this.phoneNotes.get(sessionId);
    this.phoneNotes.set(sessionId, { ...previous, bell: true, bellAt: Math.max(this.now(), (previous?.bellAt ?? 0) + 1) });
    this.sourceChanged(true);
  }

  sourceChanged(terminalChanged = false) {
    this.publishTerminalChanges ||= terminalChanged;
    if (this.reconcileQueued) return;
    this.reconcileQueued = true;
    void this.serial(async () => {
      this.reconcileQueued = false;
      await this.threads();
      if (this.publishTerminalChanges) {
        this.publishTerminalChanges = false;
        this.publish();
      }
    }).catch((error) => console.warn("Failed to update the Inbox", error));
  }

  snapshot() {
    return this.serial(async () => this.dto(await this.threads()));
  }

  action(input: unknown) {
    return this.serial(async () => {
      const sources = await this.apply(input, false);
      return this.dto(await this.threads(sources));
    });
  }

  desktopAction(input: unknown) {
    return this.serial(async () => {
      await this.apply(input, true);
      return this.update();
    });
  }

  hostSessionMarks(hostId: string) {
    return this.serial(async () => {
      const { threads } = await this.threads(undefined, false);
      const result = new Map<string, { eventId?: string; marks?: SessionMarks }>();
      for (const thread of threads) {
        if (thread.session?.hostId !== hostId) continue;
        result.set(thread.session.id, { eventId: thread.event, marks: this.sessionMarks.get(thread.key) });
      }
      return result;
    });
  }

  importHostMarks(hostId: string, incoming: ReadonlyMap<string, SessionMarks>) {
    return this.serial(async () => {
      const { threads } = await this.threads(undefined, false);
      const live = new Set(threads.map((thread) => thread.key));
      const edits = new Map(this.sessionMarks);
      let marks = this.marks;
      const changed: string[] = [];
      for (const thread of threads) {
        if (thread.session?.hostId !== hostId) continue;
        const meta = incoming.get(thread.session.id);
        if (!meta) continue;
        const { key } = thread;
        const previous = edits.get(key);
        const edit = { ...previous, updatedAt: meta.updatedAt };
        const archiveTime = Date.parse(meta.archivedAt ?? meta.updatedAt);
        const readTime = Date.parse(meta.readAt ?? meta.updatedAt);
        let modified = false;
        if (meta.archived !== undefined && (previous?.archived === undefined ||
            archiveTime > Date.parse(previous.archivedAt ?? previous.updatedAt))) {
          marks = applyActivityMarks(marks, meta.archived ? "archive" : "unarchive", [thread], archiveTime, live);
          edit.archived = meta.archived;
          edit.archivedAt = meta.archivedAt;
          modified = true;
        }
        // Core's event IDs differ from the Mac hook/pane IDs. Bind the read to
        // the current event locally, but retain the wire ID for the reverse trip.
        if (meta.readAt !== undefined && (previous?.readAt === undefined ||
            readTime > Date.parse(previous.readAt ?? previous.updatedAt))) {
          marks = applyActivityMarks(marks, meta.readAt ? "markRead" : "markUnread", [thread], readTime, live);
          edit.readEventId = meta.readEventId;
          edit.readAt = meta.readAt;
          modified = true;
        }
        if (modified) {
          changed.push(key);
          edits.set(key, edit);
        }
      }
      if (changed.length) await this.commit(marks, this.migrated, changed, edits);
    });
  }

  private async apply(input: unknown, desktop: boolean) {
    const value = input as { action?: InboxMarkAction | "acknowledge"; items?: unknown; hostId?: unknown } | null;
    const action = value?.action;
    if (!action || !(action === "acknowledge" ? desktop : actions.has(action))) throw new Error("Invalid Inbox action");
    const bulk = action === "markAllRead" || action === "archiveAll";
    const hostId = value.hostId;
    if (hostId !== undefined && (typeof hostId !== "string" || !hostId || hostId.length > 200)) throw new Error("Invalid host ID");
    const hasList = desktop || bulk;
    let refs: ActivityEventRef[] | undefined;
    if (!hasList) refs = [eventRef(input)];
    else if (value.items !== undefined) {
      if (!Array.isArray(value.items) || value.items.length > 10_000) throw new Error("Invalid Inbox event list");
      refs = value.items.map(eventRef);
    } else if (desktop) throw new Error("Missing Inbox events");

    const sources = await this.options.sources();
    const { threads } = await this.threads(sources);
    const scope = threads.filter((thread) => activityInHostScope(thread, hostId));
    const byKey = new Map(scope.map((thread) => [thread.key, thread]));
    const selected = refs
      ? refs.flatMap(({ threadKey, eventId }) => {
          const thread = byKey.get(threadKey);
          const matches = Boolean(
            thread && (activityEventId(thread) === eventId || (desktop && eventId === "" && thread.event === undefined)),
          );
          if (!matches) {
            // Desktop optimistic mark updates race with newly created or already-advanced sessions;
            // skip stale refs and return the authoritative marks update without throwing an IPC error.
            if (desktop) return [];
            throw new Error("The Inbox event has changed. Refresh and try again.");
          }
          return [thread!];
        })
      : scope;
    const eligible = selected.filter((thread) => {
      if (action === "archive" || action === "archiveAll") return activityCanArchive(thread);
      if (action === "unarchive") return activityCanUnarchive(thread);
      if (action === "markAllRead") return !thread.settled && (thread.unread || thread.bell);
      return true;
    });
    const now = this.now();
    const next = applyActivityMarks(this.marks, action, eligible, now, new Set(threads.map((thread) => thread.key)));
    if (next !== this.marks) {
      const edits = new Map(this.sessionMarks);
      const changedHosts = new Set<string>();
      const updatedAt = new Date(now).toISOString();
      for (const { session, key, event } of eligible) {
        if (!session || (action === "acknowledge" && next.reads[key] === this.marks.reads[key])) continue;
        const edit: SessionMarks = { ...edits.get(key), updatedAt };
        if (action === "archive" || action === "archiveAll" || action === "unarchive" || action === "markUnread") {
          edit.archived = action === "archive" || action === "archiveAll";
          edit.archivedAt = edit.archived ? updatedAt : null;
        }
        if (action !== "unarchive") {
          edit.readAt = action === "markUnread" ? null : updatedAt;
          // Child activity identifiers may embed entire messages.
          edit.readEventId = action === "markUnread" || event?.includes("s:[") ? null : event ?? "";
        }
        edits.set(key, edit);
        changedHosts.add(session.hostId);
      }
      await this.commit(next, this.migrated, eligible.map((thread) => thread.key), edits);
      for (const id of changedHosts) this.options.onSessionMarksChanged?.(id);
    }
    return sources;
  }

  private async threads(current?: InboxSources, warm = true): Promise<InboxThreads> {
    const sources = current ?? await this.options.sources();
    const live = new Set(sources.hosts.flatMap(({ sessions }) => sessions.map(({ id }) => id)));
    for (const collection of [this.phoneStates, this.phoneNotes, this.phoneCompletions]) {
      for (const id of collection.keys()) if (!live.has(id)) collection.delete(id);
    }
    const state = this.update();
    const hosts = sources.hosts.map((host) => ({
      ...host,
      sessions: host.sessions.map((session) => withTerminalActivity(session, state.runtimes[session.id])),
    }));
    const build = () => buildActivityThreads({
      ...sources, hosts, marks: this.marks, now: this.now(), notes: state.notes,
      unreadCompleted: new Set(state.unreadCompleted), completions: state.completions,
    });
    let threads = build();
    const next = reconcileActivityMarks(this.marks, threads, this.now(), new Set(threads.map((thread) => thread.key)));
    if (next !== this.marks) {
      await this.commit(next);
      threads = build();
    }
    const result = { threads, language: sources.language };
    if (warm) this.scheduleAiWarm(result);
    return result;
  }

  private scheduleAiWarm({ threads, language }: InboxThreads): void {
    const warm = this.options.warmAiSummary;
    if (!warm || this.options.isAiSummaryEnabled?.() !== true) return;
    const candidates = threads
      .filter((thread) => thread.shelf === "inbox" && thread.kind === "session" && Boolean(thread.session)
        && Boolean(thread.event) && aiSummaryAgents.has(thread.agent)
        && (thread.status === "done" || thread.status === "failed" || thread.status === "interrupted"))
      .sort((left, right) => inboxPriorityRank(left) - inboxPriorityRank(right) || right.at - left.at);
    if (candidates.length === 0) return;
    const load = this.options.loadCachedSummaries?.() ?? Promise.resolve();
    void load.then(() => {
      if (this.options.isAiSummaryEnabled?.() !== true) return;
      const now = this.now();
      let started = 0;
      for (const thread of candidates) {
        if (started >= MAX_WARM_PER_PASS) break;
        const session = thread.session!;
        const eventId = thread.event!;
        const warmKey = `${language}\u0000${session.id}\u0000${eventId}`;
        if (this.warmedEvents.has(warmKey) || this.warmingEvents.has(warmKey)) continue;
        const failedAt = this.warmFailedAt.get(warmKey);
        if (failedAt !== undefined && now - failedAt < WARM_RETRY_COOLDOWN_MS) continue;
        if (this.options.peekAiSummary?.({ sessionId: session.id, language, eventId })) {
          this.warmFailedAt.delete(warmKey);
          this.rememberWarmed(warmKey);
          continue;
        }
        this.warmingEvents.add(warmKey);
        started += 1;
        void Promise.resolve(warm({ hostId: session.hostId, sessionId: session.id, eventId, language }))
          .then((result) => {
            const summarySource = result && typeof result === "object" ? (result as { summarySource?: unknown }).summarySource : undefined;
            if (summarySource === "llm" || this.options.peekAiSummary?.({ sessionId: session.id, language, eventId })) {
              this.warmFailedAt.delete(warmKey);
              this.rememberWarmed(warmKey);
            } else {
              this.rememberWarmFailure(warmKey, this.now());
            }
          })
          .catch(() => {
            this.rememberWarmFailure(warmKey, this.now());
          })
          .finally(() => {
            this.warmingEvents.delete(warmKey);
          });
      }
    }).catch(() => undefined);
  }

  private rememberWarmed(key: string): void {
    this.warmedEvents.delete(key);
    this.warmedEvents.add(key);
    if (this.warmedEvents.size > MAX_WARMED_EVENTS) {
      const oldest = this.warmedEvents.values().next().value;
      if (oldest !== undefined) this.warmedEvents.delete(oldest);
    }
  }

  private rememberWarmFailure(key: string, at: number): void {
    this.warmFailedAt.delete(key);
    this.warmFailedAt.set(key, at);
    if (this.warmFailedAt.size > MAX_WARMED_EVENTS) {
      const oldest = this.warmFailedAt.keys().next().value;
      if (oldest !== undefined) this.warmFailedAt.delete(oldest);
    }
  }

  private async dto({ threads, language }: InboxThreads) {
    if (this.options.isAiSummaryEnabled?.() !== false) await this.options.loadCachedSummaries?.();
    const aiSummaryEnabled = this.options.isAiSummaryEnabled?.();
    const peekAiSummary = aiSummaryEnabled === false ? undefined : this.options.peekAiSummary;
    const peekAiTitle = aiSummaryEnabled === false ? undefined : this.options.peekAiTitle;
    const botDirectConversationId = this.options.botDirectConversationId;
    return {
      items: groupActivityByShelf(threads, language).flatMap(({ threads }) => threads.map((thread) =>
        publicItem(thread, language, this.options.peekSessionTitle, peekAiSummary, peekAiTitle, botDirectConversationId))),
      badgeCount: activityAttentionCount(threads), updatedAt: new Date(this.now()).toISOString(),
      ...(aiSummaryEnabled !== undefined ? { aiSummaryEnabled } : {}),
    };
  }

  private update(): ActivityMarksUpdate {
    const notes = { ...this.observed.notes };
    for (const [id, note] of this.phoneNotes) {
      if ((note.bellAt ?? 0) > (notes[id]?.bellAt ?? 0)) notes[id] = { ...notes[id], ...note };
    }
    return {
      revision: this.revision, marks: this.marks, notes,
      completions: { ...this.observed.completions, ...Object.fromEntries(this.phoneCompletions) },
      unreadCompleted: [...new Set([...this.observed.unreadCompleted, ...this.phoneCompletions.keys()])],
      runtimes: { ...this.observed.runtimes, ...Object.fromEntries(this.phoneStates) },
    };
  }

  private publish() {
    this.revision += 1;
    this.options.publish(this.update());
  }

  private now() { return this.options.now?.() ?? Date.now(); }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.waiting.then(async () => {
      if (!this.loaded) {
        try {
          const raw = JSON.parse(await readFile(this.file, "utf8"));
          this.marks = normalizeActivityMarks(raw.marks);
          if (Array.isArray(raw.sessionMarks)) for (const pair of raw.sessionMarks) {
            if (Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1]?.updatedAt === "string") {
              this.sessionMarks.set(pair[0], pair[1]);
            }
          }
          this.migrated = raw.migrated === true;
          if (!this.migrated && Array.isArray(raw.preMigrationEdits)) {
            this.preMigrationEdits = new Set(raw.preMigrationEdits.filter((key: unknown) => typeof key === "string"));
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        this.loaded = true;
      }
      return work();
    });
    this.waiting = result.catch(() => undefined);
    return result;
  }

  private async commit(marks: ActivityMarks, migrated = this.migrated, edited: string[] = [], edits = this.sessionMarks) {
    const preMigrationEdits = migrated ? [] : [...new Set([...this.preMigrationEdits, ...edited])];
    const sessionMarks = [...edits].filter(([key]) => marks.reads[key] !== undefined || marks.unread[key] !== undefined ||
      marks.settled?.[key] !== undefined || marks.readAt?.[key] !== undefined);
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    await mkdir(dirname(this.file), { recursive: true });
    try {
      await writeFile(temporary, JSON.stringify({ version: 1, marks, migrated, preMigrationEdits, sessionMarks }), { mode: 0o600, flag: "wx" });
      await rename(temporary, this.file);
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
    this.marks = marks;
    this.sessionMarks = new Map(sessionMarks);
    this.migrated = migrated;
    this.preMigrationEdits = new Set(preMigrationEdits);
    this.publish();
  }
}
