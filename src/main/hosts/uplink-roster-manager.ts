import { x25519 } from "@noble/curves/ed25519.js";
import {
  createHash, createHmac, createPublicKey, randomBytes, randomUUID,
  sign, timingSafeEqual, verify, type KeyObject,
} from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { hostname } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { HostRecord } from "../../shared/contracts";
import {
  isSyntheticUplinkAddress, type HostBinding, type UplinkAcceptOobPairingInput, type UplinkAcceptOobPairingResult,
  type UplinkDeviceRevocationReport, type UplinkInitOwnerResult, type UplinkOobPairingSession, type UplinkOwnerStatus,
  type UplinkRecoverOwnerInput, type UplinkRecoverOwnerResult, type UplinkRosterDevice, type UplinkRosterHost,
  type UplinkRecoveryKitBundle, type UplinkSavedRecoveryKitSummary,
  type UplinkSignedDeviceRoster, type UplinkSpaceConfig, type UplinkStartOobPairingInput,
} from "../../shared/uplink/contracts";
import { formatOobDevicePairingUri, normalizeRelayBaseUrl, parseOobDevicePairingUri } from "../../shared/uplink/pairing-uri";
import { decodeRecoveryKitCode, encodeRecoveryKitCode } from "../../shared/uplink/recovery-kit";
import {
  buildDeviceRosterSigningInput, buildOobPairProofInput, buildOwnerRecoverSigningInput,
  type UplinkDeviceRosterPayload, type UplinkPairProofInput,
} from "../../shared/uplink/roster";
import { targetSignature } from "./host-binding";
import { desktopId, wireId, type HostUplinkStore, type StoredHostBinding } from "./host-uplink-store";
import type { KeychainService } from "./keychain-service";
import { parseHostKey, readUplinkKnownHosts, syntheticAddress, writeVerifiedKnownHosts } from "./known-hosts-writer";
import { ensureUpSshKey } from "./pending-up-tickets";
import { deriveOwner, ownerDigest } from "./uplink-owner-key";

type Space = UplinkSpaceConfig & { clientId: string };
type Anchor = { owner_pub: string; root_epoch: number };
type HostMigration = { hosts: UplinkRosterHost[]; failedHostMigrations: UplinkInitOwnerResult["failedHostMigrations"] };
const rosterPath = "/api/v2/space/roster";
const sessionLifetime = 600;
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/u);
const clientId = id.refine((value) => value !== "owner-seed");
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const key = z.string().regex(/^[A-Za-z0-9+/]{43}=$/u).refine((s) => Buffer.from(s, "base64").toString("base64") === s);
const name = z.string().min(1).max(128).regex(/^[^\x00-\x1f\x7f]+$/u);
const deviceType = z.enum(["macos", "ios"]);
const targets = z.array(z.enum(["core", "ssh"])).nonempty();
const scope = z.enum(["full-control", "read-only", "terminal-only"]);
const sshKey = z.string().max(2048).refine((value) => {
  try { return parseHostKey(value).startsWith("ssh-ed25519 "); } catch { return false; }
});
const deviceSchema = z.object({
  client_id: clientId, grant_id: id, name, device_type: deviceType, client_pub: key, ssh_pub: sshKey.optional(),
  allowed_targets: targets, mobile_scope: scope, host_scope: z.array(id).optional(),
});
const hostSchema = z.object({
  host_id: id, noise_pub_key: key, ssh_user: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/u),
  ssh_loopback_port: z.int().min(1).max(65535), ssh_host_keys: z.array(z.string().max(2048)).max(16),
  host_key_revision: z.int().nonnegative(), always_on: z.boolean().optional(),
  hostname: z.string().max(255).regex(/^[^\x00-\x1f\x7f]*$/u).optional(),
});
const signedSchema = z.object({
  owner_pub: key, signature: z.string().regex(/^[A-Za-z0-9+/]{86}==$/u),
  roster: z.object({
    v: z.literal(1), space_id: id, root_epoch: z.int().positive(), version: z.int().positive(),
    issued_at: z.string().min(1), devices: z.array(deviceSchema), hosts: z.array(hostSchema),
  }),
}) satisfies z.ZodType<UplinkSignedDeviceRoster>;
const stateSchema = z.object({
  relayUrl: z.string(), spaceId: id, ownerPub: key, rootEpoch: z.int().positive(),
  ownerClientId: clientId.optional(), primaryClientId: clientId.optional(),
  pendingPreviousOwnerClientId: clientId.optional(),
  rosterVersion: z.int().nonnegative(), recoveryKitAcknowledged: z.boolean(), lastSignedRoster: signedSchema.optional(),
});
type State = z.infer<typeof stateSchema>;
const pendingSchema = z.object({
  sessionId: z.uuid(), tokenHash: digest, deviceType, deviceName: name, allowedTargets: targets, mobileScope: scope,
  pairingUri: z.string(), expiresAt: z.iso.datetime(), stage: z.literal("waiting-device"),
  hostScope: z.array(id).optional(), ownerClientId: clientId,
});
type Pending = z.infer<typeof pendingSchema>;

const recoveryBundle = z.object({
  v: z.literal(1), code: z.string().min(1).max(512), spaceId: id, relayUrl: z.string().min(1).max(2048),
  rootEpoch: z.int().positive(), fingerprint: z.string().regex(/^[a-f0-9]{64}$/iu).optional(),
  ownerPub: key.optional(), ownerPubDigest: z.string().optional(),
});

function parseRecoveryBundle(code: string) {
  if (!code.trimStart().startsWith("{")) return;
  try {
    return recoveryBundle.parse(JSON.parse(code));
  } catch {
    // Neither JSON nor schema diagnostics may echo the pasted seed.
    throw new Error("Invalid Uplink Recovery Kit bundle");
  }
}

export interface UplinkRosterOptions {
  dataDirectory: string;
  profile: string;
  store: HostUplinkStore;
  keychain: Pick<KeychainService, "getSecret" | "setSecret">;
  relay: {
    request(space: UplinkSpaceConfig, path: string, method: string, body?: object, bearer?: string): Promise<unknown>;
    clientPublicKey(space: UplinkSpaceConfig): Promise<string>;
    saveCredentials(space: Space, secret: Uint8Array, token: string): Promise<void>;
    enroll(space: UplinkSpaceConfig, key: string): Promise<{ clientId: string; enrolledAt: string }>;
    test(space: UplinkSpaceConfig): Promise<{ capabilities: string[] }>;
  };
  anchorOwner(binding: HostBinding, anchor: Anchor): Promise<void>;
  removalStatus(binding: HostBinding, version: number, sshKey?: string): Promise<"applied" | "verified" | "pending">;
  getHost(localHostId: string): Promise<HostRecord | undefined>;
  saveHost(host: HostRecord): Promise<HostRecord>;
  removeLocalBinding(binding: HostBinding): Promise<void>;
  hostsChanged(): Promise<void>;
  knownHostsPath?: string;
  sshPath?: string;
  available?(): boolean;
}

function sha256(bytes: string | Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}
function grantId() { return "grt_" + randomBytes(8).toString("hex"); }
function recoveryKit(space: Space, state: State, seed: Uint8Array): UplinkRecoveryKitBundle {
  return {
    v: 1, code: encodeRecoveryKitCode(seed), spaceId: space.spaceId, relayUrl: origin(space.relayUrl),
    rootEpoch: state.rootEpoch, ownerPub: state.ownerPub, ownerPubDigest: ownerDigest(state.ownerPub),
    fingerprint: space.fingerprint, createdAt: new Date().toISOString(),
  };
}

function proof(secret: string, fields: Omit<UplinkPairProofInput, "clientId">) {
  // Relay assigns client_id *during* enroll-with-token. Both peers must sign the
  // empty slot. The token hash, space, device type/name and both public keys
  // already bind this proof to the exact device and single-use session.
  const bytes = buildOobPairProofInput({ ...fields, clientId: "" });
  return createHmac("sha256", Buffer.from(secret, "base64url")).update(bytes).digest();
}

function checkedRoster(value: unknown, state: State) {
  const parsed = signedSchema.safeParse(value);
  if (!parsed.success) throw new Error("Invalid signed Uplink roster");
  const signed = parsed.data;
  const { roster } = signed;
  const publicKey = createPublicKey({
    key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(state.ownerPub, "base64")]),
    type: "spki", format: "der",
  });
  if (signed.owner_pub !== state.ownerPub || roster.space_id !== state.spaceId || roster.root_epoch !== state.rootEpoch ||
      !verify(null, buildDeviceRosterSigningInput(roster), publicKey, Buffer.from(signed.signature, "base64"))) {
    throw new Error("Uplink roster signature or owner mismatch");
  }
  if (roster.version < state.rosterVersion || (roster.version === state.rosterVersion &&
      state.lastSignedRoster?.signature !== signed.signature)) throw new Error("Uplink roster rollback or fork");
  for (const field of ["client_id", "grant_id", "client_pub"] as const) {
    if (new Set(roster.devices.map((d) => d[field])).size !== roster.devices.length) throw new Error("Duplicate roster device");
  }
  if (new Set(roster.hosts.map((h) => desktopId(h.host_id))).size !== roster.hosts.length) throw new Error("Duplicate roster host");
  for (const host of roster.hosts) host.ssh_host_keys.forEach(parseHostKey);
  return signed;
}

function origin(url: string) {
  const relay = normalizeRelayBaseUrl(url.replace(/^wss:/iu, "https:"));
  if (!relay) throw new Error("Invalid Uplink relay URL");
  return relay;
}
function checkTrust(space: UplinkSpaceConfig) {
  if (isIP(new URL(origin(space.relayUrl)).hostname.replace(/^\[|\]$/gu, "")) && !space.fingerprint) {
    throw new Error("IP relay requires a SHA-256 fingerprint");
  }
}
function sameSpace(a: Pick<UplinkSpaceConfig, "relayUrl" | "spaceId">, b: Pick<UplinkSpaceConfig, "relayUrl" | "spaceId">) {
  return a.spaceId === b.spaceId && origin(a.relayUrl) === origin(b.relayUrl);
}

function rosterName(...candidates: (string | undefined)[]): string | undefined {
  for (const candidate of candidates) {
    const value = candidate?.replace(/[\x00-\x1f\x7f]/gu, " ").trim();
    if (value) return value.slice(0, 128).replace(/[\ud800-\udbff]$/u, "").trimEnd();
  }
}

async function readJson<T>(path: string, schema: z.ZodType<T>) {
  const source = await readFile(path, "utf8").catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e;
  });
  if (source === undefined) return;
  try { return schema.parse(JSON.parse(source)); }
  catch { throw new Error("Invalid local Uplink roster or pairing state"); }
}

async function writeJson(directory: string, file: string, data: unknown) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, file);
  const tmp = path + "." + randomUUID() + ".tmp";
  try {
    await writeFile(tmp, JSON.stringify(data) + "\n", { mode: 0o600, flag: "wx", flush: true });
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
}

const stateFile = "uplink-roster-state.json";
const sessionFile = "pending-pair-sessions.json";

/** One writer per Main profile. Only locally created, recovered or OOB-pinned roots are trusted. */
export class UplinkRosterManager {
  private queue = Promise.resolve();
  private readonly pending = new Map<string, Pending>();
  private readonly cancelling = new Set<string>();
  private readonly finished = new Map<string, UplinkOobPairingSession>();
  private loaded = false;
  private timer?: NodeJS.Timeout;
  private disposed = false;

  constructor(private readonly options: UplinkRosterOptions) {}

  private run<T>(fn: () => Promise<T>) {
    const next = this.queue.then(() => {
      if (this.disposed || this.options.available?.() === false) throw new Error("Uplink unavailable");
      return fn();
    });
    this.queue = next.then(() => {}, () => {});
    return next;
  }

  private async space(): Promise<Space> {
    const current = await this.options.store.getSpace();
    if (!current?.enabled || !current.clientId) throw new Error("Uplink Space is not configured");
    return { ...current, clientId: clientId.parse(current.clientId) };
  }

  private async assertCurrent(space: Space) {
    const current = await this.space();
    if (this.disposed || !sameSpace(current, space) || current.clientId !== space.clientId ||
        current.fingerprint !== space.fingerprint) throw new Error("Uplink Space changed");
  }

  private seedRef(space: Space) {
    return "keychain://elo-uplink/" + encodeURIComponent(this.options.profile + ":" + space.spaceId + ":owner-seed");
  }

  private async state(space: Pick<UplinkSpaceConfig, "spaceId" | "relayUrl">) {
    const state = await readJson(join(this.options.dataDirectory, stateFile), stateSchema);
    if (!state || !sameSpace(state, space)) return;
    if ((state.lastSignedRoster?.roster.version ?? 0) !== state.rosterVersion) throw new Error("Invalid cached roster version");
    if (state.lastSignedRoster) checkedRoster(state.lastSignedRoster, state);
    return state;
  }

  private async persist(space: Space, state: State) {
    await this.assertCurrent(space);
    await writeJson(this.options.dataDirectory, stateFile, stateSchema.parse(state));
  }

  private async withOwnerSeed<T>(space: Space, state: State | undefined, use: (seed: Buffer, key: KeyObject) => T) {
    if (state?.primaryClientId !== space.clientId || state.ownerClientId !== space.clientId) {
      throw new Error("Primary Owner required");
    }
    const encoded = await this.options.keychain.getSecret(this.seedRef(space));
    if (!key.safeParse(encoded).success || !encoded) throw new Error("Owner seed unavailable");
    const seed = Buffer.from(encoded, "base64");
    try {
      const owner = deriveOwner(seed, space.spaceId, state.rootEpoch);
      if (owner.ownerPub !== state.ownerPub) throw new Error("Uplink owner key mismatch");
      return use(seed, owner.privateKey);
    } finally {
      seed.fill(0);
    }
  }

  private signingKey(space: Space, state?: State) {
    return this.withOwnerSeed(space, state, (_, privateKey) => privateKey);
  }

  private async owner() {
    const space = await this.space();
    const state = await this.state(space);
    if (!state?.lastSignedRoster) throw new Error("Uplink owner is not initialized");
    if (state.pendingPreviousOwnerClientId) throw new Error("Finish Uplink owner recovery first");
    if (space.clientId !== state.primaryClientId || space.clientId !== state.ownerClientId) throw new Error("Primary Owner required");
    return { space, state };
  }

  private async status(space?: UplinkSpaceConfig, state?: State): Promise<UplinkOwnerStatus> {
    const relayCapabilities = space?.enabled && this.options.available?.() !== false
      ? await this.options.relay.test(space).then((health) => health.capabilities, () => []) : [];
    const remote = space?.clientId && relayCapabilities.includes("roster_v1")
      ? await this.readOwner(space).catch(() => undefined) : undefined;
    if (state && remote && (!remote.anchored || remote.owner_pub !== state.ownerPub || remote.root_epoch !== state.rootEpoch)) {
      throw new Error("Uplink owner anchor changed");
    }
    const ownerClientId = remote?.owner_client_id ?? state?.ownerClientId;
    const roster = state?.lastSignedRoster?.roster;
    return {
      anchored: !!state || remote?.anchored === true, isPrimaryOwner: !!space?.clientId &&
        state?.primaryClientId === space.clientId && ownerClientId === space.clientId,
      ownerPub: state?.ownerPub, ownerPubDigest: state && ownerDigest(state.ownerPub),
      ownerClientId, rootEpoch: state?.rootEpoch ?? remote?.root_epoch, rosterVersion: state?.rosterVersion ?? 0,
      devices: roster?.devices ?? [], hosts: roster?.hosts ?? [], relayCapabilities,
      recoveryKitAcknowledged: state?.recoveryKitAcknowledged,
    };
  }

  private async readOwner(space: UplinkSpaceConfig) {
    return z.object({
      anchored: z.boolean(), owner_pub: key.optional(), root_epoch: z.int().positive().optional(),
      owner_client_id: clientId.optional(), roster_version: z.int().nonnegative(),
    }).parse(await this.options.relay.request(space, "/api/v2/space/owner", "GET"));
  }

  private async checkPrimary(space: Space, state: State) {
    const remote = await this.readOwner(space);
    if (!remote.anchored || remote.owner_client_id !== space.clientId ||
        remote.owner_pub !== state.ownerPub || remote.root_epoch !== state.rootEpoch) {
      throw new Error("Primary Owner changed");
    }
    return remote;
  }

  // A PUT can commit before its response or the local state write is lost.
  private async refreshPrimaryRoster(space: Space, state: State) {
    const remote = await this.checkPrimary(space, state);
    if (remote.roster_version <= state.rosterVersion) return;
    const roster = await this.fetchRoster(space, state);
    if (state.ownerClientId !== space.clientId || !roster.devices.some((d) => d.client_id === space.clientId)) {
      throw new Error("Primary Owner changed");
    }
    await this.persist(space, state);
  }

  async getOwnerStatus() {
    const space = await this.options.store.getSpace();
    return this.status(space, space && await this.state(space));
  }

  exportRecoveryKit(): Promise<UplinkRecoveryKitBundle> {
    return this.run(async () => {
      const { space, state } = await this.owner();
      await this.checkPrimary(space, state);
      const bundle = await this.withOwnerSeed(space, state, (seed) => recoveryKit(space, state, seed));
      await this.assertCurrent(space);
      return bundle;
    });
  }

  acknowledgeRecoveryKit(saved?: UplinkSavedRecoveryKitSummary) {
    return this.run(async () => {
      const { space, state } = await this.owner();
      // Saving and acknowledging are separate queue entries. Never acknowledge a different root.
      if (saved && (!sameSpace(space, saved) || saved.rootEpoch !== state.rootEpoch ||
          saved.ownerPubDigest !== ownerDigest(state.ownerPub) || saved.fingerprint !== space.fingerprint)) {
        throw new Error("Uplink Space changed");
      }
      state.recoveryKitAcknowledged = true;
      await this.persist(space, state);
      return this.status(space, state);
    });
  }

  private async fetchRoster(space: Space, state: State) {
    const response = await this.options.relay.request(space, rosterPath, "GET");
    const { owner_client_id, signed_roster } = z.object({
      owner_client_id: clientId.optional(), signed_roster: z.unknown().optional(),
    }).parse(response);
    const signed = checkedRoster(signed_roster ?? response, state);
    if (owner_client_id) state.ownerClientId = owner_client_id;
    state.lastSignedRoster = signed;
    state.rosterVersion = signed.roster.version;
    return signed.roster;
  }

  /** Reapply only the caller's edit to a verified newer base after a CAS conflict. */
  private async publish(space: Space, state: State, privateKey: KeyObject, edit: (draft: UplinkDeviceRosterPayload) => boolean) {
    for (let attempt = 0; ; attempt++) {
      await this.assertCurrent(space);
      if (state.primaryClientId !== space.clientId || state.ownerClientId !== space.clientId) throw new Error("Primary Owner required");
      const roster: UplinkDeviceRosterPayload = {
        v: 1, space_id: space.spaceId, root_epoch: state.rootEpoch, version: state.rosterVersion + 1,
        issued_at: new Date().toISOString(), devices: [...(state.lastSignedRoster?.roster.devices ?? [])],
        hosts: [...(state.lastSignedRoster?.roster.hosts ?? [])],
      };
      if (!edit(roster)) return state.lastSignedRoster!.roster;
      const signed = checkedRoster({
        roster, owner_pub: state.ownerPub, signature: sign(null, buildDeviceRosterSigningInput(roster), privateKey).toString("base64"),
      }, state);
      try {
        await this.options.relay.request(space, rosterPath, "PUT", signed);
      } catch (error) {
        if (attempt || !(error instanceof Error) || error.message !== "Uplink HTTP 409") throw error;
        await this.checkPrimary(space, state);
        const previous = state.rosterVersion;
        const latest = await this.fetchRoster(space, state);
        if (latest.version <= previous || state.ownerClientId !== space.clientId ||
            (!state.pendingPreviousOwnerClientId && !latest.devices.some((d) => d.client_id === space.clientId))) throw error;
        await this.persist(space, state);
        continue;
      }
      state.lastSignedRoster = signed;
      state.rosterVersion = roster.version;
      await this.persist(space, state);
      return roster;
    }
  }

  private async mac(space: Space): Promise<UplinkRosterDevice> {
    const { publicKey } = await ensureUpSshKey(this.options.dataDirectory);
    return {
      client_id: space.clientId, client_pub: await this.options.relay.clientPublicKey(space),
      name: hostname().slice(0, 128) || "Mac", device_type: "macos", grant_id: grantId(),
      ssh_pub: publicKey, allowed_targets: ["ssh", "core"], mobile_scope: "full-control",
    };
  }

  async hostKeys(binding: StoredHostBinding) {
    const state = await this.state(binding);
    const host = state?.lastSignedRoster?.roster.hosts.find((h) => h.host_id === wireId(binding.uplinkHostId));
    if (host && host.noise_pub_key !== binding.noisePubKey) throw new Error("Uplink host identity conflict");
    if (host?.ssh_host_keys.length) return host.ssh_host_keys;
    if (binding.sshHostKeys?.length) return binding.sshHostKeys;
    return readUplinkKnownHosts({
      uplinkHostId: binding.uplinkHostId, username: binding.boundTarget.username, sshPort: binding.sshLoopbackPort,
      knownHostsPath: this.options.knownHostsPath, sshPath: this.options.sshPath,
    });
  }

  private async rosterHost(binding: HostBinding, keys: string[], hostName?: string): Promise<UplinkRosterHost> {
    const host = await this.options.getHost(binding.localHostId);
    if (host && targetSignature(host) !== targetSignature(binding.boundTarget)) throw new Error("Uplink target changed");
    return {
      host_id: wireId(binding.uplinkHostId), noise_pub_key: binding.noisePubKey, ssh_user: binding.boundTarget.username,
      ssh_loopback_port: binding.sshLoopbackPort, ssh_host_keys: keys, host_key_revision: 1, always_on: true,
      hostname: rosterName(host?.displayName, hostName, binding.boundTarget.address),
    };
  }

  /** Check the verified local cache before touching the relay or unlocking the signing key. */
  syncHostDisplayNames(): Promise<boolean> {
    return this.run(async () => {
      const { store, getHost } = this.options;
      const { space, bindings } = await store.read();
      if (!space?.enabled || !space.clientId) return false;
      const state = await this.state(space);
      if (!state?.lastSignedRoster || !state.rosterVersion || state.pendingPreviousOwnerClientId ||
          state.primaryClientId !== space.clientId || state.ownerClientId !== space.clientId) return false;
      const local = new Map(bindings.filter((b) => sameSpace(b, space)).map((b) => [wireId(b.uplinkHostId), b]));
      const edits = new Map<string, { binding: HostBinding; hostname: string }>();
      for (const host of state.lastSignedRoster.roster.hosts) {
        const binding = local.get(host.host_id);
        if (!binding || binding.noisePubKey !== host.noise_pub_key) continue;
        const saved = await getHost(binding.localHostId);
        if (saved && targetSignature(saved) !== targetSignature(binding.boundTarget)) continue;
        const hostname = rosterName(saved?.displayName, host.hostname, binding.boundTarget.address);
        if (hostname && hostname !== host.hostname) edits.set(host.host_id, { binding, hostname });
      }
      if (!edits.size) return false;
      const primary = { ...space, clientId: space.clientId };
      await this.checkPrimary(primary, state);
      let changed = false;
      await this.publish(primary, state, await this.signingKey(primary, state), (draft) => {
        changed = false;
        draft.hosts = draft.hosts.map((host) => {
          const edit = edits.get(host.host_id);
          if (!edit || edit.hostname === host.hostname || edit.binding.noisePubKey !== host.noise_pub_key ||
              store.registry.getRevision(edit.binding.localHostId) !== edit.binding.bindingRevision) return host;
          changed = true;
          return { ...host, hostname: edit.hostname };
        });
        return changed;
      });
      return changed;
    });
  }

  private async migrateHosts(space: Space, state: State, bindings: StoredHostBinding[]): Promise<HostMigration> {
    const hosts: UplinkRosterHost[] = [];
    const failedHostMigrations: UplinkInitOwnerResult["failedHostMigrations"] = [];
    for (const binding of bindings) {
      if (!sameSpace(space, binding)) continue;
      const { localHostId, uplinkHostId } = binding;
      await this.assertCurrent(space);
      try {
        await this.options.anchorOwner(binding, { owner_pub: state.ownerPub, root_epoch: state.rootEpoch });
        const keys = await this.hostKeys(binding).catch(() => []);
        const host = await this.rosterHost(binding, keys);
        if (this.options.store.registry.getRevision(localHostId) === binding.bindingRevision) hosts.push(host);
      } catch {
        failedHostMigrations.push({ localHostId, uplinkHostId, error: "Uplink anchor-owner failed" });
      }
    }
    return { hosts, failedHostMigrations };
  }

  initSpaceOwner(): Promise<UplinkInitOwnerResult> {
    return this.run(async () => {
      const space = await this.space();
      const { keychain, relay, store } = this.options;
      const cached = await this.state(space);
      if (cached && cached.primaryClientId !== space.clientId) throw new Error("Primary Owner required");
      if (cached?.pendingPreviousOwnerClientId) throw new Error("Finish Uplink owner recovery first");
      const ref = this.seedRef(space);
      const encoded = await keychain.getSecret(ref);
      if ((encoded || cached) && !key.safeParse(encoded).success) throw new Error("Owner seed unavailable");
      const seed = encoded ? Buffer.from(encoded, "base64") : randomBytes(32);
      try {
        const rootEpoch = cached?.rootEpoch ?? 1;
        const { ownerPub, privateKey } = deriveOwner(seed, space.spaceId, rootEpoch);
        if (cached && (cached.ownerPub !== ownerPub || cached.ownerClientId !== space.clientId)) {
          throw new Error("Uplink owner mismatch");
        }
        const state: State = cached ?? {
          relayUrl: origin(space.relayUrl), spaceId: space.spaceId, ownerPub, rootEpoch, primaryClientId: space.clientId,
          ownerClientId: space.clientId, rosterVersion: 0, recoveryKitAcknowledged: false,
        };
        let migration: HostMigration = { hosts: [], failedHostMigrations: [] };
        if (cached) await this.refreshPrimaryRoster(space, state);
        if (state.rosterVersion === 0) {
          const device = await this.mac(space);
          if (!cached) {
            // Persist before the one-way anchor so a lost HTTP response cannot lose the root.
            if (!encoded) await keychain.setSecret(ref, seed.toString("base64"));
            const response = await relay.request(space, "/api/v2/space/owner-anchor", "POST", {
              owner_pub: ownerPub, root_epoch: rootEpoch,
            });
            if (response !== true) z.object({
              owner_pub: z.literal(ownerPub).optional(), root_epoch: z.literal(rootEpoch).optional(),
              owner_client_id: z.literal(space.clientId).optional(),
            }).parse(response);
            await this.persist(space, state);
          }
          migration = await this.migrateHosts(space, state, await store.listBindings());
          await this.publish(space, state, privateKey, (draft) => {
            if (draft.version !== 1) return false;
            draft.devices.push(device);
            draft.hosts.push(...migration.hosts);
            return true;
          });
        }
        return {
          ownerStatus: await this.status(space, state), migratedHostIds: migration.hosts.map((h) => desktopId(h.host_id)),
          failedHostMigrations: migration.failedHostMigrations,
          recoveryKit: recoveryKit(space, state, seed),
        };
      } finally {
        seed.fill(0);
      }
    });
  }

  async ticketAnchor(space: Space, capabilities: string[]): Promise<Anchor | undefined> {
    const state = await this.state(space);
    if (capabilities.includes("roster_v1")) {
      const remote = await this.readOwner(space);
      if (!state && !remote.anchored) return;
      if (!state || !remote.anchored || state.ownerPub !== remote.owner_pub || state.rootEpoch !== remote.root_epoch) {
        throw new Error("Missing or changed trusted Uplink owner");
      }
    }
    if (state) return { owner_pub: state.ownerPub, root_epoch: state.rootEpoch };
  }

  publishDiscoveredHost(space: Space, binding: StoredHostBinding, hostName?: string, ticket?: { ownerPub?: string; rootEpoch?: number }) {
    return this.run(async () => {
      const state = await this.state(space);
      if (ticket?.ownerPub && (ticket.ownerPub !== state?.ownerPub || ticket.rootEpoch !== state.rootEpoch)) {
        throw new Error("Uplink ticket owner changed");
      }
      if (!state || state.primaryClientId !== space.clientId) return;
      if (!state.lastSignedRoster || state.pendingPreviousOwnerClientId) throw new Error("Finish Uplink owner setup first");
      if (!sameSpace(space, binding) ||
          this.options.store.registry.getRevision(binding.localHostId) !== binding.bindingRevision) {
        throw new Error("Stale Uplink discovery");
      }
      // Conventional SSH enrollment and tickets issued before owner setup
      // both need an explicit anchor. Owner-managed tickets already carry it.
      if (!ticket?.ownerPub) {
        await this.assertCurrent(space);
        await this.options.anchorOwner(binding, { owner_pub: state.ownerPub, root_epoch: state.rootEpoch });
      }
      const existing = state.lastSignedRoster.roster.hosts.find((h) => h.host_id === wireId(binding.uplinkHostId));
      const host = await this.rosterHost(binding, binding.sshHostKeys ?? await this.hostKeys(binding),
        rosterName(hostName, existing?.hostname));
      const privateKey = await this.signingKey(space, state);
      await this.publish(space, state, privateKey, (draft) => {
        if (this.options.store.registry.getRevision(binding.localHostId) !== binding.bindingRevision) {
          throw new Error("Stale Uplink discovery");
        }
        const index = draft.hosts.findIndex((h) => h.host_id === host.host_id);
        const old = draft.hosts[index];
        if (!old) draft.hosts.push(host);
        else {
          if (old.noise_pub_key !== host.noise_pub_key) throw new Error("Uplink host identity conflict");
          const sameKeys = JSON.stringify([...old.ssh_host_keys].sort()) === JSON.stringify([...host.ssh_host_keys].sort());
          if (sameKeys && old.ssh_user === host.ssh_user && old.ssh_loopback_port === host.ssh_loopback_port &&
              old.hostname === host.hostname) return false;
          draft.hosts[index] = { ...host, host_key_revision: old.host_key_revision + (sameKeys ? 0 : 1) };
        }
        return true;
      });
    });
  }

  private async loadSessions() {
    if (this.loaded) return;
    const sessions = await readJson(join(this.options.dataDirectory, sessionFile), z.array(pendingSchema)) ?? [];
    for (const session of sessions) {
      if (Date.parse(session.expiresAt) > Date.now()) this.pending.set(session.sessionId, session);
      else this.remember({ ...session, stage: "expired" });
    }
    if (sessions.length !== this.pending.size) await this.saveSessions();
    this.loaded = true;
  }

  private saveSessions() {
    return writeJson(this.options.dataDirectory, sessionFile, [...this.pending.values()].filter((s) => Date.parse(s.expiresAt) > Date.now()));
  }

  private remember(result: UplinkOobPairingSession) {
    result.pairingUri = "";
    this.finished.set(result.sessionId, result);
    if (this.finished.size > 100) this.finished.delete(this.finished.keys().next().value!);
    return result;
  }

  private schedule() {
    if (this.disposed || this.timer || !this.pending.size) return;
    this.timer = setTimeout(async () => {
      for (const sessionId of [...this.pending.keys()]) {
        if (this.disposed) break;
        await this.pollPairingSession(sessionId).catch(() => {});
      }
      this.timer = undefined;
      this.schedule();
    }, 2_000);
    this.timer.unref();
  }

  resume() {
    return this.run(async () => {
      await this.loadSessions();
      this.schedule();
    });
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.timer);
    this.pending.clear();
  }

  createPairingSession(input: UplinkStartOobPairingInput): Promise<UplinkOobPairingSession> {
    return this.run(async () => {
      const { space, state } = await this.owner();
      await this.checkPrimary(space, state);
      await this.signingKey(space, state);
      await this.loadSessions();
      const ios = input.deviceType === "ios";
      const deviceName = input.deviceName?.trim() || (ios ? "iPhone" : "Mac");
      const allowedTargets = input.allowedTargets ?? (ios ? ["core"] : ["ssh", "core"]);
      const mobileScope = input.mobileScope ?? "full-control";
      const response = await this.options.relay.request(space, "/api/v2/client-enroll-tokens", "POST", {
        device_type: input.deviceType, device_name: deviceName, allowed_targets: allowedTargets,
        mobile_scope: mobileScope, ttl_seconds: sessionLifetime,
      });
      const issued = z.object({
        space_id: z.literal(space.spaceId).optional(), enroll_token: digest,
        expires_at: z.union([z.iso.datetime().transform((s) => Date.parse(s)), z.int().positive()]),
        token_hash: digest.optional(),
      }).safeParse(response);
      if (!issued.success) throw new Error("Invalid Uplink enrollment token");
      const { enroll_token: enrollToken, expires_at } = issued.data;
      const tokenHash = sha256(enrollToken);
      if (issued.data.token_hash && issued.data.token_hash !== tokenHash) throw new Error("Uplink token hash mismatch");
      const expires = Math.min(expires_at, Date.now() + sessionLifetime * 1000);
      if (expires <= Date.now()) throw new Error("Expired Uplink enrollment token");
      const pairingUri = formatOobDevicePairingUri({
        relayUrl: origin(space.relayUrl), spaceId: space.spaceId, enrollToken, pairingSecret: randomBytes(16).toString("base64url"),
        ownerPub: Buffer.from(state.ownerPub, "base64").toString("base64url"), rootEpoch: state.rootEpoch,
        deviceType: input.deviceType, name: deviceName, fingerprint: space.fingerprint,
      });
      const session = pendingSchema.parse({
        sessionId: randomUUID(), tokenHash, pairingUri, deviceType: input.deviceType, deviceName, allowedTargets,
        mobileScope, hostScope: input.hostScope?.map(wireId), expiresAt: new Date(expires).toISOString(),
        stage: "waiting-device", ownerClientId: space.clientId,
      });
      await this.assertCurrent(space);
      this.pending.set(session.sessionId, session);
      try { await this.saveSessions(); }
      catch (error) { this.pending.delete(session.sessionId); throw error; }
      this.schedule();
      return { ...session };
    });
  }

  cancelPairingSession(sessionId: string) {
    this.cancelling.add(sessionId);
    return this.run(async () => {
      await this.loadSessions();
      if (!this.pending.delete(sessionId) && !this.finished.delete(sessionId)) throw new Error("Unknown Uplink pairing session");
      await this.saveSessions();
    }).finally(() => this.cancelling.delete(sessionId));
  }

  pollPairingSession(sessionId: string): Promise<UplinkOobPairingSession> {
    return this.run(async () => {
      await this.loadSessions();
      const done = this.finished.get(sessionId);
      if (done) return done;
      const session = this.pending.get(sessionId);
      if (!session) throw new Error("Unknown Uplink pairing session");
      const finish = async (stage: UplinkOobPairingSession["stage"], result: Partial<UplinkOobPairingSession> = {}) => {
        this.pending.delete(sessionId);
        await this.saveSessions();
        return this.remember({ ...session, ...result, stage });
      };
      if (Date.parse(session.expiresAt) <= Date.now()) return finish("expired");
      const { space, state } = await this.owner();
      const link = parseOobDevicePairingUri(session.pairingUri);
      if (!link || !sameSpace(link, space) || session.ownerClientId !== space.clientId ||
          link.rootEpoch !== state.rootEpoch || link.ownerPub !== Buffer.from(state.ownerPub, "base64").toString("base64url") ||
          link.fingerprint !== space.fingerprint?.toLowerCase() || sha256(link.enrollToken) !== session.tokenHash) {
        throw new Error("Uplink pairing Space changed");
      }
      const response = await this.options.relay.request(space, "/api/v2/pairing/" + session.tokenHash, "GET");
      if (this.cancelling.has(sessionId)) throw new Error("Uplink pairing cancelled");
      if (Date.parse(session.expiresAt) <= Date.now()) return finish("expired");
      const lookup = z.object({ found: z.boolean(), pairing: z.unknown().optional() }).parse(response);
      if (!lookup.found) return { ...session };
      const parsed = z.object({
        client_id: clientId, device_type: z.literal(session.deviceType), device_name: name, client_pub: key,
        ssh_pub: z.union([sshKey, z.literal("")]).nullish().transform((value) => value || undefined), proof_mac: digest,
      }).safeParse(lookup.pairing ?? response);
      if (!parsed.success) return finish("failed", { lastError: "Invalid Uplink pairing proof" });
      const device = parsed.data;
      const mac = proof(link.pairingSecret, {
        spaceId: space.spaceId, tokenHash: session.tokenHash, deviceType: device.device_type, deviceName: device.device_name,
        clientPub: device.client_pub, sshPub: device.ssh_pub ?? undefined,
      });
      if (!timingSafeEqual(mac, Buffer.from(device.proof_mac, "hex")) ||
          (session.deviceType === "macos" && session.allowedTargets.includes("ssh") && !device.ssh_pub)) {
        return finish("failed", { lastError: "Uplink pairing proof mismatch" });
      }
      const added: UplinkRosterDevice = {
        client_id: device.client_id, grant_id: grantId(), name: device.device_name, device_type: session.deviceType,
        client_pub: device.client_pub, ssh_pub: device.ssh_pub ?? undefined, allowed_targets: session.allowedTargets,
        mobile_scope: session.mobileScope, host_scope: session.hostScope,
      };
      // Do not unlock the owner seed on every background poll.
      const privateKey = await this.signingKey(space, state);
      const roster = await this.publish(space, state, privateKey, (draft) => {
        if (this.cancelling.has(sessionId)) throw new Error("Uplink pairing cancelled");
        const previous = draft.devices.find((d) => d.client_id === added.client_id || d.client_pub === added.client_pub);
        if (previous) {
          if (previous.client_id === added.client_id && previous.client_pub === added.client_pub && previous.ssh_pub === added.ssh_pub) {
            return false; // lost PUT reply
          }
          throw new Error("Conflicting Uplink device identity");
        }
        draft.devices.push(added);
        return true;
      });
      return finish("roster-published", {
        pairedClientId: added.client_id, pairedGrantId: roster.devices.find((d) => d.client_id === added.client_id)!.grant_id,
        rosterVersion: roster.version,
      });
    });
  }

  private async registeredHostIds(space: Space) {
    // The Relay lists registered hosts even when offline. Presence alone
    // cannot distinguish a sleeping host from a globally deleted one.
    const { hosts } = z.object({ hosts: z.array(z.object({
      host_id: id, status: z.string().optional(), revoked_at: z.int().nullish(),
    })) }).parse(await this.options.relay.request(space, "/api/v2/hosts", "GET"));
    return new Set(hosts.filter((h) => h.status !== "revoked" && h.revoked_at == null).map((h) => h.host_id));
  }

  private async publishHostChanges(space: Space, state: State, removed: Set<string>, additions: UplinkRosterHost[]) {
    const privateKey = await this.signingKey(space, state);
    return this.publish(space, state, privateKey, (draft) => {
      // Only apply the specific removals observed before a possible CAS retry.
      const before = draft.hosts.length;
      draft.hosts = draft.hosts.filter((h) => !removed.has(h.host_id));
      let changed = draft.hosts.length !== before;
      for (const host of additions) {
        const existing = draft.hosts.find((h) => h.host_id === host.host_id);
        if (existing) {
          if (existing.noise_pub_key !== host.noise_pub_key) throw new Error("Uplink host identity conflict");
          continue;
        }
        draft.hosts.push(host);
        changed = true;
      }
      return changed;
    });
  }

  removeDecommissionedHost(space: UplinkSpaceConfig, uplinkHostId: string) {
    return this.run(async () => {
      const state = await this.state(space);
      if (!space.clientId || !state || state.primaryClientId !== space.clientId) return;
      if (state.pendingPreviousOwnerClientId) throw new Error("Finish Uplink owner recovery first");
      const primary = { ...space, clientId: space.clientId };
      const hostId = wireId(uplinkHostId);
      const listed = () => state.lastSignedRoster?.roster.hosts.some((h) => h.host_id === hostId);
      if (!listed()) await this.refreshPrimaryRoster(primary, state);
      if (listed()) await this.publishHostChanges(primary, state, new Set([hostId]), []);
    });
  }

  private async installHosts(space: Space, roster: UplinkDeviceRosterPayload, registered?: Set<string>) {
    const { store, getHost, saveHost, hostsChanged, sshPath, knownHostsPath } = this.options;
    // DELETE may have succeeded while the owner's signed roster PUT is still pending.
    if (roster.hosts.length) registered ??= await this.registeredHostIds(space);
    const { privateKeyPath } = await ensureUpSshKey(this.options.dataDirectory);
    const synced: string[] = [];
    for (const host of roster.hosts) {
      if (!registered?.has(host.host_id)) continue;
      await this.assertCurrent(space);
      const uplinkHostId = desktopId(host.host_id);
      const binding = (await store.listBindings()).find((b) => b.uplinkHostId === uplinkHostId);
      const existing = binding && await getHost(binding.localHostId);
      if (binding && (!sameSpace(binding, space) || binding.noisePubKey !== host.noise_pub_key ||
          (existing && targetSignature(binding.boundTarget) !== targetSignature(existing)))) {
        throw new Error("Uplink host identity conflict");
      }
      // A later sync must preserve both an attached LAN address and the owner's existing SSH settings.
      const direct = existing && !isSyntheticUplinkAddress(existing.address);
      const address = direct ? existing.address : syntheticAddress(uplinkHostId);
      const username = direct ? existing.username : host.ssh_user;
      const sshPort = direct ? existing.sshPort : host.ssh_loopback_port;
      if (host.ssh_host_keys.length) {
        await writeVerifiedKnownHosts({
          uplinkHostId, username, sshPort, knownHostsPath, sshPath, directAddress: direct ? address : undefined,
        }, host.ssh_host_keys);
      }
      const now = new Date().toISOString();
      const saved = existing && (direct || (existing.sshPort === sshPort && existing.username === username)) ? existing :
        await saveHost({
          ...existing, id: binding?.localHostId ?? randomUUID(), address, sshPort, username,
          displayName: existing?.displayName || host.hostname?.trim() || address, authKind: "private-key",
          privateKeyPath, authRef: undefined, preferredTransport: "ssh", createdAt: existing?.createdAt ?? now, updatedAt: now,
        });
      if (targetSignature(saved) !== targetSignature({ address, username, sshPort })) throw new Error("Uplink host target changed");
      await store.saveBinding({
        ...binding, bindingId: binding?.bindingId ?? randomUUID(), bindingRevision: binding?.bindingRevision ?? 0,
        uplinkHostId, localHostId: saved.id, spaceId: space.spaceId, relayUrl: space.relayUrl, fingerprint: space.fingerprint,
        boundTarget: { address, sshPort, username }, noisePubKey: host.noise_pub_key, sshLoopbackPort: host.ssh_loopback_port,
        sshHostKeys: host.ssh_host_keys, routePolicy: direct ? binding!.routePolicy : "uplink-only",
        enrolledAt: binding?.enrolledAt ?? now,
      }, binding?.bindingRevision);
      synced.push(saved.id);
    }
    if (synced.length) await hostsChanged();
    return synced;
  }

  syncRoster() {
    return this.run(async () => {
      const space = await this.space();
      const state = await this.state(space);
      if (!state) throw new Error("A trusted Uplink owner is required to sync");
      const previous = state.lastSignedRoster?.roster.hosts ?? [];
      let roster = await this.fetchRoster(space, state);
      await this.persist(space, state);
      const { bindings, pendingOps } = await this.options.store.read();
      const retiring = new Set(pendingOps.filter((op) => op.opType === "decommission-host" && sameSpace(space, op))
        .map((op) => op.targetId));
      const local = bindings.filter((b) => sameSpace(space, b) && !retiring.has(b.uplinkHostId));
      const registered = roster.hosts.length || local.length ? await this.registeredHostIds(space) : new Set<string>();
      const listed = new Set(roster.hosts.map((h) => h.host_id));
      const removed = new Set([...listed].filter((hostId) => !registered.has(hostId)));
      if (state.primaryClientId === space.clientId && state.ownerClientId === space.clientId && !state.pendingPreviousOwnerClientId) {
        // A committed binding absent from the signed roster is a durable retry
        // marker for failed legacy anchors and interrupted SSH onboarding.
        const pending = local.filter((b) => registered.has(wireId(b.uplinkHostId)) && !listed.has(wireId(b.uplinkHostId)));
        if (pending.length || removed.size) {
          await this.checkPrimary(space, state);
          const { hosts } = await this.migrateHosts(space, state, pending);
          if (hosts.length || removed.size) roster = await this.publishHostChanges(space, state, removed, hosts);
        }
      }
      for (const binding of local) {
        const hostId = wireId(binding.uplinkHostId);
        if (!registered.has(hostId) && (removed.has(hostId) || previous.some((h) => h.host_id === hostId))) {
          await this.assertCurrent(space);
          await this.options.removeLocalBinding(binding);
        }
      }
      await this.installHosts(space, roster, registered);
      return this.status(space, state);
    });
  }

  acceptPairingUri(input: UplinkAcceptOobPairingInput): Promise<UplinkAcceptOobPairingResult> {
    return this.run(async () => {
      const link = parseOobDevicePairingUri(input.pairingUri);
      if (!link || link.deviceType !== "macos" || Buffer.from(link.pairingSecret, "base64url").length !== 16 ||
          Buffer.from(link.ownerPub, "base64url").length !== 32 ||
          Buffer.from(link.ownerPub, "base64url").toString("base64url") !== link.ownerPub ||
          Buffer.from(link.pairingSecret, "base64url").toString("base64url") !== link.pairingSecret) {
        throw new Error("Invalid Mac Uplink pairing URI");
      }
      const { spaceId, relayUrl, rootEpoch, fingerprint } = link;
      const ownerPub = Buffer.from(link.ownerPub, "base64url").toString("base64");
      const config = {
        spaceId, relayUrl, fingerprint, bypassSystemProxy: input.bypassSystemProxy ?? false, enabled: true,
        customCaCertPath: input.customCaCertPath,
      };
      checkTrust(config);
      const previous = await this.state(config);
      if (previous && (previous.ownerPub !== ownerPub || previous.rootEpoch !== rootEpoch || previous.primaryClientId)) {
        throw new Error("Uplink owner mismatch or already Primary Owner");
      }
      const { relay, store } = this.options;
      const { publicKey: sshPub } = await ensureUpSshKey(this.options.dataDirectory);
      const deviceName = name.parse(input.deviceName?.trim() || link.name || hostname().slice(0, 128));
      const secret = x25519.utils.randomSecretKey();
      try {
        const clientPub = Buffer.from(x25519.getPublicKey(secret)).toString("base64");
        const proofMac = proof(link.pairingSecret, {
          spaceId, tokenHash: sha256(link.enrollToken), deviceType: "macos", deviceName, clientPub, sshPub,
        });
        const response = await relay.request(config, "/api/v2/clients/enroll-with-token", "POST", {
          space_id: spaceId, noise_pub_key: clientPub, device_type: "macos", device_name: deviceName,
          ssh_pub: sshPub, proof_mac: proofMac.toString("hex"),
        }, link.enrollToken);
        const result = z.object({
          space_id: z.literal(spaceId), client_id: clientId, client_token: z.string().min(1),
          owner_pub: z.literal(ownerPub), root_epoch: z.literal(rootEpoch), owner_client_id: clientId.optional(),
        }).safeParse(response);
        if (!result.success) throw new Error("Uplink enrollment failed or OOB owner mismatch");
        const space = { ...config, clientId: result.data.client_id, enrolledAt: new Date().toISOString() };
        const state: State = previous ?? {
          relayUrl, spaceId, ownerPub, rootEpoch, ownerClientId: result.data.owner_client_id,
          rosterVersion: 0, recoveryKitAcknowledged: false,
        };
        await relay.saveCredentials(space, secret, result.data.client_token);
        await store.saveSpace(space);
        // Keep the OOB pin even when the first roster fetch fails. Sync can retry without reusing the token.
        await this.persist(space, state);
        const roster = await this.fetchRoster(space, state);
        await this.persist(space, state);
        const syncedHostIds = await this.installHosts(space, roster);
        return { space, clientId: space.clientId, ownerPub, rootEpoch, syncedHostIds };
      } finally {
        secret.fill(0);
      }
    });
  }

  revokeDevice(target: string): Promise<UplinkDeviceRevocationReport> {
    return this.run(async () => {
      const { space, state } = await this.owner();
      if (target === space.clientId) throw new Error("Cannot revoke the Primary Owner");
      const removed = state.lastSignedRoster!.roster.devices.find((d) => d.client_id === target);
      if (!removed) throw new Error("Unknown roster device");
      const privateKey = await this.signingKey(space, state);
      const roster = await this.publish(space, state, privateKey, (draft) => {
        const index = draft.devices.findIndex((d) => d.client_id === target);
        if (index < 0) return false;
        if (draft.devices[index].grant_id !== removed.grant_id) throw new Error("Uplink grant changed");
        draft.devices.splice(index, 1);
        return true;
      });
      const { relay } = this.options;
      const revoked = await relay.request(space, "/api/v2/clients/" + clientId.parse(target), "DELETE")
        .then(() => true, () => false);
      if (!revoked) {
        // The device is already absent from the UI. Keep a failed Relay DELETE
        // retryable through the existing Space-scoped pending operation queue.
        const now = new Date().toISOString();
        await this.options.store.enqueuePendingOp({
          opId: "revoke-client:" + removed.grant_id, opType: "revoke-client", targetId: target,
          relayUrl: space.relayUrl, spaceId: space.spaceId, status: "pending", retryCount: 0, createdAt: now, updatedAt: now,
        });
      }
      const presence = await relay.request(space, "/api/v2/hosts", "GET").then((response) => z.object({
        hosts: z.array(z.object({
          host_id: id, online: z.boolean(),
          identity_conflict: z.boolean().optional(), noise_pub_key: key.optional(),
        })),
      }).parse(response).hosts).catch(() => []);
      const bindings = await this.options.store.listBindings();
      const hostsAppliedRemoval = await Promise.all(roster.hosts.map(async (host) => {
        const peer = presence.find((h) => h.host_id === host.host_id);
        // Online presence alone cannot establish SSH key removal or tunnel termination.
        const binding = bindings.find((b) => sameSpace(b, space) && wireId(b.uplinkHostId) === host.host_id &&
          b.noisePubKey === host.noise_pub_key);
        const status = binding && peer?.online && !peer.identity_conflict && (!peer.noise_pub_key || peer.noise_pub_key === host.noise_pub_key)
          ? await this.options.removalStatus(binding, roster.version, removed.ssh_pub).catch(() => "pending") : "pending";
        return {
          hostId: host.host_id, status: status === "applied" ? "done" as const : "pending" as const,
          detail: status === "applied" ? undefined : status === "verified" ? "Roster verified, awaiting SSH key removal" :
            peer?.online ? "Awaiting host roster application" : "Host offline or unavailable",
        };
      }));
      return {
        clientId: target, grantId: removed.grant_id, rosterVersion: roster.version,
        steps: {
          relayClientRevoked: revoked ? "done" : "failed", rosterPublished: "done", hostsAppliedRemoval,
          uplinkTunnelsTerminated: revoked && hostsAppliedRemoval.every((h) => h.status === "done") ? "done" : "pending",
          directLanSshBoundaryNote: "Existing direct LAN SSH sessions are outside Uplink's live-kill boundary. " +
            "Future logins with the removed managed key are blocked once each host applies the roster.",
        },
      };
    });
  }

  recoverOwner(input: UplinkRecoverOwnerInput): Promise<UplinkRecoverOwnerResult> {
    return this.run(async () => {
      const bundle = parseRecoveryBundle(input.recoveryCode);
      const seed = decodeRecoveryKitCode(bundle?.code ?? input.recoveryCode);
      if (!seed) throw new Error("Invalid Uplink Recovery Kit checksum");
      try {
        const { relay, store, keychain } = this.options;
        const current = await store.getSpace();
        const spaceId = id.parse(input.spaceId ?? bundle?.spaceId ?? current?.spaceId);
        const relayUrl = input.relayUrl ?? bundle?.relayUrl ?? current?.relayUrl;
        if (!relayUrl) throw new Error("Recovery requires the Relay URL and Space ID");
        const matches = current && sameSpace(current, { relayUrl, spaceId });
        const config: UplinkSpaceConfig = {
          ...(matches ? current : {}), enabled: true, spaceId, relayUrl, bypassSystemProxy: matches ? current.bypassSystemProxy : false,
          fingerprint: input.fingerprint ?? bundle?.fingerprint ?? (matches ? current.fingerprint : undefined),
        };
        checkTrust(config);
        const cached = await this.state(config);
        const rootEpoch = input.rootEpoch ?? bundle?.rootEpoch ?? cached?.rootEpoch ?? 1;
        const { ownerPub, privateKey } = deriveOwner(seed, spaceId, rootEpoch);
        if (bundle && (!sameSpace(config, bundle) || rootEpoch !== bundle.rootEpoch ||
            (bundle.fingerprint && bundle.fingerprint.toLowerCase() !== config.fingerprint?.toLowerCase()) ||
            (bundle.ownerPub && bundle.ownerPub !== ownerPub) ||
            (bundle.ownerPubDigest !== undefined && bundle.ownerPubDigest !== ownerDigest(ownerPub)))) {
          throw new Error("Recovery Kit bundle mismatch");
        }
        if (cached && (cached.ownerPub !== ownerPub || cached.rootEpoch !== rootEpoch)) throw new Error("Recovery Kit owner mismatch");
        if (!config.clientId) {
          if (!input.spaceKey) throw new Error("Enroll this Mac in the Uplink Space before recovery");
          Object.assign(config, await relay.enroll(config, input.spaceKey));
        }
        const space = { ...config, clientId: clientId.parse(config.clientId) };
        const device = await this.mac(space);
        const nonce = randomBytes(32).toString("hex");
        // The Relay derives newClientId and newClientPub from the authenticated client token.
        const signature = sign(null, buildOwnerRecoverSigningInput({
          spaceId, rootEpoch, newClientId: space.clientId, newClientPub: device.client_pub, nonce,
        }), privateKey).toString("base64");
        const result = z.object({
          owner_pub: z.literal(ownerPub), root_epoch: z.literal(rootEpoch), owner_client_id: z.literal(space.clientId),
          previous_owner_client_id: clientId.optional(),
        }).parse(await relay.request(space, "/api/v2/space/recover-owner", "POST", { root_epoch: rootEpoch, nonce, signature }));
        await keychain.setSecret(this.seedRef(space), Buffer.from(seed).toString("base64"));
        await store.saveSpace(space);
        const state: State = {
          ...cached, relayUrl, spaceId, ownerPub, rootEpoch, primaryClientId: space.clientId, ownerClientId: space.clientId,
          recoveryKitAcknowledged: true, rosterVersion: cached?.rosterVersion ?? 0,
        };
        // A retry after promotion returns this Mac as "previous". Keep the
        // original ID through a failed GET/PUT so the old grant cannot survive.
        const previous = result.previous_owner_client_id === space.clientId
          ? cached?.pendingPreviousOwnerClientId : result.previous_owner_client_id;
        state.pendingPreviousOwnerClientId = previous;
        await this.persist(space, state);
        await this.fetchRoster(space, state);
        const roster = await this.publish(space, state, privateKey, (draft) => {
          const existing = draft.devices.find((d) => d.client_id === space.clientId);
          if (existing && existing.client_pub !== device.client_pub) throw new Error("Recovery client key mismatch");
          draft.devices = draft.devices.filter((d) => d.client_id !== previous && d.client_id !== space.clientId);
          draft.devices.push({ ...device, grant_id: existing?.grant_id ?? device.grant_id });
          return true;
        });
        delete state.pendingPreviousOwnerClientId;
        await this.persist(space, state);
        await this.installHosts(space, roster);
        return { ownerStatus: await this.status(space, state), removedPreviousOwnerClientId: previous };
      } finally {
        seed.fill(0);
      }
    });
  }
}
