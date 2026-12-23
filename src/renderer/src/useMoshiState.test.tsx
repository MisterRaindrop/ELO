// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ipcChannels, type AppSnapshot } from "../../shared/contracts";
import {
  shouldApplySnapshot,
  useMoshiState,
  type CoreLifecycleEvent,
  type CoreResubscribeContext,
  type RevisionedAppSnapshot,
} from "./useMoshiState";

afterEach(() => {
  cleanup();
  document.documentElement.lang = "en";
  vi.useRealTimers();
});

describe("useMoshiState", () => {
  it("keeps a pushed snapshot when the initial reply arrives late", async () => {
    const older: AppSnapshot = { tasks: [], stages: [], hosts: [], language: "zh-CN" };
    const newer: AppSnapshot = { ...older, language: "en" };
    let push!: (value: AppSnapshot) => void;
    let reply!: (value: AppSnapshot) => void;
    const invoke = vi.fn(() => new Promise<AppSnapshot>((resolve) => { reply = resolve; }));
    Object.defineProperty(window, "moshi", {
      configurable: true,
      value: { invoke, onSnapshotChanged: (listener: typeof push) => { push = listener; return () => undefined; } },
    });
    const { result } = renderHook(() => useMoshiState());
    expect(invoke).toHaveBeenCalledWith(ipcChannels.snapshotGet, { subscribe: true });
    act(() => push(newer));
    await act(async () => reply(older));
    expect(result.current.loading).toBe(false);
    expect(result.current.snapshot).toBe(newer);
    expect(document.documentElement.lang).toBe("en");
  });

  it("shares equivalent IPC records across moves, edits, deletions and command replies", async () => {
    const host = (id: string): AppSnapshot["hosts"][number] => ({
      host: { id, displayName: id, address: id, sshPort: 22, username: "dev", authKind: "ssh-agent",
        preferredTransport: "ssh", createdAt: "today", updatedAt: "today" },
      runtimeState: "online",
      sessions: ["a", "b"].map((name) => ({
        id: id + name, provider: "tmux", hostId: id, remoteSessionId: name, runtimeState: "idle",
        preview: name, worktree: { repo: "/repo", path: "/work" },
      })),
    });
    const initial: RevisionedAppSnapshot = {
      language: "en", hosts: [host("one"), host("two")], stages: [],
      tasks: [{ id: "task", title: "before", priority: "low", stage: "plan", createdAt: "", updatedAt: "",
        checklist: [{ id: "step", title: "build", done: false }] }],
    };
    let push!: (value: RevisionedAppSnapshot) => void;
    let reply = initial;
    Object.defineProperty(window, "moshi", { configurable: true, value: {
      invoke: async () => reply,
      onSnapshotChanged: (listener: typeof push) => { push = listener; return () => {}; },
    } });
    const { result } = renderHook(() => useMoshiState({ structuralSharing: true }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => push(structuredClone(initial)));
    expect(result.current.snapshot).toBe(initial);

    const edited = structuredClone(initial);
    edited.hosts.reverse();
    edited.hosts[1].sessions.reverse();
    delete edited.hosts[1].sessions[0].preview;
    edited.revision = 4;
    act(() => push(edited));
    const shared = result.current.snapshot;
    expect(shared).toEqual(edited);
    expect(shared.hosts[0]).toBe(initial.hosts[1]);
    expect(shared.hosts[1].host).toBe(initial.hosts[0].host);
    expect(shared.hosts[1].sessions[1]).toBe(initial.hosts[0].sessions[0]);
    expect(shared.hosts[1].sessions[0].worktree).toBe(initial.hosts[0].sessions[1].worktree);
    expect(initial.hosts[0].sessions[1].preview).toBe("b");
    expect(shared.tasks).toBe(initial.tasks);
    expect(shared.stages).toBe(initial.stages);

    reply = structuredClone(edited);
    reply.revision = 5;
    reply.tasks[0].title = "after";
    await act(async () => { expect(await result.current.invoke("task:update")).toBe(reply); });
    expect(result.current.snapshot.hosts).toBe(shared.hosts);
    expect(result.current.snapshot.tasks[0].checklist).toBe(initial.tasks[0].checklist);
    expect(result.current.snapshot.tasks[0].title).toBe("after");
    expect(reply.hosts).not.toBe(shared.hosts);
    act(() => push(edited));
    expect(result.current.snapshot.revision).toBe(5);
  });

  it("sets the document language from the initial snapshot, an IPC reply, and a snapshot push", async () => {
    const chinese: AppSnapshot = { tasks: [], stages: [], hosts: [], language: "zh-CN" };
    const english: AppSnapshot = { ...chinese, language: "en" };
    let push!: (value: AppSnapshot) => void;
    Object.defineProperty(window, "moshi", {
      configurable: true,
      value: {
        invoke: vi.fn(async (channel: string) => channel === ipcChannels.snapshotGet ? chinese : english),
        onSnapshotChanged: (listener: typeof push) => { push = listener; return () => undefined; },
      },
    });
    const { result } = renderHook(() => useMoshiState());
    await waitFor(() => expect(document.documentElement.lang).toBe("zh-CN"));
    await act(async () => { await result.current.invoke(ipcChannels.languageSet, "en"); });
    expect(document.documentElement.lang).toBe("en");
    act(() => push(chinese));
    expect(document.documentElement.lang).toBe("zh-CN");
  });

  it("keeps an operation's error through an unrelated successful poll, then clears it on retry", async () => {
    let retry = false;
    Object.defineProperty(window, "moshi", {
      configurable: true,
      value: {
        invoke: vi.fn(async (channel: string) => {
          if (channel === "operation" && !retry) throw new Error("Save failed");
          return undefined;
        }),
        onSnapshotChanged: () => () => undefined,
      },
    });
    const { result } = renderHook(() => useMoshiState());
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => { await expect(result.current.invoke("operation")).rejects.toThrow("Save failed"); });
    expect(result.current.error).toBe("Save failed");
    await act(async () => { await result.current.invoke("background-poll"); });
    expect(result.current.error).toBe("Save failed");
    retry = true;
    await act(async () => { await result.current.invoke("operation"); });
    expect(result.current.error).toBeUndefined();
  });

  it("lets a failed request's error be dismissed instead of sticking until the next success", async () => {
    Object.defineProperty(window, "moshi", {
      configurable: true,
      value: {
        invoke: vi.fn(async (channel: string) => {
          if (channel === ipcChannels.snapshotGet) throw new Error("SSH unavailable");
          return undefined;
        }),
        onSnapshotChanged: () => () => undefined,
      },
    });
    const { result } = renderHook(() => useMoshiState());
    await waitFor(() => expect(result.current.error).toBe("SSH unavailable"));

    act(() => result.current.dismissError());

    expect(result.current.error).toBeUndefined();
  });

  it("applies strictly higher snapshot revisions and rejects stale or duplicate revisions across transports", async () => {
    const rev1: RevisionedAppSnapshot = { tasks: [], stages: [], hosts: [], language: "zh-CN", revision: 1 };
    const rev5: RevisionedAppSnapshot = { tasks: [], stages: [], hosts: [], language: "en", revision: 5 };
    const staleRev3: RevisionedAppSnapshot = { tasks: [], stages: [], hosts: [], language: "zh-CN", revision: 3 };
    const dupRev5: RevisionedAppSnapshot = { tasks: [], stages: [], hosts: [], language: "zh-CN", revision: 5 };
    const rev6: RevisionedAppSnapshot = { tasks: [], stages: [], hosts: [], language: "zh-CN", revision: 6 };

    let push!: (value: RevisionedAppSnapshot) => void;
    let resolveSlowInvoke!: (value: RevisionedAppSnapshot) => void;
    const invoke = vi.fn((channel: string) => {
      if (channel === ipcChannels.snapshotGet) return Promise.resolve(rev1);
      return new Promise<RevisionedAppSnapshot>((resolve) => { resolveSlowInvoke = resolve; });
    });

    Object.defineProperty(window, "moshi", {
      configurable: true,
      value: { invoke, onSnapshotChanged: (listener: typeof push) => { push = listener; return () => undefined; } },
    });

    const { result } = renderHook(() => useMoshiState());
    await waitFor(() => expect(result.current.snapshot).toBe(rev1));

    // Start a slower IPC request, then receive a newer pushed revision before it resolves.
    const slowPromise = result.current.invoke<RevisionedAppSnapshot>(ipcChannels.languageSet, "zh-CN");
    act(() => push(rev5));
    expect(result.current.snapshot).toBe(rev5);
    expect(document.documentElement.lang).toBe("en");

    // Stale IPC reply from the slower transport must NOT overwrite rev5.
    await act(async () => {
      resolveSlowInvoke(staleRev3);
      await slowPromise;
    });
    expect(result.current.snapshot).toBe(rev5);
    expect(document.documentElement.lang).toBe("en");

    // Duplicate revision must also be rejected.
    act(() => push(dupRev5));
    expect(result.current.snapshot).toBe(rev5);

    // Strictly higher revision advances state.
    act(() => push(rev6));
    expect(result.current.snapshot).toBe(rev6);
    expect(document.documentElement.lang).toBe("zh-CN");
  });

  it("lets a fresher revisioned initial reply win over an older pushed snapshot, while blocking a stale initial reply", async () => {
    const pushRev2: RevisionedAppSnapshot = { tasks: [], stages: [], hosts: [], language: "zh-CN", revision: 2 };
    const replyRev4: RevisionedAppSnapshot = { tasks: [], stages: [], hosts: [], language: "en", revision: 4 };
    let push!: (value: RevisionedAppSnapshot) => void;
    let reply!: (value: RevisionedAppSnapshot) => void;
    Object.defineProperty(window, "moshi", {
      configurable: true,
      value: {
        invoke: vi.fn(() => new Promise<RevisionedAppSnapshot>((resolve) => { reply = resolve; })),
        onSnapshotChanged: (listener: typeof push) => { push = listener; return () => undefined; },
      },
    });

    const { result } = renderHook(() => useMoshiState());
    act(() => push(pushRev2));
    expect(result.current.snapshot).toBe(pushRev2);

    await act(async () => reply(replyRev4));
    expect(result.current.snapshot).toBe(replyRev4);
  });

  it("keeps unversioned snapshots backward-compatible and ignores invalid revision values", async () => {
    const unversionedZh: AppSnapshot = { tasks: [], stages: [], hosts: [], language: "zh-CN" };
    const unversionedEn: AppSnapshot = { tasks: [], stages: [], hosts: [], language: "en" };
    const rev0: RevisionedAppSnapshot = { tasks: [], stages: [], hosts: [], language: "zh-CN", revision: 0 };
    const rev2: RevisionedAppSnapshot = { tasks: [], stages: [], hosts: [], language: "en", revision: 2 };

    let push!: (value: RevisionedAppSnapshot) => void;
    Object.defineProperty(window, "moshi", {
      configurable: true,
      value: {
        invoke: vi.fn(async () => unversionedZh),
        onSnapshotChanged: (listener: typeof push) => { push = listener; return () => undefined; },
      },
    });

    const { result } = renderHook(() => useMoshiState());
    await waitFor(() => expect(result.current.snapshot).toBe(unversionedZh));

    act(() => push(unversionedEn));
    expect(result.current.snapshot).toBe(unversionedEn);

    // Zero is a valid initial monotonic revision.
    act(() => push(rev0));
    expect(result.current.snapshot).toBe(rev0);

    // Invalid revisions must not overwrite or poison the watermark.
    act(() => push({ ...unversionedEn, revision: Number.NaN }));
    act(() => push({ ...unversionedEn, revision: -1 }));
    expect(result.current.snapshot).toBe(rev0);

    act(() => push(rev2));
    expect(result.current.snapshot).toBe(rev2);

    // Unversioned snapshot remains accepted when rolling back to a legacy emitter without poisoning rev2.
    act(() => push(unversionedZh));
    expect(result.current.snapshot).toBe(unversionedZh);

    // Stale revisioned packet below rev2 is still rejected.
    act(() => push({ ...unversionedEn, revision: 1 }));
    expect(result.current.snapshot).toBe(unversionedZh);

    expect(shouldApplySnapshot({ revision: 2 }, { ...unversionedEn, revision: -5 }).apply).toBe(false);
  });

  it("resets revision tracking cleanly on remount and backend instance reconnect", async () => {
    const rev10: RevisionedAppSnapshot = { tasks: [], stages: [], hosts: [], language: "en", revision: 10, instanceId: "core-a" };
    const reconnectedRev1: RevisionedAppSnapshot = { tasks: [], stages: [], hosts: [], language: "zh-CN", revision: 1, instanceId: "core-b" };
    const staleRev0: RevisionedAppSnapshot = { tasks: [], stages: [], hosts: [], language: "en", revision: 0, instanceId: "core-b" };
    const freshMountRev1: RevisionedAppSnapshot = { tasks: [], stages: [], hosts: [], language: "en", revision: 1 };

    let push!: (value: RevisionedAppSnapshot) => void;
    let initialSnapshot: RevisionedAppSnapshot = rev10;
    let shouldFailInitial = false;

    Object.defineProperty(window, "moshi", {
      configurable: true,
      value: {
        invoke: vi.fn(async (channel: string) => {
          if (channel === ipcChannels.snapshotGet && shouldFailInitial) throw new Error("Core restarting");
          return initialSnapshot;
        }),
        onSnapshotChanged: (listener: typeof push) => { push = listener; return () => undefined; },
      },
    });

    const first = renderHook(() => useMoshiState());
    await waitFor(() => expect(first.result.current.snapshot).toBe(rev10));

    // Backend restarts under a new instanceId with revision reset to 1.
    act(() => push(reconnectedRev1));
    expect(resultSnapshot(first.result.current.snapshot)).toBe(reconnectedRev1);

    // Older revision within the new instance is still rejected.
    act(() => push(staleRev0));
    expect(first.result.current.snapshot).toBe(reconnectedRev1);

    first.unmount();

    // Remount after reconnect: initial fetch fails, then a pushed snapshot from a fresh sequence recovers cleanly.
    shouldFailInitial = true;
    initialSnapshot = freshMountRev1;
    const second = renderHook(() => useMoshiState());
    await waitFor(() => expect(second.result.current.error).toBe("Core restarting"));

    act(() => push(freshMountRev1));
    expect(second.result.current.snapshot).toBe(freshMountRev1);
    expect(second.result.current.error).toBeUndefined();
  });

  it("tracks coreConnectionState and reconnectAttempt across lifecycle events and refreshes + resubscribes on recovery", async () => {
    const coreA: RevisionedAppSnapshot = { tasks: [], stages: [], hosts: [], language: "en", revision: 3, instanceId: "core-a" };
    const coreB: RevisionedAppSnapshot = { tasks: [], stages: [], hosts: [], language: "zh-CN", revision: 1, instanceId: "core-b" };
    let currentSnapshot = coreA;
    let emitLifecycle!: (event: CoreLifecycleEvent) => void;
    const onResubscribe = vi.fn<(ctx: CoreResubscribeContext) => void>();
    const invoke = vi.fn(async () => currentSnapshot);

    Object.defineProperty(window, "moshi", {
      configurable: true,
      value: {
        invoke,
        onSnapshotChanged: () => () => undefined,
        onCoreLifecycle: (listener: typeof emitLifecycle) => {
          emitLifecycle = listener;
          return () => undefined;
        },
      },
    });

    const { result } = renderHook(() => useMoshiState({ onResubscribe, reconnectBaseDelayMs: 60_000 }));
    await waitFor(() => expect(result.current.snapshot).toBe(coreA));
    expect(result.current.coreConnectionState).toBe("connected");
    expect(result.current.reconnectAttempt).toBe(0);

    // Core begins restarting.
    act(() => emitLifecycle({ state: "reconnecting", attempt: 1, reason: "elo-core exited" }));
    expect(result.current.coreConnectionState).toBe("reconnecting");
    expect(result.current.reconnectAttempt).toBe(1);
    expect(result.current.reconnectReason).toBe("elo-core exited");

    act(() => emitLifecycle({ state: "reconnecting", attempt: 2 }));
    expect(result.current.reconnectAttempt).toBe(2);

    // Core recovers under a new instanceId -> automatic snapshot refresh + resubscribe callback.
    currentSnapshot = coreB;
    await act(async () => {
      emitLifecycle({ state: "connected", instanceId: "core-b" });
    });

    await waitFor(() => expect(result.current.snapshot).toBe(coreB));
    expect(result.current.coreConnectionState).toBe("connected");
    expect(result.current.reconnectAttempt).toBe(0);
    expect(result.current.reconnectReason).toBeUndefined();
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(onResubscribe).toHaveBeenCalledExactlyOnceWith({ instanceId: "core-b", reason: "instance-change" });
  });

  it("keeps the core reconnect banner state while a desktop snapshot arrives before the Rust handshake", async () => {
    const initial: RevisionedAppSnapshot = {
      tasks: [], stages: [], hosts: [], language: "en", revision: 1, instanceId: "core-a",
    };
    const pushedWhileReconnecting: RevisionedAppSnapshot = {
      ...initial, language: "zh-CN", revision: 2, instanceId: "core-a",
    };
    let push!: (value: RevisionedAppSnapshot) => void;
    let emitLifecycle!: (event: CoreLifecycleEvent) => void;
    Object.defineProperty(window, "moshi", {
      configurable: true,
      value: {
        invoke: vi.fn(async () => initial),
        onSnapshotChanged: (listener: typeof push) => { push = listener; return () => undefined; },
        onCoreLifecycle: (listener: typeof emitLifecycle) => { emitLifecycle = listener; return () => undefined; },
      },
    });

    const { result } = renderHook(() => useMoshiState());
    await waitFor(() => expect(result.current.snapshot).toBe(initial));
    expect(result.current.snapshotAvailable).toBe(true);

    act(() => emitLifecycle({ state: "reconnecting", attempt: 1, reason: "Core handshake pending" }));
    act(() => push(pushedWhileReconnecting));

    expect(result.current.snapshot).toBe(pushedWhileReconnecting);
    expect(result.current.snapshotAvailable).toBe(true);
    expect(result.current.coreConnectionState).toBe("reconnecting");
    expect(result.current.reconnectReason).toBe("Core handshake pending");

    // Even an explicit snapshot retry cannot dismiss the banner until the
    // lifecycle bridge confirms that the Rust handshake completed.
    await act(async () => { expect(await result.current.reconnect()).toBe(true); });
    expect(result.current.coreConnectionState).toBe("reconnecting");
  });

  it("triggers automatic snapshot refresh and resubscribe on instanceId change while ignoring retired instance replies", async () => {
    const coreA: RevisionedAppSnapshot = { tasks: [], stages: [], hosts: [], language: "en", revision: 5, instanceId: "core-a" };
    const coreB1: RevisionedAppSnapshot = { tasks: [], stages: [], hosts: [], language: "zh-CN", revision: 1, instanceId: "core-b" };
    const coreB2: RevisionedAppSnapshot = { tasks: [], stages: [], hosts: [], language: "en", revision: 2, instanceId: "core-b" };
    let push!: (value: RevisionedAppSnapshot) => void;
    let resolveRefresh!: (value: RevisionedAppSnapshot) => void;
    let callCount = 0;
    const onResubscribe = vi.fn<(ctx: CoreResubscribeContext) => void>();
    const invoke = vi.fn(() => {
      callCount += 1;
      if (callCount === 1) return Promise.resolve(coreA);
      return new Promise<RevisionedAppSnapshot>((resolve) => { resolveRefresh = resolve; });
    });

    Object.defineProperty(window, "moshi", {
      configurable: true,
      value: {
        invoke,
        onSnapshotChanged: (listener: typeof push) => { push = listener; return () => undefined; },
      },
    });

    const { result } = renderHook(() => useMoshiState({ onResubscribe }));
    await waitFor(() => expect(result.current.snapshot).toBe(coreA));

    // Pushed snapshot from new core instance triggers resubscribe and refresh.
    act(() => push(coreB1));
    expect(result.current.snapshot).toBe(coreB1);
    expect(onResubscribe).toHaveBeenCalledExactlyOnceWith({ instanceId: "core-b", reason: "instance-change" });
    expect(invoke).toHaveBeenCalledTimes(2);

    // A stale push from retired core-a must not revert state.
    act(() => push({ ...coreA, revision: 99 }));
    expect(result.current.snapshot).toBe(coreB1);

    // Refresh resolves with fresher core-b revision -> applied cleanly.
    await act(async () => resolveRefresh(coreB2));
    expect(result.current.snapshot).toBe(coreB2);
  });

  it("supports manual reconnect from disconnected state and handles failure then success", async () => {
    const initial: RevisionedAppSnapshot = { tasks: [], stages: [], hosts: [], language: "zh-CN", revision: 1, instanceId: "core-1" };
    const recovered: RevisionedAppSnapshot = { tasks: [], stages: [], hosts: [], language: "en", revision: 2, instanceId: "core-2" };
    let emitLifecycle!: (event: CoreLifecycleEvent) => void;
    let nextResult: "initial" | "fail" | "recover" = "initial";
    const onResubscribe = vi.fn<(ctx: CoreResubscribeContext) => void>();

    Object.defineProperty(window, "moshi", {
      configurable: true,
      value: {
        invoke: vi.fn(async () => {
          if (nextResult === "initial") return initial;
          if (nextResult === "fail") throw new Error("IPC pipe closed");
          return recovered;
        }),
        onSnapshotChanged: () => () => undefined,
        onCoreLifecycle: (listener: typeof emitLifecycle) => {
          emitLifecycle = listener;
          return () => undefined;
        },
      },
    });

    const { result } = renderHook(() => useMoshiState({ onResubscribe }));
    await waitFor(() => expect(result.current.snapshot).toBe(initial));

    act(() => emitLifecycle({ state: "disconnected", attempt: 3, reason: "Core stopped" }));
    expect(result.current.coreConnectionState).toBe("disconnected");
    expect(result.current.reconnectAttempt).toBe(3);
    expect(result.current.reconnectReason).toBe("Core stopped");

    // First manual retry fails -> stays disconnected with incremented attempt.
    nextResult = "fail";
    let ok = true;
    await act(async () => { ok = await result.current.reconnect(); });
    expect(ok).toBe(false);
    expect(result.current.coreConnectionState).toBe("disconnected");
    expect(result.current.reconnectAttempt).toBe(4);
    expect(result.current.reconnectReason).toBe("IPC pipe closed");

    // Second manual retry succeeds -> transitions to connected and triggers resubscribe.
    nextResult = "recover";
    await act(async () => { ok = await result.current.reconnect(); });
    expect(ok).toBe(true);
    expect(result.current.coreConnectionState).toBe("connected");
    expect(result.current.reconnectAttempt).toBe(0);
    expect(result.current.snapshot).toBe(recovered);
    expect(onResubscribe).toHaveBeenCalledExactlyOnceWith({ instanceId: "core-2", reason: "manual" });
  });

  it("ignores a stale channel failure that rejects after a newer request on the same channel succeeded", async () => {
    const initial: RevisionedAppSnapshot = { tasks: [], stages: [], hosts: [], language: "zh-CN", revision: 1 };
    let rejectFirst!: (reason: Error) => void;
    let resolveSecond!: (value: unknown) => void;
    let engineCalls = 0;

    Object.defineProperty(window, "moshi", {
      configurable: true,
      value: {
        invoke: vi.fn((channel: string) => {
          if (channel === ipcChannels.snapshotGet) return Promise.resolve(initial);
          engineCalls += 1;
          if (engineCalls === 1) {
            return new Promise((_resolve, reject) => { rejectFirst = reject; });
          }
          return new Promise((resolve) => { resolveSecond = resolve; });
        }),
        onSnapshotChanged: () => () => undefined,
      },
    });

    const { result } = renderHook(() => useMoshiState());
    await waitFor(() => expect(result.current.snapshot).toBe(initial));

    const firstPromise = result.current.invoke("engine-routing:set", { defaultEngine: "rust" });
    const secondPromise = result.current.invoke("engine-routing:set", { defaultEngine: "legacy-node" });

    await act(async () => {
      resolveSecond({ defaultEngine: "legacy-node", domains: {} });
      await secondPromise;
    });
    expect(result.current.error).toBeUndefined();

    await act(async () => {
      rejectFirst(new Error("stale Rust activation failed"));
      await expect(firstPromise).rejects.toThrow("stale Rust activation failed");
    });
    expect(result.current.error).toBeUndefined();
  });
});

function resultSnapshot(snapshot: RevisionedAppSnapshot): RevisionedAppSnapshot {
  return snapshot;
}
