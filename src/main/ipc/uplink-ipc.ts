import { isIP } from "node:net";
import type { IpcMain, IpcMainInvokeEvent } from "electron";
import { z } from "zod";
import type { HostRecord } from "../../shared/contracts";
import { tailscaleChannels, uplinkChannels } from "../../shared/uplink/channels";
import { parseUplinkPairingUri } from "../../shared/uplink/pairing-uri";
import {
  isSyntheticUplinkAddress,
  isValidUplinkHostId,
  type HostBinding,
  type HostSummarySyncStatus,
  type HostUplinkRuntimeState,
  type PendingUplinkOp,
  type UplinkAttachDirectAddressInput,
  type UplinkCreateUpCommandInput,
  type UplinkCreateUpCommandResult,
  type UplinkDeployCoreOptions,
  type UplinkDeployCoreResult,
  type UplinkUpTicketSummary,
  type UplinkSpaceConfig,
  type UplinkSaveRecoveryKitResult,
} from "../../shared/uplink/contracts";
import type { AppleICloudKeychain } from "../hosts/apple-icloud-keychain";
import { type HostBindingRegistry, type HostTarget, targetSignature } from "../hosts/host-binding";
import { HostStore } from "../hosts/host-store";
import type { HostUplinkStore } from "../hosts/host-uplink-store";
import { isDirectAddress } from "../hosts/known-hosts-writer";
import { validCoreRoot } from "../hosts/uplink-core-deployer";
import type { UplinkRosterManager } from "../hosts/uplink-roster-manager";
import { discoverTailscalePeers } from "../hosts/tailscale-discovery";

type MaybePromise<T> = T | Promise<T>;
type SpaceTestResult = { ok: boolean; latencyMs?: number; error?: string; uplinkV?: number; capabilities?: string[] };

export interface UplinkIpcDeps<Host extends HostTarget = HostTarget> {
  ipcMain: Pick<IpcMain, "handle">;
  /** Check the main window's WebContents and trusted entry document. */
  isTrustedSender(event: IpcMainInvokeEvent): boolean;
  store: HostUplinkStore;
  getHost(hostId: string): MaybePromise<Host | undefined>;
  isLocalHost(host: Host): boolean;
  getRuntimeState(host: Host, binding?: HostBinding): MaybePromise<HostUplinkRuntimeState | undefined>;
  summarySyncStatus?(binding: HostBinding): HostSummarySyncStatus;
  summarySyncChanged?(hostId: string): void;
  registerSpace(config: UplinkSpaceConfig, spaceKey?: string): Promise<Pick<UplinkSpaceConfig, "clientId" | "enrolledAt">>;
  testSpace(config: UplinkSpaceConfig, spaceKey?: string): Promise<SpaceTestResult>;
  upCreateCommand(input: UplinkCreateUpCommandInput): Promise<UplinkCreateUpCommandResult>;
  upListTickets(): Promise<UplinkUpTicketSummary[]>;
  upPollTicket(ticketId: string): Promise<UplinkUpTicketSummary>;
  upCancelTicket(ticketId: string): Promise<void>;
  appleKeychain: Pick<AppleICloudKeychain, "getStatus" | "saveRecoveryKit" | "getRecoveryKitBundle" | "deleteRecoveryKit">;
  roster: Pick<UplinkRosterManager,
    "getOwnerStatus" | "initSpaceOwner" | "exportRecoveryKit" | "acknowledgeRecoveryKit" | "syncRoster" | "revokeDevice" |
    "recoverOwner" | "createPairingSession" | "pollPairingSession" | "cancelPairingSession" | "acceptPairingUri">;
  getClientPublicKey(space: UplinkSpaceConfig): MaybePromise<string>;
  /** Main-owned second confirmation must warn that all devices in the Space are affected. */
  confirmDecommission(host: Host, binding: HostBinding): MaybePromise<boolean>;
  orchestrator: {
    onRoutePolicyChanged(binding: HostBinding): void;
    attachDirectAddress(input: UplinkAttachDirectAddressInput): Promise<HostBinding>;
    enableHost(host: Host): Promise<unknown>;
    upgradeHost(host: Host, binding: HostBinding): Promise<unknown>;
    deployRemoteCore(host: Host, binding: HostBinding, options: UplinkDeployCoreOptions): Promise<UplinkDeployCoreResult>;
    /** SSH revoke only this profile's public key. */
    revokeThisDevice(host: Host, binding: HostBinding, clientPubKey: string): Promise<void>;
    /** Stop and uninstall the service, then delete this binding's platform host. */
    decommissionHost(host: Host, binding: HostBinding): Promise<void>;
    runPendingOp?(op: PendingUplinkOp): Promise<void>;
  };
}

const hostRequest = z.strictObject({ hostId: z.string().min(1).max(256).regex(/^[^\s\0]+$/u) });
const deployCoreRequest = hostRequest.extend({
  enableHooks: z.boolean().optional(),
  roots: z.array(z.string().refine(validCoreRoot)).min(1).max(64).optional(),
});
const policyRequest = hostRequest.extend({ routePolicy: z.enum(["auto", "ssh-only", "uplink-only"]) });
const summarySyncRequest = hostRequest.extend({ enabled: z.boolean() });
const ticketRequest = z.strictObject({ ticketId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u) });
const createRequest = z.strictObject({
  autoSshKey: z.boolean().optional(),
  withCore: z.boolean().optional(),
  customCaCertPath: z.string().min(1).max(4096).regex(/^[^\x00-\x1f\x7f\u2028\u2029]+$/u).optional(),
  sshPort: z.int().min(1).max(65535).optional(),
});
const spaceFields = {
  relayUrl: z.string().regex(/^(?:https|wss):\/\/[^/@?#\\\s]+(?:\/[^?#\\\s]*)?$/i).refine(
    (url) => !/[\x00-\x1f\x7f]/u.test(url) && URL.canParse(url),
  ),
  spaceId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  fingerprint: z.string().regex(/^[a-fA-F0-9]{64}$/).optional(),
  customCaCertPath: z.string().min(1).regex(/^[^\0\r\n\u2028\u2029]+$/u).optional(),
  bypassSystemProxy: z.boolean().default(false),
  enabled: z.boolean().default(true),
};
const publicSpace = z.object({
  ...spaceFields,
  clientId: z.string().min(1).optional(),
  enrolledAt: z.string().min(1).optional(),
});
const spaceRequest = z.strictObject({
  ...spaceFields,
  spaceKey: z.string().regex(/^[^\s\0]*$/u).optional().transform((value) => value || undefined),
});
const sessionRequest = z.strictObject({ sessionId: ticketRequest.shape.ticketId });
const deviceName = z.string().trim().min(1).max(128).regex(/^[^\x00-\x1f\x7f]+$/u)
  .refine((s) => Buffer.byteLength(s) <= 128).optional();
const createSessionRequest = z.strictObject({
  deviceType: z.enum(["macos", "ios"]), deviceName,
  allowedTargets: z.array(z.enum(["core", "ssh"])).min(1).max(2).refine((v) => new Set(v).size === v.length).optional(),
  mobileScope: z.enum(["full-control", "read-only", "terminal-only"]).optional(),
  hostScope: z.array(ticketRequest.shape.ticketId).max(4096).optional(),
});
const acceptRequest = z.strictObject({
  pairingUri: z.string().min(1).max(8192), deviceName,
  bypassSystemProxy: z.boolean().optional(), customCaCertPath: createRequest.shape.customCaCertPath,
});
const recoveryRequest = z.strictObject({
  recoveryCode: z.string().min(1).max(8192), relayUrl: spaceFields.relayUrl.optional(),
  spaceId: spaceFields.spaceId.optional(), rootEpoch: z.int().positive().optional(),
  fingerprint: spaceFields.fingerprint, spaceKey: spaceRequest.shape.spaceKey,
});
const appleKitRequest = z.strictObject({ spaceId: spaceFields.spaceId });
const appleRecoveryRequest = appleKitRequest.extend({ spaceKey: spaceRequest.shape.spaceKey });
const attachRequest = z.strictObject({
  localHostId: hostRequest.shape.hostId, address: z.string().trim().refine(isDirectAddress),
  sshPort: createRequest.shape.sshPort, routePolicy: policyRequest.shape.routePolicy.optional(),
});

function checkRelay(config: UplinkSpaceConfig): void {
  const url = new URL(config.relayUrl);
  if (url.username || url.password) throw new Error("Invalid relayUrl credentials");
  if (isIP(url.hostname.replace(/^\[|\]$/g, "")) && !config.fingerprint) {
    throw new Error("IP relay requires a SHA-256 fingerprint");
  }
}

function parseSpace(payload: unknown) {
  if (typeof payload === "string" || (payload && typeof payload === "object" && "pairingUri" in payload)) {
    const link = typeof payload === "string" ? { pairingUri: payload } : z.strictObject({
      pairingUri: z.string(), bypassSystemProxy: spaceFields.bypassSystemProxy,
      customCaCertPath: spaceFields.customCaCertPath, enabled: spaceFields.enabled,
    }).safeParse(payload).data;
    if (!link) throw new Error("Invalid Uplink pairing URI");
    const { pairingUri, ...settings } = link;
    const parsed = parseUplinkPairingUri(pairingUri);
    if (!parsed) throw new Error("Invalid Uplink pairing URI");
    const { name: _name, ...fields } = parsed;
    payload = { ...settings, ...fields };
  }
  const input = spaceRequest.safeParse(payload);
  if (!input.success) {
    // Never serialize a validation failure containing the raw registration request.
    throw new Error(`Invalid Uplink Space field: ${String(input.error.issues[0].path[0] ?? "request")}`);
  }
  const { spaceKey, ...config } = input.data;
  checkRelay(config);
  return { config, spaceKey };
}

function sameSpace(a: UplinkSpaceConfig, b: Pick<HostBinding, "spaceId" | "relayUrl">): boolean {
  return a.relayUrl === b.relayUrl && a.spaceId === b.spaceId;
}

// Return only known categories and a bounded status code, never an exception's text.
function spaceTestError(error: unknown): string {
  // Node fetch wraps network failures in TypeError.cause. Limit traversal and
  // never interpolate the host, request, or underlying error into a reply.
  for (let depth = 0; depth < 3 && error instanceof Error; depth++, error = error.cause) {
    const { message, code, name } = error as NodeJS.ErrnoException;
    if (message === "Relay TLS fingerprint mismatch") return "Relay TLS fingerprint mismatch";
    if (message === "Relay TLS handshake timed out" || code === "ERR_TLS_HANDSHAKE_TIMEOUT") {
      return "Relay TLS handshake timed out";
    }
    const status = /^Uplink HTTP ([1-5]\d{2})$/u.exec(message);
    if (status) return `Uplink HTTP ${status[1]}`;
    if (code === "ECONNREFUSED" || message === "net::ERR_CONNECTION_REFUSED") return "Relay connection refused";
    if (code === "ENOTFOUND" || code === "EAI_AGAIN" || message === "net::ERR_NAME_NOT_RESOLVED") {
      return "Relay DNS lookup failed";
    }
    if (name === "TimeoutError" || code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT" ||
        message === "net::ERR_TIMED_OUT" || message === "net::ERR_CONNECTION_TIMED_OUT") {
      return "Uplink Space test timed out";
    }
    if (name === "AbortError" || code === "ABORT_ERR" || message === "Relay TLS handshake aborted") {
      return "Uplink Space test cancelled or timed out";
    }
  }
  return "Uplink Space test failed";
}

export function registerUplinkIpc<Host extends HostTarget>(deps: UplinkIpcDeps<Host>): void {
  const { store, orchestrator, roster, appleKeychain } = deps;
  function handle(channel: string, invoke: (payload: unknown) => Promise<unknown>): void {
    deps.ipcMain.handle(channel, async (event, payload: unknown, ...extra: unknown[]) => {
      if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame || deps.isTrustedSender(event) !== true) {
        throw new Error("Untrusted Uplink IPC sender");
      }
      if (extra.length) throw new Error("Unexpected Uplink IPC arguments");
      return invoke(payload);
    });
  }

  async function getSpace(): Promise<UplinkSpaceConfig | undefined> {
    const space = publicSpace.optional().parse(await store.getSpace());
    if (space) checkRelay(space);
    return space;
  }

  handle(tailscaleChannels.discover, () => discoverTailscalePeers());
  for (const [channel, action] of [
    [uplinkChannels.rosterGetStatus, () => roster.getOwnerStatus()],
    [uplinkChannels.rosterInitOwner, () => roster.initSpaceOwner()],
    [uplinkChannels.rosterExportRecoveryKit, () => roster.exportRecoveryKit()],
    [uplinkChannels.rosterAppleKeychainStatus, () => appleKeychain.getStatus()],
    [uplinkChannels.rosterSaveRecoveryKitToAppleKeychain, async (): Promise<UplinkSaveRecoveryKitResult> => {
      const saved = appleKeychain.saveRecoveryKit(await roster.exportRecoveryKit());
      const ownerStatus = await roster.acknowledgeRecoveryKit(saved);
      return { ownerStatus, keychainStatus: appleKeychain.getStatus() };
    }],
    [uplinkChannels.rosterAckRecoveryKit, () => roster.acknowledgeRecoveryKit()],
    [uplinkChannels.rosterSync, () => roster.syncRoster()],
  ] as const) {
    handle(channel, async (payload) => {
      z.undefined().parse(payload);
      return action();
    });
  }
  handle(uplinkChannels.rosterRecoverOwnerFromAppleKeychain, async (payload) => {
    const input = appleRecoveryRequest.safeParse(payload);
    if (!input.success) throw new Error("Invalid Apple Keychain recovery request");
    const bundle = appleKeychain.getRecoveryKitBundle(input.data.spaceId);
    return roster.recoverOwner({ recoveryCode: JSON.stringify(bundle), spaceKey: input.data.spaceKey });
  });
  handle(uplinkChannels.rosterDeleteRecoveryKitFromAppleKeychain, async (payload) => {
    const input = appleKitRequest.safeParse(payload);
    if (!input.success) throw new Error("Invalid Apple Keychain deletion request");
    return appleKeychain.deleteRecoveryKit(input.data.spaceId);
  });
  handle(uplinkChannels.rosterRevokeDevice, async (payload) =>
    roster.revokeDevice(z.strictObject({ clientId: ticketRequest.shape.ticketId }).parse(payload).clientId));
  handle(uplinkChannels.rosterRecoverOwner, async (payload) => {
    const input = recoveryRequest.safeParse(payload);
    if (!input.success) throw new Error("Invalid Uplink recovery request");
    return roster.recoverOwner(input.data);
  });
  handle(uplinkChannels.pairCreateSession, async (payload) => roster.createPairingSession(createSessionRequest.parse(payload)));
  handle(uplinkChannels.pairPollSession, async (payload) => roster.pollPairingSession(sessionRequest.parse(payload).sessionId));
  handle(uplinkChannels.pairCancelSession, async (payload) => {
    await roster.cancelPairingSession(sessionRequest.parse(payload).sessionId);
    return { ok: true };
  });
  handle(uplinkChannels.pairAcceptUri, async (payload) => {
    const input = acceptRequest.safeParse(payload);
    if (!input.success) throw new Error("Invalid Uplink pairing request");
    return roster.acceptPairingUri(input.data);
  });
  handle(uplinkChannels.upCreateCommand, async (payload) =>
    deps.upCreateCommand(createRequest.parse(payload === undefined ? {} : payload)));
  handle(uplinkChannels.upListTickets, async (payload) => {
    z.undefined().parse(payload);
    return deps.upListTickets();
  });
  handle(uplinkChannels.upPollTicket, async (payload) => deps.upPollTicket(ticketRequest.parse(payload).ticketId));
  handle(uplinkChannels.upCancelTicket, async (payload) => {
    await deps.upCancelTicket(ticketRequest.parse(payload).ticketId);
    return { ok: true };
  });
  handle(uplinkChannels.getSpace, getSpace);
  handle(uplinkChannels.saveSpace, async (payload) => {
    const { config, spaceKey } = parseSpace(payload);
    let registration;
    try {
      registration = await deps.registerSpace(config, spaceKey);
    } catch {
      throw new Error("Uplink Space registration failed");
    }
    const { clientId, enrolledAt } = registration;
    const space = publicSpace.parse({ ...config, clientId, enrolledAt });
    await store.saveSpace(space);
    return space;
  });
  handle(uplinkChannels.testSpace, async (payload): Promise<SpaceTestResult> => {
    const { config, spaceKey } = payload === undefined
      ? { config: await getSpace(), spaceKey: undefined }
      : parseSpace(payload);
    if (!config) return { ok: false, error: "Uplink Space is not configured" };
    try {
      const { ok, latencyMs, error, uplinkV, capabilities } = await deps.testSpace(config, spaceKey);
      return { ok, latencyMs, uplinkV, capabilities, error: spaceKey ? error?.replaceAll(spaceKey, "[redacted]") : error };
    } catch (error) {
      const message = spaceTestError(error);
      return { ok: false, error: spaceKey ? message.replaceAll(spaceKey, "[redacted]") : message };
    }
  });

  async function getHost(hostId: string): Promise<Host> {
    const host = await deps.getHost(hostId);
    if (!host || host.id !== hostId) throw new Error("Unknown hostId");
    return host;
  }

  handle(uplinkChannels.hostStatus, async (payload) => {
    const host = await getHost(hostRequest.parse(payload).hostId);
    const resolved = await store.resolveValidBinding(host);
    const { space, operations } = await store.read();
    const binding = resolved.valid && store.registry.getRevision(host.id) === resolved.binding.bindingRevision
      ? resolved.binding : undefined;
    const operation = operations.filter((op) =>
      op.localHostId === host.id && targetSignature(op.target) === targetSignature(host) && space && sameSpace(space, op),
    ).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
    const runtime = await deps.getRuntimeState(host, binding);
    const summarySyncStatus = binding && deps.summarySyncStatus?.(binding);
    return { spaceConfigured: !!space?.enabled, binding, runtime, operation, ...(summarySyncStatus && { summarySyncStatus }) };
  });

  const busy = new Set<string>();
  async function withRemoteHost<T>(hostId: string, action: (host: Host) => Promise<T>): Promise<T> {
    if (busy.has(hostId)) throw new Error("Uplink host operation already in progress");
    busy.add(hostId);
    try {
      const host = await getHost(hostId);
      if (deps.isLocalHost(host)) throw new Error("Uplink requires a remote host");
      return await action(host);
    } finally {
      busy.delete(hostId);
    }
  }

  async function requireBinding(host: Host): Promise<HostBinding> {
    const result = await store.resolveValidBinding(host);
    if (!result.valid || store.registry.getRevision(host.id) !== result.binding.bindingRevision ||
        !isValidUplinkHostId(result.binding.uplinkHostId)) throw new Error("No valid Uplink binding");
    return result.binding;
  }

  handle(uplinkChannels.hostAttachDirectAddress, async (payload) => {
    const input = attachRequest.parse(payload);
    let saved: HostBinding | undefined;
    await withRemoteHost(input.localHostId, async (host) => {
      if (!isSyntheticUplinkAddress(host.address)) throw new Error("Expected synthetic Uplink host");
      await requireBinding(host);
      saved = await orchestrator.attachDirectAddress(input);
    });
    return saved;
  });
  handle(uplinkChannels.hostEnable, async (payload) => {
    await withRemoteHost(hostRequest.parse(payload).hostId, async (host) => {
      if (!(await getSpace())?.enabled) throw new Error("Uplink Space is not configured");
      if (isSyntheticUplinkAddress(host.address)) throw new Error("Use a new up command to re-enroll this host");
      await orchestrator.enableHost(host);
    });
  });
  handle(uplinkChannels.hostSetPolicy, async (payload) => {
    const { hostId, routePolicy } = policyRequest.parse(payload);
    await withRemoteHost(hostId, async (host) => {
      if (isSyntheticUplinkAddress(host.address) && routePolicy !== "uplink-only") {
        throw new Error("Synthetic hosts require uplink-only routing");
      }
      const binding = await requireBinding(host);
      if (binding.routePolicy === routePolicy) return;
      const saved = await store.saveBinding({ ...binding, routePolicy });
      orchestrator.onRoutePolicyChanged(saved);
    });
  });
  handle(uplinkChannels.hostSetSummarySync, async (payload) => {
    const input = summarySyncRequest.safeParse(payload);
    if (!input.success) throw new Error("Invalid summary sync request");
    const { hostId, enabled } = input.data;
    await withRemoteHost(hostId, async (host) => {
      await store.setSummarySync(await requireBinding(host), enabled);
      deps.summarySyncChanged?.(hostId);
    });
  });
  handle(uplinkChannels.hostSummarySyncStatus, async (payload) => {
    const host = await getHost(hostRequest.parse(payload).hostId);
    const binding = await requireBinding(host);
    return deps.summarySyncStatus?.(binding) ?? "off";
  });
  handle(uplinkChannels.hostUpgrade, async (payload) => {
    await withRemoteHost(hostRequest.parse(payload).hostId, async (host) => {
      await orchestrator.upgradeHost(host, await requireBinding(host));
    });
  });
  handle(uplinkChannels.hostDeployCore, async (payload) => {
    const input = deployCoreRequest.safeParse(payload);
    if (!input.success) throw new Error("Invalid Core deployment request");
    const { hostId, ...options } = input.data;
    return withRemoteHost(hostId, async (host) => {
      const binding = await requireBinding(host);
      const space = await getSpace();
      if (!space?.enabled || !sameSpace(space, binding)) throw new Error("Uplink Space mismatch");
      return orchestrator.deployRemoteCore(host, binding, options);
    });
  });

  async function revoke(host: Host, opType: "revoke-remote-client" | "decommission-host"): Promise<void> {
    const binding = await requireBinding(host);
    const space = await getSpace();
    if (!space || !sameSpace(space, binding)) throw new Error("Uplink Space mismatch");
    let clientPubKey: string | undefined;
    if (opType === "decommission-host") {
      if (await deps.confirmDecommission(host, binding) !== true) throw new Error("Decommission cancelled");
    } else {
      clientPubKey = await deps.getClientPublicKey(space);
      if (!clientPubKey) throw new Error("Missing Uplink client public key");
    }

    // The confirmation dialog or keychain may have been open across an edit or re-enrollment.
    const currentSpace = await getSpace();
    if (!currentSpace || !sameSpace(currentSpace, binding) || currentSpace.clientId !== space.clientId) {
      throw new Error("Uplink Space changed");
    }
    const current = await getHost(host.id);
    const latest = await requireBinding(current);
    if (deps.isLocalHost(current) || latest.bindingId !== binding.bindingId ||
        latest.bindingRevision !== binding.bindingRevision) throw new Error("Uplink binding changed");
    const now = new Date().toISOString();
    const op: PendingUplinkOp = {
      // The store deduplicates opId. A manual retry must settle the original journal entry.
      opId: `${opType}:${binding.bindingId}:${binding.bindingRevision}`,
      opType, relayUrl: binding.relayUrl, spaceId: binding.spaceId,
      targetId: binding.uplinkHostId, localHostId: host.id, bindingRevision: binding.bindingRevision,
      clientPubKey, status: "pending", retryCount: 0, createdAt: now, updatedAt: now,
    };
    await store.enqueuePendingOp(op);
    if (orchestrator.runPendingOp) return orchestrator.runPendingOp(op);
    if (!await store.markPendingOpStatus(op.opId, "in-progress")) throw new Error("Stale Uplink operation");
    try {
      if (store.registry.getRevision(host.id) !== binding.bindingRevision) throw new Error("Uplink binding changed");
      if (opType === "decommission-host") await orchestrator.decommissionHost(current, binding);
      else await orchestrator.revokeThisDevice(current, binding, clientPubKey!);
      await store.removeBinding(host.id, binding.bindingRevision);
      if (!await store.completePendingOp(op.opId, binding.bindingRevision)) throw new Error("Stale Uplink operation");
    } catch {
      const message = `Uplink ${opType} failed`;
      await store.markPendingOpStatus(op.opId, "failed", message);
      throw new Error(message);
    }
  }

  handle(uplinkChannels.hostRevokeThisDevice, async (payload) =>
    withRemoteHost(hostRequest.parse(payload).hostId, (host) => revoke(host, "revoke-remote-client")));
  handle(uplinkChannels.hostDecommission, async (payload) =>
    withRemoteHost(hostRequest.parse(payload).hostId, (host) => revoke(host, "decommission-host")));
}

type InvalidateCallback = (hostId: string, oldRevision: number) => MaybePromise<void>;

function checkSyntheticEdit(previous: HostTarget | undefined, next: HostTarget) {
  if ((previous && isSyntheticUplinkAddress(previous.address)) || isSyntheticUplinkAddress(next.address)) {
    if (previous?.address !== next.address || previous.sshPort !== next.sshPort || previous.username !== next.username) {
      throw new Error("Synthetic Uplink address, SSH port and username are managed by up and cannot be edited");
    }
  }
}

// register-ipc invokes onHostEdited *after* persistence. Guard its actual save boundary too.
export class UplinkHostStore extends HostStore {
  override async save(host: HostRecord) {
    checkSyntheticEdit(await this.get(host.id), host);
    return super.save(host);
  }

  saveVerifiedHost(host: HostRecord) {
    return super.save(host);
  }
}

// Guard delayed host events against a newer target. The store advances the shared
// registry on unbind, but direct-only hosts can also own live resource handles.
async function unbindLocally(host: HostTarget, store: HostUplinkStore, registry: HostBindingRegistry) {
  const previous = await store.resolveValidBinding(host);
  if (!previous.valid && previous.reason === "target-changed") return;
  const revision = previous.valid ? previous.binding.bindingRevision : registry.getRevision(host.id);
  if (previous.valid && !await store.removeBinding(host.id, revision)) return;
  if (registry.getRevision(host.id) === revision) registry.bumpRevision(host.id);
  return revision;
}

export async function handleHostEditedForUplink(
  previousHost: HostTarget | undefined,
  savedHost: HostTarget,
  store: HostUplinkStore,
  bindingRegistry: HostBindingRegistry,
  invalidateCallbacks: readonly InvalidateCallback[],
): Promise<void> {
  checkSyntheticEdit(previousHost, savedHost);
  if (!previousHost || targetSignature(previousHost) === targetSignature(savedHost)) return;
  if (previousHost.id !== savedHost.id) throw new Error("Host identity mismatch");
  const oldRevision = await unbindLocally(previousHost, store, bindingRegistry);
  if (oldRevision === undefined) return;
  bindingRegistry.observeTarget(savedHost);
  await Promise.all(invalidateCallbacks.map(async (invalidate) => invalidate(savedHost.id, oldRevision)));
}

/** C4 action 1 has no platform dependency. The caller removes the hosts.json record. */
export async function handleHostRemovedLocallyForUplink(
  host: HostTarget,
  store: HostUplinkStore,
  bindingRegistry: HostBindingRegistry,
): Promise<void> {
  await unbindLocally(host, store, bindingRegistry);
}
