import { x25519 } from "@noble/curves/ed25519.js";
import { createHash, createHmac, createPrivateKey, createPublicKey, hkdfSync, randomBytes, sign, verify } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { UplinkSignedDeviceRoster, UplinkSpaceConfig } from "../../shared/uplink/contracts";
import { parseOobDevicePairingUri } from "../../shared/uplink/pairing-uri";
import { decodeRecoveryKitCode, encodeRecoveryKitCode } from "../../shared/uplink/recovery-kit";
import {
  buildDeviceRosterSigningInput, buildOobPairProofInput, buildOwnerAuthHkdfSalt, buildOwnerRecoverSigningInput,
  OWNER_AUTH_HKDF_INFO,
} from "../../shared/uplink/roster";
import { HostBindingRegistry } from "./host-binding";
import { HostStore } from "./host-store";
import { desktopId, HostUplinkStore, type StoredHostBinding } from "./host-uplink-store";
import { syntheticAddress } from "./known-hosts-writer";
import { deriveOwner } from "./uplink-owner-key";
import { UplinkRosterManager, type UplinkRosterOptions } from "./uplink-roster-manager";

// Keep the signing and recovery tests running on Windows without Unix file
// ownership or /usr/bin/ssh-keygen. Give each simulated Mac a stable SSH key.
vi.mock("./pending-up-tickets", async (original) => {
  const actual = await original<typeof import("./pending-up-tickets")>();
  if (process.platform !== "win32") return actual;
  return { ...actual, ensureUpSshKey: async (dir: string) => ({
    privateKeyPath: join(dir, "uplink-ssh", "id_ed25519"),
    publicKey: "ssh-ed25519 " + Buffer.concat([
      Buffer.from("0000000b7373682d6564323535313900000020", "hex"), createHash("sha256").update(dir).digest(),
    ]).toString("base64"),
  }) };
});

const config = { relayUrl: "https://relay.test", spaceId: "team", bypassSystemProxy: false, enabled: true };
const primary = { ...config, clientId: "main" };
const hostId = "0123456789abcdef0123456789abcdef";
const uplinkHostId = desktopId(hostId);
const remoteKey = "ssh-ed25519 " + Buffer.concat([
  Buffer.from("0000000b7373682d6564323535313900000020", "hex"), Buffer.alloc(32, 15),
]).toString("base64");
const binding: StoredHostBinding = {
  spaceId: config.spaceId, relayUrl: config.relayUrl, uplinkHostId, localHostId: "linux", bindingId: "binding",
  boundTarget: { address: syntheticAddress(uplinkHostId), username: "dev", sshPort: 2022 }, sshHostKeys: [remoteKey],
  noisePubKey: Buffer.alloc(32, 7).toString("base64"), bindingRevision: 1, sshLoopbackPort: 2022,
  routePolicy: "uplink-only", enrolledAt: "now",
};
const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const stateFile = "uplink-roster-state.json";
const sessionFile = "pending-pair-sessions.json";
const seedRef = "keychain://elo-uplink/" + encodeURIComponent("main:team:owner-seed");
const publicOwner = (owner: string) => createPublicKey({
  key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(owner, "base64")]),
  type: "spki", format: "der",
});

class Relay {
  ownerPub = "";
  ownerId = "main";
  token = "";
  enrolledOwner?: string;
  signed!: UplinkSignedDeviceRoster;
  pairing: Record<string, unknown> = { found: false };
  online: object[] = [{ host_id: hostId, online: false }];
  applied = 0;
  conflict = false;
  failPut?: "before" | "after";
  failDelete = false;
  publicKeys = new Map<string, string>();

  request = vi.fn(async (space: UplinkSpaceConfig, path: string, method: string, body?: object, bearer?: string): Promise<unknown> => {
    const owner = () => ({
      anchored: !!this.ownerPub, owner_pub: this.ownerPub || undefined, owner_client_id: this.ownerId,
      root_epoch: 1, roster_version: this.signed?.roster.version ?? 0,
    });
    switch (method + " " + path) {
      case "GET /api/v2/space/owner": return owner();
      case "POST /api/v2/space/owner-anchor": {
        this.ownerPub = (body as { owner_pub: string }).owner_pub;
        expect(body).toEqual({ owner_pub: this.ownerPub, root_epoch: 1 });
        return owner();
      }
      case "GET /api/v2/space/roster": return { found: !!this.signed, signed_roster: structuredClone(this.signed) };
      case "PUT /api/v2/space/roster": {
        const signed = body as UplinkSignedDeviceRoster;
        expect(signed.owner_pub).toBe(this.ownerPub);
        expect(verify(null, buildDeviceRosterSigningInput(signed.roster), publicOwner(this.ownerPub),
          Buffer.from(signed.signature, "base64"))).toBe(true);
        if (this.conflict || signed.roster.version !== (this.signed?.roster.version ?? 0) + 1) throw new Error("Uplink HTTP 409");
        if (this.failPut === "before") throw new Error("PUT failed");
        this.signed = structuredClone(signed);
        if (this.failPut === "after") throw new Error("PUT reply lost");
        return true;
      }
      case "POST /api/v2/client-enroll-tokens":
        this.token = randomBytes(32).toString("hex");
        return { enroll_token: this.token, token_hash: digest(this.token), space_id: "team",
          expires_at: new Date(Date.now() + 600_000).toISOString().replace("Z", "123456Z") };
      case "POST /api/v2/clients/enroll-with-token": {
        expect(bearer).toBe(this.token);
        const data = body as Record<string, string>;
        expect(Object.keys(data).sort()).toEqual(["device_name", "device_type", "noise_pub_key", "proof_mac", "space_id", "ssh_pub"]);
        this.pairing = { ...data, client_pub: data.noise_pub_key, found: true, client_id: "second" };
        return { space_id: "team", client_id: "second", client_token: "private-token",
          owner_pub: this.enrolledOwner ?? this.ownerPub, root_epoch: 1 };
      }
      case "GET /api/v2/pairing/" + digest(this.token): return this.pairing;
      case "POST /api/v2/space/recover-owner": {
        const { root_epoch, nonce, signature } = body as { root_epoch: number; nonce: string; signature: string };
        expect(body).toEqual({ root_epoch: 1, nonce, signature });
        expect(verify(null, buildOwnerRecoverSigningInput({
          spaceId: "team", rootEpoch: root_epoch, newClientId: space.clientId!, newClientPub: this.publicKeys.get(space.clientId!)!, nonce,
        }), publicOwner(this.ownerPub), Buffer.from(signature, "base64"))).toBe(true);
        const previous_owner_client_id = this.ownerId;
        this.ownerId = space.clientId!;
        return { ...owner(), previous_owner_client_id };
      }
      case "GET /api/v2/hosts": return { hosts: this.online };
      case "DELETE /api/v2/clients/second":
        if (this.failDelete) throw new Error("Uplink HTTP 403");
        return true;
      default: throw new Error("Unexpected Uplink request " + path);
    }
  });
}

async function mac(relay: Relay, profile = "main") {
  const dataDirectory = await mkdtemp(join(tmpdir(), "uplink-roster-"));
  const store = new HostUplinkStore(dataDirectory, new HostBindingRegistry());
  const hosts = new HostStore(join(dataDirectory, "hosts.json"));
  const secrets = new Map<string, string>();
  const file = (name: string) => join(dataDirectory, name);
  const read = (name: string) => readFile(file(name), "utf8");
  const knownHostsPath = file("known_hosts");
  if (profile === "main") await store.saveSpace(primary);
  relay.publicKeys.set(profile, randomBytes(32).toString("base64"));
  const anchorOwner = vi.fn<UplinkRosterOptions["anchorOwner"]>(async () => {});
  const options: UplinkRosterOptions = {
    profile, dataDirectory, store, knownHostsPath, anchorOwner,
    removalStatus: async (_binding, version) => relay.applied >= version ? "applied" : "pending",
    getHost: (id) => hosts.get(id), saveHost: (host) => hosts.save(host), hostsChanged: vi.fn(async () => {}),
    removeLocalBinding: async (b) => {
      await hosts.remove(b.localHostId);
      await store.removeBinding(b.localHostId, b.bindingRevision);
    },
    keychain: {
      getSecret: async (ref) => secrets.get(ref) ?? null,
      setSecret: async (ref, value) => { secrets.set(ref, value); },
    },
    relay: {
      request: relay.request, test: async () => ({ capabilities: ["roster_v1", "oob_pair_v1"] }),
      enroll: async () => ({ clientId: profile, enrolledAt: new Date().toISOString() }),
      clientPublicKey: async (space) => relay.publicKeys.get(space.clientId!)!,
      saveCredentials: async (space, secret, token) => {
        const pub = Buffer.from(x25519.getPublicKey(secret)).toString("base64");
        relay.publicKeys.set(space.clientId, pub);
        secrets.set(space.clientId, JSON.stringify({ secret: Buffer.from(secret).toString("base64"), token }));
      },
    },
  };
  const instances: UplinkRosterManager[] = [];
  const open = () => {
    const next = new UplinkRosterManager(options);
    instances.push(next);
    return next;
  };
  onTestFinished(async () => {
    for (const manager of instances) manager.dispose();
    await rm(dataDirectory, { recursive: true, force: true });
  });
  return { manager: open(), open, read, file, store, secrets, hosts, anchorOwner };
}

async function pair() {
  const relay = new Relay();
  const first = await mac(relay);
  await first.store.saveBinding(process.platform === "win32" ? { ...binding, sshHostKeys: [] } : binding);
  const init = await first.manager.initSpaceOwner();
  const initialRoster = structuredClone(relay.signed);
  const session = await first.manager.createPairingSession({ deviceType: "macos" });
  const second = await mac(relay, "second");
  const joined = await second.manager.acceptPairingUri({ pairingUri: session.pairingUri, deviceName: "Laptop" });
  return { first, second, init, initialRoster, session, joined, relay };
}

afterEach(() => { vi.useRealTimers(); });

describe("Uplink owner and signed roster", () => {
  it("uses desktop names in migration and discovery, and persists one signed edit for missing and renamed hosts", async () => {
    const relay = new Relay();
    const { manager, store, hosts, secrets, read, file, open } = await mac(relay);
    const saved = await store.saveBinding(binding);
    const host = await hosts.save({
      ...binding.boundTarget, id: binding.localHostId, displayName: "  北京 GPU  ", authKind: "ssh-agent",
      preferredTransport: "ssh", createdAt: "now", updatedAt: "now",
    });
    await manager.initSpaceOwner();
    expect(relay.signed.roster.hosts[0].hostname).toBe("北京 GPU");
    const other = await store.saveBinding({
      ...binding, bindingId: "other", localHostId: "two", uplinkHostId: "host_1234567890abcdef",
      boundTarget: { ...binding.boundTarget, address: "other.test" },
    });
    await hosts.save({ ...host, id: other.localHostId, ...other.boundTarget, displayName: "a".repeat(150) });
    await manager.publishDiscoveredHost(primary, other, "uname");
    expect(relay.signed.roster.hosts[1].hostname).toBe("a".repeat(128));
    await manager.publishDiscoveredHost(primary, saved, "uname");
    expect(relay.signed.roster.version).toBe(2);

    // Simulate a valid pre-upgrade cache with no name on the second host.
    delete relay.signed.roster.hosts[1].hostname;
    const owner = deriveOwner(Buffer.from(secrets.get(seedRef)!, "base64"), primary.spaceId, 1);
    relay.signed.signature = sign(null, buildDeviceRosterSigningInput(relay.signed.roster), owner.privateKey).toString("base64");
    await writeFile(file(stateFile), JSON.stringify({ ...JSON.parse(await read(stateFile)), lastSignedRoster: relay.signed }));
    await hosts.save({ ...host, displayName: "GPU 2" });
    relay.request.mockClear();
    expect(await Promise.all([manager.syncHostDisplayNames(), manager.syncHostDisplayNames()])).toEqual([true, false]);
    expect(relay.request.mock.calls.filter(([, , method]) => method === "PUT")).toHaveLength(1);
    expect(relay.signed.roster.version).toBe(3);
    expect(relay.signed.roster.hosts.map((h) => h.hostname)).toEqual(["GPU 2", "a".repeat(128)]);
    expect(relay.signed.roster.hosts[0]).toMatchObject({ host_key_revision: 1, ssh_host_keys: [remoteKey] });
    expect(JSON.parse(await read(stateFile)).lastSignedRoster).toEqual(relay.signed);
    relay.request.mockClear();
    secrets.clear();
    expect(await open().syncHostDisplayNames()).toBe(false);
    expect(relay.request).not.toHaveBeenCalled();
  });

  it("leaves secondary and uninitialized Macs offline during name synchronization", async () => {
    const { second, relay } = await pair();
    const empty = await mac(relay, "empty");
    expect(relay.signed.roster.hosts[0].hostname).toBe(binding.boundTarget.address);
    await second.hosts.save({ ...(await second.hosts.list())[0], displayName: "Local only" });
    relay.request.mockClear();
    expect(await second.manager.syncHostDisplayNames()).toBe(false);
    expect(await empty.manager.syncHostDisplayNames()).toBe(false);
    expect(relay.request).not.toHaveBeenCalled();
  });

  it("serializes owner export after initialization, including after acknowledgement and restart", async () => {
    const relay = new Relay();
    const first = await mac(relay);
    await expect(first.manager.exportRecoveryKit()).rejects.toThrow("not initialized");
    const [init, exported] = await Promise.all([first.manager.initSpaceOwner(), first.manager.exportRecoveryKit()]);
    expect(exported).toEqual({ ...init.recoveryKit, createdAt: expect.any(String) });
    expect((await first.manager.getOwnerStatus()).recoveryKitAcknowledged).toBe(false);
    await expect(first.manager.acknowledgeRecoveryKit({ ...exported, rootEpoch: 2 })).rejects.toThrow("Space changed");
    await first.manager.acknowledgeRecoveryKit(exported);
    const reopened = first.open();
    expect((await reopened.exportRecoveryKit()).code).toBe(init.recoveryKit.code);
    expect((await reopened.getOwnerStatus()).recoveryKitAcknowledged).toBe(true);
    expect(await first.read(stateFile)).not.toContain(exported.code);
    expect(relay.signed.roster.version).toBe(1);
  });

  it("refuses secondary and stale owners, missing seeds and substituted seeds", async () => {
    const { first, second, relay } = await pair();
    await expect(second.manager.exportRecoveryKit()).rejects.toThrow("Primary Owner required");
    relay.ownerId = "second";
    await expect(first.manager.exportRecoveryKit()).rejects.toThrow("Primary Owner changed");
    relay.ownerId = "main";
    first.secrets.delete(seedRef);
    await expect(first.manager.exportRecoveryKit()).rejects.toThrow("Owner seed unavailable");
    first.secrets.set(seedRef, randomBytes(32).toString("base64"));
    await expect(first.manager.exportRecoveryKit()).rejects.toThrow("owner key mismatch");
  });

  it.each(["before", "after"] as const)("resumes owner setup when the first PUT fails %s commit", async (failure) => {
    const relay = new Relay();
    const first = await mac(relay);
    await first.store.saveBinding(binding);
    relay.failPut = failure;
    await expect(first.manager.initSpaceOwner()).rejects.toThrow("PUT");
    const seed = first.secrets.get(seedRef)!;
    const ownerPub = relay.ownerPub;
    expect(await first.manager.getOwnerStatus()).toMatchObject({ anchored: true, rosterVersion: 0 });
    first.manager.dispose();
    relay.failPut = undefined;
    const resumed = await first.open().initSpaceOwner();
    expect(resumed.ownerStatus).toMatchObject({
      ownerPub, rosterVersion: 1, recoveryKitAcknowledged: false, hosts: [{ host_id: hostId }],
    });
    expect(first.secrets.get(seedRef)).toBe(seed);
    expect(resumed.recoveryKit.code).toBe(encodeRecoveryKitCode(Buffer.from(seed, "base64")));
    expect((await first.open().initSpaceOwner()).recoveryKit.code).toBe(resumed.recoveryKit.code);
    expect(relay.request.mock.calls.filter(([, path]) => path.endsWith("/owner-anchor"))).toHaveLength(1);
    const attempts = failure === "before" ? 2 : 1;
    expect(first.anchorOwner).toHaveBeenCalledTimes(attempts);
    expect(relay.request.mock.calls.filter(([, , method]) => method === "PUT")).toHaveLength(attempts);
  });

  it("retries an offline legacy binding on owner sync across restarts and publishes it exactly once", async () => {
    const relay = new Relay();
    const first = await mac(relay);
    await first.store.saveBinding({ ...binding, sshHostKeys: [] });
    first.anchorOwner.mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("offline"));
    const init = await first.manager.initSpaceOwner();
    expect(init.ownerStatus.hosts).toEqual([]);
    expect(init.migratedHostIds).toEqual([]);
    expect(init.failedHostMigrations).toMatchObject([{ uplinkHostId }]);
    expect(await first.open().syncRoster()).toMatchObject({ rosterVersion: 1, hosts: [] });
    relay.online = [{ host_id: hostId, online: true }];
    const synced = await first.open().syncRoster();
    expect(synced).toMatchObject({ rosterVersion: 2, hosts: [{ host_id: hostId, noise_pub_key: binding.noisePubKey }] });
    expect(first.anchorOwner).toHaveBeenLastCalledWith(expect.objectContaining({ uplinkHostId }), {
      owner_pub: init.recoveryKit.ownerPub, root_epoch: 1,
    });
    relay.online = [{ host_id: hostId, online: false }];
    expect(await first.open().syncRoster()).toMatchObject({ rosterVersion: 2, hosts: [{ host_id: hostId }] });
    expect(first.anchorOwner).toHaveBeenCalledTimes(3);
    expect(relay.request.mock.calls.filter(([, , method]) => method === "PUT")).toHaveLength(2);
  });

  it("reconciles a Relay deletion without re-importing stale hosts or signing on a secondary Mac", async () => {
    const { first, second, relay } = await pair();
    relay.online = [];
    await second.manager.syncRoster();
    expect(await second.hosts.list()).toEqual([]);
    expect(await second.store.listBindings()).toEqual([]);
    expect(relay.signed.roster.version).toBe(1);
    await second.open().syncRoster();
    expect(await second.hosts.list()).toEqual([]);
    expect(await first.open().syncRoster()).toMatchObject({ rosterVersion: 2, hosts: [] });
    expect(await second.open().syncRoster()).toMatchObject({ rosterVersion: 2, hosts: [] });
    expect(await second.hosts.list()).toEqual([]);
    expect(await first.store.listBindings()).toEqual([]);
    expect(first.anchorOwner).toHaveBeenCalledOnce();
  });

  it("removes a decommissioned host even when its addition PUT acknowledgement was lost", async () => {
    const { first, relay } = await pair();
    const other = await first.store.saveBinding({
      ...binding, uplinkHostId: "host_1234567890abcdef", bindingId: "other", localHostId: "other",
    });
    relay.failPut = "after";
    await expect(first.manager.publishDiscoveredHost(primary, other)).rejects.toThrow("PUT reply lost");
    expect(relay.signed.roster.hosts).toHaveLength(2);
    relay.failPut = undefined;
    const restarted = first.open();
    await restarted.removeDecommissionedHost(primary, other.uplinkHostId);
    await restarted.removeDecommissionedHost(primary, other.uplinkHostId);
    expect(relay.signed.roster).toMatchObject({ version: 3, hosts: [{ host_id: hostId }] });
  });

  it("creates a single lazy Keychain root and signs only successfully anchored legacy hosts", async () => {
    const relay = new Relay();
    const { manager, open, store, anchorOwner, secrets, file, read } = await mac(relay);
    expect(await manager.getOwnerStatus()).toMatchObject({ anchored: false, isPrimaryOwner: false, rosterVersion: 0 });
    expect(secrets.size).toBe(0);
    await expect(read(stateFile)).rejects.toMatchObject({ code: "ENOENT" });
    if (process.platform === "win32") {
      await store.saveBinding(binding);
    } else {
      await store.saveBinding({ ...binding, sshHostKeys: undefined });
      await writeFile(file("known_hosts"), "[" + binding.boundTarget.address + "]:2022 " + remoteKey + " elo-uplink\n");
    }
    const other = "host_1234567890abcdef";
    await store.saveBinding({ ...binding, uplinkHostId: other, localHostId: "offline", bindingId: "other" });
    await store.saveBinding({ ...binding, spaceId: "another", localHostId: "other", bindingId: "another" });
    anchorOwner.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("offline"));
    const { ownerStatus, recoveryKit, migratedHostIds, failedHostMigrations } = await manager.initSpaceOwner();
    const seed = Buffer.from(secrets.get(seedRef)!, "base64");
    expect(seed).toHaveLength(32);
    expect(Buffer.from(decodeRecoveryKitCode(recoveryKit.code)!)).toEqual(seed);
    const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"),
      Buffer.from(hkdfSync("sha256", seed, buildOwnerAuthHkdfSalt("team", 1), OWNER_AUTH_HKDF_INFO, 32))]);
    const raw = createPublicKey(createPrivateKey({ key: der, format: "der", type: "pkcs8" }))
      .export({ format: "der", type: "spki" }).subarray(-32);
    expect(recoveryKit).toMatchObject({ ownerPub: raw.toString("base64"), ownerPubDigest: digest(raw).slice(0, 16),
      spaceId: "team", relayUrl: config.relayUrl, rootEpoch: 1 });
    expect(ownerStatus).toMatchObject({ isPrimaryOwner: true, anchored: true, rosterVersion: 1, recoveryKitAcknowledged: false });
    expect(ownerStatus.devices).toMatchObject([{ client_id: "main", client_pub: relay.publicKeys.get("main"),
      device_type: "macos", allowed_targets: ["ssh", "core"], mobile_scope: "full-control",
      grant_id: expect.stringMatching(/^grt_[a-f0-9]{16}$/u), ssh_pub: expect.stringMatching(/^ssh-ed25519 /u) }]);
    expect(ownerStatus.hosts).toMatchObject([{ host_id: hostId, ssh_host_keys: [remoteKey], always_on: true }]);
    expect(migratedHostIds).toEqual([uplinkHostId]);
    expect(failedHostMigrations).toMatchObject([{ localHostId: "offline", uplinkHostId: other }]);
    expect(anchorOwner).toHaveBeenCalledTimes(2);
    if (process.platform !== "win32") expect((await stat(file(stateFile))).mode & 0o777).toBe(0o600);
    const persisted = await read(stateFile);
    expect(JSON.parse(persisted).lastSignedRoster).toEqual(relay.signed);
    for (const secret of [seed.toString("base64"), seed.toString("hex"), recoveryKit.code]) {
      expect(persisted + JSON.stringify(relay.request.mock.calls)).not.toContain(secret);
    }
    await manager.acknowledgeRecoveryKit();
    expect((await open().initSpaceOwner()).recoveryKit.code).toBe(recoveryKit.code);
    expect((await open().getOwnerStatus()).recoveryKitAcknowledged).toBe(true);
    expect(relay.request.mock.calls.filter(([, , method]) => method === "PUT")).toHaveLength(1);
  });

  it("pairs independent Macs across restart, verifies the empty client ID proof and imports verified SSH targets once", async () => {
    const { relay, first, second, joined, session, init } = await pair();
    const link = parseOobDevicePairingUri(session.pairingUri)!;
    expect(Buffer.from(link.pairingSecret, "base64url")).toHaveLength(16);
    expect(link.ownerPub).toBe(Buffer.from(init.recoveryKit.ownerPub, "base64").toString("base64url"));
    if (process.platform !== "win32") expect((await stat(first.file(sessionFile))).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(relay.request.mock.calls)).not.toContain(link.pairingSecret);
    expect(relay.pairing.proof_mac).toBe(createHmac("sha256", Buffer.from(link.pairingSecret, "base64url")).update(
      buildOobPairProofInput({ clientId: "", clientPub: relay.publicKeys.get("second")!, deviceType: "macos",
        deviceName: "Laptop", sshPub: String(relay.pairing.ssh_pub), spaceId: "team", tokenHash: digest(relay.token) }),
    ).digest("hex"));
    expect([...second.secrets.keys()]).toEqual(["second"]);
    expect(await second.store.getSpace()).toEqual(joined.space);
    const [host] = await second.hosts.list();
    expect(joined.syncedHostIds).toEqual([host.id]);
    expect(host).toMatchObject({ ...binding.boundTarget, authKind: "private-key", privateKeyPath: second.file("uplink-ssh/id_ed25519") });
    if (process.platform !== "win32") expect(await second.read("known_hosts")).toContain("[" + host.address + "]:2022 " + remoteKey);
    const stored = await second.store.getBinding(host.id);
    expect(stored).toMatchObject({ routePolicy: "uplink-only", uplinkHostId, noisePubKey: binding.noisePubKey });
    first.manager.dispose();
    const reopened = first.open();
    const result = await reopened.pollPairingSession(session.sessionId);
    expect(result).toMatchObject({ stage: "roster-published", rosterVersion: 2, pairedClientId: "second", pairingUri: "" });
    expect(await reopened.pollPairingSession(session.sessionId)).toEqual(result);
    expect(await first.read(sessionFile)).not.toContain(link.pairingSecret);
    expect(relay.signed.roster.devices[1]).toMatchObject({ name: "Laptop", grant_id: result.pairedGrantId,
      client_pub: relay.publicKeys.get("second"), ssh_pub: relay.pairing.ssh_pub });
    expect(relay.signed.roster.devices[1].ssh_pub).not.toBe(relay.signed.roster.devices[0].ssh_pub);
    expect(await second.manager.syncRoster()).toMatchObject({ isPrimaryOwner: false, rosterVersion: 2 });
    expect(await second.store.getBinding(host.id)).toEqual(stored);
    expect(await second.hosts.list()).toHaveLength(1);
    await expect(second.manager.createPairingSession({ deviceType: "ios" })).rejects.toThrow("Primary Owner");
    await expect(second.manager.initSpaceOwner()).rejects.toThrow("Primary Owner");
    for (const path of [stateFile, "hosts.json", "host-uplinks.json"]) {
      expect(await second.read(path)).not.toMatch(/private-token|client_private|owner-seed|ELO-RK1/u);
    }
  });

  it("fails closed on wrong OOB roots, tampered rosters, invalid proofs and replayed versions", async () => {
    const { first, relay, initialRoster, session, second } = await pair();
    relay.pairing.device_name = "tampered";
    expect(await first.manager.pollPairingSession(session.sessionId)).toMatchObject({ stage: "failed" });
    expect(relay.signed.roster.version).toBe(1);
    const other = await mac(relay, "other");
    relay.enrolledOwner = randomBytes(32).toString("base64");
    await expect(other.manager.acceptPairingUri(session)).rejects.toThrow("owner mismatch");
    expect(other.secrets.size).toBe(0);
    expect(await other.store.getSpace()).toBeUndefined();
    relay.enrolledOwner = undefined;
    relay.signed.roster.hosts[0].ssh_user = "tampered";
    await expect(other.manager.acceptPairingUri(session)).rejects.toThrow("signature");
    expect(await other.hosts.list()).toEqual([]);
    await expect(other.read("known_hosts")).rejects.toMatchObject({ code: "ENOENT" });
    relay.signed = initialRoster;
    await first.manager.publishDiscoveredHost(primary, (await first.store.listBindings())[0], "updated");
    await second.manager.syncRoster();
    relay.signed = initialRoster;
    await expect(second.manager.syncRoster()).rejects.toThrow("rollback");
    expect((await second.manager.getOwnerStatus()).rosterVersion).toBe(2);
  });

  it("replays a CAS edit once on a verified newer base while preserving an intervening host", async () => {
    const { first, session, relay } = await pair();
    const old = await first.read(stateFile);
    await first.manager.publishDiscoveredHost(primary, (await first.store.listBindings())[0], "new-hostname");
    await writeFile(first.file(stateFile), old);
    await expect(first.manager.pollPairingSession(session.sessionId)).resolves.toMatchObject({ rosterVersion: 3 });
    expect(relay.signed.roster.hosts[0].hostname).toBe("new-hostname");
    expect(relay.signed.roster.devices).toHaveLength(2);
    expect(relay.request.mock.calls.filter(([, , method]) => method === "PUT")).toHaveLength(4);
    relay.conflict = true;
    await expect(first.manager.revokeDevice("second")).rejects.toThrow("409");
    expect(relay.request.mock.calls.filter(([, , method]) => method === "DELETE")).toHaveLength(0);
  });

  it("does not retry a CAS conflict after another Mac takes ownership", async () => {
    const { first, session, relay } = await pair();
    relay.conflict = true;
    relay.ownerId = "replacement";
    await expect(first.manager.pollPairingSession(session.sessionId)).rejects.toThrow("Primary Owner changed");
    await expect(first.manager.createPairingSession({ deviceType: "ios" })).rejects.toThrow("Primary Owner changed");
    expect(relay.request.mock.calls.filter(([, , method]) => method === "PUT")).toHaveLength(2);
    expect(await first.manager.getOwnerStatus()).toMatchObject({ isPrimaryOwner: false });
  });

  it("accepts an iPhone proof without an SSH key and applies only the owner's chosen permissions", async () => {
    const relay = new Relay();
    const { manager } = await mac(relay);
    await manager.initSpaceOwner();
    const session = await manager.createPairingSession({ deviceType: "ios", mobileScope: "read-only", hostScope: [uplinkHostId] });
    const { pairingSecret } = parseOobDevicePairingUri(session.pairingUri)!;
    expect(await manager.pollPairingSession(session.sessionId)).toMatchObject({ stage: "waiting-device" });
    const clientPub = randomBytes(32).toString("base64");
    const proof = buildOobPairProofInput({
      spaceId: "team", clientId: "", deviceType: "ios", deviceName: "Phone", clientPub, tokenHash: session.tokenHash,
    });
    relay.pairing = {
      found: true, client_id: "phone", client_pub: clientPub, device_name: "Phone", device_type: "ios",
      allowed_targets: ["ssh"], mobile_scope: "full-control", ssh_pub: "",
      proof_mac: createHmac("sha256", Buffer.from(pairingSecret, "base64url")).update(proof).digest("hex"),
    };
    await manager.pollPairingSession(session.sessionId);
    expect(relay.signed.roster.devices[1]).toMatchObject({
      client_pub: clientPub, allowed_targets: ["core"], mobile_scope: "read-only", host_scope: [hostId],
    });
    expect(relay.signed.roster.devices[1].ssh_pub).toBeUndefined();
  });

  it("resumes proof polling without an open renderer and retires the secret after publishing", async () => {
    const { first, relay, session } = await pair();
    first.manager.dispose();
    vi.useFakeTimers();
    const restarted = first.open();
    await restarted.resume();
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.waitFor(() => expect(relay.signed.roster.version).toBe(2));
    expect(await restarted.pollPairingSession(session.sessionId)).toMatchObject({ stage: "roster-published" });
    expect(JSON.parse(await first.read(sessionFile))).toEqual([]);
    expect(relay.request.mock.calls.filter(([, path]) => path.includes("/pairing/"))).toHaveLength(1);
  });

  it("expires sessions on restart, removes cancelled sessions and stops a late proof from publishing", async () => {
    const { first, relay, session } = await pair();
    let release!: (value: unknown) => void;
    const blocked = new Promise<unknown>((resolve) => { release = resolve; });
    relay.request.mockImplementationOnce(() => blocked);
    const pending = first.manager.pollPairingSession(session.sessionId);
    await vi.waitFor(() => expect(relay.request.mock.lastCall?.[1]).toContain("/pairing/"));
    const cancelled = first.manager.cancelPairingSession(session.sessionId);
    release(relay.pairing);
    await expect(pending).rejects.toThrow("cancelled");
    await cancelled;
    expect(relay.signed.roster.version).toBe(1);
    await expect(first.manager.pollPairingSession(session.sessionId)).rejects.toThrow("Unknown");
    const next = await first.manager.createPairingSession({ deviceType: "macos" });
    first.manager.dispose();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse(next.expiresAt) + 1);
    expect(await first.open().pollPairingSession(next.sessionId)).toMatchObject({ stage: "expired", pairingUri: "" });
    expect(JSON.parse(await first.read(sessionFile))).toEqual([]);
  });

  it.each([
    { online: false, applied: 0, deleted: true, host: "pending", tunnels: "pending" },
    { online: true, applied: 2, deleted: true, host: "pending", tunnels: "pending" },
    { online: true, applied: 3, deleted: true, host: "done", tunnels: "done" },
    { online: true, applied: 3, deleted: false, host: "done", tunnels: "pending" },
  ])("reports host and Relay revocation separately ($online, v$applied, deleted $deleted)", async (test) => {
    const { first, relay, session } = await pair();
    const { pairedGrantId } = await first.manager.pollPairingSession(session.sessionId);
    await expect(first.manager.revokeDevice("main")).rejects.toThrow("Primary Owner");
    relay.online = [{ host_id: hostId, online: test.online }];
    relay.applied = test.applied;
    relay.failDelete = !test.deleted;
    const report = await first.manager.revokeDevice("second");
    expect(report).toMatchObject({ rosterVersion: 3, grantId: pairedGrantId, steps: {
      rosterPublished: "done", relayClientRevoked: test.deleted ? "done" : "failed",
      hostsAppliedRemoval: [{ hostId, status: test.host }], uplinkTunnelsTerminated: test.tunnels,
      directLanSshBoundaryNote: expect.stringMatching(/direct LAN SSH.*outside.*Future logins/u),
    } });
    expect(relay.signed.roster.devices.map((d) => d.client_id)).toEqual(["main"]);
    expect(relay.request.mock.calls.slice(-3).map((call) => call[2])).toEqual(["PUT", "DELETE", "GET"]);
    expect(await first.store.listPendingOps()).toMatchObject(test.deleted ? [] : [{ opType: "revoke-client", targetId: "second" }]);
  });

  it("checks the kit before I/O and promotes an enrolled secondary using a signed, fresh nonce", async () => {
    const { second, first, init, session, relay } = await pair();
    await first.manager.pollPairingSession(session.sessionId);
    const recoveryCode = init.recoveryKit.code;
    relay.request.mockClear();
    await expect(second.manager.recoverOwner({ recoveryCode: recoveryCode.slice(0, -1) })).rejects.toThrow("checksum");
    await expect(second.manager.recoverOwner({ recoveryCode: encodeRecoveryKitCode(randomBytes(32)) })).rejects.toThrow("mismatch");
    expect(relay.request).not.toHaveBeenCalled();
    const previousGrant = relay.signed.roster.devices[1].grant_id;
    expect(await second.manager.recoverOwner({ recoveryCode })).toMatchObject({
      removedPreviousOwnerClientId: "main", ownerStatus: { isPrimaryOwner: true, rosterVersion: 3, ownerClientId: "second" },
    });
    expect(relay.signed.roster.devices).toMatchObject([{ client_id: "second", grant_id: previousGrant }]);
    expect(second.secrets.get(seedRef.replace("main", "second"))).toBe(first.secrets.get(seedRef));
    expect(await second.read(stateFile)).not.toContain(recoveryCode);
    await second.manager.recoverOwner({ recoveryCode });
    const requests = relay.request.mock.calls.filter(([, path]) => path.endsWith("recover-owner"));
    expect(new Set(requests.map(([, , , body]) => (body as { nonce: string }).nonce)).size).toBe(2);
    expect(JSON.stringify(requests)).not.toContain(recoveryCode);
  });

  it("recovers a fresh Mac from a pasted JSON kit and a separate enrollment key, including an IP Relay pin", async () => {
    const relay = new Relay();
    const first = await mac(relay);
    const pinned = { ...primary, relayUrl: "https://192.0.2.1:8443", fingerprint: "ab".repeat(32) };
    await first.store.saveSpace(pinned);
    const { recoveryKit } = await first.manager.initSpaceOwner();
    const replacement = await mac(relay, "replacement");
    expect(await replacement.store.getSpace()).toBeUndefined();
    relay.request.mockClear();
    const spaceKey = "temporary-key";
    for (const recoveryCode of ["{" + recoveryKit.code, JSON.stringify({ ...recoveryKit, rootEpoch: 2 }),
      JSON.stringify({ ...recoveryKit, fingerprint: "bad" })]) {
      await expect(replacement.manager.recoverOwner({ recoveryCode, spaceKey })).rejects.toThrow(/Recovery Kit bundle/);
    }
    expect(relay.request).not.toHaveBeenCalled();
    const result = await replacement.manager.recoverOwner({
      recoveryCode: "  " + JSON.stringify(recoveryKit, null, 2) + "\n", spaceKey,
    });
    expect(result.ownerStatus).toMatchObject({ isPrimaryOwner: true, rootEpoch: recoveryKit.rootEpoch, rosterVersion: 2 });
    expect(result.removedPreviousOwnerClientId).toBe("main");
    expect(await replacement.store.getSpace()).toMatchObject({ ...pinned, clientId: "replacement" });
    expect(relay.request.mock.calls[0][0]).toMatchObject({ ...pinned, clientId: "replacement" });
    const persisted = await replacement.read(stateFile) + await replacement.read("host-uplinks.json");
    for (const secret of [recoveryKit.code, spaceKey]) {
      expect(persisted + JSON.stringify(relay.request.mock.calls)).not.toContain(secret);
    }
  });

  it("enrolls a replacement with a Space key and adds it to the verified roster without persisting that key", async () => {
    const relay = new Relay();
    const first = await mac(relay);
    const { recoveryKit } = await first.manager.initSpaceOwner();
    const replacement = await mac(relay, "replacement");
    const result = await replacement.manager.recoverOwner({
      ...config, recoveryCode: recoveryKit.code, spaceKey: "temporary-key",
    });
    expect(result.ownerStatus.devices.map((d) => d.client_id)).toEqual(["replacement"]);
    expect(result.ownerStatus.rosterVersion).toBe(2);
    expect(await replacement.read("host-uplinks.json")).not.toContain("temporary-key");
  });

  it("remembers the old owner if the first roster write fails after promotion", async () => {
    const { relay, first, second, init, session } = await pair();
    await first.manager.pollPairingSession(session.sessionId);
    relay.conflict = true;
    const input = { recoveryCode: init.recoveryKit.code };
    await expect(second.manager.recoverOwner(input)).rejects.toThrow("409");
    expect(relay.ownerId).toBe("second");
    relay.conflict = false;
    const result = await second.open().recoverOwner(input);
    expect(result.removedPreviousOwnerClientId).toBe("main");
    expect(result.ownerStatus.devices.map((d) => d.client_id)).toEqual(["second"]);
    expect(await second.read(stateFile)).not.toContain("pendingPreviousOwnerClientId");
  });
});
