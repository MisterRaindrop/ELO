import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { coreHostId } from "../../../shared/execution-contracts";
import { CoreDatabase } from "../../core/database";
import { CheckoutWriterStore, WorkspaceWriterBusyError } from "./checkout-writer-store";
import { RepoMetadataLock } from "./repo-metadata-lock";
import { WorkspaceLeaseStore, type ProvisionWorkspaceLease } from "./workspace-lease-store";

const writer = {
  hostIdentity: coreHostId, checkoutRoot: process.cwd(), ownerEpoch: 7, turnId: "turn-1", ownerInstanceId: "old",
};
const child = { pid: 101, pgid: 100, startedAt: 1234 };

describe("CheckoutWriterStore", () => {
  let core: CoreDatabase;
  let writers: CheckoutWriterStore;
  beforeEach(() => {
    core = new CoreDatabase(":memory:");
    writers = new CheckoutWriterStore(core);
  });
  afterEach(() => core.close());

  it("excludes other writers without a lease and preserves the process on a same-turn retry", () => {
    const root = realpathSync(writer.checkoutRoot);
    const first = writers.acquire({ ...writer, checkoutRoot: `${root}/src/../` });
    expect(first).toEqual({ fencingToken: 1 });
    expect(writers.recordProcessIdentity(coreHostId, root, first.fencingToken, child)).toBe(true);
    expect(new CheckoutWriterStore(core).acquire(writer)).toEqual(first);
    expect(writers.isHeld(coreHostId, `${root}/`)).toBe(true);
    expect(core.db.prepare("SELECT * FROM checkout_writers").get()).toMatchObject({
      owner_epoch: 7, writer_turn_id: "turn-1", writer_owner_instance: "old",
      writer_pid: 101, writer_pgid: 100, writer_started_at: 1234,
    });
    const conflict = () => writers.acquire({ ...writer, turnId: "other", ownerEpoch: 8 });
    expect(conflict).toThrow(WorkspaceWriterBusyError);
    expect(conflict).toThrow(expect.objectContaining({ code: "WORKSPACE_WRITER_BUSY" }));
    expect(writers.acquire({ ...writer, hostIdentity: "remote", turnId: "other" })).toEqual(first);
    expect(writers.acquire({ ...writer, checkoutRoot: join(root, "src"), turnId: "other" })).toEqual(first);
  });

  it("fences stale spawn and release callbacks even after deleting and reacquiring the row", () => {
    const { hostIdentity, checkoutRoot } = writer;
    const first = writers.acquire(writer).fencingToken;
    expect(writers.release(hostIdentity, checkoutRoot, first + 1)).toBe(false);
    expect(writers.isHeld(hostIdentity, checkoutRoot)).toBe(true);
    expect(writers.release(hostIdentity, checkoutRoot, first)).toBe(true);
    expect(writers.release(hostIdentity, checkoutRoot, first)).toBe(false);
    expect(core.db.prepare("SELECT 1 FROM checkout_writers").get()).toBeUndefined();
    const second = new CheckoutWriterStore(core).acquire({ ...writer, turnId: "turn-2" }).fencingToken;
    expect(second).toBeGreaterThan(first);
    expect(writers.recordProcessIdentity(hostIdentity, checkoutRoot, first, child)).toBe(false);
    expect(writers.release(hostIdentity, checkoutRoot, first)).toBe(false);
    expect(core.db.prepare("SELECT writer_pid FROM checkout_writers").get()).toEqual({ writer_pid: null });
    expect(writers.release(hostIdentity, checkoutRoot, second)).toBe(true);
    expect(writers.isHeld(hostIdentity, checkoutRoot)).toBe(false);
  });

  it("rolls back both the writer and its generation with the caller's transaction", () => {
    expect(() => core.transaction(() => {
      writers.acquire(writer);
      throw new Error("roll back");
    })).toThrow("roll back");
    expect(writers.isHeld(coreHostId, writer.checkoutRoot)).toBe(false);
    expect(writers.acquire(writer)).toEqual({ fencingToken: 1 });
  });

  it("uses the real local parent for a missing checkout and keeps remote paths on their host", () => {
    const checkoutRoot = join(tmpdir(), "moshi-missing-checkout", "nested");
    const canonical = join(realpathSync(tmpdir()), "moshi-missing-checkout", "nested");
    writers.acquire({ ...writer, checkoutRoot });
    expect(writers.isHeld(coreHostId, canonical)).toBe(true);
    writers.acquire({ ...writer, hostIdentity: "ssh", checkoutRoot: "/tmp/a/../nested/" });
    expect(writers.isHeld("ssh", "/tmp/nested")).toBe(true);
    expect(writers.isHeld("ssh", "/private/tmp/nested")).toBe(false);
  });

  it("releases only old local writers with absent or confirmed dead PIDs, retaining live and unknown children", () => {
    const cases = [
      { turnId: "dead", pid: 11 }, { turnId: "absent", pid: null },
      { turnId: "live", pid: 12 }, { turnId: "unknown", pid: 13 },
      { turnId: "current", pid: 14 }, { turnId: "remote", pid: 15 },
    ];
    for (const { turnId, pid } of cases) {
      const hostIdentity = turnId === "remote" ? "ssh" : coreHostId;
      const checkoutRoot = join(writer.checkoutRoot, turnId);
      const { fencingToken } = writers.acquire({
        ...writer, hostIdentity, checkoutRoot, turnId, ownerInstanceId: turnId === "current" ? "new" : "old",
      });
      if (pid !== null) writers.recordProcessIdentity(hostIdentity, checkoutRoot, fencingToken, { ...child, pid });
    }
    const probe = vi.fn((pid: number) => {
      if (pid === 13) throw new Error("EPERM");
      return pid === 12;
    });
    const restarted = new CheckoutWriterStore(core);
    const result = restarted.reconcileStaleLocalWriters("new", coreHostId, probe);
    expect(probe.mock.calls).toEqual([[11], [12], [13]]);
    expect(result.released.map((row) => row.turnId)).toEqual(["absent", "dead"]);
    expect(result.quarantined).toMatchObject([
      { turnId: "live", pid: 12, pgid: 100, startedAt: 1234 }, { turnId: "unknown", pid: 13 },
    ]);
    expect(core.db.prepare("SELECT writer_turn_id FROM checkout_writers ORDER BY writer_turn_id").all()
      .map((row) => row.writer_turn_id)).toEqual(["current", "live", "remote", "unknown"]);
    expect(() => restarted.acquire({ ...writer, checkoutRoot: join(writer.checkoutRoot, "live"), turnId: "other" }))
      .toThrow(WorkspaceWriterBusyError);
  });

  it("does not delete a changed process identity using a probe for the old child", () => {
    const { fencingToken } = writers.acquire(writer);
    writers.recordProcessIdentity(coreHostId, writer.checkoutRoot, fencingToken, child);
    const result = writers.reconcileStaleLocalWriters("new", coreHostId, () => {
      writers.recordProcessIdentity(coreHostId, writer.checkoutRoot, fencingToken, { ...child, startedAt: 2222 });
      return false;
    });
    expect(result.released).toEqual([]);
    expect(writers.isHeld(coreHostId, writer.checkoutRoot)).toBe(true);
  });
});

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { open, promise };
}

describe("RepoMetadataLock", () => {
  const locks = new RepoMetadataLock();
  const host = "ssh";
  const repo = "/repo/.git";
  afterEach(() => {
    vi.useRealTimers();
    expect(locks.activeLocks()).toEqual([]);
  });

  it("shares canonical FIFO queues across callers and hands off even on failure", async () => {
    const first = gate();
    const order: number[] = [];
    const owner = locks.withRepoLock(host, repo, async () => {
      order.push(1);
      await first.promise;
      throw new Error("fetch failed");
    });
    const second = new RepoMetadataLock().withRepoLock(host, "/repo/tmp/../.git/", () => order.push(2));
    const third = locks.withRepoLock(host, repo, () => order.push(3));
    expect(order).toEqual([1]);
    expect(locks.activeLocks()).toMatchObject([{ key: "ssh::/repo/.git", waiting: 2 }]);
    first.open();
    await expect(owner).rejects.toThrow("fetch failed");
    await expect(Promise.all([second, third])).resolves.toEqual([2, 3]);
    expect(order).toEqual([1, 2, 3]);
  });

  it("allows concurrent operations on other repositories and other hosts", async () => {
    const hold = gate();
    const owner = locks.withRepoLock(host, repo, () => hold.promise);
    const otherRepo = locks.withRepoLock(host, "/other/.git", () => hold.promise);
    const otherHost = locks.withRepoLock("second", repo, () => hold.promise);
    expect(locks.activeLocks()).toHaveLength(3);
    hold.open();
    await Promise.all([owner, otherRepo, otherHost]);
  });

  it("defaults to a 30 second acquisition timeout while retaining the running operation", async () => {
    vi.useFakeTimers();
    const hold = gate();
    const owner = locks.withRepoLock(host, repo, () => hold.promise);
    const waiter = locks.withRepoLock(host, repo, () => "expired");
    const rejected = expect(waiter).rejects.toThrow(WorkspaceWriterBusyError);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(locks.activeLocks()[0].waiting).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await rejected;
    expect(locks.activeLocks()).toMatchObject([{ waiting: 0 }]);
    hold.open();
    await owner;
  });

  it("removes only the timed-out waiter, never runs it and preserves FIFO for both neighbors", async () => {
    vi.useFakeTimers();
    const hold = gate();
    const order: number[] = [];
    const owner = locks.withRepoLock(host, repo, () => hold.promise);
    const before = locks.withRepoLock(host, repo, () => order.push(1));
    const expired = locks.withRepoLock(host, repo, () => order.push(2), { timeoutMs: 10 });
    const after = locks.withRepoLock(host, repo, () => order.push(3));
    const rejected = expect(expired).rejects.toMatchObject({ name: "WorkspaceWriterBusyError", code: "WORKSPACE_WRITER_BUSY" });
    await vi.advanceTimersByTimeAsync(10);
    await rejected;
    expect(order).toEqual([]);
    expect(locks.activeLocks()[0].waiting).toBe(2);
    hold.open();
    await Promise.all([owner, before, after]);
    expect(order).toEqual([1, 3]);
    expect(vi.getTimerCount()).toBe(0);
    await expect(locks.withRepoLock(host, repo, () => "ready")).resolves.toBe("ready");
  });
});

const provision: ProvisionWorkspaceLease = {
  leaseKey: "schedule:1:0", ownerKind: "schedule", ownerId: "1", hostIdentity: "ssh",
  repoCommonDir: "/repo/.git/", sourceCwd: "/repo", checkoutRoot: "/trees/main/",
  initialBranch: "topic", originalBaseOid: "base-1", resetPolicy: "reusable_clean_reset",
};
const proof = { gitAdminDir: "/repo/.git/worktrees/main", leaseNonce: "nonce-1", headOid: "head-1", currentBranch: "topic" };
const nextHead = { currentBranch: "feature", detached: false, headOid: "head-2", comparisonBaseOid: "base-2", upstreamRef: "origin/main" };

describe("WorkspaceLeaseStore", () => {
  let core: CoreDatabase;
  let leases: WorkspaceLeaseStore;
  beforeEach(() => {
    core = new CoreDatabase(":memory:");
    leases = new WorkspaceLeaseStore(core);
  });
  afterEach(() => core.close());

  function active() {
    return leases.activate(leases.beginProvisioning(provision).leaseId, proof);
  }

  it("reserves both key and path before worktree add and recovers a pending lease without exposing it as active", () => {
    const pending = leases.beginProvisioning({ ...provision, leaseId: "id", creationGeneration: 3, epoch: 8 });
    expect(pending).toMatchObject({
      state: "provisioning", version: 1, leaseId: "id", creationGeneration: 3, epoch: 8,
      gitAdminDir: "", leaseNonce: "", checkoutRoot: "/trees/main", repoCommonDir: "/repo/.git",
    });
    const restarted = new WorkspaceLeaseStore(core);
    expect(restarted.listByState(["provisioning"])).toEqual([pending]);
    expect(restarted.getActiveByKey(provision.leaseKey)).toBeUndefined();
    expect(restarted.getActiveByPath("ssh", provision.checkoutRoot)).toBeUndefined();
    expect(() => restarted.beginProvisioning({ ...provision, checkoutRoot: "/other" })).toThrow();
    expect(() => restarted.beginProvisioning({ ...provision, leaseKey: "different", checkoutRoot: "/trees/./main" })).toThrow();
    expect(() => restarted.activate("id", { ...proof, leaseNonce: "" })).toThrow();
    expect(() => restarted.syncHead("id", nextHead)).toThrow();
    const lease = restarted.activate("id", proof);
    expect(lease).toMatchObject({ ...proof, state: "active", version: 2, detached: false, comparisonBaseOid: "base-1" });
    expect(restarted.getActiveByKey(provision.leaseKey)).toEqual(lease);
    expect(restarted.getActiveByPath("ssh", "/trees/./main/")).toEqual(lease);
    expect(restarted.getActiveByPath("other", "/trees/main")).toBeUndefined();
    expect(restarted.listByState(["provisioning"])).toEqual([]);
    expect(() => restarted.activate("id", { ...proof, leaseNonce: "replaced" })).toThrow();
    expect(restarted.get("id")).toEqual(lease);
  });

  it("can abandon a failed reservation and provision a new generation on the same key and path", () => {
    const pending = leases.beginProvisioning(provision);
    const restarted = new WorkspaceLeaseStore(core);
    expect(restarted.release(pending.leaseId)).toMatchObject({ state: "released", version: 2 });
    const replacement = restarted.beginProvisioning({ ...provision, creationGeneration: 2 });
    expect(replacement.leaseId).not.toBe(pending.leaseId);
    expect(() => restarted.activate(pending.leaseId, proof)).toThrow();
    expect(restarted.activate(replacement.leaseId, { ...proof, currentBranch: null }))
      .toMatchObject({ state: "active", detached: true, creationGeneration: 2 });
  });

  it("syncs a branch change, rebase and detached HEAD without changing the original baseline or proof", () => {
    const { leaseId } = active();
    const synced = leases.syncHead(leaseId, nextHead);
    expect(synced).toMatchObject({ ...nextHead, originalBaseOid: "base-1", initialBranch: "topic", version: 3 });
    expect(leases.syncHead(leaseId, nextHead)).toEqual(synced);
    expect(() => leases.syncHead(leaseId, { ...nextHead, detached: true })).toThrow();
    const detached = { currentBranch: null, detached: true, headOid: "head-3", comparisonBaseOid: "base-3", upstreamRef: null };
    leases.syncHead(leaseId, detached);
    expect(leases.get(leaseId)).toMatchObject({
      ...detached, originalBaseOid: "base-1", leaseNonce: proof.leaseNonce, gitAdminDir: proof.gitAdminDir, version: 4,
    });
  });

  it("holds a quarantined path, restores the original proof after reconciliation and allows direct active release", () => {
    const { leaseId } = active();
    expect(leases.quarantine(leaseId, "unknown_writer")).toMatchObject({ state: "quarantined", version: 3 });
    expect(new WorkspaceLeaseStore(core).quarantineReason(leaseId)).toBe("unknown_writer");
    expect(leases.getActiveByKey(provision.leaseKey)).toBeUndefined();
    expect(leases.getActiveByPath("ssh", provision.checkoutRoot)).toBeUndefined();
    expect(() => leases.beginProvisioning({ ...provision, leaseKey: "other" })).toThrow();
    expect(() => leases.release(leaseId)).toThrow();
    expect(() => leases.syncHead(leaseId, nextHead)).toThrow();
    expect(leases.reactivate(leaseId)).toMatchObject({ ...proof, state: "active", version: 4 });
    expect(leases.quarantineReason(leaseId)).toBeUndefined();
    expect(leases.release(leaseId)).toMatchObject({ state: "released", version: 5 });
    expect(() => leases.release(leaseId)).toThrow();
    expect(() => leases.quarantine(leaseId, "late")).toThrow();
  });

  it("requires an active replacement and follows quarantined → superseded → archived → released → orphaned → deleted", () => {
    const { leaseId } = active();
    const overflow = leases.beginProvisioning({ ...provision, leaseKey: "schedule:1:1", checkoutRoot: "/trees/overflow" });
    expect(() => leases.archive(leaseId)).toThrow();
    expect(() => leases.markOrphaned(leaseId)).toThrow();
    expect(() => leases.supersede(leaseId, overflow.leaseId)).toThrow();
    leases.quarantine(leaseId, "diverged");
    expect(() => leases.supersede(leaseId, overflow.leaseId)).toThrow();
    expect(() => leases.supersede(leaseId, leaseId)).toThrow();
    expect(() => leases.supersede(leaseId, "unknown")).toThrow();
    expect(leases.quarantineReason(leaseId)).toBe("diverged");
    const replacement = leases.activate(overflow.leaseId, { ...proof, gitAdminDir: "/repo/.git/worktrees/overflow", leaseNonce: "nonce-2" });
    const old = leases.supersede(leaseId, replacement.leaseId);
    expect(old).toMatchObject({ state: "superseded", supersededByLeaseId: replacement.leaseId, version: 4 });
    expect(leases.listByState(["active", "superseded"])).toHaveLength(2);
    expect(leases.listByState([])).toEqual([]);
    expect(() => leases.reactivate(leaseId)).toThrow();
    expect(() => leases.release(leaseId)).toThrow();
    expect(leases.archive(leaseId)).toMatchObject({ state: "archived", version: 5 });
    expect(leases.release(leaseId)).toMatchObject({ state: "released", version: 6 });
    expect(() => leases.deleteOrphaned(leaseId)).toThrow();
    expect(leases.markOrphaned(leaseId)).toMatchObject({ state: "orphaned", version: 7 });
    leases.deleteOrphaned(leaseId);
    expect(leases.get(leaseId)).toBeUndefined();
    expect(() => leases.deleteOrphaned(leaseId)).toThrow();
    expect(leases.getActiveByKey(overflow.leaseKey)).toEqual(replacement);
  });

  it("rejects a stale update even if a competing transition returned to the same state", () => {
    const { leaseId } = active();
    const racing = new WorkspaceLeaseStore(core, () => {
      leases.quarantine(leaseId, "unknown_writer");
      leases.reactivate(leaseId);
      return Date.now();
    });
    expect(() => racing.syncHead(leaseId, nextHead)).toThrow(/changed/);
    expect(leases.get(leaseId)).toMatchObject({ version: 4, state: "active", headOid: proof.headOid });
  });
});
