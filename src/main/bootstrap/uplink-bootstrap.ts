import { x25519 } from "@noble/curves/ed25519.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { request } from "node:https";
import { connect } from "node:net";
import { networkInterfaces } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { app, dialog, session, type IpcMain, type IpcMainInvokeEvent } from "electron";
import { z } from "zod";
import type { AppSnapshot, HostRecord, SidebarProjectsState } from "../../shared/contracts";
import { tailscaleChannels, uplinkChannels } from "../../shared/uplink/channels";
import {
  isSyntheticUplinkAddress, isValidUplinkHostId, type HostBinding, type PendingUplinkOp, type UplinkLease,
  type UplinkCreateUpCommandInput, type UplinkOnboardingOperation, type UplinkSpaceConfig, type UplinkUpTicketSummary,
} from "../../shared/uplink/contracts";
import { compareSemver, normalizeReleaseVersion } from "../agent-cli-update/agent-cli-update-registry";
import type { KeychainService, SshAskpassService } from "../hosts";
import { AppleICloudKeychain } from "../hosts/apple-icloud-keychain";
import { HostBindingRegistry, targetSignature } from "../hosts/host-binding";
import type { HostSyncTransport } from "../hosts/bound-host-sync";
import { HostSummaryProviderSync, type SummaryProviderSettings } from "../hosts/host-summary-provider-sync";
import { HostSessionMetaSync, type SessionMetaServices } from "../hosts/host-session-meta-sync";
import { HostTaskProjectionSync, writeProjectionScript } from "../hosts/host-task-projection";
import { desktopId, wireId, HostUplinkStore, type HostUplinkStoreFile, type StoredHostBinding } from "../hosts/host-uplink-store";
import { removeUplinkKnownHosts, syntheticAddress, writeVerifiedKnownHosts } from "../hosts/known-hosts-writer";
import {
  buildUpOneLiner, ensureUpSshKey, PendingUpTickets, verifyUpAttestationMac, type PendingUpTicket, type UpOneLinerArchives,
} from "../hosts/pending-up-tickets";
import { UplinkOrchestrator, withServicePersistence, type UplinkHelper, type UplinkInspection, type UplinkOnboarding } from "../hosts/uplink-orchestrator";
import { UplinkCoreDeployer } from "../hosts/uplink-core-deployer";
import { UplinkRosterManager } from "../hosts/uplink-roster-manager";
import { handleHostEditedForUplink, handleHostRemovedLocallyForUplink, registerUplinkIpc } from "../ipc/uplink-ipc";
import { PinnedTLSAgent } from "../mobile/relay/pinned-tls-agent";
import { fetchWithMainHttpClient } from "../network/http-client";
import { KeychainSshRunner, serializeRemoteArgv } from "../remote";
import type { RuntimeProfile } from "../runtime-profile";

interface UplinkOptions {
  dataDirectory: string;
  runtimeProfile: Pick<RuntimeProfile, "userDataDirectoryName" | "testMode">;
  testRoot?: string;
  ipcMain: Pick<IpcMain, "handle" | "removeHandler">;
  isTrustedSender(event: IpcMainInvokeEvent): boolean;
  getHost(hostId: string): Promise<HostRecord | undefined>;
  getSnapshot?(): AppSnapshot | undefined;
  getProjects?(): Promise<SidebarProjectsState>;
  saveHost(host: HostRecord): Promise<HostRecord>;
  removeHost(hostId: string): Promise<boolean>;
  hostsChanged(): Promise<void>;
  knownHostsPath?: string;
  isLocalHost(host: HostRecord): boolean;
  appleKeychain?: AppleICloudKeychain;
  keychain: Pick<KeychainService, "getSecret" | "setSecret">;
  askpass: Pick<SshAskpassService, "acquireForHost">;
  sshPath: string;
  checkRemoteHealth?(): void;
  onNetworkChanged?(): void;
  closeDirectMaster(host: HostRecord): Promise<void>;
  closeHost?(host: HostRecord): Promise<void>;
  invalidateHost(hostId: string, oldRevision: number): void;
}

type Enrollment = Parameters<UplinkOnboarding["persistIdentity"]>[0];
type Verification = Parameters<UplinkOnboarding["openVerification"]>[0];
type Artifact = Awaited<ReturnType<UplinkOnboarding["resolveArtifact"]>>;
type Identity = Awaited<ReturnType<UplinkOnboarding["register"]>>;
type Paths = ReturnType<typeof daemonPaths>;
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const identifier = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/u);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const publicKey = z.string().regex(/^[A-Za-z0-9+/]{43}=$/u);
const port = z.int().min(1).max(65535);
const persistence = z.enum(["systemd-linger", "systemd-no-linger", "launchd", "ephemeral-nohup", "unknown"]);
const maxLine = 1_048_576;
const discoverySchema = z.discriminatedUnion("found", [
  z.object({ found: z.literal(false) }),
  z.object({
    found: z.literal(true),
    host: z.object({
      host_id: identifier, noise_pub_key: publicKey, status: z.enum(["staging", "active"]).optional(),
      identity_conflict: z.literal(false).optional(),
    }),
    meta: z.object({
      ssh_user: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/u), ssh_loopback_port: port,
      ssh_host_keys: z.array(z.string().min(1).max(2048)).min(1).max(16),
      auto_ssh_key_applied: z.boolean(), attest_token_hash: digest, attest_mac: digest,
      hostname: z.string().max(255).regex(/^[^\x00-\x1f\x7f]*$/u).optional(),
    }),
  }),
]);

function daemonPaths(directory: string, profile: string, binaryPath: string) {
  const hash = sha256(JSON.stringify([directory, profile])).slice(0, 20);
  const short = `/tmp/elo-uplink-${process.getuid?.() ?? "user"}-${hash}`;
  // Rust Core also looks in the profile's core-runtime directory.
  const runtime = basename(directory) === profile ? join(directory, "core-runtime") : join(directory, ".elo-uplink", profile);
  const socket = join(runtime, "elo-uplink.sock");
  const socketPath = Buffer.byteLength(socket) < 104 ? socket : join(short, "elo-uplink.sock");
  return { binaryPath, socketPath, controlDir: short, profile, directory };
}

async function privateDirectory(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const meta = await lstat(path);
  if (!meta.isDirectory() || meta.uid !== process.getuid?.() || (meta.mode & 0o022)) {
    throw new Error("Unsafe Uplink runtime directory");
  }
}

const replySchema = z.object({
  id: z.string(), helperEpoch: z.int().positive(), ok: z.boolean(), result: z.unknown(), error: z.string().optional(),
});
const healthSchema = z.object({
  healthy: z.literal(true), profile: identifier, helperEpoch: z.int().positive(),
  proxyRefreshRequired: z.boolean().optional(), lastError: z.string().nullish().transform((e) => e ?? undefined),
});
const leaseSchema = z.object({
  leaseId: z.string().min(1), profile: identifier, localHostId: z.string(), bindingId: z.string(),
  bindingRevision: z.int().nonnegative(), generation: z.int().positive(), route: z.literal("uplink"),
});
const rosterSchema = z.object({
  online: z.boolean(),
  hosts: z.array(z.object({
    host_id: z.string(), status: z.string().optional(), online: z.boolean(),
    identity_conflict: z.boolean().optional(), noise_pub_key: z.string().optional(),
  })),
});

async function rpc(socketPath: string, method: string, params: object, signal: AbortSignal, helperEpoch?: number) {
  signal.throwIfAborted();
  const id = randomUUID();
  const line = JSON.stringify({ id, method, params, helperEpoch }) + "\n";
  if (Buffer.byteLength(line) > maxLine) throw new Error("Oversized Uplink request");
  const socket = connect({ path: socketPath, signal });
  try {
    socket.write(line);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of socket) {
      const end = chunk.indexOf(10);
      size += end < 0 ? chunk.length : end;
      if (size >= maxLine) throw new Error("Oversized Uplink reply");
      chunks.push(end < 0 ? chunk : chunk.subarray(0, end));
      if (end < 0) continue;
      const reply = replySchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      if (reply.id !== id || (helperEpoch !== undefined && helperEpoch !== reply.helperEpoch)) {
        throw new Error("Stale Uplink RPC response");
      }
      if (!reply.ok) throw new Error(reply.error || "Uplink RPC failed");
      return reply;
    }
    throw new Error("Incomplete Uplink reply");
  } finally {
    socket.destroy();
  }
}

function origin(space: UplinkSpaceConfig) {
  const url = new URL(space.relayUrl);
  if (!["https:", "wss:"].includes(url.protocol) || url.username || url.password || url.pathname !== "/" ||
      url.search || url.hash) throw new Error("Expected an HTTPS or WSS relay origin");
  url.protocol = "https:";
  return url.origin;
}

async function resolveProxy(relayUrl: string) {
  return session.defaultSession.resolveProxy(relayUrl.replace(/^wss:/iu, "https:"));
}

async function proxySettings(space: UplinkSpaceConfig) {
  const pac = space.bypassSystemProxy ? "DIRECT" : await resolveProxy(space.relayUrl);
  return { candidates: pac.split(";").map((s) => s.trim()).filter(Boolean), bypassSystemProxy: space.bypassSystemProxy };
}

class UplinkDaemonHelper implements UplinkHelper {
  private child?: ChildProcess;
  private starting?: Promise<void>;
  private epoch?: number;
  private generation = new AbortController();
  private active = false;
  private projection?: string;
  private writing = Promise.resolve();

  constructor(readonly paths: Paths, private readonly snapshot: () => Promise<HostUplinkStoreFile>) {}

  get started() { return this.active; }
  get currentEpoch() { return this.epoch; }

  // Serialize projection refreshes with cold starts. An unbind or a policy
  // edit must retire the daemon's old snapshot even if no later lease is asked for.
  async bindingsChanged() {
    if (!this.projection || !this.active) return;
    // The canonical edit is already committed. Stop using a failed projection
    // without making local removal depend on the daemon.
    await this.configuration().catch(() => this.stop());
  }

  private configuration() {
    const next = this.writing.then(() => this.readConfiguration());
    this.writing = next.then(() => undefined, () => undefined);
    return next;
  }

  private async readConfiguration() {
    const file = await this.snapshot();
    if (!file.space?.enabled) throw new Error("Uplink Space disabled");
    const { directory, profile } = this.paths;
    // Keep a checksummed, transport-only projection for relays with bare IDs.
    // The profile store remains the only authoritative binding database.
    if (!this.projection && !/^[a-f0-9]{32}$/u.test(file.space.spaceId) &&
        file.bindings.every((b) => b.uplinkHostId === wireId(b.uplinkHostId))) {
      return { dir: directory, space: file.space };
    }
    const dir = join(directory, ".elo-uplink", profile, "transport");
    if (this.projection !== file.checksum) {
      await privateDirectory(dir);
      const bindings = file.bindings.map((b) => ({ ...b, uplinkHostId: wireId(b.uplinkHostId) }));
      const payload = { schemaVersion: 1, revision: file.revision, space: file.space, bindings };
      const path = join(dir, "host-uplinks.json");
      const tmp = `${path}.${randomUUID()}.tmp`;
      try {
        await writeFile(tmp, JSON.stringify({ ...payload, checksum: sha256(JSON.stringify(payload)) }), { mode: 0o600, flag: "wx" });
        await rename(tmp, path);
      } catch (error) {
        await rm(tmp, { force: true });
        throw error;
      }
      if (!this.projection && this.child) this.killChild();
      this.projection = file.checksum;
    }
    return { dir, space: file.space };
  }

  private async start(signal: AbortSignal) {
    const { binaryPath, socketPath, profile, controlDir } = this.paths;
    const { dir, space } = await this.configuration();
    if (this.child && this.epoch) return;
    await Promise.all([privateDirectory(dirname(socketPath)), privateDirectory(controlDir), access(binaryPath, constants.X_OK)]);
    signal.throwIfAborted();
    const child = spawn(binaryPath, ["daemon", "--profile", profile, "--config-dir", dir, "--socket", socketPath], { stdio: "ignore" });
    this.child = child;
    this.active = true;
    const ended = () => {
      if (this.child === child) {
        this.child = undefined;
        this.epoch = undefined;
      }
    };
    child.once("error", ended);
    child.once("exit", ended);
    try {
      while (this.child === child) {
        signal.throwIfAborted();
        try {
          const reply = await rpc(socketPath, "health", {}, signal);
          const health = healthSchema.parse(reply.result);
          if (health.profile !== profile || health.helperEpoch !== reply.helperEpoch) throw new Error("Wrong Uplink profile");
          const settings = await proxySettings(space);
          await rpc(socketPath, "set_proxy_config", settings, signal, health.helperEpoch);
          if (this.child !== child) break;
          this.epoch = health.helperEpoch;
          return;
        } catch (error) {
          if (!["ENOENT", "ECONNREFUSED"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
          await delay(40, undefined, { signal });
        }
      }
      throw new Error("Uplink daemon exited during startup");
    } catch (error) {
      if (this.child === child) this.killChild();
      throw error;
    }
  }

  private async call(method: string, params: object, parent: AbortSignal) {
    const signal = AbortSignal.any([parent, this.generation.signal, AbortSignal.timeout(3000)]);
    signal.throwIfAborted();
    if (!this.starting) {
      const pending = this.start(signal).finally(() => {
        if (this.starting === pending) this.starting = undefined;
      });
      this.starting = pending;
    }
    await this.starting;
    signal.throwIfAborted();
    if (!this.epoch) throw new Error("Uplink daemon unavailable");
    return (await rpc(this.paths.socketPath, method, params, signal, this.epoch)).result;
  }

  async health(signal: AbortSignal) {
    const health = healthSchema.parse(await this.call("health", {}, signal));
    if (health.helperEpoch !== this.epoch || health.profile !== this.paths.profile) throw new Error("Stale Uplink handshake");
    return health;
  }

  async restart(signal: AbortSignal) {
    this.stop();
    await this.health(signal);
  }

  async resolveLease(binding: HostBinding, remainingMs: number, signal: AbortSignal) {
    const { localHostId, bindingId, bindingRevision } = binding;
    const result = leaseSchema.parse(await this.call("resolve_uplink_lease", {
      localHostId, bindingId, bindingRevision, deadlineMs: Math.min(remainingMs, 45000),
    }, signal));
    if (result.generation !== this.epoch) throw new Error("Stale Uplink lease");
    return result;
  }

  async setProxyConfig(config: { proxyCandidates: string[]; bypassSystemProxy: boolean }, signal: AbortSignal) {
    if (!this.active) return; // A cold start resolves the current PAC before the first lease.
    await this.call("set_proxy_config", { candidates: config.proxyCandidates, bypassSystemProxy: config.bypassSystemProxy }, signal);
  }

  async presence(identity: Pick<Identity, "uplinkHostId" | "noisePubKey">, signal: AbortSignal) {
    const roster = rosterSchema.parse(await this.call("list_hosts", {}, signal));
    const entry = roster.hosts.find((h) => h.host_id === wireId(identity.uplinkHostId));
    if (entry?.identity_conflict || entry?.status === "identity_conflict" || entry?.status === "revoked" ||
        (entry?.noise_pub_key && entry.noise_pub_key !== identity.noisePubKey)) {
      throw new Error("Uplink identity_conflict or revoked");
    }
    return roster.online && entry?.online === true && (!entry.status || entry.status === "active");
  }

  private killChild() {
    this.child?.kill();
    this.child = undefined;
    this.epoch = undefined;
  }

  stop() {
    this.active = false;
    this.generation.abort();
    this.generation = new AbortController();
    this.starting = undefined;
    this.killChild();
  }

  dispose() {
    this.stop();
    this.generation.abort();
  }
}

// Only the desktop owns enrollment. The Rust helper reads this exact Keychain
// item with user interaction disabled. No bearer token enters the profile file.
class UplinkSpaceClient {
  constructor(private readonly profile: string, private readonly keychain: UplinkOptions["keychain"]) {}

  private reference(space: UplinkSpaceConfig) {
    if (space.clientId === "owner-seed") throw new Error("Reserved Uplink client ID");
    const account = [this.profile, identifier.parse(space.spaceId), identifier.parse(space.clientId)].join(":");
    return "keychain://elo-uplink/" + encodeURIComponent(account);
  }

  async hasCredentials(space: UplinkSpaceConfig) {
    return (await this.keychain.getSecret(this.reference(space))) !== null;
  }

  private async credentials(space: UplinkSpaceConfig) {
    const value = await this.keychain.getSecret(this.reference(space));
    if (!value) throw new Error("CredentialMissing");
    const item = z.object({
      relay_url: z.string(), client_private: publicKey, client_token: z.string().min(1),
    }).parse(JSON.parse(value));
    if (item.relay_url !== origin(space)) throw new Error("Uplink credential origin mismatch");
    return item;
  }

  async clientPublicKey(space: UplinkSpaceConfig) {
    const { client_private } = await this.credentials(space);
    return Buffer.from(x25519.getPublicKey(Buffer.from(client_private, "base64"))).toString("base64");
  }

  async request(space: UplinkSpaceConfig, path: string, method: string, body?: object, bearer?: string) {
    const token = bearer ?? (await this.credentials(space)).client_token;
    return this.api(space, path, method, token, body);
  }

  async saveCredentials(space: UplinkSpaceConfig, secret: Uint8Array, token: string) {
    await this.keychain.setSecret(this.reference(space), JSON.stringify({
      relay_url: origin(space), client_private: Buffer.from(secret).toString("base64"), client_token: token,
    }));
  }

  private async api(space: UplinkSpaceConfig, path: string, method: string, token?: string, body?: object): Promise<unknown> {
    const url = origin(space) + path;
    const binary = Buffer.isBuffer(body);
    const headers = {
      ...(token && { Authorization: `Bearer ${token}` }),
      ...(body && { "Content-Type": binary ? "application/octet-stream" : "application/json" }),
    };
    const input = binary ? Uint8Array.from(body) : body && JSON.stringify(body);
    const signal = AbortSignal.timeout(binary ? 120_000 : 12_000);
    function noBody(status: number) {
      if (method === "HEAD" && status === 404) return false;
      if (status < 200 || status >= 300) throw new Error(`Uplink HTTP ${status}`);
      return method === "HEAD" || method === "PUT" || status === 204 ? true : undefined;
    }
    if (!space.fingerprint && !space.customCaCertPath && !space.bypassSystemProxy) {
      const response = await fetchWithMainHttpClient(url, { method, headers, body: input, signal, redirect: "error", credentials: "omit" });
      try {
        const empty = noBody(response.status);
        if (empty !== undefined) return empty;
        const reader = response.body?.getReader();
        if (!reader) throw new Error("Missing Uplink response");
        const parts: Uint8Array[] = [];
        let size = 0;
        try {
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            size += chunk.value.length;
            if (size > maxLine) throw new Error("Oversized Uplink response");
            parts.push(chunk.value);
          }
        } finally {
          reader.releaseLock();
        }
        try { return JSON.parse(Buffer.concat(parts).toString("utf8")); }
        catch { throw new Error("Invalid Uplink response"); }
      } finally {
        await response.body?.cancel().catch(() => {});
      }
    }
    // Never alter the shared Chromium session's certificate policy.
    const agent = space.fingerprint ? new PinnedTLSAgent(space.fingerprint) : undefined;
    const ca = !agent && space.customCaCertPath ? await readFile(space.customCaCertPath) : undefined;
    return new Promise((resolve, reject) => {
      const req = request(url, { method, headers, signal, agent: agent ?? false, ca }, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("error", reject);
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxLine) res.destroy(new Error("Oversized Uplink response"));
          else chunks.push(chunk);
        });
        res.once("end", () => {
          try {
            resolve(noBody(res.statusCode ?? 0) ?? JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch (error) {
            reject(error instanceof SyntaxError ? new Error("Invalid Uplink response") : error);
          }
        });
      });
      req.once("error", reject);
      req.end(input);
    }).finally(() => agent?.destroy());
  }

  async test(space: UplinkSpaceConfig) {
    const start = Date.now();
    const { ok, uplink_v, capabilities } = z.object({
      ok: z.boolean(), uplink_v: z.int().optional(), capabilities: z.array(identifier).default([]),
    }).parse(await this.api(space, "/healthz", "GET"));
    return { ok, uplinkV: uplink_v, capabilities, latencyMs: Date.now() - start };
  }

  async enroll(space: UplinkSpaceConfig, key: string) {
    const secret = x25519.utils.randomSecretKey();
    try {
      const noise_pub_key = Buffer.from(x25519.getPublicKey(secret)).toString("base64");
      const result = await this.api(space, "/api/v2/clients/enroll", "POST", key, { space_id: space.spaceId, noise_pub_key });
      const { client_id, client_token } = z.object({
        space_id: z.literal(space.spaceId), client_id: identifier, client_token: z.string().min(1),
      }).parse(result);
      await this.saveCredentials({ ...space, clientId: client_id }, secret, client_token);
      return { clientId: client_id, enrolledAt: new Date().toISOString() };
    } finally {
      secret.fill(0);
    }
  }

  async joinToken(space: UplinkSpaceConfig) {
    const { client_token } = await this.credentials(space);
    const result = await this.api(space, "/api/v2/join-tokens", "POST", client_token);
    return z.object({ space_id: z.literal(space.spaceId), join_token: z.string().min(1) }).parse(result).join_token;
  }

  async issueUpJoinToken(space: UplinkSpaceConfig) {
    const { client_token } = await this.credentials(space);
    const result = await this.api(space, "/api/v2/join-tokens", "POST", client_token);
    const parsed = z.object({ space_id: z.literal(space.spaceId), join_token: digest, expires_at: z.int().positive() })
      .safeParse(result);
    if (!parsed.success) throw new Error("Invalid Uplink join token response");
    const { join_token: joinToken, space_id: spaceId, expires_at: expiresAt } = parsed.data;
    return { joinToken, spaceId, expiresAt };
  }

  async ensureArtifacts(space: UplinkSpaceConfig): Promise<UpOneLinerArchives> {
    const { client_token } = await this.credentials(space);
    const { dir, manifest } = await readManifest();
    const hashes: UpOneLinerArchives = {};
    if (!manifest.artifacts.length) throw new Error("Missing Uplink archives in uplink-manifest.json");
    for (const { arch, platform } of manifest.artifacts) {
      const key = platform === "linux" ? arch : arch === "arm64" ? "darwinArm64" : "darwinX64";
      if (hashes[key]) throw new Error(`Duplicate Uplink artifact for ${platform}-${arch}`);
      const artifact = await loadArtifact(dir, manifest, arch, platform);
      const path = "/api/v2/artifacts/" + artifact.sha256;
      if (!await this.api(space, path, "HEAD", client_token)) {
        await this.api(space, path, "PUT", client_token, artifact.archive);
      }
      hashes[key] = artifact.sha256;
    }
    return hashes;
  }

  async byToken(space: UplinkSpaceConfig, hash: string) {
    const { client_token } = await this.credentials(space);
    const response = await this.api(space, "/api/v2/hosts/by-token/" + digest.parse(hash), "GET", client_token);
    const parsed = discoverySchema.safeParse(response);
    if (!parsed.success) throw new Error("Invalid Uplink discovery response");
    return parsed.data;
  }

  async deleteClient(space: UplinkSpaceConfig, clientId: string) {
    const { client_token } = await this.credentials(space);
    await this.deleteResource(space, "/api/v2/clients/" + identifier.parse(clientId), client_token);
  }

  async revoked(space: UplinkSpaceConfig, op: PendingUplinkOp) {
    const { client_token } = await this.credentials(space);
    const client = op.opType === "revoke-client";
    const path = client ? "clients" : "hosts";
    const id = client ? "client_id" : "host_id";
    const result = await this.api(space, "/api/v2/" + path, "GET", client_token);
    const records = z.object({ [path]: z.array(z.object({
      [id]: identifier, status: z.string().optional(), revoked_at: z.int().optional(),
    })) }).parse(result)[path];
    const record = records.find((item) => item[id] === (client ? op.targetId : wireId(op.targetId)));
    // GET hosts returns only live hosts. GET clients includes revoked clients.
    return !record || record.status === "revoked" || typeof record.revoked_at === "number";
  }

  async deleteHost(space: UplinkSpaceConfig, hostId: string) {
    const { client_token } = await this.credentials(space);
    await this.deleteResource(space, `/api/v2/hosts/${wireId(hostId)}`, client_token);
  }

  private async deleteResource(space: UplinkSpaceConfig, path: string, token: string) {
    try {
      await this.api(space, path, "DELETE", token);
    } catch (error) {
      if (error instanceof Error && /^Uplink HTTP 4(?!04)/u.test(error.message)) throw error;
      // The relay may already have committed a DELETE whose response was lost.
      throw new Error("OutcomeUnknown");
    }
  }
}

const manifestSchema = z.object({
  version: z.string(), protocolVersion: z.literal(2),
  artifacts: z.array(z.object({
    platform: z.enum(["linux", "darwin"]), arch: z.enum(["x64", "arm64"]), file: z.string(),
    binarySha256: digest, archiveSha256: digest,
  })),
});

const missingArtifacts = "Missing Linux Uplink artifacts. Run node scripts/uplink/build-uplink.mjs to build both archives.";

function missingArtifactsError(platform: "linux" | "darwin") {
  return new Error(platform === "darwin"
    ? "Missing macOS Uplink artifacts. Run node scripts/uplink/build-uplink.mjs --darwin to build darwin archives."
    : missingArtifacts);
}

async function readManifest(platform: "linux" | "darwin" = "linux") {
  const root = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), "build", "runtime");
  for (const dir of [root, join(root, "uplink"), join(app.getAppPath(), "out", "uplink")]) {
    try {
      const manifest = manifestSchema.parse(JSON.parse(await readFile(join(dir, "uplink-manifest.json"), "utf8")));
      return { dir, manifest };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  throw missingArtifactsError(platform);
}

async function loadArtifact(dir: string, manifest: z.infer<typeof manifestSchema>, arch: "x64" | "arm64",
  platform: "linux" | "darwin" = "linux") {
  const version = normalizeReleaseVersion(manifest.version);
  const artifact = manifest.artifacts.find((a) => a.platform === platform && a.arch === arch);
  if (!artifact) throw missingArtifactsError(platform);
  if (!version || artifact.file !== `elo-uplink-${platform}-${arch}.tar.gz`) throw new Error("Invalid Uplink manifest");
  const path = join(dir, artifact.file);
  const archive = await readFile(path).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") throw missingArtifactsError(platform);
    throw err;
  });
  if (!archive.length || archive.length > 32 * 1024 * 1024) throw new Error("Invalid Uplink archive size");
  if (sha256(archive) !== artifact.archiveSha256) throw new Error("Invalid Uplink archive checksum");
  return { path, version, archive, bytes: archive.length, sha256: artifact.archiveSha256, binarySha256: artifact.binarySha256 };
}
const inspectionSchema = z.object({
  roster_version: z.int().nonnegative().optional(),
  version: z.string().optional(), space_id: z.string().nullish(), relay_url: z.string().nullish(),
  host_id: z.string().nullish(), noise_pub_key: publicKey.nullish(), ssh_loopback_port: port.nullish(),
  home_free_kib: z.int().nonnegative().nullable(), home_executable: z.boolean(), ca_available: z.boolean(),
  proxy_env: z.array(z.string()), persistence, running: z.boolean(),
});
const identitySchema = z.object({ host_id: z.string(), host_pub: publicKey, ssh_loopback_port: port });
const root = '"$HOME/.moshi/uplink"';
const selectBinary = `bin=${root}/current/elo-uplink
if [ ! -x "$bin" ]; then bin=${root}/staged/elo-uplink; fi`;
const inspectScript = `set -eu
os=$(uname -s)
[ "$os" = Linux ] || [ "$os" = Darwin ]
${selectBinary}
printf '%s %s %s\\n' "$os" "$(uname -m)" "$(printf %s "$SSH_CONNECTION" | awk '{print $4}')"
if [ -x "$bin" ]; then exec "$bin" inspect; fi
if command -v elo-uplink >/dev/null 2>&1; then exec elo-uplink inspect; fi
test -x "$HOME" && test -w "$HOME"
free=$(df -Pk "$HOME" | awk 'END {print $4+0}')
printf '{"home_free_kib":%s,"home_executable":true,"ca_available":true,"proxy_env":[],"persistence":"unknown","running":false}\\n' "$free"`;

// uploadFile writes a unique file in the remote login directory. Extract only
// the named executable, verify both digests, then replace it in one rename.
const stageScript = `set -eu
umask 077
check_sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    printf '%s  %s\\n' "$1" "$2" | sha256sum -c - >/dev/null
  elif command -v shasum >/dev/null 2>&1; then
    printf '%s  %s\\n' "$1" "$2" | shasum -a 256 -c - >/dev/null
  else
    [ "$(openssl dgst -sha256 -r "$2" | awk '{print $1}')" = "$1" ]
  fi
}
dir=${root}/staged
mkdir -p "$dir"
tmp=$(mktemp "$dir/.elo-uplink.XXXXXXXX")
trap 'rm -f "$1" "$tmp"' EXIT
check_sha256 "$2" "$1"
tar -xOzf "$1" elo-uplink > "$tmp"
check_sha256 "$3" "$tmp"
chmod 700 "$tmp"
[ "$("$tmp" --version)" = "elo-uplink $4" ]
mv -f "$tmp" "$dir/elo-uplink"
printf '%s\\n' "$2"`;

const uninstallScript = `set -eu
${selectBinary}
if [ ! -x "$bin" ]; then bin=$(command -v elo-uplink || true); fi
config="$HOME/.config/elo-uplink"
unit="$HOME/.config/systemd/user/elo-uplink.service"
plist="$HOME/Library/LaunchAgents/com.misterraindrop.elo.uplink.plist"
stopped=no
if [ -x "$bin" ]; then
  if result=$("$bin" down 2>&1); then
    stopped=yes
  else
    # Only an older CLI without down may use the shell fallback.
    case "$result" in
      "error: unrecognized subcommand 'down'"*) ;;
      *) printf '%s\\n' "$result" >&2; exit 1 ;;
    esac
  fi
fi
if [ "$stopped" = no ]; then
  if [ "$(uname -s)" = Darwin ] && [ -f "$plist" ]; then
    job="gui/$(id -u)/com.misterraindrop.elo.uplink"
    command -v launchctl >/dev/null
    if ! launchctl bootout "$job" >/dev/null 2>&1 && launchctl print "$job" >/dev/null 2>&1; then
      echo "Cannot unload Uplink launch agent" >&2
      exit 1
    fi
  elif [ -f "$unit" ] && systemctl --user show-environment >/dev/null 2>&1; then
    systemctl --user disable --now elo-uplink.service
  fi
  if [ -n "$1" ]; then printf '%s' "$1" > "$config/stop"; fi
  if [ -d "$config" ] && command -v flock >/dev/null 2>&1; then
    flock -w 8 "$config/.serve.lock" true
  else
    i=0
    pid=$(cat "$config/serve.pid" 2>/dev/null || true)
    while [ "$i" -lt 80 ] && [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; do
      sleep 0.1
      i=$((i + 1))
      pid=$(cat "$config/serve.pid" 2>/dev/null || true)
    done
    [ -z "$pid" ] || ! kill -0 "$pid" 2>/dev/null || { echo "Uplink service is still running" >&2; exit 1; }
  fi
fi
if [ -f "$unit" ]; then
  rm -f "$unit"
  if systemctl --user show-environment >/dev/null 2>&1; then systemctl --user daemon-reload; fi
fi
rm -f "$plist"
[ -x "$bin" ] || { echo "Missing elo-uplink for identity reset" >&2; exit 1; }
"$bin" reset-identity
rm -f ${root}/current ${root}/previous ${root}/staged/elo-uplink`;

class SshUplinkOnboarding implements UplinkOnboarding {
  private readonly staged = new WeakSet<Enrollment>();
  private readonly initialized = new WeakMap<UplinkSpaceConfig, Identity>();
  private readonly lifetime = new AbortController();
  private readonly verifiers = new Set<() => Promise<void>>();
  private readonly sshRunner: KeychainSshRunner;

  constructor(
    private readonly options: UplinkOptions,
    private readonly helper: UplinkDaemonHelper,
    private readonly client: UplinkSpaceClient,
    private readonly store: HostUplinkStore,
    private readonly available: () => boolean,
    resolveBound: (host: HostRecord) => Promise<UplinkLease | undefined>,
  ) {
    // Initial installation is direct. Use the live route for bound hosts so upgrades
    // and owner migration still work over Uplink when the LAN is unreachable.
    this.sshRunner = new KeychainSshRunner(options.askpass, options.sshPath, undefined, async (host) => {
      const synthetic = isSyntheticUplinkAddress(host.address);
      if (!synthetic && !(await store.resolveValidBinding(host)).valid) return;
      const lease = await resolveBound(host);
      if (synthetic && lease?.route !== "uplink") throw new Error("Missing Uplink lease");
      return lease;
    });
  }

  private async remote(host: HostRecord, argv: string[], input: string | Buffer = "", timeoutMs = 30_000,
    guard?: HostBinding, sync?: { current(): boolean; maxBytes?: number }) {
    if (!this.available()) throw new Error("Uplink is unavailable");
    const current = await this.options.getHost(host.id);
    if (!current || targetSignature(current) !== targetSignature(host)) throw new Error("SSH target changed");
    if (guard) {
      const { bindings, space, pendingOps } = await this.store.read();
      const latest = bindings.find((b) => b.localHostId === host.id);
      if (!space?.enabled || !space.clientId || space.spaceId !== guard.spaceId || space.relayUrl !== guard.relayUrl ||
          latest?.bindingId !== guard.bindingId || latest.bindingRevision !== guard.bindingRevision ||
          (sync && latest.summarySyncEnabled !== guard.summarySyncEnabled) ||
          latest.routePolicy !== guard.routePolicy || this.store.registry.getRevision(host.id) !== guard.bindingRevision ||
          pendingOps.some((op) => op.localHostId === host.id && op.bindingRevision === guard.bindingRevision)) {
        throw new Error("Uplink binding changed");
      }
    }
    if (sync && !sync.current()) throw new Error("Host disconnected");
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(timeoutMs)]);
    signal.throwIfAborted();
    const child = await this.sshRunner.spawnStream(host, argv, {
      signal,
      extraSshArgs: ["-o", "StrictHostKeyChecking=yes", "-o", "ControlPath=none"],
    });
    return new Promise<string>((resolve, reject) => {
      const abort = () => { child.kill("SIGKILL"); reject(signal.reason ?? new Error("Oversized Uplink SSH reply")); };
      signal.addEventListener("abort", abort, { once: true });
      let stdout = "";
      let received = 0;
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        received += Buffer.byteLength(chunk);
        if (received > (sync?.maxBytes ?? maxLine)) return abort();
        stdout += chunk;
      });
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => {
        if (stderr.length < 1024) stderr += chunk.toString("utf8").slice(0, 1024);
      });
      child.stdin.on("error", () => {});
      child.once("error", reject);
      child.once("close", (code) => {
        signal.removeEventListener("abort", abort);
        if (code === 0) resolve(sync?.maxBytes ? stdout : stdout.trim());
        else if (argv.at(-1) === "init" && /registration failed: HTTP 401\b|join_token_expired/u.test(stderr)) {
          reject(new Error("JoinTokenExpired"));
        }
        else reject(new Error(`Uplink SSH command failed (${code})`));
      });
      if (signal.aborted || !this.available() || (sync && !sync.current()) ||
          (guard && this.store.registry.getRevision(host.id) !== guard.bindingRevision)) abort();
      else child.stdin.end(input);
    });
  }

  async inspect(host: HostRecord, space: UplinkSpaceConfig, timeoutMs?: number, current?: () => boolean) {
    const output = await this.remote(host, ["sh", "-c", inspectScript], "", timeoutMs, undefined, current && { current });
    const [system, ...lines] = output.split("\n");
    const parts = system.trim().split(/\s+/u).filter(Boolean);
    let os: "Linux" | "Darwin" = "Linux";
    let machine = "";
    let sshPort: string | undefined;
    if (parts[0] === "Linux" || parts[0] === "Darwin") {
      os = parts[0];
      machine = parts[1] ?? "";
      sshPort = parts[2];
    } else {
      machine = parts[0] ?? "";
      sshPort = parts[1];
    }
    const info = inspectionSchema.parse(JSON.parse(lines.join("\n")));
    return {
      os, machine,
      fingerprintConfirmed: true, // StrictHostKeyChecking=yes on a fresh SSH connection above.
      homeFreeKiB: info.home_free_kib ?? 0, homeExecutable: info.home_executable,
      caAvailable: info.ca_available || !!space.fingerprint, proxyEnv: info.proxy_env,
      persistence: info.persistence, running: info.running, version: info.version, rosterVersion: info.roster_version,
      spaceId: info.space_id ?? undefined,
      relayUrl: info.relay_url && info.relay_url === origin(space) ? space.relayUrl : info.relay_url ?? undefined,
      uplinkHostId: info.host_id ? desktopId(info.host_id) : undefined,
      // A public SSH port may be translated before reaching sshd.
      noisePubKey: info.noise_pub_key ?? undefined, sshLoopbackPort: info.ssh_loopback_port ?? (sshPort ? port.parse(Number(sshPort)) : undefined),
    };
  }

  async resolveArtifact({ inspection }: Enrollment) {
    const platform = "os" in inspection && inspection.os === "Darwin" ? "darwin" : "linux";
    const machine = "machine" in inspection && inspection.machine;
    const arch = machine === "x86_64" ? "x64" : machine === "aarch64" || machine === "arm64" ? "arm64" : undefined;
    if (!arch) throw new Error(`Unsupported Uplink ${platform === "darwin" ? "macOS" : "Linux"} architecture`);
    const { dir, manifest } = await readManifest(platform);
    const { archive: _archive, ...artifact } = await loadArtifact(dir, manifest, arch, platform);
    return artifact;
  }

  async stageAtomic(context: Enrollment, artifact: Artifact) {
    const binarySha256 = digest.parse("binarySha256" in artifact && artifact.binarySha256);
    const file = `.elo-uplink-${randomUUID()}.tar.gz`;
    try {
      await this.sshRunner.uploadFile(context.host, artifact.path, file, { timeoutMs: 120_000, idleTimeoutMs: 30_000 });
      const hash = await this.remote(context.host, ["sh", "-c", stageScript, "stage", file, artifact.sha256, binarySha256, artifact.version]);
      if (hash !== artifact.sha256) throw new Error("Uplink SHA-256 mismatch");
      this.staged.add(context);
      // With no prior executable the initial shell preflight could only check
      // HOME. Inspect the verified binary before sending a registration ticket.
      const staged = inspectionSchema.parse(await this.command(context, ["inspect"]));
      if (!staged.home_executable || (!staged.ca_available && !context.space.fingerprint) ||
          (staged.space_id && staged.space_id !== context.space.spaceId) ||
          (staged.relay_url && staged.relay_url !== origin(context.space)) ||
          (staged.host_id && desktopId(staged.host_id) !== context.inspection.uplinkHostId) ||
          (context.inspection.noisePubKey && staged.noise_pub_key !== context.inspection.noisePubKey)) {
        throw new Error("Uplink preflight changed during installation");
      }
      return { sha256: hash };
    } catch (error) {
      await this.remote(context.host, ["rm", "-f", file]).catch(() => undefined);
      throw error;
    }
  }

  private async command(context: Enrollment, args: string[], input?: object) {
    const select = this.staged.has(context) ? `bin=${root}/staged/elo-uplink` : selectBinary;
    const script = `${select}
if [ ! -x "$bin" ]; then bin=elo-uplink; fi
exec "$bin" "$@"`;
    return JSON.parse(await this.remote(context.host, ["sh", "-c", script, "elo-uplink", ...args],
      input ? JSON.stringify(input) + "\n" : "", 60_000)) as unknown;
  }

  clientPublicKey(space: UplinkSpaceConfig) { return this.client.clientPublicKey(space); }

  private async init(context: Enrollment, joinToken: string, clientPub: string): Promise<Identity> {
    const { space, inspection, host } = context;
    const result = identitySchema.parse(await this.command(context, ["init"], {
      relay_url: origin(space), space_id: space.spaceId, join_token: joinToken, initial_client_pub: clientPub,
      fingerprint: space.fingerprint, ssh_loopback_port: inspection.sshLoopbackPort ?? host.sshPort,
    }));
    return { uplinkHostId: desktopId(result.host_id), noisePubKey: result.host_pub, sshLoopbackPort: result.ssh_loopback_port };
  }

  // Rust init persists the identity under its lock *before* registering. A
  // lost reply is recovered by inspect on the next attempt, never by rotating keys.
  async persistIdentity(context: Enrollment) {
    if (context.inspection.noisePubKey) return { noisePubKey: context.inspection.noisePubKey };
    const key = await this.clientPublicKey(context.space);
    const register = async () => this.init(context, await this.client.joinToken(context.space), key);
    const identity = await register().catch((error) => {
      if (error instanceof Error && error.message === "JoinTokenExpired") return register();
      throw error;
    });
    this.initialized.set(context.space, identity);
    return { noisePubKey: identity.noisePubKey };
  }

  async issueJoinToken(space: UplinkSpaceConfig) {
    return this.initialized.has(space) ? "" : this.client.joinToken(space);
  }

  issueUpJoinToken(space: UplinkSpaceConfig) { return this.client.issueUpJoinToken(space); }

  async register(context: Enrollment, input: { joinToken: string; noisePubKey: string; clientPub: string }) {
    const identity = this.initialized.get(context.space) ?? await this.init(context, input.joinToken, input.clientPub);
    if (identity.noisePubKey !== input.noisePubKey) throw new Error("Uplink identity changed");
    return identity;
  }

  async authorize(context: Enrollment, _identity: Identity, clientPub: string) {
    z.object({ authorized: z.literal(true) }).parse(await this.command(context, ["authorize", publicKey.parse(clientPub)]));
  }

  async startService(context: Enrollment) {
    const status = await this.command(context, ["service", "install"]);
    return z.object({ persistence, running: z.literal(true) }).parse(status).persistence;
  }

  async waitForActive(_context: Verification, identity: Identity, signal: AbortSignal) {
    while (!await this.helper.presence(identity, signal)) await delay(500, undefined, { signal });
  }

  async openVerification(context: Verification, identity: Identity, deadline: number, signal: AbortSignal) {
    const { space, host } = context;
    const { profile, binaryPath, controlDir } = this.helper.paths;
    const dir = await mkdtemp(join(controlDir, "v-"));
    // A normal daemon refuses an uncommitted host. Only this short-lived
    // helper sees the provisional binding. It uses the same Keychain profile.
    const temporary = new HostUplinkStore(dir, new HostBindingRegistry());
    // up has already persisted an attested binding. Use the live helper in
    // that case, without opening a second events connection for the client.
    const socketPath = context.binding ? this.helper.paths.socketPath : join(dir, "u.sock");
    const verifier = context.binding ? this.helper : new UplinkDaemonHelper({ directory: dir, profile, binaryPath, socketPath, controlDir: dir }, async () => {
      const current = await this.store.getSpace();
      if (!this.available() || current?.clientId !== space.clientId || current?.spaceId !== space.spaceId ||
          current.relayUrl !== space.relayUrl) throw new Error("Uplink Space changed");
      return temporary.read();
    });
    const masterPath = join(dir, "ssh");
    let master: ChildProcess | undefined;
    const close = async () => {
      if (!this.verifiers.delete(close)) return;
      master?.kill();
      if (verifier !== this.helper) verifier.dispose();
      await rm(dir, { recursive: true, force: true });
    };
    this.verifiers.add(close);
    try {
      if (!context.binding) await temporary.saveSpace(space);
      const { username, address, sshPort } = host;
      const binding = context.binding ?? await temporary.saveBinding({
        ...identity, localHostId: host.id, bindingId: randomUUID(), bindingRevision: 1,
        boundTarget: { username, address, sshPort }, routePolicy: "uplink-only", enrolledAt: new Date().toISOString(),
        spaceId: space.spaceId, relayUrl: space.relayUrl, fingerprint: space.fingerprint,
      });
      await verifier.resolveLease(binding, deadline - Date.now(), signal);
      const credentials = await this.options.askpass.acquireForHost(host);
      const dest = ["-p", String(sshPort), "-l", username, "--", address];
      let failure: Error | undefined;
      try {
        signal.throwIfAborted();
        if (!this.verifiers.has(close)) throw new Error("Uplink verification cancelled");
        const ms = deadline - Date.now();
        if (ms <= 0) throw new Error("Uplink verification timed out");
        const proxy = serializeRemoteArgv([binaryPath, "proxy", "--socket", socketPath, "--host", wireId(identity.uplinkHostId),
          "--deadline-ms", String(ms)]).replaceAll("%", "%%");
        master = spawn(this.options.sshPath, [
          "-MN", "-S", masterPath, "-o", "ControlPersist=no", "-o", "StrictHostKeyChecking=yes",
          "-o", "ClearAllForwardings=yes", "-o", `ProxyCommand=${proxy}`, "-o", `ConnectTimeout=${Math.ceil(ms / 1000)}`,
          "-o", Object.keys(credentials.env).length ? "BatchMode=no" : "BatchMode=yes",
          ...(host.privateKeyPath ? ["-i", host.privateKeyPath] : []), ...dest,
        ], { env: { ...process.env, ...credentials.env, SHELL: "/bin/sh", LC_ALL: "C" }, stdio: ["ignore", "ignore", "pipe"] });
        let diagnostic = "";
        master.stderr?.on("data", (chunk: Buffer) => { diagnostic = (diagnostic + chunk.toString()).slice(-2048); });
        master.once("error", (error) => { failure = error; });
        master.once("close", () => { failure = new Error("Uplink SSH connection closed"); });
        while (!(await lstat(masterPath).catch(() => undefined))?.isSocket()) {
          if (failure && context.binding && /Permission denied/u.test(diagnostic)) {
            return { sshLogin: false, probe: async () => false, close };
          }
          if (failure) throw failure;
          await delay(40, undefined, { signal });
        }
      } finally {
        await credentials.dispose();
      }
      // A lost master must never let a probe fall back to a fresh direct login.
      const runOnMaster = (args: string[], cancel: AbortSignal) => new Promise<{ ok: boolean; stdout: string }>((resolve, reject) => {
        if (failure || cancel.aborted) return reject(failure ?? cancel.reason);
        const child = execFile(this.options.sshPath, [
          "-S", masterPath, "-o", "ProxyCommand=false", "-o", "BatchMode=yes", ...args,
        ], { signal: cancel, encoding: "utf8", maxBuffer: maxLine, timeout: 10_000 }, (error, stdout) => {
          if (failure || cancel.aborted) return reject(failure ?? cancel.reason);
          resolve({ ok: !error, stdout });
        });
        child.stdin?.end();
      });
      const probePersistence = async (cancel: AbortSignal) => {
        const status = `${selectBinary}
if [ ! -x "$bin" ]; then bin=elo-uplink; fi
exec "$bin" service status`;
        const { ok, stdout } = await runOnMaster(["-T", ...dest, serializeRemoteArgv(["sh", "-c", status])], cancel);
        // Older binaries and restricted accounts may not expose service status.
        if (!ok) return "unknown" as const;
        try {
          return z.object({ persistence }).parse(JSON.parse(stdout)).persistence;
        } catch {
          return "unknown" as const;
        }
      };
      const probe: Awaited<ReturnType<UplinkOnboarding["openVerification"]>>["probe"] = async (capability, cancel) => {
        const marker = randomUUID();
        const remoteSocket = `/tmp/elo-uplink-${marker}.sock`;
        const args = {
          remoteExec: ["-T", ...dest, `printf %s ${marker}`],
          interactiveTerminal: ["-tt", ...dest, `test -t 0 && printf %s ${marker}`],
          daemonSocketForward: ["-O", "forward", "-R", `${remoteSocket}:${join(dir, "test.sock")}`, ...dest],
          previewForward: ["-W", `127.0.0.1:${identity.sshLoopbackPort}`, ...dest],
          autopilotReverseForward: ["-O", "forward", "-R", "127.0.0.1:0:127.0.0.1:1", ...dest],
        }[capability];
        const { ok, stdout } = await runOnMaster(args, cancel);
        if (capability === "previewForward") return /^SSH-2\.0-/mu.test(stdout);
        return ok && (!["remoteExec", "interactiveTerminal"].includes(capability) || stdout.trim() === marker);
      };
      return { sshLogin: true, probe, probePersistence, close };
    } catch (error) {
      await close();
      throw error;
    }
  }

  private async bound(host: HostRecord, binding: HostBinding, timeoutMs?: number, current?: () => boolean) {
    const space = await this.store.getSpace();
    if (!space?.enabled || space.spaceId !== binding.spaceId || space.relayUrl !== binding.relayUrl) {
      throw new Error("Uplink Space mismatch");
    }
    const inspection = await this.inspect(host, space, timeoutMs, current);
    if (inspection.uplinkHostId !== binding.uplinkHostId || inspection.noisePubKey !== binding.noisePubKey ||
        inspection.spaceId !== binding.spaceId || inspection.relayUrl !== binding.relayUrl ||
        this.store.registry.getRevision(host.id) !== binding.bindingRevision) throw new Error("Uplink binding changed");
    return { host, space, inspection, operationId: randomUUID() };
  }

  async writeHostTasks(host: HostRecord, binding: HostBinding, json: string) {
    await this.bound(host, binding, 6000);
    await this.remote(host, ["sh", "-c", writeProjectionScript, "host-tasks", String(Buffer.byteLength(json))],
      json, 6000, binding);
  }

  async syncRemote(host: HostRecord, binding: HostBinding, current: () => boolean) {
    if (!current()) throw new Error("Host disconnected");
    await this.bound(host, binding, 6000, current);
    return {
      run: (argv: string[], input?: string, maxBytes?: number) =>
        this.remote(host, argv, input, 6000, binding, { current, maxBytes }),
    };
  }

  async coreRemote(host: HostRecord, binding: HostBinding) {
    const { inspection } = await this.bound(host, binding);
    return {
      host, binding, os: inspection.os, machine: inspection.machine,
      run: (argv: string[], input?: string | Buffer, timeoutMs?: number) =>
        this.remote(host, argv, input, timeoutMs, binding),
    };
  }

  async anchorOwner(binding: HostBinding, anchor: { owner_pub: string; root_epoch: number }) {
    const host = await this.options.getHost(binding.localHostId);
    if (!host || targetSignature(host) !== targetSignature(binding.boundTarget)) throw new Error("Uplink target changed");
    const context = await this.bound(host, binding);
    const input = { space_id: binding.spaceId, ...anchor };
    z.object({
      ok: z.literal(true), space_id: z.literal(binding.spaceId), owner_pub: z.literal(anchor.owner_pub),
      root_epoch: z.literal(anchor.root_epoch),
    }).parse(await this.command(context, ["anchor-owner", "--stdin"], input));
  }

  async removalStatus(binding: HostBinding, version: number, sshKey?: string) {
    const host = await this.options.getHost(binding.localHostId);
    if (!host || targetSignature(host) !== targetSignature(binding.boundTarget)) return "pending";
    const { inspection } = await this.bound(host, binding);
    if (!inspection.running || (inspection.rosterVersion ?? 0) < version) return "pending";
    if (!sshKey) return "applied";
    // Rust commits the signed file before flushing authorized_keys. A busy key
    // file may still contain the removed grant even after inspect verifies vN.
    const script = `set -eu
IFS= read -r blob
file="$HOME/.ssh/authorized_keys"
test -r "$file"
if grep -Fq -- "$blob" "$file"; then echo present; else test "$?" = 1 && echo removed; fi`;
    const output = await this.remote(host, ["sh", "-c", script], sshKey.split(" ")[1] + "\n");
    return output === "removed" ? "applied" : "verified";
  }

  async upgradeHost(host: HostRecord, binding: HostBinding) {
    const context = await this.bound(host, binding);
    const artifact = await this.resolveArtifact(context);
    const current = normalizeReleaseVersion(context.inspection.version);
    if (!current) throw new Error("Unknown Uplink version");
    if (compareSemver(current, artifact.version) >= 0) return;
    await this.stageAtomic(context, artifact);
    const nextPersistence = await this.startService(context);
    if (binding.capabilities && binding.capabilities.persistence !== nextPersistence) {
      const capabilities = withServicePersistence(binding.capabilities, nextPersistence);
      await this.store.saveBinding({ ...binding, capabilities }, binding.bindingRevision);
    }
  }

  async revokeThisDevice(host: HostRecord, binding: HostBinding, key: string) {
    const context = await this.bound(host, binding);
    z.object({ authorized: z.literal(false) }).parse(await this.command(context, ["revoke", publicKey.parse(key)]));
  }

  async hasGrant(host: HostRecord, binding: HostBinding, key: string) {
    await this.bound(host, binding);
    const output = await this.remote(host, ["sh", "-c", 'cat "$HOME/.config/elo-uplink/authorized_clients.json"']);
    const grants = z.record(publicKey, z.string()).parse(JSON.parse(output));
    return Object.hasOwn(grants, key);
  }

  async decommissionHost(host: HostRecord, binding: HostBinding) {
    if (isSyntheticUplinkAddress(host.address)) {
      const space = await this.store.getSpace();
      if (!space?.enabled || space.spaceId !== binding.spaceId || space.relayUrl !== binding.relayUrl ||
          host.address !== syntheticAddress(binding.uplinkHostId) ||
          this.store.registry.getRevision(host.id) !== binding.bindingRevision) throw new Error("Uplink binding changed");
      return this.client.deleteHost(space, binding.uplinkHostId);
    }
    const context = await this.bound(host, binding);
    const status = z.object({ process: z.object({ boot_instance_id: identifier }).nullish() })
      .parse(await this.command(context, ["service", "status"]));
    if (this.store.registry.getRevision(host.id) !== binding.bindingRevision) throw new Error("Uplink binding changed");
    await this.remote(host, ["sh", "-c", uninstallScript, "decommission", status.process?.boot_instance_id ?? ""]);
    await this.client.deleteHost(context.space, binding.uplinkHostId);
  }

  cancelVerifications() {
    for (const close of this.verifiers) void close().catch(() => undefined);
  }

  dispose() {
    this.lifetime.abort();
    this.cancelVerifications();
    void this.sshRunner.closeAll().catch(() => undefined);
  }
}

// A watcher belongs to one profile. It has no renderer lifetime or registration TTL.
// A successful match is checkpointed before waiting for control/SSH so by-token
// need not remain available through a crash, a sleep or a subsequent re-attestation.
class UpWatcher {
  private readonly tickets: PendingUpTickets;
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly flights = new Map<string, { controller: AbortController; result: Promise<UplinkUpTicketSummary> }>();
  private readonly settled = new Map<string, UplinkUpTicketSummary>();
  private uploading?: { space: string; result: Promise<UpOneLinerArchives> };

  constructor(
    private readonly options: UplinkOptions,
    private readonly store: HostUplinkStore,
    private readonly client: UplinkSpaceClient,
    private readonly onboarding: SshUplinkOnboarding,
    private readonly orchestrator: UplinkOrchestrator,
    private readonly roster: UplinkRosterManager,
    private readonly available: () => boolean,
  ) {
    this.tickets = new PendingUpTickets(options.dataDirectory);
  }

  private matches(space: UplinkSpaceConfig, ticket: PendingUpTicket) {
    return space.clientId === ticket.clientId && space.spaceId === ticket.summary.spaceId &&
      space.relayUrl === ticket.summary.relayUrl && space.fingerprint?.toLowerCase() === ticket.fingerprint;
  }

  private async space(ticket?: PendingUpTicket) {
    const space = await this.store.getSpace();
    if (!space) throw new Error("Uplink Space is not configured. Configure and save your Uplink Space first.");
    if (!space.enabled) throw new Error("Uplink Space is disabled. Enable and save your Uplink Space first.");
    if (!space.clientId) throw new Error("Uplink Space is not enrolled yet. Click Save Space to complete enrollment.");
    if (!this.available()) throw new Error("Uplink runtime is unavailable");
    if (ticket && !this.matches(space, ticket)) throw new Error("Uplink Space has changed since this ticket was created");
    return { ...space, clientId: space.clientId };
  }

  async create(input: UplinkCreateUpCommandInput) {
    const space = await this.space();
    const health = await this.client.test(space);
    if (!health.ok || health.uplinkV !== 2 ||
        !["artifacts_v1", "by_token_v1", "reattest_v1"].every((c) => health.capabilities.includes(c))) {
      throw new Error("Please upgrade moshi-relay to support Uplink up (artifacts_v1, by_token_v1, reattest_v1)");
    }
    const scope = JSON.stringify(space);
    if (this.uploading?.space !== scope) {
      const result = this.client.ensureArtifacts(space).finally(() => {
        if (this.uploading?.result === result) this.uploading = undefined;
      });
      this.uploading = { space: scope, result };
    }
    const archives = await this.uploading.result;
    const autoSshKey = input.autoSshKey ?? true;
    const withCore = input.withCore ?? true;
    const initialSshPub = autoSshKey ? (await ensureUpSshKey(this.options.dataDirectory)).publicKey : undefined;
    const initialClientPub = await this.client.clientPublicKey(space);
    const anchor = await this.roster.ticketAnchor(space, health.capabilities);
    const { joinToken, spaceId, expiresAt } = await this.onboarding.issueUpJoinToken(space);
    const attestSecret = randomBytes(32).toString("base64url");
    const fingerprint = space.fingerprint?.toLowerCase();
    const command = buildUpOneLiner({
      v: 1, space_id: spaceId, relay_url: origin(space), join_token: joinToken, attest_secret: attestSecret,
      initial_client_pub: initialClientPub, initial_ssh_pub: initialSshPub, fingerprint, auto_ssh_key: autoSshKey,
      ...anchor,
    }, archives, { ...input, withCore, customCaCertPath: input.customCaCertPath ?? space.customCaCertPath });
    const summary: PendingUpTicket["summary"] = {
      ticketId: randomUUID(), spaceId, relayUrl: space.relayUrl, command, tokenHash: sha256(joinToken),
      stage: "waiting-remote", autoSshKey, withCore, createdAt: new Date().toISOString(),
      registrationExpiresAt: new Date(expiresAt).toISOString(),
    };
    const ticket = { summary, clientId: space.clientId, fingerprint, initialClientPub, initialSshPub, attestSecret,
      ownerPub: anchor?.owner_pub, rootEpoch: anchor?.root_epoch, sshPort: input.sshPort };
    await this.space(ticket);
    await this.tickets.save(ticket, true);
    this.schedule(summary.ticketId, 2000);
    return { ticket: summary, relayCapabilities: health.capabilities };
  }

  private schedule(id: string, wait: number) {
    if (!this.available() || this.timers.has(id) || this.flights.has(id) || this.settled.has(id)) return;
    const timer = setTimeout(() => {
      this.timers.delete(id);
      void this.poll(id, wait).catch(() => {});
    }, wait);
    this.timers.set(id, timer.unref());
  }

  async list() {
    const space = await this.store.getSpace();
    if (!space?.enabled) return [];
    return (await this.tickets.list()).filter((t) => this.matches(space, t)).map((t) => t.summary);
  }

  async resume() {
    if (!this.available()) return;
    for (const { ticketId, stage } of await this.list()) {
      if (stage !== "failed") {
        clearTimeout(this.timers.get(ticketId));
        this.timers.delete(ticketId);
        this.schedule(ticketId, 0);
      }
    }
  }

  stop() {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    for (const flight of this.flights.values()) flight.controller.abort();
    this.flights.clear();
  }

  async cancel(id: string) {
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
    this.flights.get(id)?.controller.abort();
    const ticket = await this.tickets.remove(id);
    this.remember({ ...ticket.summary, command: "", stage: "cancelled" });
  }

  private remember(summary: UplinkUpTicketSummary) {
    this.settled.set(summary.ticketId, summary);
    if (this.settled.size > 100) this.settled.delete(this.settled.keys().next().value!);
    return summary;
  }

  async poll(id: string, wait = 2000): Promise<UplinkUpTicketSummary> {
    const completed = this.settled.get(id);
    if (completed) return completed;
    const current = this.flights.get(id);
    if (current) {
      // Report intermediate progress even while the cold SSH handshake is outstanding.
      return (await this.list()).find((t) => t.ticketId === id) ?? current.result;
    }
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
    const controller = new AbortController();
    let retry = false;
    const result = (async (): Promise<UplinkUpTicketSummary> => {
      const ticket = (await this.tickets.list()).find((t) => t.summary.ticketId === id);
      if (!ticket) throw new Error("Unknown Uplink ticket");
      const space = await this.space(ticket);
      if (ticket.summary.stage === "failed") return ticket.summary;
      retry = true;
      const summary = await this.advance(ticket, space, controller.signal);
      retry = !["ready", "partial", "failed"].includes(summary.stage);
      return summary;
    })().finally(() => {
      if (this.flights.get(id)?.controller !== controller) return;
      this.flights.delete(id);
      if (retry && !controller.signal.aborted) this.schedule(id, Math.min(5000, Math.max(2000, wait + 1000)));
    });
    this.flights.set(id, { controller, result });
    return result;
  }

  private async advance(ticket: PendingUpTicket, space: UplinkSpaceConfig & { clientId: string }, signal: AbortSignal): Promise<UplinkUpTicketSummary> {
    const { summary } = ticket;
    const checkpoint = async (stage: PendingUpTicket["summary"]["stage"], lastError?: string) => {
      signal.throwIfAborted();
      summary.stage = stage;
      summary.lastError = lastError;
      await this.tickets.save(ticket);
    };
    if (ticket.bindingRevision === undefined) {
      const found = await this.client.byToken(space, summary.tokenHash);
      signal.throwIfAborted();
      if (!found.found) return summary;
      const { host, meta } = found;
      const uplinkHostId = desktopId(host.host_id);
      await checkpoint("discovered");
      const valid = ticket.attestSecret && verifyUpAttestationMac(ticket.attestSecret, {
        spaceId: summary.spaceId, tokenHash: summary.tokenHash, noisePubKey: host.noise_pub_key,
        initialClientPub: ticket.initialClientPub, initialSshPub: ticket.initialSshPub,
        sshUser: meta.ssh_user, sshLoopbackPort: meta.ssh_loopback_port, sshHostKeys: meta.ssh_host_keys,
      }, meta.attest_mac);
      if (!valid || meta.attest_token_hash !== summary.tokenHash || (meta.auto_ssh_key_applied && !ticket.initialSshPub) ||
          (ticket.sshPort && ticket.sshPort !== meta.ssh_loopback_port) ||
          ticket.initialClientPub !== await this.client.clientPublicKey(space)) {
        await checkpoint("failed", "Uplink attestation mismatch");
        return summary;
      }
      summary.uplinkHostId = uplinkHostId;
      summary.hostname = meta.hostname;
      await checkpoint("verified");
      const address = syntheticAddress(uplinkHostId);
      const previous = (await this.store.listBindings()).find((b) => b.uplinkHostId === uplinkHostId);
      if (previous && (previous.relayUrl !== space.relayUrl || previous.spaceId !== space.spaceId ||
          previous.boundTarget.address !== address || previous.noisePubKey !== host.noise_pub_key)) {
        await checkpoint("failed", "Uplink host identity conflict");
        return summary;
      }
      const existing = previous && await this.options.getHost(previous.localHostId);
      const target = { address, username: meta.ssh_user, sshPort: meta.ssh_loopback_port };
      // Owner-managed hosts install the Mac key from the signed roster instead of the legacy up line.
      const key = meta.auto_ssh_key_applied || (ticket.initialSshPub && ticket.ownerPub)
        ? await ensureUpSshKey(this.options.dataDirectory) : undefined;
      if (key && key.publicKey !== ticket.initialSshPub) throw new Error("Uplink SSH key changed");
      signal.throwIfAborted();
      await writeVerifiedKnownHosts({ ...target, uplinkHostId, sshPath: this.options.sshPath,
        knownHostsPath: this.options.knownHostsPath }, meta.ssh_host_keys);
      await this.space(ticket);
      signal.throwIfAborted();
      const now = new Date().toISOString();
      const saved = await this.options.saveHost({
        ...existing, ...target, id: existing?.id ?? randomUUID(), displayName: existing?.displayName || meta.hostname || address,
        authKind: key ? "private-key" : "ssh-agent", privateKeyPath: key?.privateKeyPath, authRef: undefined,
        preferredTransport: "ssh",
        // Keep ordinary SSH polling off until the remote elo-uplink service is verified online.
        ...(existing ? {} : { autoConnect: false }),
        createdAt: existing?.createdAt ?? now, updatedAt: now,
      });
      if (targetSignature(saved) !== targetSignature(target)) throw new Error("Uplink SSH target changed");
      summary.localHostId = saved.id;
      if (!existing) ticket.restoreAutoConnect = true;
      const binding = await this.store.saveBinding({
        bindingId: summary.ticketId, bindingRevision: previous?.bindingRevision ?? 0, localHostId: saved.id,
        boundTarget: target, spaceId: space.spaceId, relayUrl: space.relayUrl, fingerprint: space.fingerprint,
        uplinkHostId, noisePubKey: host.noise_pub_key, sshLoopbackPort: target.sshPort,
        sshHostKeys: meta.ssh_host_keys,
        routePolicy: "uplink-only", enrolledAt: previous?.enrolledAt ?? now,
      });
      ticket.bindingRevision = binding.bindingRevision;
      // Retain the verification checkpoint, not the consumed command or its secret.
      delete ticket.attestSecret;
      summary.command = "";
      await checkpoint("verified");
      await this.options.hostsChanged();
    }
    const host = summary.localHostId && await this.options.getHost(summary.localHostId);
    const binding = host && await this.store.getBinding(host.id);
    if (!host || !binding || binding.bindingRevision !== ticket.bindingRevision || binding.bindingId !== summary.ticketId ||
        targetSignature(host) !== targetSignature(binding.boundTarget)) {
      await checkpoint("failed", "Uplink host changed or removed");
      return summary;
    }
    // Retry a lost roster PUT from the attested checkpoint, without reusing the token.
    await this.roster.publishDiscoveredHost(space, binding, summary.hostname, ticket);
    signal.throwIfAborted();
    let capabilities: Awaited<ReturnType<UplinkOrchestrator["verifyUpHost"]>>;
    try {
      capabilities = await this.orchestrator.verifyUpHost(host, binding, space, summary.ticketId, checkpoint, signal);
    } catch (error) {
      if (!signal.aborted && summary.stage === "verified") {
        await checkpoint(
          "verified",
          "Remote host registered, but elo-uplink service is not online yet. Check the remote up command output.",
        );
      }
      throw error;
    }
    const ready = capabilities.sshLogin && capabilities.remoteExec && capabilities.interactiveTerminal &&
      capabilities.daemonSocketForward && capabilities.previewForward && capabilities.autopilotReverseForward;
    signal.throwIfAborted();
    if (ticket.restoreAutoConnect) {
      const latest = await this.options.getHost(host.id);
      if (latest && latest.autoConnect === false && targetSignature(latest) === targetSignature(binding.boundTarget)) {
        await this.options.saveHost({ ...latest, autoConnect: true, updatedAt: new Date().toISOString() });
        await this.options.hostsChanged();
      }
    }
    await this.tickets.remove(summary.ticketId);
    return this.remember({ ...summary, command: "", stage: ready ? "ready" : "partial", capabilities });
  }
}

// closeHost closes all tracked masters. With no tracked master it asks the
// resolver for a fallback control path. That lookup must stay local, including
// when deleting an offline uplink-only host. Other concurrent callers still route.
const closingHost = new AsyncLocalStorage<string>();
export function closeSshHostLocally(runner: Pick<KeychainSshRunner, "closeHost">, host: HostRecord) {
  return closingHost.run(host.id, () => runner.closeHost(host));
}

/** A route transition can arrive as several utun/address changes. Never log addresses. */
export function observeNetworkChanges(changed: () => void, interfaces = networkInterfaces): () => void {
  const fingerprint = () => {
    try {
      return JSON.stringify(Object.entries(interfaces()).flatMap(([name, entries]) =>
        (entries ?? []).filter((entry) => !entry.internal).map(({ family, address, netmask }) =>
          JSON.stringify([name, family, address, netmask]))).sort());
    } catch {
      return undefined;
    }
  };
  let previous = fingerprint();
  let debounce: NodeJS.Timeout | undefined;
  const poll = setInterval(() => {
    const current = fingerprint();
    if (current === undefined || current === previous) return;
    clearTimeout(debounce);
    debounce = setTimeout(() => {
      const stable = fingerprint();
      if (stable === undefined || stable === previous) return;
      previous = stable;
      changed();
    }, 500);
    debounce.unref();
  }, 2_000);
  poll.unref();
  return () => { clearInterval(poll); clearTimeout(debounce); };
}

export async function installUplinkSubsystem(options: UplinkOptions) {
  const { dataDirectory, runtimeProfile, ipcMain, testRoot } = options;
  const profile = identifier.parse(runtimeProfile.userDataDirectoryName);
  const binary = join(app.isPackaged ? process.resourcesPath : join(app.getAppPath(), "build", "runtime"), "bin", "elo-uplink");
  const paths = daemonPaths(dataDirectory, profile, binary);
  const bindingRegistry = new HostBindingRegistry();
  const testing = Boolean(testRoot || runtimeProfile.testMode);
  const installed = !testing && process.platform === "darwin" &&
    await access(binary, constants.X_OK).then(() => true, () => false);
  let disposed = false;
  let enabled = false;
  let loadError: unknown;
  const available = () => installed && enabled && !disposed;

  // Main is the sole writer. Prime the registry before a surface can create
  // a revision-zero handle, and keep disabled direct connections free of I/O.
  class ProfileStore extends HostUplinkStore {
    override async saveSpace(space: UplinkSpaceConfig | undefined) {
      await super.saveSpace(space);
      loadError = undefined;
      enabled = space?.enabled === true;
      watcher.stop();
      onboarding.cancelVerifications();
      helper.stop();
      resumeWork();
    }

    override async saveBinding(binding: StoredHostBinding, expectedRevision?: number) {
      const saved = await super.saveBinding(binding, expectedRevision);
      scheduleHostFiles(saved.localHostId);
      await helper.bindingsChanged();
      return saved;
    }

    override async saveOperation(operation: UplinkOnboardingOperation, binding?: HostBinding) {
      await super.saveOperation(operation, binding);
      if (binding) scheduleHostFiles(binding.localHostId);
      if (binding) await helper.bindingsChanged();
    }

    override async removeBinding(hostId: string, revision?: number) {
      const removed = await super.removeBinding(hostId, revision);
      if (removed) await helper.bindingsChanged();
      return removed;
    }
  }
  const store = new ProfileStore(join(dataDirectory, "host-uplinks.json"), bindingRegistry);
  if (!testing) {
    try { enabled = (await store.getSpace())?.enabled === true; }
    catch (error) { loadError = error; }
  }
  const helper = new UplinkDaemonHelper(paths, () => {
    if (!available()) throw new Error("Uplink unavailable");
    return store.read();
  });
  const client = new UplinkSpaceClient(profile, options.keychain);
  const onboarding: SshUplinkOnboarding = new SshUplinkOnboarding(options, helper, client, store, available,
    (host) => orchestrator.resolveTerminalRoute(host));
  const projections = new HostTaskProjectionSync({
    store, available, snapshot: () => options.getSnapshot?.(), isLocalHost: options.isLocalHost,
    write: (host, binding, json) => onboarding.writeHostTasks(host, binding, json),
  });
  const transport: HostSyncTransport = {
    store, available, snapshot: () => options.getSnapshot?.(), isLocalHost: options.isLocalHost,
    connect: (host, binding, current) => onboarding.syncRemote(host, binding, current),
  };
  let summaryProvider: HostSummaryProviderSync | undefined;
  let sessionMeta: HostSessionMetaSync | undefined;
  function scheduleHostFiles(id?: string) {
    projections.schedule(id);
    summaryProvider?.schedule(id);
    sessionMeta?.reconnect(id);
  }
  const online = new Map<string, string>();
  let language: AppSnapshot["language"] | undefined;
  function observeHostSessions(snapshot: AppSnapshot) {
    if (!available()) return;
    const live = new Set<string>();
    for (const entry of snapshot.hosts) {
      const id = entry.host.id;
      if (!store.getCachedUplinkHostId(id) || entry.runtimeState !== "online") continue;
      live.add(id);
      const signature = JSON.stringify(entry.sessions.map((s) => [s.id, s.remoteSessionId, s.agentType]));
      if (!online.has(id) || language !== snapshot.language) {
        summaryProvider?.schedule(id);
        sessionMeta?.reconnect(id);
      } else if (signature !== online.get(id)) sessionMeta?.schedule(id);
      online.set(id, signature);
    }
    for (const id of online.keys()) if (!live.has(id)) online.delete(id);
    language = snapshot.language;
  }
  const roster = new UplinkRosterManager({
    dataDirectory, profile, store, relay: client, keychain: options.keychain,
    getHost: options.getHost, saveHost: options.saveHost, removeLocalBinding, hostsChanged: options.hostsChanged,
    sshPath: options.sshPath, knownHostsPath: options.knownHostsPath, available: () => installed && !disposed,
    anchorOwner: (binding, anchor) => onboarding.anchorOwner(binding, anchor),
    removalStatus: (binding, version, key) => onboarding.removalStatus(binding, version, key),
  });

  async function pendingTarget(op: PendingUplinkOp) {
    const space = await store.getSpace();
    if (!available() || !space?.enabled || space.spaceId !== op.spaceId || space.relayUrl !== op.relayUrl) {
      throw new Error("Uplink Space changed");
    }
    if (op.opType === "revoke-client") return { space };
    if (!op.localHostId || !isValidUplinkHostId(op.targetId)) throw new Error("Invalid pending Uplink host");
    const bindings = await store.listBindings();
    const binding = bindings.find((b) => b.localHostId === op.localHostId);
    if (!binding && bindings.some((b) => b.uplinkHostId === op.targetId && b.spaceId === op.spaceId &&
        b.relayUrl === op.relayUrl)) throw new Error("Uplink host was re-enrolled");
    const host = await options.getHost(op.localHostId);
    if (binding && (binding.uplinkHostId !== op.targetId || binding.bindingRevision !== op.bindingRevision ||
        (host && targetSignature(binding.boundTarget) !== targetSignature(host)))) {
      throw new Error("Stale Uplink operation");
    }
    return { space, binding, host };
  }

  async function removeLocalBinding(binding: HostBinding) {
    const host = await options.getHost(binding.localHostId);
    if (bindingRegistry.getRevision(binding.localHostId) !== binding.bindingRevision ||
        (host && targetSignature(host) !== targetSignature(binding.boundTarget))) throw new Error("Stale Uplink binding");
    if (host && isSyntheticUplinkAddress(host.address)) {
      await removeUplinkKnownHosts({ ...host, uplinkHostId: binding.uplinkHostId, sshPath: options.sshPath,
        knownHostsPath: options.knownHostsPath });
      if (bindingRegistry.getRevision(host.id) !== binding.bindingRevision) throw new Error("Stale Uplink operation");
      await options.removeHost(host.id);
      options.invalidateHost(host.id, binding.bindingRevision);
      await options.hostsChanged();
    }
    if (!await store.removeBinding(binding.localHostId, binding.bindingRevision)) throw new Error("Stale Uplink operation");
  }

  async function finishPending(op: PendingUplinkOp) {
    if (op.opType === "revoke-client") return;
    const { space, binding } = await pendingTarget(op);
    // Both a successful DELETE and a reconciled lost reply must finish the
    // signed removal before the operation journal can be cleared.
    if (op.opType === "decommission-host") await roster.removeDecommissionedHost(space, op.targetId);
    if (binding) await removeLocalBinding(binding);
  }

  const orchestrator = new UplinkOrchestrator({
    store, profile, helper, onboarding, resolvePaths: () => paths, resolveProxy,
    directAddress: {
      getHost: options.getHost, saveHost: options.saveHost, hostsChanged: options.hostsChanged,
      invalidateHost: options.invalidateHost, closeHost: options.closeHost, isLocalHost: options.isLocalHost,
      sshPath: options.sshPath, knownHostsPath: options.knownHostsPath, hostKeys: (binding) => roster.hostKeys(binding),
    },
    closeDirectMaster: options.closeDirectMaster, healthIntervalMs: 0,
    async executePendingOp(op) {
      const { space, host, binding } = await pendingTarget(op);
      if (op.opType === "revoke-client") return client.deleteClient(space, op.targetId);
      if (op.opType === "decommission-host") {
        if (host && binding) await onboarding.decommissionHost(host, binding);
        else await client.deleteHost(space, op.targetId);
      } else {
        if (!binding || !host || !op.clientPubKey || op.clientPubKey !== await client.clientPublicKey(space)) {
          throw new Error("Cannot verify the Uplink client grant");
        }
        await onboarding.revokeThisDevice(host, binding, op.clientPubKey);
      }
      // The remote mutation succeeded. Retry local cleanup via reconciliation
      // if the disk is full or a local observer fails.
      await finishPending(op).catch(() => { throw new Error("OutcomeUnknown"); });
    },
    async reconcilePendingOp(op) {
      const { space, host, binding } = await pendingTarget(op);
      if (op.opType === "revoke-remote-client") {
        if (!host || !binding || !op.clientPubKey || op.clientPubKey !== await client.clientPublicKey(space)) return "unknown";
        if (await onboarding.hasGrant(host, binding, op.clientPubKey)) return "not-started";
      } else if (!await client.revoked(space, op)) return "not-started";
      await finishPending(op);
      return "completed";
    },
  });
  const watcher = new UpWatcher(options, store, client, onboarding, orchestrator, roster, available);
  function syncNames() {
    if (available()) void roster.syncHostDisplayNames().catch(() => {});
  }
  function resumeWork() {
    if (!available()) return;
    void watcher.resume().catch(() => {});
    void roster.resume().catch(() => {});
    syncNames();
    scheduleHostFiles();
    void orchestrator.onCredentialsAvailable().catch(() => {});
  }
  resumeWork();
  // No daemon is started for profiles without active work.
  const heartbeat = installed ? setInterval(() => {
    if (available() && helper.started) void orchestrator.checkHelperHealth().catch(() => undefined);
    if (available()) void orchestrator.processPendingOps().catch(() => undefined);
  }, 15_000) : undefined;
  heartbeat?.unref();
  const stopNetworkObserver = process.platform === "darwin" && !testing ? observeNetworkChanges(() => {
    if (available()) void orchestrator.onNetworkChanged().catch(() => undefined);
    options.checkRemoteHealth?.();
    options.onNetworkChanged?.();
  }) : undefined;

  registerUplinkIpc<HostRecord>({
    summarySyncStatus: (binding) => summaryProvider?.status(binding) ?? (binding.summarySyncEnabled ? "waiting" : "off"),
    summarySyncChanged: (id) => summaryProvider?.schedule(id),
    roster, appleKeychain: options.appleKeychain ?? new AppleICloudKeychain({ packaged: app.isPackaged && !testing }),
    ipcMain, store, isTrustedSender: options.isTrustedSender, getHost: options.getHost, isLocalHost: options.isLocalHost,
    async registerSpace(config, key) {
      const current = await store.getSpace();
      const same = current && current.spaceId === config.spaceId && origin(current) === origin(config);
      // Re-entering a Space key is not a request to rotate the enrolled Mac's identity.
      // Only a missing item permits re-enrollment. Keychain read failures must propagate.
      if (!config.enabled || (same && current.clientId && (!key || await client.hasCredentials(current)))) {
        return same ? { clientId: current.clientId, enrolledAt: current.enrolledAt } : {};
      }
      if (!key || !installed) throw new Error("Uplink enrollment unavailable");
      return client.enroll(config, key);
    },
    testSpace: (config) => testing ? Promise.resolve({ ok: false }) : client.test(config),
    upCreateCommand: (input) => {
      if (!app.isPackaged && !installed && !testing && process.platform === "darwin") {
        throw new Error("Missing build/runtime/bin/elo-uplink. Run npm run build:rust-binaries and node scripts/uplink/build-uplink.mjs.");
      }
      return watcher.create(input);
    },
    upListTickets: () => watcher.list(),
    upPollTicket: (id) => watcher.poll(id),
    upCancelTicket: (id) => watcher.cancel(id),
    getClientPublicKey: (space) => {
      if (!available()) throw new Error("Uplink unavailable");
      return client.clientPublicKey(space);
    },
    async getRuntimeState(host, binding) {
      const state = orchestrator.getState(host.id);
      if (!binding) return state;
      const status = { ...state, bindingValid: true, capabilities: binding.capabilities, routePolicy: binding.routePolicy };
      if (available() && binding.routePolicy !== "ssh-only") {
        try {
          status.relayHostOnline = await helper.presence(binding, AbortSignal.timeout(3000));
        } catch (error) {
          status.relayHostOnline = false;
          status.identityConflict = error instanceof Error && /identity_conflict|revoked/u.test(error.message);
        }
        if (!status.relayHostOnline && status.activeRoute === "uplink") {
          status.activeRoute = "none";
          status.routeStatus = status.identityConflict ? "blocked" : "offline";
        }
      }
      return status;
    },
    async confirmDecommission(host, binding) {
      const answer = await dialog.showMessageBox({
        type: "warning", buttons: ["取消", "彻底退役"], defaultId: 0, cancelId: 0, noLink: true,
        message: `彻底退役主机「${host.displayName}」？`,
        detail: (isSyntheticUplinkAddress(host.address)
          ? "将注销中继主机并移除本机记录，远端服务将停止，远端文件和 SSH 公钥会保留。"
          : "将停止并卸载远端 Uplink 服务，删除中继主机记录。") +
          `此操作将影响 Space「${binding.spaceId}」内的所有 Mac，所有设备都将失去该主机的中继连接。`,
      });
      return answer.response === 1;
    },
    orchestrator: {
      onRoutePolicyChanged: (binding) => orchestrator.onRoutePolicyChanged(binding),
      attachDirectAddress: (input) => orchestrator.attachDirectAddress(input),
      enableHost: async (host) => {
        if (!available()) throw new Error("Uplink unavailable");
        const space = await store.getSpace();
        if (!space?.clientId) throw new Error("Uplink Space is not configured");
        const result = await orchestrator.enableHost(host);
        await roster.publishDiscoveredHost({ ...space, clientId: space.clientId }, result.binding);
        return result;
      },
      upgradeHost: (host, binding) => onboarding.upgradeHost(host, binding),
      deployRemoteCore: async (host, binding, input) => {
        const resources = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), "build", "runtime");
        const deployer = new UplinkCoreDeployer({
          connect: () => onboarding.coreRemote(host, binding),
          artifactDirs: [join(resources, "core"), resources, join(app.getAppPath(), "out", "core")],
          getSnapshot: options.getSnapshot, getProjects: options.getProjects,
        });
        const result = await deployer.deployRemoteCore(host.id, input);
        if (result.socketReady) scheduleHostFiles(host.id);
        return result;
      },
      revokeThisDevice: (host, binding, key) => onboarding.revokeThisDevice(host, binding, key),
      decommissionHost: (host, binding) => onboarding.decommissionHost(host, binding),
      runPendingOp: (op) => orchestrator.runPendingOp(op),
    },
  });

  const route = (resolve: typeof orchestrator.resolveRoute) => async (host: HostRecord) => {
    if (closingHost.getStore() !== host.id && isSyntheticUplinkAddress(host.address) && !available()) {
      throw new Error("Synthetic Uplink host unavailable");
    }
    if (disposed || !installed || closingHost.getStore() === host.id || options.isLocalHost(host)) return undefined;
    if (loadError) throw loadError; // An unreadable uplink-only policy must not silently become direct.
    if (!enabled) return undefined;
    if (orchestrator.helperEpoch && helper.currentEpoch !== orchestrator.helperEpoch &&
        bindingRegistry.getRevision(host.id) && (await store.getBinding(host.id))?.routePolicy === "uplink-only") {
      await orchestrator.checkHelperHealth();
    }
    return resolve(host);
  };
  return {
    store, bindingRegistry, orchestrator, roster,
    scheduleHostTasks: () => projections.schedule(),
    connectActivity(services: SessionMetaServices, settings: SummaryProviderSettings) {
      summaryProvider = new HostSummaryProviderSync(transport, settings);
      sessionMeta = new HostSessionMetaSync(transport, services);
      const snapshot = options.getSnapshot?.();
      if (snapshot) observeHostSessions(snapshot);
    },
    observeHostSessions,
    scheduleSummaryProvider: () => summaryProvider?.schedule(),
    scheduleSessionMeta: (hostId?: string) => sessionMeta?.schedule(hostId),
    prepareSessionMeta: async (sessionId: string, conversationId?: string, eventId?: string) => {
      await sessionMeta?.prepare(sessionId, conversationId, eventId).catch(() => undefined);
    },
    resolveRoute: route(orchestrator.resolveRoute),
    resolveTerminalRoute: route(orchestrator.resolveTerminalRoute),
    async onHostEdited(previous: HostRecord | undefined, saved: HostRecord) {
      await handleHostEditedForUplink(previous, saved, store, bindingRegistry, [options.invalidateHost]);
      syncNames();
    },
    onHostRemoved: (host: HostRecord) => handleHostRemovedLocallyForUplink(host, store, bindingRegistry),
    async onSystemResume() {
      options.checkRemoteHealth?.();
      if (available()) await orchestrator.onWake().catch(() => undefined);
      resumeWork();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearInterval(heartbeat);
      stopNetworkObserver?.();
      watcher.stop();
      projections.dispose();
      sessionMeta?.dispose();
      summaryProvider?.dispose();
      roster.dispose();
      orchestrator.dispose();
      onboarding.dispose();
      helper.dispose();
      for (const channel of [...Object.values(tailscaleChannels), ...Object.values(uplinkChannels)]) ipcMain.removeHandler(channel);
    },
  };
}
