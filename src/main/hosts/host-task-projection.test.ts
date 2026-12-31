import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { AppSnapshot, HostRecord, TaskRecord } from "../../shared/contracts";
import type { HostBinding } from "../../shared/uplink/contracts";
import { mobileProjectScope, mobileSnapshot } from "../mobile/protocol";
import { HostBindingRegistry } from "./host-binding";
import { buildHostTaskProjection, HostTaskProjectionSync, writeProjectionScript } from "./host-task-projection";
import { desktopId, HostUplinkStore } from "./host-uplink-store";

const now = "2026-12-31T00:00:00.000Z";
const space = { spaceId: "space", relayUrl: "https://relay.test", enabled: true, clientId: "mac", bypassSystemProxy: false };
const wire = "0123456789abcdef0123456789abcdef";

function binding(id: string): HostBinding {
  return {
    spaceId: space.spaceId, relayUrl: space.relayUrl, localHostId: id, bindingId: "bind-" + id, bindingRevision: 1,
    boundTarget: { address: id + ".test", username: "dev", sshPort: 22 },
    uplinkHostId: id === "a" ? desktopId(wire) : "host_1234567890abcdef", noisePubKey: "public", sshLoopbackPort: 22,
    routePolicy: "auto", enrolledAt: now,
  };
}

function snapshot(): AppSnapshot {
  const task: TaskRecord = {
    id: "one", sessionId: "s-a", title: "Fix merge", description: "Run tests", stage: "todo",
    priority: "high", checklist: [{ id: "item", title: "hidden", done: false }], createdAt: now, updatedAt: now,
  };
  return {
    language: "en", stages: [{ id: "todo", labelZh: "待办", labelEn: "Backlog", color: "red" }],
    tasks: [task, { ...task, id: "two", sessionId: "s-b", title: "private to B" },
      { ...task, id: "other", sessionId: undefined, repo: "/repository" }],
    hosts: ["a", "b"].map((id) => ({
      host: { ...binding(id).boundTarget, id, authKind: "private-key", preferredTransport: "ssh", displayName: id,
        authRef: "keychain://credential", privateKeyPath: "/keys/secret", createdAt: now, updatedAt: now },
      runtimeState: "offline",
      sessions: [{ id: "s-" + id, hostId: id, provider: "tmux", remoteSessionId: "test", agentType: "claude",
        runtimeState: "waiting", cwd: "/wt/src", worktree: { repo: "/repository", path: "/wt", branch: "fix" },
        preview: "private transcript", accountId: "private account" }],
    })),
  };
}

async function temporary() {
  const dir = await mkdtemp(join(tmpdir(), "host-tasks-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(() => vi.useRealTimers());

describe("HostTaskProjectionV1", () => {
  it("matches only explicit links, scopes worktree metadata and emits the wire schema", () => {
    const input = snapshot();
    const projection = buildHostTaskProjection(input, binding("a"), now);
    expect(projection).toEqual({
      v: 1, spaceId: space.spaceId, updatedAt: now, hostId: wire, stages: [{ id: "todo", title: "Backlog" }],
      tasks: [{ id: "one", title: "Fix merge", stageID: "todo", sessionID: "s-a", sessionIds: ["s-a", "tmux:test"],
        assistant: "claude", updatedAt: now, note: "Run tests", needsAttention: true, completed: false,
        priority: "high", repo: "/repository", directory: "/wt/src", branch: "fix" }],
    });
    input.hosts[0].sessions[0].worktree!.connectionKey = "old target";
    expect(buildHostTaskProjection(input, binding("a")).tasks[0].branch).toBe("");
    input.hosts[1].sessions[0].id = "s-a";
    expect(buildHostTaskProjection(input, binding("a")).tasks).toEqual([]);
    Object.assign(input.tasks[2], { hostId: "a" });
    expect(buildHostTaskProjection(input, binding("a")).tasks.map((t) => t.id)).toEqual(["other"]);
    expect(buildHostTaskProjection(input, binding("b")).tasks).toEqual([]);
  });

  it("strips credentials, arbitrary properties, env, transcripts, and SSH material from free text", () => {
    const input = snapshot();
    Object.assign(input.tasks[0], {
      title: "password: hunter2", repo: "https://alice:private@host/repo",
      description: [
        ["-----BEGIN", "OPENSSH PRIVATE KEY-----"].join(" "),
        "private bytes",
        ["-----END", "OPENSSH PRIVATE KEY-----"].join(" "),
      ].join("\n"),
      token: "sensitive", env: { KEY: "sensitive" }, messages: ["sensitive"],
    });
    input.stages[0].labelEn = "ENV_NAME=private";
    input.hosts[0].sessions[0].worktree!.branch = "ssh-ed25519 private";
    const output = JSON.stringify(buildHostTaskProjection(input, binding("a")));
    expect(output).not.toMatch(/hunter2|sensitive|hidden|private|SSH|keychain|ENV_NAME|transcript/u);
  });

  it("keeps large boards within Core's 2 MiB reader limit, trimming old notes ahead of task rows", () => {
    const input = snapshot();
    input.tasks = Array.from({ length: 360 }, (_, i) => ({
      ...input.tasks[0], id: String(i), description: "中".repeat(2048), updatedAt: new Date(i).toISOString(),
    }));
    const projected = buildHostTaskProjection(input, binding("a"));
    expect(Buffer.byteLength(JSON.stringify(projected))).toBeLessThanOrEqual(2 * 1024 * 1024);
    expect(projected.tasks).toHaveLength(360);
    expect(projected.tasks[0].note).toBe("");
    expect(projected.tasks[359].note).toBe(input.tasks[359].description);
  });

  it.skipIf(process.platform === "win32")("atomically replaces only complete UTF-8 payloads with mode 0600", async () => {
    const home = await temporary();
    const path = join(home, ".moshi/state/host-tasks.json");
    const write = (input: string, count = Buffer.byteLength(input)) =>
      spawnSync("sh", ["-c", writeProjectionScript, "tasks", String(count)], { input, env: { ...process.env, HOME: home } });
    const json = JSON.stringify({ title: "更新 $(exit 1)" });
    expect(write(json).status).toBe(0);
    expect(write("partial", 99).status).not.toBe(0);
    expect(await readFile(path, "utf8")).toBe(json);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await readdir(join(home, ".moshi/state"))).toEqual(["host-tasks.json"]);
  });

  it("keeps the same wire IDs in full and scoped mobile snapshots after restart and unbinding", async () => {
    const dir = await temporary();
    let store = new HostUplinkStore(dir, new HostBindingRegistry());
    await store.saveSpace(space);
    await store.saveBinding(binding("a"));
    await store.saveBinding(binding("b"));
    store = new HostUplinkStore(dir, new HostBindingRegistry());
    await store.getSpace();
    const mobile = () => mobileSnapshot(snapshot(), { uplinkHostIdFor: (id) => store.getCachedUplinkHostId(id) });
    expect(mobile().hosts.map((h) => h.uplinkHostID)).toEqual([wire, binding("b").uplinkHostId]);
    expect(mobileProjectScope(mobile(), ["a::/wt"]).workspace.hosts).toMatchObject([{ id: "a", uplinkHostID: wire }]);
    await store.removeBinding("a");
    expect(mobile().hosts[0]).not.toHaveProperty("uplinkHostID");
  });
});

function service() {
  vi.useFakeTimers();
  const input = snapshot();
  const registry = new HostBindingRegistry();
  const store = new HostUplinkStore("unused", registry);
  const bindings = [binding("a"), binding("b")];
  bindings.forEach((item) => registry.registerBinding(item));
  vi.spyOn(store, "getCachedUplinkHostId").mockImplementation((id) => binding(id).uplinkHostId);
  vi.spyOn(store, "read").mockResolvedValue({ schemaVersion: 1, revision: 1, checksum: "", space, bindings, operations: [], pendingOps: [] });
  const write = vi.fn(async (_host: HostRecord, _binding: HostBinding, _json: string) => {});
  const sync = new HostTaskProjectionSync({ store, snapshot: () => input, isLocalHost: () => false, available: () => true, write });
  return { sync, write, input, registry };
}

describe("HostTaskProjectionSync", () => {
  it("does not reconnect a manually disconnected host or target an edited SSH destination", async () => {
    const { sync, write, input } = service();
    input.hosts[0].runtimeState = "disconnected";
    input.hosts[1].host.username = "other-account";
    sync.schedule();
    await vi.advanceTimersByTimeAsync(3000);
    expect(write).not.toHaveBeenCalled();
    input.hosts[0].runtimeState = "online";
    sync.schedule();
    await vi.advanceTimersByTimeAsync(3000);
    expect(write.mock.calls.map(([h]) => h.id)).toEqual(["a"]);
  });

  it("debounces each host, retries failed writes, deduplicates timestamps and clears unlinked tasks", async () => {
    const { sync, write, input } = service();
    write.mockRejectedValueOnce(new Error("offline"));
    sync.schedule();
    await vi.advanceTimersByTimeAsync(2000);
    sync.schedule("b");
    await vi.advanceTimersByTimeAsync(1000);
    expect(write.mock.calls.map(([h]) => h.id)).toEqual(["a"]);
    await vi.advanceTimersByTimeAsync(2000);
    sync.schedule();
    await vi.advanceTimersByTimeAsync(3000);
    expect(write.mock.calls.map(([h]) => h.id)).toEqual(["a", "b", "a"]);
    input.tasks.shift();
    sync.schedule();
    await vi.advanceTimersByTimeAsync(3000);
    expect(write).toHaveBeenCalledTimes(4);
    expect(JSON.parse(write.mock.calls[3][2]).tasks).toEqual([]);
    input.stages[0].labelEn = "New";
    sync.schedule();
    sync.dispose();
    await vi.advanceTimersByTimeAsync(3000);
    expect(write).toHaveBeenCalledTimes(4);
  });

  it("isolates a stalled host and serializes changes while rejecting stale bindings", async () => {
    const { sync, write, input, registry } = service();
    let release!: () => void;
    write.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    sync.schedule();
    await vi.advanceTimersByTimeAsync(3000);
    input.tasks[0].completed = true;
    input.tasks[1].title = "changed";
    registry.bumpRevision("b");
    sync.schedule();
    await vi.advanceTimersByTimeAsync(3000);
    expect(write.mock.calls.map(([h]) => h.id)).toEqual(["a", "b"]);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(write.mock.calls.map(([h]) => h.id)).toEqual(["a", "b", "a"]);
    expect(JSON.parse(write.mock.calls[2][2]).tasks[0].completed).toBe(true);
  });
});
