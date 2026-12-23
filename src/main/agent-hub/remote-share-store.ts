import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { HostRecord } from "../../shared/contracts";
import type { RemoteHostSharePolicy } from "../../shared/settings/agent-hub-channels";

export interface RemoteShareRecord {
  hostId: string;
  targetKey: string;
  enabled: boolean;
  grantEpoch: number;
  policy: RemoteHostSharePolicy;
  /** Earliest raw timestamp (ms) this replacement SSH identity may read when cross-host raw is off. */
  minRawAt?: number;
  updatedAt: string;
}

type ShareHost = Pick<HostRecord, "id" | "address" | "sshPort" | "username">;
type ShareListener = (hostId: string, change: "grant" | "policy") => void;
export type RemoteShareEnableResult =
  | { ok: true; record: RemoteShareRecord }
  | { ok: false; conflictHostId: string };

const DEFAULT_POLICY: RemoteHostSharePolicy = { allowWrite: false, allowCrossHostRaw: false };

function mergePolicy(policy: RemoteHostSharePolicy, patch?: Partial<RemoteHostSharePolicy>): RemoteHostSharePolicy {
  return {
    allowWrite: typeof patch?.allowWrite === "boolean" ? patch.allowWrite : policy.allowWrite,
    allowCrossHostRaw: typeof patch?.allowCrossHostRaw === "boolean" ? patch.allowCrossHostRaw : policy.allowCrossHostRaw,
  };
}

export function hostTargetKey(host: Pick<HostRecord, "address" | "sshPort" | "username">): string {
  return `${host.address.trim().toLowerCase()}:${host.sshPort}:${host.username.trim()}`;
}

function validEpoch(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validRecord(value: unknown): value is RemoteShareRecord {
  const record = value as Partial<RemoteShareRecord> | null;
  const minRawValid = record?.minRawAt === undefined || validEpoch(record.minRawAt);
  return !!record && typeof record.hostId === "string" && typeof record.targetKey === "string"
    && typeof record.enabled === "boolean" && validEpoch(record.grantEpoch) && record.grantEpoch > 0
    && typeof record.updatedAt === "string" && typeof record.policy?.allowWrite === "boolean"
    && typeof record.policy.allowCrossHostRaw === "boolean" && minRawValid;
}

export class RemoteShareStore {
  private readonly path: string;
  private readonly listeners = new Set<ShareListener>();
  private records = new Map<string, RemoteShareRecord>();
  // Keep the last issued epoch on disk even when the associated record is removed.
  private epoch = 0;

  constructor(dataDirectory: string) {
    this.path = join(dataDirectory, "agent-hub-remote-shares.json");
    let raw: string;
    try {
      raw = readFileSync(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const stored = JSON.parse(raw) as { grantEpoch?: unknown; records?: unknown } | null;
    if (!stored || !validEpoch(stored.grantEpoch) || !Array.isArray(stored.records)) {
      throw new Error("远程共享授权文件格式无效");
    }
    const targets = new Set<string>();
    for (const record of stored.records) {
      if (!validRecord(record) || record.grantEpoch > stored.grantEpoch || this.records.has(record.hostId)
        || (record.enabled && targets.has(record.targetKey))) {
        throw new Error("远程共享授权记录无效");
      }
      if (record.enabled) targets.add(record.targetKey);
      this.records.set(record.hostId, record);
    }
    this.epoch = stored.grantEpoch;
  }

  getForHost(host: ShareHost): RemoteShareRecord | undefined {
    const record = this.records.get(host.id);
    if (!record) return undefined;
    if (record.targetKey !== hostTargetKey(host)) {
      return { ...record, enabled: false, policy: { ...DEFAULT_POLICY } };
    }
    return { ...record, policy: { ...record.policy } };
  }

  getActiveGrant(host: ShareHost): RemoteShareRecord | undefined {
    const record = this.getForHost(host);
    return record?.enabled ? record : undefined;
  }

  isGrantValid(hostId: string, targetKey: string, grantEpoch: number): boolean {
    const record = this.records.get(hostId);
    return !!record?.enabled && record.targetKey === targetKey && record.grantEpoch === grantEpoch;
  }

  enable(host: ShareHost, policy?: Partial<RemoteHostSharePolicy>): RemoteShareEnableResult {
    const targetKey = hostTargetKey(host);
    for (const record of this.records.values()) {
      if (record.enabled && record.hostId !== host.id && record.targetKey === targetKey) {
        return { ok: false, conflictHostId: record.hostId };
      }
    }
    const current = this.records.get(host.id);
    const sameTarget = current?.targetKey === targetKey;
    const previousPolicy = sameTarget ? current.policy : DEFAULT_POLICY;
    const minRawAt = sameTarget
      ? current.minRawAt
      : (current ? Date.now() : undefined);
    const record = this.write({
      hostId: host.id,
      targetKey,
      enabled: true,
      policy: mergePolicy(previousPolicy, policy),
      ...(minRawAt !== undefined ? { minRawAt } : {}),
    });
    return { ok: true, record };
  }

  disable(hostId: string): RemoteShareRecord | undefined {
    return this.revoke(hostId);
  }

  revoke(hostId: string): RemoteShareRecord | undefined {
    const record = this.records.get(hostId);
    return record && this.write({ ...record, enabled: false });
  }

  updatePolicy(hostId: string, policy: Partial<RemoteHostSharePolicy>): RemoteShareRecord | undefined {
    const record = this.records.get(hostId);
    if (!record?.enabled) return undefined;
    return this.write({ ...record, policy: mergePolicy(record.policy, policy) }, "policy");
  }

  revokeIfTargetChanged(host: ShareHost): RemoteShareRecord | undefined {
    const record = this.records.get(host.id);
    const targetKey = hostTargetKey(host);
    if (record && record.targetKey !== targetKey) {
      return this.write({
        ...record,
        targetKey,
        enabled: false,
        policy: { ...DEFAULT_POLICY },
        minRawAt: Date.now(),
      });
    }
  }

  /** Records a host SSH identity replacement even if sharing was never previously enabled, bounding future raw reads. */
  recordHostIdentityChange(host: ShareHost): RemoteShareRecord {
    const targetKey = hostTargetKey(host);
    return this.write({
      hostId: host.id,
      targetKey,
      enabled: false,
      policy: { ...DEFAULT_POLICY },
      minRawAt: Date.now(),
    });
  }

  remove(hostId: string): void {
    if (!this.records.has(hostId)) return;
    const records = new Map(this.records);
    records.delete(hostId);
    this.save(records, this.epoch);
    this.notify(hostId, "grant");
  }

  onChange(listener: ShareListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private write(record: Omit<RemoteShareRecord, "grantEpoch" | "updatedAt">, change: "grant" | "policy" = "grant"): RemoteShareRecord {
    const grantEpoch = this.epoch + 1;
    if (!validEpoch(grantEpoch)) throw new Error("远程共享授权序号已用尽");
    const next = { ...record, grantEpoch, updatedAt: new Date().toISOString() };
    const records = new Map(this.records).set(next.hostId, next);
    this.save(records, grantEpoch);
    this.notify(next.hostId, change);
    return { ...next, policy: { ...next.policy } };
  }

  private save(records: Map<string, RemoteShareRecord>, grantEpoch: number): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = `${this.path}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify({ grantEpoch, records: [...records.values()] }) + "\n", { mode: 0o600, flag: "wx" });
      renameSync(temporary, this.path);
    } finally {
      rmSync(temporary, { force: true });
    }
    this.records = records;
    this.epoch = grantEpoch;
  }

  private notify(hostId: string, change: "grant" | "policy"): void {
    for (const listener of this.listeners) listener(hostId, change);
  }
}
