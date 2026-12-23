import { useCallback, useEffect, useRef, useState, type SetStateAction } from "react";
import { defaultBoardStages, ipcChannels, type AppSnapshot } from "../../shared/contracts";
import { shareSnapshot } from "./app/share-snapshot";

export type RevisionedAppSnapshot = AppSnapshot & {
  revision?: number;
  instanceId?: string;
};

export type CoreConnectionState = "connected" | "reconnecting" | "disconnected";

export type CoreResubscribeReason = "instance-change" | "reconnected" | "manual";

export interface CoreLifecycleEvent {
  state: CoreConnectionState;
  attempt?: number;
  instanceId?: string;
  reason?: string;
  timestamp?: number;
}

export interface CoreResubscribeContext {
  instanceId?: string;
  reason: CoreResubscribeReason;
}

export interface UseMoshiStateOptions {
  /** Reuse equal IPC records for render consumers. By default callers receive the original reply. */
  structuralSharing?: boolean;
  /** Invoked when elo-core restarts (instanceId changes) or recovers from reconnecting/disconnected. */
  onResubscribe?: (context: CoreResubscribeContext) => void;
  /** Base delay in milliseconds before an automatic reconnect snapshot refresh retry (default: 1000). */
  reconnectBaseDelayMs?: number;
  /** Maximum backoff delay in milliseconds for automatic reconnect retries (default: 15000). */
  reconnectMaxDelayMs?: number;
}

interface RevisionState {
  revision?: number;
  instanceId?: string;
}

type ChannelFailure = { channel: string; requestId: number; message: string };

type MoshiLifecycleBridge = Window["moshi"] & {
  onCoreLifecycle?: (listener: (event: CoreLifecycleEvent) => void) => () => void;
};

function initialLanguage(): AppSnapshot["language"] {
  return typeof document !== "undefined" && document.documentElement.lang === "en" ? "en" : "zh-CN";
}

function createEmptySnapshot(): RevisionedAppSnapshot {
  return {
    tasks: [],
    stages: defaultBoardStages.map((stage) => ({ ...stage })),
    hosts: [],
    language: initialLanguage(),
  };
}

function isValidRevision(revision: unknown): revision is number {
  return typeof revision === "number" && Number.isFinite(revision) && revision >= 0;
}

function normalizeInstanceId(instanceId: unknown): string | undefined {
  return typeof instanceId === "string" && instanceId.length > 0 ? instanceId : undefined;
}

function isCoreLifecycleEvent(value: unknown): value is CoreLifecycleEvent {
  if (typeof value !== "object" || value === null) return false;
  const { state } = value as Partial<CoreLifecycleEvent>;
  return state === "connected" || state === "reconnecting" || state === "disconnected";
}

/**
 * Monotonic revision guard for dual-track snapshots.
 * Rejects older or duplicate revisions within the same backend instance while remaining
 * backward-compatible with unversioned snapshots and clean across instance reconnects.
 */
export function shouldApplySnapshot(
  current: RevisionState,
  incoming: RevisionedAppSnapshot,
): { apply: boolean; next: RevisionState } {
  const incomingInstance = normalizeInstanceId(incoming.instanceId);

  const sameInstance =
    incomingInstance === undefined ||
    current.instanceId === undefined ||
    incomingInstance === current.instanceId;

  const baselineRevision = sameInstance ? current.revision : undefined;
  const nextInstanceId = incomingInstance ?? current.instanceId;

  if (incoming.revision === undefined) {
    return {
      apply: true,
      next: {
        revision: baselineRevision,
        instanceId: nextInstanceId,
      },
    };
  }

  if (!isValidRevision(incoming.revision)) {
    return { apply: false, next: current };
  }

  if (baselineRevision !== undefined && incoming.revision <= baselineRevision) {
    return { apply: false, next: current };
  }

  return {
    apply: true,
    next: {
      revision: incoming.revision,
      instanceId: nextInstanceId,
    },
  };
}

export function useMoshiState(options?: UseMoshiStateOptions): {
  snapshot: RevisionedAppSnapshot;
  /** True when the desktop coordinator has supplied at least one usable snapshot. */
  snapshotAvailable: boolean;
  loading: boolean;
  error?: string;
  coreConnectionState: CoreConnectionState;
  reconnectAttempt: number;
  reconnectReason?: string;
  invoke<T = AppSnapshot>(channel: string, payload?: unknown): Promise<T>;
  reconnect(): Promise<boolean>;
  dismissError(): void;
} {
  const reconnectBaseDelayMs = options?.reconnectBaseDelayMs ?? 1_000;
  const reconnectMaxDelayMs = options?.reconnectMaxDelayMs ?? 15_000;

  const [snapshot, setSnapshot] = useState<RevisionedAppSnapshot>(createEmptySnapshot);
  const [snapshotAvailable, setSnapshotAvailable] = useState(false);
  const acceptedSnapshot = useRef<RevisionedAppSnapshot | undefined>(undefined);
  const structuralSharing = useRef(options?.structuralSharing);
  structuralSharing.current = options?.structuralSharing;
  const [loading, setLoading] = useState(true);
  const [failure, setFailureState] = useState<ChannelFailure>();
  const failureRef = useRef<ChannelFailure | undefined>(undefined);
  const setFailure = useCallback((update: SetStateAction<ChannelFailure | undefined>) => {
    // Successes on the snapshot and polling channels usually have nothing to clear.
    // Resolve against the latest IPC event even if React is still batching a prior failure.
    const previous = failureRef.current;
    const next = typeof update === "function" ? update(previous) : update;
    if (next === previous) return;
    failureRef.current = next;
    setFailureState(next);
  }, []);
  const [coreConnectionState, setCoreConnectionState] = useState<CoreConnectionState>("connected");
  const [reconnectAttempt, setReconnectAttempt] = useState(0);
  const [reconnectReason, setReconnectReason] = useState<string | undefined>(undefined);

  const requestIdRef = useRef(0);
  const latestSuccessByChannelRef = useRef(new Map<string, number>());
  const revisionRef = useRef<RevisionState>({});
  const retiredInstanceIdsRef = useRef(new Set<string>());
  const connectionStateRef = useRef<CoreConnectionState>("connected");
  // Snapshot delivery and elo-core's lifecycle are separate signals. A desktop
  // coordinator can still return its last snapshot while the Rust handshake is
  // being retried, so snapshot traffic must never be treated as a lifecycle
  // recovery event by itself.
  const snapshotAvailableRef = useRef(false);
  const coreLifecycleBridgeRef = useRef(false);
  const coreLifecycleStateRef = useRef<CoreConnectionState | undefined>(undefined);
  const reconnectAttemptRef = useRef(0);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mountedRef = useRef(false);
  const onResubscribeRef = useRef(options?.onResubscribe);
  onResubscribeRef.current = options?.onResubscribe;

  const clearRetryTimer = useCallback((): void => {
    if (retryTimerRef.current !== undefined) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = undefined;
    }
  }, []);

  const setConnection = useCallback((state: CoreConnectionState, attempt: number, reason?: string): void => {
    connectionStateRef.current = state;
    reconnectAttemptRef.current = attempt;
    setCoreConnectionState(state);
    setReconnectAttempt(attempt);
    setReconnectReason(reason);
  }, []);

  const markSnapshotAvailable = useCallback((available: boolean): void => {
    if (snapshotAvailableRef.current === available) return;
    snapshotAvailableRef.current = available;
    setSnapshotAvailable(available);
  }, []);

  const canPromoteFromSnapshot = useCallback((manual: boolean): boolean => {
    // An explicit user retry is the compatibility path retained by the public
    // reconnect() API, except while the lifecycle bridge still reports an
    // in-progress Rust handshake. Automatic snapshot delivery stays gated by
    // the lifecycle bridge, whose connected event is the authoritative signal.
    if (manual && coreLifecycleStateRef.current !== "reconnecting") return true;
    if (!coreLifecycleBridgeRef.current) return true;
    return coreLifecycleStateRef.current === "connected";
  }, []);

  const applySnapshot = useCallback((value: RevisionedAppSnapshot): {
    applied: boolean;
    instanceChanged: boolean;
    instanceId?: string;
  } => {
    const incomingInstance = normalizeInstanceId(value.instanceId);
    if (incomingInstance && retiredInstanceIdsRef.current.has(incomingInstance)) {
      return { applied: false, instanceChanged: false, instanceId: revisionRef.current.instanceId };
    }
    const previousInstance = revisionRef.current.instanceId;
    const decision = shouldApplySnapshot(revisionRef.current, value);
    if (!decision.apply) {
      return { applied: false, instanceChanged: false, instanceId: revisionRef.current.instanceId };
    }
    const instanceChanged =
      previousInstance !== undefined &&
      incomingInstance !== undefined &&
      incomingInstance !== previousInstance;
    if (instanceChanged) {
      retiredInstanceIdsRef.current.add(previousInstance);
    }
    revisionRef.current = decision.next;
    const previous = acceptedSnapshot.current;
    const next = structuralSharing.current && previous && !instanceChanged ? shareSnapshot(previous, value) : value;
    if (next !== previous) {
      acceptedSnapshot.current = next;
      setSnapshot(next);
    }
    return { applied: true, instanceChanged, instanceId: decision.next.instanceId };
  }, []);

  const notifyResubscribe = useCallback((reason: CoreResubscribeReason, instanceId?: string): void => {
    onResubscribeRef.current?.({
      instanceId: instanceId ?? revisionRef.current.instanceId,
      reason,
    });
  }, []);

  const triggerSnapshotRefresh = useCallback((reason: CoreResubscribeReason, expectedInstanceId?: string): Promise<boolean> => {
    return window.moshi
      .invoke<unknown>(ipcChannels.snapshotGet, { subscribe: true })
      .then((value) => {
        if (!mountedRef.current) return false;
        if (isAppSnapshot(value)) {
          markSnapshotAvailable(true);
          const incomingInstance = normalizeInstanceId(value.instanceId);
          if (!incomingInstance || !retiredInstanceIdsRef.current.has(incomingInstance)) {
            applySnapshot(value);
          }
          setFailure((current) => current?.channel === ipcChannels.snapshotGet ? undefined : current);
          const promoted = canPromoteFromSnapshot(reason === "manual");
          if (promoted) {
            clearRetryTimer();
            setConnection("connected", 0, undefined);
          }
          if (reason === "manual" && promoted) {
            notifyResubscribe("manual", incomingInstance ?? expectedInstanceId);
          }
          return true;
        }
        markSnapshotAvailable(false);
        return false;
      })
      .catch((reasonError: unknown) => {
        if (!mountedRef.current) return false;
        markSnapshotAvailable(false);
        const message = reasonError instanceof Error ? reasonError.message : String(reasonError);
        setFailure({ channel: ipcChannels.snapshotGet, requestId: 0, message });
        if (reason === "manual") {
          setConnection("disconnected", reconnectAttemptRef.current, message);
        }
        return false;
      });
  }, [applySnapshot, canPromoteFromSnapshot, clearRetryTimer, markSnapshotAvailable, notifyResubscribe, setConnection, setFailure]);

  useEffect(() => {
    if (typeof document !== "undefined") document.documentElement.lang = snapshot.language;
  }, [snapshot.language]);

  useEffect(() => {
    mountedRef.current = true;
    let active = true;
    let receivedPush = false;
    const moshiBridge = window.moshi as MoshiLifecycleBridge;
    coreLifecycleBridgeRef.current = typeof moshiBridge.onCoreLifecycle === "function";
    coreLifecycleStateRef.current = undefined;
    snapshotAvailableRef.current = false;
    setSnapshotAvailable(false);
    revisionRef.current = {};
    retiredInstanceIdsRef.current.clear();
    connectionStateRef.current = "connected";
    reconnectAttemptRef.current = 0;

    const scheduleReconnectRefresh = (attempt: number): void => {
      clearRetryTimer();
      const delay = Math.min(reconnectMaxDelayMs, reconnectBaseDelayMs * Math.max(1, 2 ** Math.max(0, attempt - 1)));
      retryTimerRef.current = setTimeout(() => {
        retryTimerRef.current = undefined;
        if (!active || connectionStateRef.current !== "reconnecting") return;
        void window.moshi
          .invoke<unknown>(ipcChannels.snapshotGet, { subscribe: true })
          .then((value) => {
            if (!active || !isAppSnapshot(value)) return;
            markSnapshotAvailable(true);
            const incomingInstance = normalizeInstanceId(value.instanceId);
            if (incomingInstance && retiredInstanceIdsRef.current.has(incomingInstance)) return;
            const { instanceChanged, instanceId } = applySnapshot(value);
            setFailure((current) => current?.channel === ipcChannels.snapshotGet ? undefined : current);
            if (canPromoteFromSnapshot(false)) {
              setConnection("connected", 0, undefined);
              notifyResubscribe(instanceChanged ? "instance-change" : "reconnected", instanceId);
            }
          })
          .catch(() => {
            if (!active || connectionStateRef.current !== "reconnecting") return;
            markSnapshotAvailable(false);
            const nextAttempt = reconnectAttemptRef.current + 1;
            setConnection("reconnecting", nextAttempt, undefined);
            scheduleReconnectRefresh(nextAttempt);
          });
      }, delay);
    };

    const unsubscribeSnapshot = window.moshi.onSnapshotChanged((value) => {
      if (!active || !isAppSnapshot(value)) return;
      markSnapshotAvailable(true);
      receivedPush = true;
      const wasOffline = connectionStateRef.current !== "connected";
      const result = applySnapshot(value);
      if (result.applied) {
        setFailure((current) => current?.channel === ipcChannels.snapshotGet ? undefined : current);
        if (wasOffline && canPromoteFromSnapshot(false)) {
          clearRetryTimer();
          setConnection("connected", 0, undefined);
        }
        if (result.instanceChanged) {
          notifyResubscribe("instance-change", result.instanceId);
          void triggerSnapshotRefresh("instance-change", result.instanceId);
        } else if (wasOffline) {
          notifyResubscribe("reconnected", result.instanceId);
        }
      }
    });

    const unsubscribeLifecycle = typeof moshiBridge.onCoreLifecycle === "function"
      ? moshiBridge.onCoreLifecycle((event) => {
          if (!active || !isCoreLifecycleEvent(event)) return;
          coreLifecycleStateRef.current = event.state;
          if (event.state === "reconnecting") {
            const nextAttempt =
              typeof event.attempt === "number" && Number.isFinite(event.attempt) && event.attempt >= 1
                ? Math.floor(event.attempt)
                : Math.max(1, reconnectAttemptRef.current + 1);
            setConnection("reconnecting", nextAttempt, event.reason);
            scheduleReconnectRefresh(nextAttempt);
            return;
          }
          if (event.state === "disconnected") {
            clearRetryTimer();
            const nextAttempt =
              typeof event.attempt === "number" && Number.isFinite(event.attempt) && event.attempt >= 0
                ? Math.floor(event.attempt)
                : reconnectAttemptRef.current;
            setConnection("disconnected", nextAttempt, event.reason);
            return;
          }
          // event.state === "connected"
          clearRetryTimer();
          const wasOffline = connectionStateRef.current !== "connected";
          const incomingInstance = normalizeInstanceId(event.instanceId);
          const previousInstance = revisionRef.current.instanceId;
          const instanceChanged =
            previousInstance !== undefined &&
            incomingInstance !== undefined &&
            incomingInstance !== previousInstance;
          if (instanceChanged) {
            retiredInstanceIdsRef.current.add(previousInstance);
          }
          setConnection("connected", 0, undefined);
          if (wasOffline || instanceChanged) {
            const reason: CoreResubscribeReason = instanceChanged ? "instance-change" : "reconnected";
            notifyResubscribe(reason, incomingInstance);
            void triggerSnapshotRefresh(reason, incomingInstance);
          }
        })
      : () => undefined;

    window.moshi
      .invoke<unknown>(ipcChannels.snapshotGet, { subscribe: true })
      .then((value) => {
        if (!active || !isAppSnapshot(value)) return;
        markSnapshotAvailable(true);
        const bothRevisioned = value.revision !== undefined && revisionRef.current.revision !== undefined;
        if (receivedPush && !bothRevisioned) return;
        applySnapshot(value);
      })
      .catch((reason: unknown) => {
        if (active) {
          markSnapshotAvailable(false);
          setFailure({ channel: ipcChannels.snapshotGet, requestId: 0,
          message: reason instanceof Error ? reason.message : String(reason) });
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
      mountedRef.current = false;
      clearRetryTimer();
      revisionRef.current = {};
      retiredInstanceIdsRef.current.clear();
      coreLifecycleBridgeRef.current = false;
      coreLifecycleStateRef.current = undefined;
      snapshotAvailableRef.current = false;
      latestSuccessByChannelRef.current.clear();
      unsubscribeLifecycle();
      unsubscribeSnapshot();
    };
  }, [applySnapshot, canPromoteFromSnapshot, clearRetryTimer, markSnapshotAvailable, notifyResubscribe, reconnectBaseDelayMs, reconnectMaxDelayMs, setConnection, setFailure, triggerSnapshotRefresh]);

  const invoke = useCallback(async <T = AppSnapshot>(channel: string, payload?: unknown): Promise<T> => {
    const requestId = ++requestIdRef.current;
    try {
      const value = await window.moshi.invoke<T>(channel, payload);
      if (isAppSnapshot(value)) applySnapshot(value);
      const previousSuccess = latestSuccessByChannelRef.current.get(channel) ?? 0;
      if (requestId > previousSuccess) {
        latestSuccessByChannelRef.current.set(channel, requestId);
      }
      // A background poll must not erase an unrelated operation's error.
      setFailure((current) => current?.channel === channel && current.requestId < requestId
        ? undefined : current);
      return value;
    } catch (reason) {
      const latestSuccess = latestSuccessByChannelRef.current.get(channel) ?? 0;
      if (requestId > latestSuccess) {
        const message = reason instanceof Error ? reason.message : String(reason);
        setFailure((current) => current?.channel === channel && current.requestId > requestId
          ? current
          : { channel, requestId, message });
      }
      throw reason;
    }
  }, [applySnapshot, setFailure]);

  const reconnect = useCallback(async (): Promise<boolean> => {
    clearRetryTimer();
    const nextAttempt = reconnectAttemptRef.current + 1;
    setConnection("reconnecting", nextAttempt, undefined);
    return triggerSnapshotRefresh("manual");
  }, [clearRetryTimer, setConnection, triggerSnapshotRefresh]);

  const dismissError = useCallback((): void => setFailure(undefined), [setFailure]);

  return {
    snapshot,
    snapshotAvailable,
    loading,
    error: failure?.message,
    coreConnectionState,
    reconnectAttempt,
    reconnectReason,
    invoke,
    reconnect,
    dismissError,
  };
}

function isAppSnapshot(value: unknown): value is RevisionedAppSnapshot {
  if (typeof value !== "object" || value === null) return false;
  const { tasks, stages, hosts, language, revision } = value as Partial<RevisionedAppSnapshot>;
  if (revision !== undefined && !isValidRevision(revision)) return false;
  return Array.isArray(tasks) && Array.isArray(stages) && Array.isArray(hosts) && (language === "en" || language === "zh-CN");
}
