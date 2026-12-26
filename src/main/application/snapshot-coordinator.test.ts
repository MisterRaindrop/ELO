import { describe, expect, it, vi } from "vitest";
import type { HostRecord, SessionRecord, TaskRecord } from "../../shared/contracts";
import { SnapshotCoordinator, snapshotDelta, startHostPolling } from "./snapshot-coordinator";

const host: HostRecord = {
  id: "host-1",
  displayName: "Devbox",
  address: "100.64.0.10",
  sshPort: 22,
  username: "dev",
  authKind: "ssh-agent",
  preferredTransport: "mosh",
  createdAt: "2026-09-08T00:00:00.000Z",
  updatedAt: "2026-09-08T00:00:00.000Z",
};

const task: TaskRecord = {
  id: "task-1",
  title: "Build hub",
  stage: "develop",
  priority: "high",
  checklist: [],
  sessionId: "host-1:session-1",
  createdAt: "2026-09-08T00:00:00.000Z",
  updatedAt: "2026-09-08T00:00:00.000Z",
};

const session: SessionRecord = {
  id: "host-1:session-1",
  provider: "ccmux",
  hostId: "host-1",
  remoteSessionId: "session-1",
  runtimeState: "waiting",
};

describe("SnapshotCoordinator", () => {
  it("diffs only changed domains across skipped revisions and preserves order after deletes", async () => {
    const hosts = Array.from({ length: 20 }, (_, i) => ({ ...host, id: "h" + i }));
    const tasks = Array.from({ length: 100 }, (_, i) => ({ ...task, id: "t" + i }));
    const coordinator = new SnapshotCoordinator({ list: async () => tasks }, { list: async () => hosts },
      { snapshot: async target => Array.from({ length: 50 }, (_, i) => ({
        ...session, hostId: target.id, id: target.id + "-" + i,
      })) });
    await coordinator.initialize();
    const read = () => ({ snapshot: coordinator.getSnapshot(), revision: coordinator.businessRevision });
    const base = read();
    await coordinator.syncHost("h3", { silent: true });
    expect(read().revision).toBe(base.revision);
    coordinator.replaceHostSessions("h8", [{ ...session, id: "h8-active", hostId: "h8" }]);
    const next = read();
    const delta = snapshotDelta(base, next);
    expect(delta).toEqual({ baseRevision: base.revision, revision: base.revision + 1,
      hosts: { changed: [next.snapshot.hosts[8]] } });
    expect(JSON.stringify(delta).length).toBeLessThan(JSON.stringify(next.snapshot).length / 10);
    tasks.splice(4, 1);
    tasks.reverse();
    await coordinator.reloadTasks();
    tasks[1].title = "update";
    await coordinator.reloadTasks();
    expect(snapshotDelta(next, read())).toEqual({
      baseRevision: next.revision, revision: next.revision + 2,
      tasks: { ids: tasks.map(item => item.id), changed: [tasks[1]] },
    });
  });

  it("starts local services while a remote probe is pending and converges independently", async () => {
    let resolve!: (sessions: SessionRecord[]) => void;
    const remote = new Promise<SessionRecord[]>((done) => { resolve = done; });
    const local = { ...host, id: "local" };
    const coordinator = new SnapshotCoordinator(
      { list: async () => [] }, { list: async () => [host, local] },
      { snapshot: (target) => target.id === local.id ? Promise.resolve([]) : remote },
    );
    const initial = await coordinator.initialize((target) => target.id === local.id);
    expect(initial.hosts.map((h) => h.runtimeState)).toEqual(["syncing", "online"]);
    expect([...coordinator.pendingInitialProbes.keys()]).toEqual([host.id]);
    resolve([session]);
    await coordinator.pendingInitialProbes.get(host.id);
    expect(coordinator.pendingInitialProbes.size).toBe(0);
    expect(coordinator.getSnapshot().hosts[0].runtimeState).toBe("online");
  });

  it.each(["online", "offline", "disconnect"])("holds the original barrier through replacement until %s", async (result) => {
    const probes: Array<{ resolve: (value: SessionRecord[]) => void; reject: (error: Error) => void }> = [];
    const coordinator = new SnapshotCoordinator(
      { list: async () => [] }, { list: async () => [host] },
      { snapshot: () => new Promise<SessionRecord[]>((resolve, reject) => probes.push({ resolve, reject })) },
    );
    await coordinator.initialize(() => false);
    const ready = coordinator.pendingInitialProbes.get(host.id)!;
    const settled = vi.fn();
    void ready.then(settled);
    const replaced = coordinator.syncHost(host.id);
    const latest = coordinator.syncHost(host.id);
    await replaced;
    expect(coordinator.pendingInitialProbes.get(host.id)).toBe(ready);
    expect(settled).not.toHaveBeenCalled();
    if (result === "disconnect") coordinator.disconnectHost(host.id);
    else if (result === "offline") probes[2].reject(new Error("offline"));
    else probes[2].resolve([session]);
    await ready;
    expect(coordinator.pendingInitialProbes.size).toBe(0);
    expect(coordinator.getSnapshot().hosts[0]).toMatchObject({
      runtimeState: result === "disconnect" ? "disconnected" : result, sessions: result === "online" ? [session] : [],
    });
    await latest;
  });

  it("uses the supplied startup language and publishes language changes to renderers", async () => {
    const coordinator = new SnapshotCoordinator(
      { list: async () => [] }, { list: async () => [] }, { snapshot: async () => [] }, "en",
    );
    const renderer = vi.fn();
    coordinator.subscribe(renderer, { businessOnly: true });
    await coordinator.initialize();
    expect(coordinator.getSnapshot().language).toBe("en");
    renderer.mockClear();
    expect(coordinator.setLanguage("zh-CN").language).toBe("zh-CN");
    expect(renderer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ language: "zh-CN" }));
  });

  it("suppresses timestamp-only renderer pushes and still emits each business change on its probe", async () => {
    vi.useFakeTimers();
    let notice: string | undefined;
    let tasks = [task];
    const probe = vi.fn<() => Promise<SessionRecord[]>>().mockResolvedValue([session]);
    const coordinator = new SnapshotCoordinator(
      { list: async () => tasks }, { list: async () => [host] }, { snapshot: probe },
      "zh-CN", undefined, undefined, undefined, { hostNotice: () => notice },
    );
    const renderer = vi.fn();
    const internal = vi.fn();
    coordinator.subscribe(renderer, { businessOnly: true });
    coordinator.subscribe(internal);
    try {
      await coordinator.initialize();
      renderer.mockClear();
      internal.mockClear();
      const poll = () => coordinator.syncHost(host.id, { silent: true });
      const firstTimestamp = coordinator.getSnapshot().hosts[0].lastSyncedAt;
      vi.advanceTimersByTime(5_000);
      probe.mockResolvedValueOnce([{
        runtimeState: session.runtimeState, remoteSessionId: session.remoteSessionId,
        hostId: session.hostId, provider: session.provider, id: session.id,
      }]);
      await poll();
      expect(renderer).not.toHaveBeenCalled();
      expect(internal).toHaveBeenCalledOnce();
      expect(coordinator.getSnapshot().hosts[0].lastSyncedAt).not.toBe(firstTimestamp);

      const active = { ...session, runtimeState: "working" as const, displayName: "Updated" };
      const added = { ...session, id: "new", remoteSessionId: "new" };
      probe.mockResolvedValueOnce([active, added]);
      await poll();
      expect(renderer).toHaveBeenLastCalledWith(expect.objectContaining({ hosts: [
        expect.objectContaining({ sessions: [expect.objectContaining(active), expect.objectContaining(added)] }),
      ] }));
      probe.mockResolvedValue([added, active]);
      await poll();
      expect(renderer).toHaveBeenCalledTimes(2);
      expect(renderer.mock.lastCall?.[0].hosts[0].sessions.map((entry: SessionRecord) => entry.id)).toEqual([added.id, active.id]);

      notice = "Maintenance";
      coordinator.publish();
      expect(renderer.mock.lastCall?.[0].hosts[0].notice).toBe(notice);
      tasks = [{ ...task, sessionId: added.id }];
      await coordinator.reloadTasks();
      expect(renderer.mock.lastCall?.[0].hosts[0].sessions[0].taskId).toBe(task.id);

      probe.mockRejectedValue(new Error("Host down"));
      await poll();
      await poll();
      await poll();
      expect(renderer.mock.lastCall?.[0].hosts[0].runtimeState).toBe("offline");
      probe.mockResolvedValue([added, active]);
      await poll();
      expect(renderer.mock.lastCall?.[0].hosts[0].runtimeState).toBe("online");
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears removed-host refreshes and cannot restart refresh timers after disposal", async () => {
    vi.useFakeTimers();
    let hosts = [host];
    const coordinator = new SnapshotCoordinator({ list: async () => [] }, { list: async () => hosts }, { snapshot: async () => [] });
    try {
      await coordinator.initialize();
      coordinator.scheduleStatusRefresh(host.id);
      hosts = [];
      await coordinator.reloadHosts();
      expect(vi.getTimerCount()).toBe(0);
      coordinator.disposeStatusRefresh();
      coordinator.scheduleStatusRefresh(host.id);
      expect(vi.getTimerCount()).toBe(0);
    } finally { coordinator.disposeStatusRefresh(); vi.useRealTimers(); }
  });

  it("polls initialized local hosts during a stalled initial remote probe and stops during initialization", async () => {
    vi.useFakeTimers();
    let finish!: (sessions: SessionRecord[]) => void;
    const remote = { ...host, id: "remote" };
    const snapshot = vi.fn(async (entry: HostRecord) => entry.id === remote.id ? new Promise<SessionRecord[]>((resolve) => { finish = resolve; }) : []);
    const coordinator = new SnapshotCoordinator({ list: async () => [] }, { list: async () => [host, remote] }, { snapshot });
    const stop = startHostPolling(coordinator);
    const initialized = coordinator.initialize();
    try {
      await vi.advanceTimersByTimeAsync(5_000);
      expect(snapshot.mock.calls.filter(([entry]) => entry.id === host.id)).toHaveLength(2);
      stop(); coordinator.disposeStatusRefresh();
      finish([]);
      await vi.advanceTimersByTimeAsync(15_000);
      await initialized;
      expect(snapshot.mock.calls.filter(([entry]) => entry.id === host.id)).toHaveLength(2);
    } finally { stop(); coordinator.disposeStatusRefresh(); vi.useRealTimers(); }
  });
  it("does not resurrect, reconnect, or revert a host changed while its sync is in flight", async () => {
    let hosts: HostRecord[] = [host, { ...host, id: "host-2", address: "100.64.0.11" }];
    const pending: Array<(sessions: SessionRecord[]) => void> = [];
    const coordinator = new SnapshotCoordinator(
      { list: async () => [] },
      { list: async () => hosts },
      { snapshot: () => new Promise<SessionRecord[]>((resolve) => pending.push(resolve)) },
    );
    const initialized = coordinator.initialize();
    await vi.waitFor(() => expect(pending).toHaveLength(2));

    // host-1 is deleted and host-2 is renamed then manually disconnected
    // before the remote probes answer.
    hosts = [{ ...host, id: "host-2", address: "100.64.0.11", displayName: "Renamed" }];
    await coordinator.reloadHosts();
    coordinator.disconnectHost("host-2");
    for (const resolve of pending) resolve([]);
    await initialized;

    const snapshot = coordinator.getSnapshot();
    expect(snapshot.hosts.map((candidate) => candidate.host.id)).toEqual(["host-2"]);
    expect(snapshot.hosts[0]?.host.displayName).toBe("Renamed");
    expect(snapshot.hosts[0]?.runtimeState).toBe("disconnected");
  });

  it("loads local tasks, syncs hosts, and restores task links", async () => {
    const coordinator = new SnapshotCoordinator(
      { list: async () => [task] },
      { list: async () => [host] },
      { snapshot: async () => [session] },
    );

    const snapshots: string[] = [];
    coordinator.subscribe((value) => snapshots.push(value.hosts[0]?.runtimeState ?? "none"));
    const result = await coordinator.initialize();

    expect(snapshots).toContain("connecting");
    expect(snapshots).toContain("syncing");
    expect(result.hosts[0]?.runtimeState).toBe("online");
    expect(result.hosts[0]?.sessions[0]?.taskId).toBe("task-1");
  });

  it("isolates an offline host and keeps local tasks available", async () => {
    const coordinator = new SnapshotCoordinator(
      { list: async () => [task] },
      { list: async () => [host] },
      { snapshot: async () => Promise.reject(new Error("SSH unavailable")) },
    );

    const result = await coordinator.initialize();

    expect(result.tasks).toHaveLength(1);
    expect(result.hosts[0]?.runtimeState).toBe("offline");
    expect(result.hosts[0]?.error).toBe("SSH unavailable");
  });

  it("does not connect or poll a host that was manually disconnected", async () => {
    const snapshot = vi.fn().mockResolvedValue([session]);
    const disabledHost = { ...host, autoConnect: false };
    const coordinator = new SnapshotCoordinator(
      { list: async () => [task] },
      { list: async () => [disabledHost] },
      { snapshot },
      "zh-CN",
      {
        list: async () => [{
          ...session,
          provider: "tmux" as const,
          runtimeState: "ready" as const,
        }],
      },
    );

    const initialized = await coordinator.initialize();
    await coordinator.syncAll({ silent: true });

    expect(snapshot).not.toHaveBeenCalled();
    expect(initialized.hosts[0]).toMatchObject({
      runtimeState: "disconnected",
      sessions: [{ runtimeState: "unavailable" }],
    });
  });

  it("marks an active host and its sessions disconnected on demand", async () => {
    const coordinator = new SnapshotCoordinator(
      { list: async () => [task] },
      { list: async () => [host] },
      { snapshot: async () => [session] },
    );
    await coordinator.initialize();

    const disconnected = coordinator.disconnectHost(host.id);

    expect(disconnected.runtimeState).toBe("disconnected");
    expect(disconnected.sessions[0]?.runtimeState).toBe("unavailable");
    expect(disconnected.sessions[0]?.taskId).toBe(task.id);
  });

  it("does not mark an online host offline for one transient background failure", async () => {
    let fail = false;
    const coordinator = new SnapshotCoordinator(
      { list: async () => [task] },
      { list: async () => [host] },
      {
        snapshot: async () => {
          if (fail) throw new Error("temporary timeout");
          return [session];
        },
      },
    );
    await coordinator.initialize();
    fail = true;

    await coordinator.syncAll({ silent: true });
    const result = coordinator.getSnapshot();

    expect(result.hosts[0]?.runtimeState).toBe("online");
    expect(result.hosts[0]?.sessions[0]?.runtimeState).toBe("waiting");
    expect(result.hosts[0]?.error).toBe("temporary timeout");
  });

  it("keeps manually configured tmux and shell connections beside ccmux sessions", async () => {
    const manual: SessionRecord = {
      id: "manual:host-1:debug",
      provider: "tmux",
      hostId: "host-1",
      remoteSessionId: "%8",
      tmuxPane: "%8",
      displayName: "Database debug",
      runtimeState: "ready",
    };
    const coordinator = new SnapshotCoordinator(
      { list: async () => [] },
      { list: async () => [host] },
      { snapshot: async () => [session] },
      "en",
      { list: async () => [manual] },
    );

    const result = await coordinator.initialize();

    expect(result.hosts[0]?.sessions.map((value) => value.provider)).toEqual([
      "ccmux",
      "tmux",
    ]);
    expect(result.hosts[0]?.sessions[1]?.displayName).toBe("Database debug");
  });

  it("keeps a durable Task link while its host goes offline and reconnects", async () => {
    const manual: SessionRecord = {
      id: task.sessionId!,
      provider: "tmux",
      hostId: host.id,
      remoteSessionId: "12",
      tmuxPane: "12",
      displayName: "12",
      runtimeState: "ready",
    };
    let offline = true;
    const coordinator = new SnapshotCoordinator(
      { list: async () => [task] },
      { list: async () => [host] },
      {
        snapshot: async () => {
          if (offline) throw new Error("temporary network loss");
          return [];
        },
      },
      "zh-CN",
      { list: async () => [manual] },
    );

    const disconnected = await coordinator.initialize();
    expect(disconnected.tasks[0]?.sessionId).toBe(manual.id);
    expect(disconnected.hosts[0]?.sessions[0]).toMatchObject({
      id: manual.id,
      taskId: task.id,
    });

    offline = false;
    const reconnected = await coordinator.syncHost(host.id);
    expect(reconnected.sessions[0]).toMatchObject({
      id: manual.id,
      taskId: task.id,
      runtimeState: "ready",
    });
    expect(coordinator.getSnapshot().tasks[0]?.sessionId).toBe(manual.id);
  });

  it("keeps a Hub-hidden ccmux session hidden across remote refreshes", async () => {
    const hidden = new Set([session.id]);
    const coordinator = new SnapshotCoordinator(
      { list: async () => [] },
      { list: async () => [host] },
      { snapshot: async () => [session] },
      "en",
      undefined,
      { list: async () => [...hidden] },
    );

    const initial = await coordinator.initialize();
    expect(initial.hosts[0]?.sessions).toEqual([]);

    hidden.clear();
    await coordinator.reloadHiddenSessions();
    const refreshedHost = await coordinator.syncHost(host.id);
    expect(refreshedHost.sessions).toEqual([session]);
  });

  it("times out a stuck host sync, marks it offline, and can surface the error", async () => {
    vi.useFakeTimers();
    let stuck = false;
    let pending: AbortSignal | undefined;
    const coordinator = new SnapshotCoordinator(
      { list: async () => [] },
      { list: async () => [host] },
      {
        snapshot: async (_host, signal) => {
          pending = signal;
          if (stuck) return new Promise<SessionRecord[]>(() => undefined);
          return [];
        },
      },
      "en",
      undefined,
      undefined,
      undefined,
      { hostSyncTimeoutMs: 50 },
    );
    await coordinator.initialize();
    stuck = true;

    const sync = expect(
      coordinator.syncHost(host.id, { throwOnError: true }),
    ).rejects.toThrow("Host connection timed out after 1 seconds");
    await vi.advanceTimersByTimeAsync(50);

    await sync;
    expect(pending?.aborted).toBe(true);
    expect(coordinator.getSnapshot().hosts[0]?.runtimeState).toBe("offline");
    vi.useRealTimers();
  });

  it("cancels outstanding reads on replacement and manual disconnection", async () => {
    const signals: AbortSignal[] = [];
    const coordinator = new SnapshotCoordinator(
      { list: async () => [] }, { list: async () => [host] },
      { snapshot: async (_host, signal) => {
        signals.push(signal);
        if (signals.length > 1) return new Promise<never>(() => undefined);
        return [];
      } },
    );
    await coordinator.initialize();
    const first = coordinator.syncHost(host.id);
    const second = coordinator.syncHost(host.id);
    expect(signals[1].aborted).toBe(true);
    coordinator.disconnectHost(host.id);
    expect(signals[2].aborted).toBe(true);
    await Promise.all([first, second]);
    expect(coordinator.getSnapshot().hosts[0].runtimeState).toBe("disconnected");
  });

  it("does not publish an older probe after a newer probe succeeds", async () => {
    const pending: Array<{ resolve: (sessions: SessionRecord[]) => void; reject: (error: Error) => void }> = [];
    const coordinator = new SnapshotCoordinator(
      { list: async () => [] }, { list: async () => [host] },
      { snapshot: () => new Promise<SessionRecord[]>((resolve, reject) => pending.push({ resolve, reject })) },
    );
    const initial = coordinator.initialize();
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending.shift()!.resolve([]);
    await initial;
    const older = coordinator.syncHost(host.id);
    const newer = coordinator.syncHost(host.id);
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    pending[1].resolve([{ ...session, remoteSessionId: "new" }]);
    await newer;
    pending[0].resolve([{ ...session, remoteSessionId: "stale" }]);
    await older;
    expect(coordinator.getSnapshot().hosts[0]?.sessions[0]?.remoteSessionId).toBe("new");
  });

  it("does not apply a probe for an edited host to its replacement", async () => {
    let hosts = [host];
    const pending: Array<(sessions: SessionRecord[]) => void> = [];
    const coordinator = new SnapshotCoordinator(
      { list: async () => [] }, { list: async () => hosts },
      { snapshot: () => new Promise<SessionRecord[]>((resolve) => pending.push(resolve)) },
    );
    const initial = coordinator.initialize();
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending.shift()!([]);
    await initial;
    const obsolete = coordinator.syncHost(host.id);
    hosts = [{ ...host, address: "100.64.0.99" }];
    await coordinator.reloadHosts();
    pending.shift()!([{ ...session, remoteSessionId: "old-address" }]);
    await obsolete;
    expect(coordinator.getSnapshot().hosts[0]).toMatchObject({ host: { address: "100.64.0.99" }, sessions: [] });
  });
});

it("shares unchanged domains and rows, including equal reloads, and isolates reader mutations", async () => {
  const tasks = [{ ...task, checklist: [...task.checklist] }];
  const sessions = [{ ...session }, { ...session, id: "b" }];
  const hosts = [host, { ...host, id: "other", autoConnect: false }];
  const coordinator = new SnapshotCoordinator(
    { list: async () => tasks }, { list: async () => structuredClone(hosts) }, { snapshot: async () => sessions },
  );
  const push = vi.fn();
  coordinator.subscribe(push, { businessOnly: true });
  const first = await coordinator.initialize();
  push.mockClear();
  const revisions = coordinator.domainRevisions;
  await coordinator.reloadTasks();
  await coordinator.reloadStages();
  await coordinator.reloadHosts();
  coordinator.publish();
  expect(coordinator.getSnapshot()).toBe(first);
  expect(coordinator.domainRevisions).toEqual(revisions);
  expect(push).not.toHaveBeenCalled();

  sessions[1].displayName = "updated";
  await coordinator.syncHost(host.id, { silent: true });
  const changed = coordinator.getSnapshot();
  expect(first.hosts[0].sessions[1].displayName).toBeUndefined();
  expect(changed.hosts[0].sessions[1].displayName).toBe("updated");
  expect(changed.hosts[0].sessions[0]).toBe(first.hosts[0].sessions[0]);
  expect(changed.hosts[1]).toBe(first.hosts[1]);
  expect(changed.tasks).toBe(first.tasks);
  expect(changed.stages).toBe(first.stages);
  expect(coordinator.domainRevisions).toEqual({ ...revisions, hosts: revisions.hosts + 1 });
  expect(push).toHaveBeenCalledExactlyOnceWith(changed);

  tasks[0].title = "renamed";
  const renamed = await coordinator.reloadTasks();
  expect(changed.tasks[0].title).toBe(task.title);
  expect(renamed.hosts).toBe(changed.hosts);
  expect(renamed.stages).toBe(changed.stages);
  expect(renamed.tasks[0].title).toBe("renamed");
  expect(push).toHaveBeenCalledTimes(2);
  const translated = coordinator.setLanguage("zh-CN");
  coordinator.setLanguage("zh-CN");
  expect(translated.hosts).toBe(renamed.hosts);
  expect(translated.tasks).toBe(renamed.tasks);
  expect(push).toHaveBeenCalledTimes(3);
});

it("observes in-place status decorations without mutating a published session", async () => {
  let label = "initial";
  const coordinator = new SnapshotCoordinator(
    { list: async () => [] }, { list: async () => [host] }, { snapshot: async () => [{ ...session }] },
    "en", undefined, undefined, undefined, {
      decorateSessions: (_host, sessions) => {
        sessions[0].displayName = label;
        return sessions;
      },
    },
  );
  const previous = await coordinator.initialize();
  const push = vi.fn();
  coordinator.subscribe(push, { businessOnly: true });
  label = "edited";
  coordinator.refreshStatus(host.id);
  coordinator.refreshStatus(host.id);
  expect(previous.hosts[0].sessions[0].displayName).toBe("initial");
  expect(coordinator.getSnapshot().hosts[0].sessions[0].displayName).toBe("edited");
  expect(push).toHaveBeenCalledOnce();
});

it("keeps a large unchanged board off the 5s polling path", async () => {
  vi.useFakeTimers();
  const tasks = Array.from({ length: 2_000 }, (_, i) => ({ ...task, id: String(i), sessionId: undefined }));
  const coordinator = new SnapshotCoordinator({ list: async () => tasks }, { list: async () => [host] }, { snapshot: async () => [{ ...session }] });
  const initial = await coordinator.initialize();
  const push = vi.fn();
  const accounting = vi.fn();
  coordinator.subscribe(push, { businessOnly: true });
  coordinator.subscribe(accounting);
  const stop = startHostPolling(coordinator);
  const stringify = vi.spyOn(JSON, "stringify");
  try {
    await vi.advanceTimersByTimeAsync(50_000);
    const calls = stringify.mock.calls.length;
    stringify.mockRestore();
    expect(calls).toBe(0);
    expect(accounting).toHaveBeenCalledTimes(10);
    expect(push).not.toHaveBeenCalled();
    const last = coordinator.getSnapshot();
    expect(last.tasks).toBe(initial.tasks);
    expect(last.hosts[0].sessions).toBe(initial.hosts[0].sessions);
    expect(last.hosts[0].lastSyncedAt).not.toBe(initial.hosts[0].lastSyncedAt);
  } finally {
    stringify.mockRestore();
    stop();
    vi.useRealTimers();
  }
});

it("keeps the business update across reentrant no-op refreshes without delivering stale revisions", () => {
  const coordinator = new SnapshotCoordinator({ list: async () => [] }, { list: async () => [] }, { snapshot: async () => [] });
  const seen: string[] = [];
  let nested = false;
  coordinator.subscribe(snapshot => {
    if (nested) return;
    nested = true;
    coordinator.setLanguage(snapshot.language);
    nested = false;
  });
  coordinator.subscribe(snapshot => {
    if (snapshot.language === "en") coordinator.setLanguage("zh-CN");
  }, { businessOnly: true });
  coordinator.subscribe(snapshot => seen.push(snapshot.language), { businessOnly: true });
  coordinator.setLanguage("zh-CN");
  coordinator.setLanguage("en");
  expect(seen).toEqual(["zh-CN", "zh-CN"]);
  expect(coordinator.businessRevision).toBe(3);
});
