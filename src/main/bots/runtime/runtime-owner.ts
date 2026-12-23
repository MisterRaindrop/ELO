import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, resolve } from "node:path";
import type { CoreDatabase } from "../../core/database";

export interface RuntimeOwnerOptions {
  engine?: "ts-desktop" | "ts-headless" | "rust-core";
  /** One canonical lock path per profile, shared by all engines. Omit for in-memory tests. */
  lockPath?: string;
}

export class RuntimeOwnerConflictError extends Error {
  readonly code = "RUNTIME_OWNER_CONFLICT";
  constructor(profileKey: string) {
    super(`Cannot establish exclusive runtime ownership for ${profileKey}`);
    this.name = "RuntimeOwnerConflictError";
  }
}

export class StaleExecutionEpochError extends Error {
  readonly code = "STALE_EXECUTION_EPOCH";
  constructor(expectedEpoch: number, options?: ErrorOptions) {
    super(`Runtime no longer owns execution epoch ${expectedEpoch}`, options);
    this.name = "StaleExecutionEpochError";
  }
}

interface Lock {
  isHeld(): boolean;
  release(): void;
}

const memoryLocks = new WeakMap<CoreDatabase, Set<string>>();

function claimMemory(core: CoreDatabase, profileKey: string): Lock {
  const profiles = memoryLocks.get(core) ?? new Set<string>();
  if (profiles.has(profileKey)) throw new RuntimeOwnerConflictError(profileKey);
  memoryLocks.set(core, profiles);
  profiles.add(profileKey);
  return {
    isHeld: () => profiles.has(profileKey),
    release: () => profiles.delete(profileKey),
  };
}

function deadLockContents(path: string): string | undefined {
  let contents: string;
  let pid: number;
  try {
    if (!lstatSync(path).isFile()) return;
    contents = readFileSync(path, "utf8");
    const owner = JSON.parse(contents);
    if (owner?.host !== hostname() || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) return;
    pid = owner.pid;
  } catch {
    // An incomplete or inaccessible file is not proof of death.
    return;
  }
  try {
    process.kill(pid, 0);
  } catch (error) {
    // EPERM means the process can exist under another account.
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return contents;
  }
}

function sameFile(path: string, fd: number): boolean {
  const current = lstatSync(path, { throwIfNoEntry: false, bigint: true });
  const opened = fstatSync(fd, { bigint: true });
  return current?.dev === opened.dev && current.ino === opened.ino;
}

/** Called under CoreDatabase's BEGIN IMMEDIATE, serializing stale-file replacement across contenders. */
function claimFile(path: string, profileKey: string, metadata: string): Lock {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  let target = path;
  let stale: string | undefined;
  let fd: number;
  try {
    fd = openSync(path, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    stale = deadLockContents(path);
    if (!stale) throw new RuntimeOwnerConflictError(profileKey);
    target = `${path}.${randomUUID()}.tmp`;
    fd = openSync(target, "wx", 0o600);
  }
  try {
    writeFileSync(fd, metadata);
    if (stale !== undefined) {
      if (readFileSync(path, "utf8") !== stale) throw new RuntimeOwnerConflictError(profileKey);
      renameSync(target, path);
    }
  } catch (error) {
    try {
      if (sameFile(target, fd)) unlinkSync(target);
    } finally {
      closeSync(fd);
    }
    throw error;
  }

  // Check both the open file's identity and its contents. A replacement (even a copy)
  // or an in-place change of instanceId revokes the right to write and to unlink.
  const isHeld = () => sameFile(path, fd) && readFileSync(path, "utf8") === metadata;
  return {
    isHeld,
    release() {
      try {
        if (isHeld()) unlinkSync(path);
      } finally {
        closeSync(fd);
      }
    },
  };
}

export class RuntimeOwnerCoordinator {
  readonly instanceId = randomUUID();
  private held?: { profileKey: string; ownerEpoch: number; lock: Lock };

  constructor(private readonly core: CoreDatabase, private readonly options: RuntimeOwnerOptions = {}) {}

  async acquire(profileKey: string): Promise<{ ownerEpoch: number; instanceId: string }> {
    if (this.held) throw new RuntimeOwnerConflictError(profileKey);
    // A savepoint could publish an epoch that an outer transaction later rolls back.
    if (this.core.db.isTransaction) throw new Error("Runtime ownership requires an independent transaction");
    const instanceId = this.instanceId;
    let lock: Lock | undefined;
    try {
      const held = this.core.transaction(() => {
        const engine = this.options.engine ?? "ts-desktop";
        const pid = process.pid;
        const host = hostname();
        const acquiredAt = Date.now();
        lock = this.options.lockPath
          ? claimFile(resolve(this.options.lockPath), profileKey, JSON.stringify({ instanceId, engine, pid, host, acquiredAt }))
          : claimMemory(this.core, profileKey);
        const row = this.core.db.prepare(`INSERT INTO runtime_owners
          (profile_key, owner_instance_id, owner_engine, owner_pid, owner_host, owner_epoch, acquired_at, updated_at)
          VALUES (?, ?, ?, ?, ?, 1, ?, ?)
          ON CONFLICT(profile_key) DO UPDATE SET
            owner_instance_id = excluded.owner_instance_id, owner_engine = excluded.owner_engine,
            owner_pid = excluded.owner_pid, owner_host = excluded.owner_host,
            owner_epoch = COALESCE(runtime_owners.owner_epoch, 0) + 1,
            acquired_at = excluded.acquired_at, updated_at = excluded.updated_at
          RETURNING owner_epoch`).get(profileKey, instanceId, engine, pid, host, acquiredAt, acquiredAt);
        const ownerEpoch = row?.owner_epoch;
        if (typeof ownerEpoch !== "number" || !Number.isSafeInteger(ownerEpoch)) throw new Error("Invalid owner epoch");
        return { profileKey, ownerEpoch, lock };
      });
      this.held = held;
      return { instanceId, ownerEpoch: held.ownerEpoch };
    } catch (error) {
      lock?.release();
      throw error;
    }
  }

  assertOwner(expectedEpoch: number): void {
    const held = this.held;
    if (!held || held.ownerEpoch !== expectedEpoch) throw new StaleExecutionEpochError(expectedEpoch);
    try {
      if (held.lock.isHeld() && this.core.db.prepare(`SELECT 1 FROM runtime_owners
        WHERE profile_key = ? AND owner_instance_id = ? AND owner_epoch = ?`)
        .get(held.profileKey, this.instanceId, expectedEpoch)) return;
    } catch (cause) {
      throw new StaleExecutionEpochError(expectedEpoch, { cause });
    }
    throw new StaleExecutionEpochError(expectedEpoch);
  }

  async release(): Promise<void> {
    const held = this.held;
    this.held = undefined;
    // Keep the database row as the high-water mark for the next acquire.
    held?.lock.release();
  }
}
