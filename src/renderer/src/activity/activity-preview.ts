// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// The thread preview & card summary cache, asked of the main process once per turn event:
// the same turn is read once, a new turn reads again. Supports Claude Code, Codex, and Antigravity.
import { useEffect, useState } from "react";
import {
  activityChannels,
  type ActivityAiSummarySettingsSnapshot,
  type ActivityPreview,
} from "../../../shared/activity";
import { ACTIVITY_AI_SUMMARY_CHANGED_EVENT } from "../bot/ActivityAiSummarySettingsSection";
import type { ActivityThread } from "./activity-threads";

const MAX_KEPT = 80;
const MAX_AI_FALLBACK_RETRIES = 3;
const AI_FALLBACK_RETRY_COOLDOWN_MS = 15_000;
const kept = new Map<string, ActivityPreview>();
const latestByThread = new Map<string, Extract<ActivityPreview, { available: true }>>();
const lastEventByThread = new Map<string, string>();
const pending = new Map<string, Promise<ActivityPreview>>();
const aiFallbackAttempts = new Map<string, { count: number; lastAt: number }>();
const listeners = new Set<() => void>();
let aiSummarySnapshotByInvoke = new WeakMap<object, ActivityAiSummarySettingsSnapshot>();

function isAiSummarySnapshot(value: unknown): value is ActivityAiSummarySettingsSnapshot {
  return Boolean(value && typeof value === "object" && "settings" in value && "resolved" in value);
}

export function cachedAiSummarySnapshot(): ActivityAiSummarySettingsSnapshot | undefined {
  const invoke = typeof window !== "undefined" ? window.moshi?.invoke : undefined;
  return typeof invoke === "function" ? aiSummarySnapshotByInvoke.get(invoke) : undefined;
}

export function rememberAiSummarySnapshot(snapshot: ActivityAiSummarySettingsSnapshot): void {
  const invoke = typeof window !== "undefined" ? window.moshi?.invoke : undefined;
  if (typeof invoke === "function") aiSummarySnapshotByInvoke.set(invoke, snapshot);
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener(ACTIVITY_AI_SUMMARY_CHANGED_EVENT, (event: Event) => {
    const detail = (event as CustomEvent<unknown>).detail;
    if (isAiSummarySnapshot(detail)) rememberAiSummarySnapshot(detail);
  });
}

function emit(): void {
  listeners.forEach((listener) => listener());
}

function rememberThreadEvent(thread: Pick<ActivityThread, "key" | "event">): void {
  if (!thread.event) return;
  lastEventByThread.delete(thread.key);
  lastEventByThread.set(thread.key, thread.event);
  if (lastEventByThread.size > MAX_KEPT * 2) lastEventByThread.delete(lastEventByThread.keys().next().value!);
}

/** Whether a thread has a record to preview at all. */
export function previewable(thread: Pick<ActivityThread, "kind" | "agent" | "session">): boolean {
  return thread.kind === "session" && Boolean(thread.session)
    && (thread.agent === "claude" || thread.agent === "codex" || thread.agent === "antigravity");
}

/** AI summary is only requested for finished turns so active/waiting turns do not waste LLM calls. */
export function aiSummaryEligible(thread: Pick<ActivityThread, "status">): boolean {
  return thread.status === "done" || thread.status === "failed" || thread.status === "interrupted";
}

function cacheKey(
  thread: Pick<ActivityThread, "key" | "event" | "session"> & { status?: ActivityThread["status"] },
  useAiSummary = false,
): string {
  const token = thread.event
    ?? (thread.status === "working" ? `working:${lastEventByThread.get(thread.key) ?? ""}` : thread.session?.lastActivityAt ?? "");
  return `${thread.key}\u0000${token}${useAiSummary ? "\u0000ai" : ""}`;
}

export function cachedActivityPreview(
  thread: Pick<ActivityThread, "key" | "event" | "session"> & { status?: ActivityThread["status"] },
  useAiSummary = false,
): ActivityPreview | undefined {
  return kept.get(cacheKey(thread, useAiSummary)) ?? (useAiSummary ? kept.get(cacheKey(thread, false)) : undefined);
}

export function isActivityPreviewPending(
  thread: Pick<ActivityThread, "key" | "event" | "session"> & { status?: ActivityThread["status"] },
  useAiSummary = false,
): boolean {
  return pending.has(cacheKey(thread, useAiSummary)) || pending.has(cacheKey(thread, false));
}

function storePreview(key: string, preview: ActivityPreview, threadKey?: string, isWorkingKey = false): void {
  kept.delete(key);
  kept.set(key, preview);
  if (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value!);
  if (threadKey && preview.available) {
    const existing = latestByThread.get(threadKey);
    // Do not downgrade an existing LLM summary with a transient working rule-based preview.
    if (!isWorkingKey || existing?.summarySource !== "llm" || preview.summarySource === "llm") {
      latestByThread.delete(threadKey);
      latestByThread.set(threadKey, preview);
      if (latestByThread.size > MAX_KEPT) latestByThread.delete(latestByThread.keys().next().value!);
    }
  }
}

function canRetryAiFallback(aiKey: string, now = Date.now()): boolean {
  const attempt = aiFallbackAttempts.get(aiKey);
  if (!attempt) return true;
  if (attempt.count >= MAX_AI_FALLBACK_RETRIES) return false;
  return now - attempt.lastAt >= AI_FALLBACK_RETRY_COOLDOWN_MS;
}

export function loadActivityPreview(
  thread: Pick<ActivityThread, "key" | "event" | "session"> & { status?: ActivityThread["status"] },
  invoke: <T>(channel: string, payload?: unknown) => Promise<T> = (channel, payload) => window.moshi.invoke(channel, payload),
  options: { useAiSummary?: boolean } = {},
): Promise<ActivityPreview> {
  const session = thread.session;
  if (!session) return Promise.resolve({ available: false, reason: "" });
  rememberThreadEvent(thread);
  const useAiSummary = options.useAiSummary === true;
  const isWorkingKey = !thread.event && thread.status === "working";
  const key = cacheKey(thread, useAiSummary);
  const known = kept.get(key);
  if (known) return Promise.resolve(known);
  const running = pending.get(key);
  if (running) return running;
  const payload = useAiSummary
    ? { hostId: session.hostId, sessionId: session.id, ...(thread.event ? { eventId: thread.event } : {}), useAiSummary: true }
    : { hostId: session.hostId, sessionId: session.id };
  const request = invoke<ActivityPreview>(activityChannels.preview, payload)
    .then((preview) => {
      if (useAiSummary && preview.available && preview.summarySource !== "llm") {
        // Keep serving the local-rule fallback, but leave AI enrichment retryable instead of
        // permanently caching a transient timeout/rate-limit fallback under the AI key.
        storePreview(cacheKey(thread, false), preview, thread.key, isWorkingKey);
        const prev = aiFallbackAttempts.get(key);
        aiFallbackAttempts.set(key, { count: (prev?.count ?? 0) + 1, lastAt: Date.now() });
      } else {
        aiFallbackAttempts.delete(key);
        storePreview(key, preview, thread.key, isWorkingKey);
      }
      emit();
      return preview;
    })
    // A request that failed on the way is asked again next time.
    .catch((error: unknown): ActivityPreview => ({ available: false, reason: error instanceof Error ? error.message : String(error) }))
    .finally(() => {
      pending.delete(key);
      emit();
    });
  pending.set(key, request);
  emit();
  return request;
}

/**
 * Loads cached previews for visible unfolded card-mode threads (prioritizing cards currently in
 * view when `inViewKeys` is supplied) and re-renders when previews resolve.
 */
export function useActivityPreviews(
  threads: readonly ActivityThread[],
  enabled: boolean,
  useAiSummary = false,
  inViewKeys?: ReadonlySet<string>,
): ReadonlyMap<string, ActivityPreview> {
  const [, setVersion] = useState(0);
  useEffect(() => {
    if (!enabled) return undefined;
    const onUpdate = (): void => setVersion((value) => value + 1);
    listeners.add(onUpdate);
    return () => {
      listeners.delete(onUpdate);
    };
  }, [enabled]);

  // Reset AI fallback cooldown when the user toggles AI summary off and back on.
  useEffect(() => {
    if (!useAiSummary) aiFallbackAttempts.clear();
  }, [useAiSummary]);

  for (const thread of threads) rememberThreadEvent(thread);

  const previewableThreads = enabled ? threads.filter((thread) => previewable(thread)) : [];
  const targets = !enabled
    ? []
    : inViewKeys !== undefined
      ? previewableThreads.filter((thread) => inViewKeys.has(thread.key))
      : previewableThreads;
  const targetSignature = targets
    .map((thread) => cacheKey(thread, useAiSummary && aiSummaryEligible(thread)))
    .join("\u0001");

  useEffect(() => {
    if (!enabled || targets.length === 0) return;
    for (const thread of targets) {
      const wantAi = useAiSummary && aiSummaryEligible(thread);
      const key = cacheKey(thread, wantAi);
      if (kept.get(key) || pending.has(key)) continue;
      if (wantAi && !canRetryAiFallback(key)) continue;
      void loadActivityPreview(thread, undefined, { useAiSummary: wantAi });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, useAiSummary, targetSignature]);

  const snapshot = new Map<string, ActivityPreview>();
  if (enabled) {
    for (const thread of threads) {
      const wantAi = useAiSummary && aiSummaryEligible(thread);
      const fallback = latestByThread.get(thread.key);
      const usableFallback = fallback && (useAiSummary || fallback.summarySource !== "llm") ? fallback : undefined;
      const cached = cachedActivityPreview(thread, wantAi);
      const preview = cached?.available ? cached : usableFallback ?? cached;
      if (preview) snapshot.set(thread.key, preview);
    }
  }
  return snapshot;
}

export function resetActivityPreviewsForTests(): void {
  kept.clear();
  latestByThread.clear();
  lastEventByThread.clear();
  pending.clear();
  aiFallbackAttempts.clear();
  listeners.clear();
  aiSummarySnapshotByInvoke = new WeakMap<object, ActivityAiSummarySettingsSnapshot>();
}
