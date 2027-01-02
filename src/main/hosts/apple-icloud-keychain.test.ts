import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { UplinkRecoveryKitBundle } from "../../shared/uplink/contracts";
import { encodeRecoveryKitCode } from "../../shared/uplink/recovery-kit";
import { AppleICloudKeychain, type AppleKeychainBackend } from "./apple-icloud-keychain";
import { deriveOwner, ownerDigest } from "./uplink-owner-key";

function kit(spaceId = "team"): UplinkRecoveryKitBundle {
  const seed = randomBytes(32);
  const { ownerPub } = deriveOwner(seed, spaceId, 3);
  return {
    spaceId, v: 1, code: encodeRecoveryKitCode(seed), rootEpoch: 3, relayUrl: "https://127.0.0.1:8443",
    fingerprint: "a".repeat(64), ownerPub, ownerPubDigest: ownerDigest(ownerPub), createdAt: new Date().toISOString(),
  };
}

function setup() {
  const items = new Map<string, { account: string; label: string; valueUtf8: string }>();
  const backend = {
    probe: vi.fn<AppleKeychainBackend["probe"]>(() => ({ available: true })),
    saveItem: vi.fn((account: string, label: string, valueUtf8: string) => { items.set(account, { account, label, valueUtf8 }); }),
    listItems: vi.fn(() => Array.from(items.values())),
    deleteItem: vi.fn((id: string) => items.delete(id)),
  };
  return { items, backend, service: new AppleICloudKeychain({ platform: "darwin", backend }) };
}

describe("Apple iCloud Keychain", () => {
  it("distinguishes unsupported, dev, missing addon, missing entitlement and Keychain failures", () => {
    for (const [platform, packaged, reason] of [
      ["win32", true, "unsupported-platform"], ["linux", false, "unsupported-platform"],
      ["darwin", false, "missing-entitlement"], ["darwin", true, "addon-unavailable"],
    ] as const) {
      const service = new AppleICloudKeychain({ platform, packaged });
      expect(service.getStatus()).toEqual({ available: false, reason, savedKits: [] });
      expect(() => service.saveRecoveryKit(kit())).toThrow("Apple Keychain operation failed");
    }
    const { service, backend } = setup();
    for (const [status, reason] of [[-34018, "missing-entitlement"], [-25291, "keychain-error"]] as const) {
      backend.probe.mockReturnValue({ available: false, status, reason });
      expect(service.getStatus()).toEqual({ available: false, reason, savedKits: [] });
      expect(() => service.deleteRecoveryKit("team")).toThrow();
    }
    expect(backend.listItems).not.toHaveBeenCalled();
    expect(backend.deleteItem).not.toHaveBeenCalled();
  });

  it("upserts by Space, returns explicit public fields only, and deletes idempotently", () => {
    const { service, backend } = setup();
    const first = kit();
    const { ownerPub, code, ...withVersion } = first;
    const { v: _version, ...summary } = withVersion;
    expect(service.saveRecoveryKit(first)).toEqual(summary);
    expect(backend.saveItem).toHaveBeenCalledWith("team", "ELO Relay Recovery Kit (team)", expect.any(String));
    expect(JSON.parse(backend.saveItem.mock.calls[0][2])).toEqual(first);
    expect(service.getStatus()).toEqual({ available: true, savedKits: [summary] });
    expect(JSON.stringify(service.getStatus())).not.toContain(code);
    expect(JSON.stringify(service.getStatus())).not.toContain(ownerPub);
    const replacement = kit();
    service.saveRecoveryKit(replacement);
    service.saveRecoveryKit({ ...kit("other"), relayUrl: "https://relay.test", fingerprint: undefined });
    expect(service.getStatus().savedKits).toHaveLength(2);
    expect(service.getRecoveryKitBundle("team")).toEqual(replacement);
    expect(service.deleteRecoveryKit("team")).toBe(true);
    expect(service.deleteRecoveryKit("team")).toBe(false);
    expect(() => service.getRecoveryKitBundle("team")).toThrow("Missing or invalid");
    expect(service.getStatus().savedKits.map((item) => item.spaceId)).toEqual(["other"]);
  });

  it("validates structure, checksum, owner binding and transport before saving or returning a synced item", () => {
    const { service, items, backend } = setup();
    const good = kit();
    service.saveRecoveryKit(kit("other"));
    for (const invalid of [
      { code: good.code.slice(0, -2) }, { code: kit().code }, { v: 2 }, { rootEpoch: 0 }, { rootEpoch: 4 },
      { ownerPub: kit().ownerPub }, { ownerPubDigest: "0".repeat(16) }, { spaceId: "other" }, { createdAt: "yesterday" },
      { fingerprint: "bad" }, { fingerprint: undefined }, { relayUrl: "http://relay.test" },
      { relayUrl: "https://relay.test/?key=secret" }, { relayUrl: "https://user:secret@relay.test" },
    ]) {
      const bundle = { ...good, ...invalid } as UplinkRecoveryKitBundle;
      expect(() => service.saveRecoveryKit(bundle)).toThrow("Invalid Uplink Recovery Kit");
      items.set("team", { account: "team", label: "", valueUtf8: JSON.stringify(bundle) });
      expect(() => service.getRecoveryKitBundle("team")).toThrow("Missing or invalid");
    }
    for (const valueUtf8 of ["not JSON " + good.code, JSON.stringify(kit("different"))]) {
      items.set("team", { account: "team", label: good.code, valueUtf8 });
      expect(service.getStatus().savedKits.map((item) => item.spaceId)).toEqual(["other"]);
      expect(() => service.getRecoveryKitBundle("team")).toThrow("Missing or invalid");
    }
    expect(backend.saveItem).toHaveBeenCalledTimes(1);
    expect(() => service.deleteRecoveryKit("")).toThrow("Invalid Uplink Space ID");
    expect(() => service.getRecoveryKitBundle("../")).toThrow("Invalid Uplink Space ID");
  });

  it("redacts native failures", () => {
    const { service, backend } = setup();
    const bundle = kit();
    const fail = () => { throw new Error(bundle.code); };
    backend.saveItem.mockImplementation(fail);
    backend.listItems.mockImplementation(fail);
    backend.deleteItem.mockImplementation(fail);
    expect(service.getStatus()).toEqual({ available: false, reason: "keychain-error", savedKits: [] });
    for (const action of [() => service.saveRecoveryKit(bundle), () => service.getRecoveryKitBundle("team"),
      () => service.deleteRecoveryKit("team")]) expect(action).toThrow(/^Apple Keychain operation failed$/u);
  });
});
