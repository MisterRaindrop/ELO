import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hostTargetKey, RemoteShareStore, type RemoteShareEnableResult } from "./remote-share-store";

const host = { id: "linux", address: " Linux.Example ", sshPort: 2222, username: " Dev " };
const readOnly = { allowWrite: false, allowCrossHostRaw: false };

function granted(result: RemoteShareEnableResult) {
  if (!result.ok) throw new Error("Expected sharing to be enabled");
  return result.record;
}

describe("RemoteShareStore", () => {
  let directory: string;
  let store: RemoteShareStore;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "moshi-shares-"));
    store = new RemoteShareStore(directory);
  });

  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  it("persists private grants and policy without exposing mutable state", () => {
    expect(hostTargetKey(host)).toBe("linux.example:2222:Dev");
    const record = granted(store.enable(host, { allowWrite: true }));
    expect(record).toMatchObject({ hostId: host.id, targetKey: hostTargetKey(host), enabled: true,
      policy: { allowWrite: true, allowCrossHostRaw: false } });
    expect(readdirSync(directory)).toEqual(["agent-hub-remote-shares.json"]);
    expect(statSync(join(directory, "agent-hub-remote-shares.json")).mode & 0o777).toBe(0o600);
    const reopened = new RemoteShareStore(directory);
    expect(reopened.getActiveGrant(host)).toEqual(record);
    record.policy.allowCrossHostRaw = true;
    expect(store.getActiveGrant(host)?.policy.allowCrossHostRaw).toBe(false);
  });

  it.each([{ address: "new.example" }, { sshPort: 22 }, { username: "dev" }])("revokes a target change %j permanently", (changed) => {
    const record = granted(store.enable(host, { allowWrite: true, allowCrossHostRaw: true }));
    const rebound = { ...host, ...changed };
    expect(store.getForHost(rebound)).toMatchObject({ enabled: false });
    expect(store.getActiveGrant(rebound)).toBeUndefined();
    const revoked = store.revokeIfTargetChanged(rebound)!;
    expect(revoked).toMatchObject({ enabled: false, targetKey: hostTargetKey(rebound), policy: readOnly });
    expect(revoked.grantEpoch).toBeGreaterThan(record.grantEpoch);
    expect(store.revokeIfTargetChanged(rebound)).toBeUndefined();
    const reopened = new RemoteShareStore(directory);
    expect(reopened.getActiveGrant(host)).toBeUndefined();
    expect(reopened.getActiveGrant(rebound)).toBeUndefined();
    expect(reopened.isGrantValid(host.id, record.targetKey, record.grantEpoch)).toBe(false);
    expect(granted(reopened.enable(rebound)).policy).toEqual(readOnly);
  });

  it("rejects another enabled ID for the same normalized SSH target", () => {
    const other = { ...host, id: "alias", address: "linux.example", username: "Dev" };
    const first = granted(store.enable(host));
    expect(store.enable(other)).toEqual({ ok: false, conflictHostId: host.id });
    expect(store.getActiveGrant(host)).toEqual(first);
    expect(store.getForHost(other)).toBeUndefined();
    store.disable(host.id);
    expect(granted(store.enable(other)).enabled).toBe(true);
  });

  it("records minRawAt when a host identity changes even without a prior grant and preserves it on enable", () => {
    const replacement = { ...host, address: "replacement.example" };
    const before = Date.now();
    const recorded = store.recordHostIdentityChange(replacement);
    expect(recorded.enabled).toBe(false);
    expect(recorded.minRawAt).toBeGreaterThanOrEqual(before);

    const enabled = granted(store.enable(replacement));
    expect(enabled.minRawAt).toBe(recorded.minRawAt);

    const reopened = new RemoteShareStore(directory);
    expect(reopened.getActiveGrant(replacement)?.minRawAt).toBe(recorded.minRawAt);
  });

  it("issues new epochs for repeated mutations and never reuses an epoch after removal and restart", () => {
    const first = granted(store.enable(host));
    const epochs = [
      first.grantEpoch,
      granted(store.enable(host)).grantEpoch,
      store.updatePolicy(host.id, { allowWrite: true })!.grantEpoch,
      store.disable(host.id)!.grantEpoch,
      store.revoke(host.id)!.grantEpoch,
      granted(store.enable(host)).grantEpoch,
    ];
    store.remove(host.id);
    const reopened = new RemoteShareStore(directory);
    expect(reopened.getForHost(host)).toBeUndefined();
    const next = granted(reopened.enable(host));
    expect([...epochs, next.grantEpoch]).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(reopened.isGrantValid(host.id, next.targetKey, epochs[5])).toBe(false);
    expect(reopened.isGrantValid(host.id, next.targetKey, next.grantEpoch)).toBe(true);
  });
});
