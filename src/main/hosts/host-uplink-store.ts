import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import { isValidUplinkHostId } from "../../shared/uplink/contracts";
import type {
  HostBinding,
  PendingUplinkOp,
  UplinkOnboardingOperation,
  UplinkSpaceConfig,
} from "../../shared/uplink/contracts";
import { type HostBindingRegistry, type HostTarget, mainHostBindings, targetSignature } from "./host-binding";

// The v2 Go relay currently issues 16 random bytes in hex. Preserve the exact
// wire ID for Noise and DELETE, while exposing a valid, reversible desktop ID.
export function desktopId(id: string): string {
  if (/^[a-f0-9]{32}$/u.test(id)) return `host_v2hex${id}`;
  if (!isValidUplinkHostId(id) || wireId(id) !== id) throw new Error("Invalid Uplink host ID");
  return id;
}
export function wireId(id: string): string {
  return id.replace(/^host_v2hex([a-f0-9]{32})$/u, "$1");
}

// Main retains only the verified public keys. Older 1.5A files have no such field.
export type StoredHostBinding = HostBinding & { sshHostKeys?: string[] };

const id = z.string().min(1);
const counter = z.int().nonnegative();
const port = z.int().min(1).max(65535);
const target = z.object({ address: id, sshPort: port, username: id });
const relay = { relayUrl: id, spaceId: id };
const spaceSchema: z.ZodType<UplinkSpaceConfig> = z.object({
  ...relay,
  clientId: id.optional(),
  fingerprint: z.string().optional(),
  bypassSystemProxy: z.boolean(),
  customCaCertPath: z.string().optional(),
  enabled: z.boolean(),
  enrolledAt: z.string().optional(),
});
const bindingSchema: z.ZodType<StoredHostBinding> = z.object({
  ...relay,
  bindingId: id,
  bindingRevision: counter,
  localHostId: id,
  boundTarget: target,
  uplinkHostId: id,
  noisePubKey: id,
  fingerprint: z.string().optional(),
  sshLoopbackPort: port,
  sshHostKeys: z.array(id).optional(),
  routePolicy: z.enum(["auto", "ssh-only", "uplink-only"]),
  summarySyncEnabled: z.boolean().optional(),
  enrolledAt: z.string(),
  lastSeenAt: z.string().optional(),
  capabilities: z.object({
    checkedAt: z.string(),
    controlOnline: z.boolean(),
    sshLogin: z.boolean(),
    remoteExec: z.boolean(),
    interactiveTerminal: z.boolean(),
    daemonSocketForward: z.boolean(),
    previewForward: z.boolean(),
    autopilotReverseForward: z.boolean(),
    persistence: z.enum(["systemd-linger", "systemd-no-linger", "launchd", "ephemeral-nohup", "unknown"]),
    warnings: z.array(z.string()),
  }).optional(),
});
const stages = [
  "preflight", "staged", "identity-persisted", "registered", "authorized",
  "service-started", "control-online", "ssh-verified", "committed", "failed",
] as const;
const operationSchema: z.ZodType<UplinkOnboardingOperation> = z.object({
  ...relay,
  operationId: id,
  localHostId: id,
  target,
  stage: z.enum(stages),
  uplinkHostId: id.optional(),
  noisePubKey: id.optional(),
  startedAt: z.string(),
  updatedAt: z.string(),
  lastError: z.string().optional(),
});
const pendingSchema: z.ZodType<PendingUplinkOp> = z.object({
  ...relay,
  opId: id,
  opType: z.enum(["revoke-client", "decommission-host", "revoke-remote-client"]),
  targetId: id,
  localHostId: id.optional(),
  bindingRevision: counter.optional(),
  clientPubKey: z.string().optional(),
  status: z.enum(["pending", "in-progress", "failed"]),
  retryCount: counter,
  createdAt: z.string(),
  updatedAt: z.string(),
  lastError: z.string().optional(),
}).refine((op) => op.localHostId ? op.bindingRevision !== undefined : op.opType === "revoke-client");

const payloadSchema = z.strictObject({
  schemaVersion: z.literal(1),
  revision: counter,
  space: spaceSchema.optional(),
  bindings: z.array(bindingSchema),
  operations: z.array(operationSchema),
  pendingOps: z.array(pendingSchema),
}).refine(({ bindings, operations, pendingOps }) =>
  new Set(bindings.map((b) => b.localHostId)).size === bindings.length &&
  new Set(bindings.map((b) => b.bindingId)).size === bindings.length &&
  new Set(operations.map((op) => op.operationId)).size === operations.length &&
  new Set(pendingOps.map((op) => op.opId)).size === pendingOps.length,
);

type Payload = z.infer<typeof payloadSchema>;
export type HostUplinkStoreFile = Payload & { checksum: string };
export type BindingResolution =
  | { valid: true; binding: HostBinding }
  | { valid: false; reason: "not-bound" }
  | { valid: false; reason: "target-changed"; binding: HostBinding };

export class HostUplinkStoreCorruptionError extends Error {
  constructor() {
    super("Cannot recover host-uplinks.json or its backup. Restore the Uplink configuration before connecting.");
    this.name = "HostUplinkStoreCorruptionError";
  }
}

function checksum(payload: Payload): string {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

function verify(source: string): Payload | undefined {
  try {
    const { checksum: stored, ...payload } = JSON.parse(source);
    if (stored !== checksum(payload)) return undefined;
    return payloadSchema.parse(payload);
  } catch {
    return undefined;
  }
}

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function atomicWrite(path: string, contents: string): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, contents, { mode: 0o600, flag: "wx", flush: true });
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

type Relay = Pick<UplinkSpaceConfig, "relayUrl" | "spaceId">;

function sameRelay(a: Relay, b: Relay): boolean {
  return a.relayUrl === b.relayUrl && a.spaceId === b.spaceId;
}

function canResume(previous: UplinkOnboardingOperation, next: UplinkOnboardingOperation): boolean {
  if (previous.localHostId !== next.localHostId || !sameRelay(previous, next) ||
      targetSignature(previous.target) !== targetSignature(next.target)) return false;
  if (previous.stage === next.stage) return true;
  if (previous.stage === "committed") return false;
  if (next.stage === "failed") return true;
  if (previous.stage === "failed") return next.stage !== "committed";
  // An already registered instance only needs this client's authorization.
  if (previous.stage === "preflight" && next.stage === "authorized") return true;
  return stages.indexOf(next.stage) === stages.indexOf(previous.stage) + 1;
}

/** Main is the only writer. Serialize the entire read/validate/backup/replace transaction. */
export class HostUplinkStore {
  private static readonly queues = new Map<string, Promise<void>>();
  private readonly path: string;
  private readonly marker: string;
  private cachedUplinkHostIds = new Map<string, string>();
  corruptedNotice?: string;

  constructor(userData: string, readonly registry: HostBindingRegistry = mainHostBindings) {
    this.path = resolve(userData, basename(userData) === "host-uplinks.json" ? "" : "host-uplinks.json");
    this.marker = join(dirname(this.path), "host-uplinks.initialized");
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const queues = HostUplinkStore.queues;
    const result = (queues.get(this.path) ?? Promise.resolve()).then(operation);
    const cleanup = (): void => {
      if (queues.get(this.path) === tail) queues.delete(this.path);
    };
    const tail = result.then(cleanup, cleanup);
    queues.set(this.path, tail);
    return result;
  }

  private async load() {
    const [source, marker] = await Promise.all([readOptional(this.path), readOptional(this.marker)]);
    let data = source === undefined ? undefined : verify(source);
    let verified = source;
    if (!data) {
      verified = await readOptional(`${this.path}.bak`);
      data = verified === undefined ? undefined : verify(verified);
      if (data) {
        // A backup may predate the last opt-out. Never resume exporting an API
        // key on the strength of recovered consent.
        for (const binding of data.bindings) {
          if (binding.summarySyncEnabled) binding.summarySyncEnabled = false;
        }
        this.corruptedNotice = "host-uplinks.json is missing or corrupt. Recovered the previous verified backup.";
      } else if (source !== undefined || verified !== undefined || marker !== undefined) {
        throw new HostUplinkStoreCorruptionError();
      } else {
        data = { schemaVersion: 1, revision: 0, bindings: [], operations: [], pendingOps: [] };
      }
    }
    for (const binding of data.bindings) this.registry.registerBinding(binding);
    this.syncCachedBindings(data.bindings);
    // Reserve revisions even across recovery of an older backup or an interrupted rename.
    const floor = Number.isSafeInteger(Number(marker)) ? Math.max(data.revision, Number(marker)) : data.revision;
    return { data, verified, floor };
  }

  read(): Promise<HostUplinkStoreFile> {
    return this.serialize(async () => {
      const { data } = await this.load();
      return { ...data, checksum: checksum(data) };
    });
  }

  private mutate<T>(edit: (data: Payload) => T): Promise<T> {
    return this.serialize(async () => {
      const { data, verified, floor } = await this.load();
      data.revision = floor;
      const before = JSON.stringify(data);
      const previous = [...data.bindings];
      const result = edit(data);
      if (before === JSON.stringify(data)) return result;

      // The file revision is also a high-water mark for deleted bindings. A
      // re-enrollment after restart must never reuse a queued revocation's revision.
      data.revision = Math.max(floor + 1, ...data.bindings.map((binding) => binding.bindingRevision));
      const payload = payloadSchema.parse(data);
      const file = { ...payload, checksum: checksum(payload) };
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
      if (verified !== undefined) await atomicWrite(`${this.path}.bak`, verified);
      await atomicWrite(this.marker, `${payload.revision}\n`);
      await atomicWrite(this.path, `${JSON.stringify(file, null, 2)}\n`);
      const retained = new Set(payload.bindings.map((b) => b.localHostId));
      for (const { localHostId, bindingRevision } of previous) {
        if (!retained.has(localHostId) && this.registry.getRevision(localHostId) === bindingRevision) {
          this.registry.bumpRevision(localHostId);
        }
      }
      for (const binding of payload.bindings) this.registry.registerBinding(binding);
      this.syncCachedBindings(payload.bindings);
      return result;
    });
  }

  private syncCachedBindings(bindings: readonly HostBinding[]): void {
    const next = new Map<string, string>();
    for (const binding of bindings) {
      next.set(binding.localHostId, wireId(binding.uplinkHostId));
    }
    this.cachedUplinkHostIds = next;
  }

  getCachedUplinkHostId(localHostId: string): string | undefined {
    return this.cachedUplinkHostIds.get(localHostId);
  }

  async getSpace(): Promise<UplinkSpaceConfig | undefined> {
    return (await this.read()).space;
  }

  saveSpace(space: UplinkSpaceConfig | undefined): Promise<void> {
    return this.mutate((data) => { data.space = space && spaceSchema.parse(space); });
  }

  async listBindings(): Promise<StoredHostBinding[]> {
    return (await this.read()).bindings;
  }

  async getBinding(hostId: string): Promise<StoredHostBinding | undefined> {
    return (await this.listBindings()).find((b) => b.localHostId === hostId);
  }

  private putBinding(data: Payload, input: StoredHostBinding): StoredHostBinding {
    const binding = bindingSchema.parse(input);
    const index = data.bindings.findIndex((b) => b.localHostId === binding.localHostId);
    const previous = data.bindings[index];
    const current = this.registry.getRevision(binding.localHostId);
    if (previous && previous.bindingId === binding.bindingId && sameRelay(previous, binding) &&
        previous.uplinkHostId === binding.uplinkHostId && previous.noisePubKey === binding.noisePubKey &&
        targetSignature(previous.boundTarget) === targetSignature(binding.boundTarget)) {
      if (binding.bindingRevision < Math.max(previous.bindingRevision, current)) throw new Error("Stale host binding");
      // Roster/capability saves can race an opt-out. Only the explicit settings
      // transaction below may change consent for an existing binding.
      if (previous.summarySyncEnabled === undefined) delete binding.summarySyncEnabled;
      else binding.summarySyncEnabled = previous.summarySyncEnabled;
    } else {
      // Imported rosters and re-enrollments must always start without consent.
      delete binding.summarySyncEnabled;
      binding.bindingRevision = Math.max(binding.bindingRevision, current + 1, data.revision + 1);
    }
    if (previous) data.bindings[index] = binding;
    else data.bindings.push(binding);
    return binding;
  }

  setSummarySync(binding: HostBinding, enabled: boolean): Promise<void> {
    return this.mutate((data) => {
      const current = data.bindings.find((b) => b.localHostId === binding.localHostId);
      if (!current || current.bindingId !== binding.bindingId || current.bindingRevision !== binding.bindingRevision ||
          this.registry.getRevision(binding.localHostId) !== binding.bindingRevision ||
          targetSignature(current.boundTarget) !== targetSignature(binding.boundTarget) ||
          (enabled && (!data.space?.enabled || !sameRelay(data.space, current) ||
            data.pendingOps.some((op) => op.localHostId === current.localHostId && op.bindingRevision === current.bindingRevision)))) {
        throw new Error("Stale host binding");
      }
      // An explicit false survives restart so a disconnected host can still be cleaned up.
      if (enabled || current.summarySyncEnabled !== undefined) current.summarySyncEnabled = enabled;
    });
  }

  saveBinding(binding: StoredHostBinding, expectedRevision?: number): Promise<StoredHostBinding> {
    return this.mutate((data) => {
      if (expectedRevision !== undefined) {
        const previous = data.bindings.find((b) => b.localHostId === binding.localHostId);
        if (!previous || previous.bindingId !== binding.bindingId || previous.bindingRevision !== expectedRevision ||
            this.registry.getRevision(binding.localHostId) !== expectedRevision || !data.space?.enabled ||
            !sameRelay(data.space, binding)) throw new Error("Stale host binding");
      }
      return this.putBinding(data, binding);
    });
  }

  async resolveValidBinding(host: HostTarget): Promise<BindingResolution> {
    const binding = await this.getBinding(host.id);
    if (!binding) return { valid: false, reason: "not-bound" };
    if (targetSignature(binding.boundTarget) !== targetSignature(host)) {
      return { valid: false, reason: "target-changed", binding };
    }
    return { valid: true, binding };
  }

  /** Local removal is independent of platform revocation and decommissioning. */
  removeBinding(hostId: string, expectedRevision?: number): Promise<boolean> {
    return this.unbind(hostId, (b) => expectedRevision === undefined || expectedRevision === b.bindingRevision);
  }

  async invalidateIfTargetChanged(host: HostTarget): Promise<boolean> {
    const removed = await this.unbind(host.id, (b) => targetSignature(b.boundTarget) !== targetSignature(host));
    // A direct-only host may have live resources even if it has no Uplink record.
    this.registry.observeTarget(host);
    return removed;
  }

  private unbind(hostId: string, matches: (binding: HostBinding) => boolean): Promise<boolean> {
    return this.mutate((data) => {
      const index = data.bindings.findIndex((b) => b.localHostId === hostId && matches(b));
      if (index === -1) return false;
      data.bindings.splice(index, 1);
      return true;
    });
  }

  /** Pass the verified binding with the final checkpoint to commit both in one rename. */
  saveOperation(operation: UplinkOnboardingOperation, binding?: HostBinding): Promise<void> {
    return this.mutate((data) => {
      const op = operationSchema.parse(operation);
      const index = data.operations.findIndex((candidate) => candidate.operationId === op.operationId);
      const previous = data.operations[index];
      if (previous && !canResume(previous, op)) {
        throw new Error("Invalid Uplink onboarding checkpoint");
      }
      if (binding && op.stage !== "committed") throw new Error("Binding requires a committed checkpoint");
      if (op.stage === "committed") {
        // A retried final acknowledgement must never recreate a removed binding.
        if (previous?.stage === "committed") return;
        if (previous?.stage !== "ssh-verified") throw new Error("Uplink requires an SSH-verified checkpoint");
        const saved = binding ? this.putBinding(data, binding) : data.bindings.find((b) => b.localHostId === op.localHostId);
        if (!saved || saved.localHostId !== op.localHostId || !sameRelay(saved, op) ||
            targetSignature(saved.boundTarget) !== targetSignature(op.target) ||
            (op.uplinkHostId && op.uplinkHostId !== saved.uplinkHostId) ||
            (op.noisePubKey && op.noisePubKey !== saved.noisePubKey)) throw new Error("Onboarding binding mismatch");
      }
      if (previous) data.operations[index] = op;
      else data.operations.push(op);
    });
  }

  async getOperation(operationId: string): Promise<UplinkOnboardingOperation | undefined> {
    return (await this.read()).operations.find((op) => op.operationId === operationId);
  }

  removeOperation(operationId: string): Promise<boolean> {
    return this.mutate((data) => {
      const index = data.operations.findIndex((op) => op.operationId === operationId);
      if (index === -1) return false;
      data.operations.splice(index, 1);
      return true;
    });
  }

  private matchesRevision(data: Payload, op: PendingUplinkOp): boolean {
    if (!op.localHostId) return true;
    const binding = data.bindings.find((b) => b.localHostId === op.localHostId);
    // Queue entries intentionally outlive a local deletion, but never apply to a rebind.
    return !binding || (sameRelay(binding, op) && binding.bindingRevision === op.bindingRevision &&
      this.registry.getRevision(op.localHostId) === op.bindingRevision);
  }

  enqueuePendingOp(input: PendingUplinkOp): Promise<void> {
    return this.mutate((data) => {
      const op = pendingSchema.parse(input);
      if (!this.matchesRevision(data, op)) throw new Error("Stale Uplink operation");
      const existing = data.pendingOps.find((candidate) => candidate.opId === op.opId);
      if (!existing) data.pendingOps.push(op);
      else if (!sameRelay(existing, op) || existing.opType !== op.opType || existing.targetId !== op.targetId ||
        existing.localHostId !== op.localHostId || existing.bindingRevision !== op.bindingRevision ||
        existing.clientPubKey !== op.clientPubKey) throw new Error("Conflicting Uplink operation ID");
    });
  }

  async listPendingOps(): Promise<PendingUplinkOp[]> {
    return (await this.read()).pendingOps;
  }

  markPendingOpStatus(opId: string, status: PendingUplinkOp["status"], lastError?: string): Promise<boolean> {
    return this.mutate((data) => {
      const op = data.pendingOps.find((candidate) => candidate.opId === opId);
      if (!op || !this.matchesRevision(data, op)) return false;
      if (status === "failed") op.retryCount += 1;
      op.status = status;
      op.lastError = lastError;
      op.updatedAt = new Date().toISOString();
      return true;
    });
  }

  completePendingOp(opId: string, expectedRevision?: number): Promise<boolean> {
    return this.mutate((data) => {
      const index = data.pendingOps.findIndex((op) => op.opId === opId);
      const op = data.pendingOps[index];
      if (!op || (expectedRevision !== undefined && op.bindingRevision !== expectedRevision) ||
          !this.matchesRevision(data, op)) return false;
      data.pendingOps.splice(index, 1);
      return true;
    });
  }
}
