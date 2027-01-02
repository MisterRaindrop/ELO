import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type {
  HostBinding, PendingUplinkOp, UplinkOnboardingOperation, UplinkSpaceConfig,
} from "../../shared/uplink/contracts";
import { HostBindingRegistry, mainHostBindings } from "./host-binding";
import { HostUplinkStore, HostUplinkStoreCorruptionError } from "./host-uplink-store";

const now = "2026-12-16T01:00:00.000Z";
const relay = { relayUrl: "https://relay.example", spaceId: "s1" };
const space: UplinkSpaceConfig = { ...relay, enabled: true, bypassSystemProxy: false };
const target = { address: "a.example", username: "dev", sshPort: 22 };
const host = { ...target, id: "dev-box" };
const binding: HostBinding = {
  ...relay, localHostId: host.id, bindingId: "binding-A", bindingRevision: 1, boundTarget: target,
  uplinkHostId: "host_0123456789abcdef", noisePubKey: "public-a", sshLoopbackPort: 22,
  routePolicy: "uplink-only", enrolledAt: now,
};
const operation: UplinkOnboardingOperation = {
  ...relay, localHostId: host.id, operationId: "enroll", target,
  startedAt: now, updatedAt: now, stage: "preflight",
};
const pending: PendingUplinkOp = {
  ...relay, localHostId: host.id, opId: "revoke", opType: "revoke-client", targetId: binding.uplinkHostId,
  bindingRevision: binding.bindingRevision, status: "pending", retryCount: 0, createdAt: now, updatedAt: now,
};

let dir: string;
let file: string;
let backup: string;
let marker: string;
let store: HostUplinkStore;

function reopen(path = dir): HostUplinkStore {
  return new HostUplinkStore(path, new HostBindingRegistry());
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "host-uplinks-"));
  file = join(dir, "host-uplinks.json");
  backup = file + ".bak";
  marker = join(dir, "host-uplinks.initialized");
  store = reopen();
});

afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe("HostUplinkStore recovery", () => {
  it("cannot restore consent from the previous backup after an opt-out", async () => {
    await store.saveSpace(space);
    const saved = await store.saveBinding(binding);
    await store.setSummarySync(saved, true);
    await store.setSummarySync(saved, false);
    await writeFile(file, "corrupt");
    expect((await reopen().getBinding(host.id))?.summarySyncEnabled).toBe(false);
  });

  it("persists explicit consent only on the current binding and rejects stale settings updates", async () => {
    await store.saveSpace(space);
    const saved = await store.saveBinding({ ...binding, summarySyncEnabled: true });
    expect(saved.summarySyncEnabled).toBeUndefined();
    await store.setSummarySync(saved, true);
    const optedIn = (await reopen().getBinding(host.id))!;
    expect(optedIn.summarySyncEnabled).toBe(true);
    expect((await store.saveBinding({ ...saved, routePolicy: "auto" })).summarySyncEnabled).toBe(true);
    await store.setSummarySync(saved, false);
    await store.saveBinding(optedIn);
    expect((await reopen().getBinding(host.id))?.summarySyncEnabled).toBe(false);
    const replaced = await store.saveBinding({ ...optedIn, boundTarget: { ...target, username: "other" } });
    expect(replaced.summarySyncEnabled).toBeUndefined();
    await expect(store.setSummarySync(optedIn, true)).rejects.toThrow("Stale");
  });

  it("does not initialize on read and writes only private, checksummed snapshots", async () => {
    expect(await store.read()).toMatchObject({ schemaVersion: 1, revision: 0, bindings: [], operations: [], pendingOps: [] });
    expect(await readdir(dir)).toEqual([]);
    await store.saveBinding(binding);
    const validated = await readFile(file, "utf8");
    const { checksum, ...data } = JSON.parse(validated);
    expect(data).toEqual({ schemaVersion: 1, revision: 1, bindings: [binding], operations: [], pendingOps: [] });
    expect(checksum).toBe(createHash("sha256").update(JSON.stringify(data)).digest("hex"));
    expect(await readdir(dir)).toContain("host-uplinks.initialized");
    await store.saveSpace(space);
    expect(await readFile(backup, "utf8")).toBe(validated);
    expect((await store.read()).revision).toBe(2);
    expect(await reopen(file).getSpace()).toEqual(space);
    expect((await readdir(dir)).sort()).toEqual(["host-uplinks.initialized", "host-uplinks.json", "host-uplinks.json.bak"]);
    if (process.platform !== "win32") {
      for (const path of [file, backup, marker]) expect((await stat(path)).mode & 0o777).toBe(0o600);
    }
  });

  it.each(["malformed", "tampered", "missing"])("recovers a %s primary and retains the verified backup on the next write", async (failure) => {
    await store.saveBinding(binding);
    await store.saveSpace(space);
    const good = await readFile(backup, "utf8");
    if (failure === "missing") await unlink(file);
    if (failure === "malformed") await writeFile(file, "{");
    if (failure === "tampered") await writeFile(file, (await readFile(file, "utf8")).replace("uplink-only", "ssh-only"));
    const restored = reopen();
    expect(await restored.resolveValidBinding(host)).toEqual({ valid: true, binding });
    expect(restored.corruptedNotice).toMatch(/backup/);
    await restored.saveOperation(operation);
    expect(await readFile(backup, "utf8")).toBe(good);
    expect(await reopen().read()).toMatchObject({ revision: 3, bindings: [binding], operations: [operation] });
  });

  it.each(["both corrupt", "both missing", "no backup", "corrupt backup alone"])(
    "fails closed with %s even on a subsequent write",
    async (failure) => {
      await store.saveBinding(binding);
      await store.saveSpace(space);
      if (failure === "both missing" || failure === "corrupt backup alone") await unlink(file);
      else await writeFile(file, "bad primary");
      if (failure === "both missing" || failure === "no backup") await unlink(backup);
      else await writeFile(backup, "bad backup");
      if (failure === "corrupt backup alone") await unlink(marker);
      const snapshots = async () => Promise.all([file, backup, marker].map((p) => readFile(p, "utf8").catch(() => null)));
      const before = await snapshots();
      await expect(store.resolveValidBinding(host)).rejects.toBeInstanceOf(HostUplinkStoreCorruptionError);
      await expect(reopen().saveSpace(space)).rejects.toBeInstanceOf(HostUplinkStoreCorruptionError);
      expect(await snapshots()).toEqual(before);
    },
  );

  it("rejects invalid policy data even with a recomputed checksum", async () => {
    const data = { schemaVersion: 1, revision: 9, bindings: [{ ...binding, routePolicy: "direct" }], pendingOps: [], operations: [] };
    await writeFile(file, JSON.stringify({ ...data, checksum: createHash("sha256").update(JSON.stringify(data)).digest("hex") }));
    await expect(store.read()).rejects.toBeInstanceOf(HostUplinkStoreCorruptionError);
  });

  it("never reissues a lost binding revision after recovering the prior binding from backup", async () => {
    await store.saveBinding(binding);
    const lost = await store.saveBinding({ ...binding, bindingId: "binding-B" });
    await writeFile(file, "damaged");
    const restored = reopen();
    expect(await restored.getBinding(host.id)).toEqual(binding);
    const replacement = await restored.saveBinding({ ...binding, bindingId: "binding-C" });
    expect(replacement.bindingRevision).toBeGreaterThan(lost.bindingRevision);
  });
});

describe("HostUplinkStore binding lifecycle", () => {
  it("preserves launchd persistence when reopening a saved binding", async () => {
    const mac: HostBinding = {
      ...binding,
      capabilities: {
        checkedAt: now, controlOnline: true, sshLogin: true, remoteExec: true, interactiveTerminal: true,
        daemonSocketForward: true, previewForward: true, autopilotReverseForward: true,
        persistence: "launchd", warnings: [],
      },
    };
    await store.saveBinding(mac);
    expect(await reopen().getBinding(host.id)).toEqual(mac);
  });

  it("invalidates Main's default registry even for direct-only hosts without creating configuration", async () => {
    const mainStore = new HostUplinkStore(dir);
    const direct = { ...host, id: "direct-only" };
    mainHostBindings.observeTarget(direct);
    const handle = mainHostBindings.createHandle(direct.id, "port");
    expect(await mainStore.invalidateIfTargetChanged({ ...direct, address: "b.example" })).toBe(false);
    expect(mainHostBindings.isHandleCurrent(handle)).toBe(false);
    expect(await readdir(dir)).toEqual([]);
    const saved = await mainStore.saveBinding({ ...binding, localHostId: direct.id, boundTarget: target });
    const bound = mainHostBindings.createHandle(direct.id, "editor");
    expect(bound.bindingId).toBe(saved.bindingId);
    expect(await mainStore.invalidateIfTargetChanged({ ...direct, username: "other" })).toBe(true);
    expect(mainHostBindings.isHandleCurrent(bound)).toBe(false);
  });

  it.each([{ address: "b.example" }, { username: "ops" }, { sshPort: 2222 }])(
    "self-checks %j and invalidates old handles only on an identity change",
    async (change) => {
      const registry = new HostBindingRegistry();
      await store.saveBinding(binding);
      const reopened = new HostUplinkStore(dir, registry);
      expect(await reopened.resolveValidBinding(host)).toEqual({ valid: true, binding });
      const handle = registry.createHandle(host.id, "forward");
      expect(handle).toMatchObject({ bindingId: binding.bindingId, bindingRevision: 1 });
      expect(await reopened.invalidateIfTargetChanged(host)).toBe(false);
      await reopened.saveBinding({ ...binding, routePolicy: "auto" });
      expect(registry.isHandleCurrent(handle)).toBe(true);
      const edited = { ...host, ...change };
      expect(await reopened.resolveValidBinding(edited)).toEqual({
        valid: false, reason: "target-changed", binding: { ...binding, routePolicy: "auto" },
      });
      expect(await reopened.invalidateIfTargetChanged(edited)).toBe(true);
      expect(await reopened.invalidateIfTargetChanged(edited)).toBe(false);
      expect(registry.getRevision(host.id)).toBe(2);
      expect(registry.isHandleCurrent(handle)).toBe(false);
      expect(await reopen().resolveValidBinding(edited)).toEqual({ valid: false, reason: "not-bound" });
      expect(await reopened.listPendingOps()).toEqual([]);
    },
  );

  it("persists all nine checkpoints and commits the verified binding in the same revision", async () => {
    const stages = ["preflight", "staged", "identity-persisted", "registered", "authorized",
      "service-started", "control-online", "ssh-verified"] as const;
    for (const stage of stages) {
      await store.saveOperation({ ...operation, stage });
      store = reopen();
      expect((await store.getOperation(operation.operationId))?.stage).toBe(stage);
    }
    const committed = { ...operation, stage: "committed" as const };
    await expect(store.saveOperation(committed, { ...binding, localHostId: "other" })).rejects.toThrow("mismatch");
    expect(await store.listBindings()).toEqual([]);
    await store.saveOperation(committed, binding);
    expect(await store.read()).toMatchObject({ revision: 9, operations: [committed], bindings: [{ bindingId: binding.bindingId }] });
    expect(JSON.parse(await readFile(backup, "utf8"))).toMatchObject({ revision: 8, operations: [{ stage: "ssh-verified" }], bindings: [] });
    await expect(store.saveOperation(operation)).rejects.toThrow("checkpoint");
    await store.saveOperation(committed, binding);
    expect((await store.read()).revision).toBe(9);
    await store.removeBinding(host.id);
    await store.saveOperation(committed, binding);
    expect(await store.listBindings()).toEqual([]);
    expect(await store.removeOperation(operation.operationId)).toBe(true);
    expect(await store.getOperation(operation.operationId)).toBeUndefined();
  });

  it("serializes concurrent saves, resumes a failed checkpoint and allows an existing host to skip registration", async () => {
    await Promise.all([
      store.saveOperation(operation),
      new HostUplinkStore(file, store.registry).saveSpace(space),
      store.saveOperation({ ...operation, operationId: "other" }),
    ]);
    expect(await store.read()).toMatchObject({ revision: 3, space, operations: [operation, { operationId: "other" }] });
    await expect(store.saveOperation({ ...operation, stage: "committed" }, binding)).rejects.toThrow("checkpoint");
    await expect(store.saveOperation({ ...operation, target: { ...target, username: "other" } })).rejects.toThrow("checkpoint");
    await store.saveOperation({ ...operation, stage: "authorized" });
    await store.saveOperation({ ...operation, stage: "failed", lastError: "disconnected" });
    expect(await reopen().getOperation("enroll")).toMatchObject({ stage: "failed", lastError: "disconnected" });
    await store.saveOperation({ ...operation, stage: "authorized" });
    expect(await store.getOperation("enroll")).not.toHaveProperty("lastError");
  });

  it("keeps local removal separate and persists scoped revocations before deleting the binding", async () => {
    await store.saveBinding(binding);
    expect(await store.removeBinding(host.id, 999)).toBe(false);
    const lost = { ...pending, opId: "lost", localHostId: undefined, bindingRevision: undefined, targetId: "client-2" };
    const remote = { ...pending, opId: "cleanup", opType: "revoke-remote-client" as const, clientPubKey: "lost-key" };
    const retire = { ...pending, opId: "retire", opType: "decommission-host" as const };
    await Promise.all([pending, lost, remote, retire].map((op) => store.enqueuePendingOp(op)));
    await store.markPendingOpStatus("revoke", "in-progress");
    await store.markPendingOpStatus("revoke", "failed", "offline");
    await store.enqueuePendingOp(pending);
    expect(await store.removeBinding(host.id, 1)).toBe(true);
    const previous = JSON.parse(await readFile(backup, "utf8"));
    expect(previous.pendingOps).toHaveLength(4);
    expect(previous.bindings).toEqual([binding]);
    const reopened = reopen();
    expect(await reopened.listBindings()).toEqual([]);
    expect(await reopened.listPendingOps()).toEqual([
      expect.objectContaining({ status: "failed", retryCount: 1, lastError: "offline" }), lost, remote, retire,
    ]);
    expect(await reopened.completePendingOp("lost")).toBe(true);
    expect(await reopened.completePendingOp("revoke", 99)).toBe(false);
    expect(await reopened.completePendingOp("revoke", 1)).toBe(true);
    expect(await reopened.listPendingOps()).toEqual([remote, retire]);
  });

  it("refuses to start or complete stale work after deletion, restart and re-binding to the same host ID", async () => {
    await store.saveBinding(binding);
    await store.enqueuePendingOp(pending);
    await store.removeBinding(host.id);
    store = reopen();
    const rebound = await store.saveBinding({ ...binding, bindingId: "binding-B", boundTarget: { ...target, address: "b.example" } });
    expect(rebound.bindingRevision).toBeGreaterThan(binding.bindingRevision);
    expect(await store.markPendingOpStatus(pending.opId, "in-progress")).toBe(false);
    expect(await store.completePendingOp(pending.opId, pending.bindingRevision)).toBe(false);
    expect(await store.completePendingOp(pending.opId, rebound.bindingRevision)).toBe(false);
    expect(await store.removeBinding(host.id, pending.bindingRevision)).toBe(false);
    expect(await store.getBinding(host.id)).toEqual(rebound);
    expect(await store.listPendingOps()).toEqual([pending]);
  });
});
