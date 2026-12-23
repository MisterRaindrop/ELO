import { realpathSync } from "node:fs";
import { basename, dirname, join, posix, resolve } from "node:path";
import { coreHostId } from "../../../shared/execution-contracts";
import type { CoreDatabase } from "../../core/database";

export class WorkspaceWriterBusyError extends Error {
  readonly code = "WORKSPACE_WRITER_BUSY";

  constructor(message: string) {
    super(message);
    this.name = "WorkspaceWriterBusyError";
  }
}

/** Remote paths belong to the remote filesystem. Only resolve symlinks on this host. */
export function normalizeWorkspacePath(hostIdentity: string, path: string): string {
  if (!path || path.includes("\0")) throw new Error("Expected a workspace path");
  if (hostIdentity !== coreHostId) {
    const normalized = posix.normalize(path);
    return normalized === "/" ? normalized : normalized.replace(/\/+$/u, "");
  }

  // A checkout may not exist yet. Resolve its nearest existing parent so that a
  // symlinked workspace root still produces the same key after worktree add.
  let parent = resolve(path);
  const missing: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(parent), ...missing);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(parent) === parent) throw error;
      missing.unshift(basename(parent));
      parent = dirname(parent);
    }
  }
}

export interface AcquireCheckoutWriter {
  hostIdentity: string;
  checkoutRoot: string;
  ownerEpoch: number;
  turnId: string;
  ownerInstanceId: string;
}

export interface CheckoutWriter extends AcquireCheckoutWriter {
  fencingToken: number;
  pid: number | null;
  pgid: number | null;
  startedAt: number | null;
  acquiredAt: number;
  updatedAt: number;
}

export interface WriterRecovery {
  released: CheckoutWriter[];
  /** Retain the physical lock and alert the recovery coordinator. */
  quarantined: CheckoutWriter[];
}

export class CheckoutWriterStore {
  constructor(private readonly core: CoreDatabase, private readonly now: () => number = Date.now) {}

  acquire(input: AcquireCheckoutWriter): { fencingToken: number } {
    const { hostIdentity, ownerEpoch, turnId, ownerInstanceId } = input;
    const root = normalizeWorkspacePath(hostIdentity, input.checkoutRoot);
    return this.core.transaction(() => {
      const held = this.core.db.prepare(`SELECT writer_turn_id, fencing_token FROM checkout_writers
        WHERE host_identity = ? AND checkout_root = ?`).get(hostIdentity, root);
      if (held) {
        if (held.writer_turn_id === turnId) return { fencingToken: Number(held.fencing_token) };
        throw new WorkspaceWriterBusyError(`Checkout ${hostIdentity}::${root} is held by turn ${held.writer_turn_id}`);
      }

      // release deletes the writer. Keep the generation across deletes and restarts
      // so a delayed release or spawn callback cannot affect a subsequent turn.
      const key = `checkout_writer_fence:${JSON.stringify([hostIdentity, root])}`;
      const row = this.core.db.prepare(`INSERT INTO meta (key, value) VALUES (?, '1')
        ON CONFLICT(key) DO UPDATE SET value = value + 1 RETURNING value`).get(key)!;
      const fencingToken = Number(row.value);
      if (!Number.isSafeInteger(fencingToken) || fencingToken < 1) throw new Error("Invalid checkout writer generation");
      const now = this.now();
      this.core.db.prepare(`INSERT INTO checkout_writers
        (host_identity, checkout_root, owner_epoch, writer_turn_id, writer_owner_instance, fencing_token, acquired_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(hostIdentity, root, ownerEpoch, turnId, ownerInstanceId, fencingToken, now, now);
      return { fencingToken };
    });
  }

  recordProcessIdentity(
    hostIdentity: string, checkoutRoot: string, fencingToken: number,
    { pid, pgid, startedAt }: { pid: number; pgid: number | null; startedAt: number },
  ): boolean {
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("Invalid checkout writer PID");
    const root = normalizeWorkspacePath(hostIdentity, checkoutRoot);
    return this.core.db.prepare(`UPDATE checkout_writers
      SET writer_pid = ?, writer_pgid = ?, writer_started_at = ?, updated_at = ?
      WHERE host_identity = ? AND checkout_root = ? AND fencing_token = ?`)
      .run(pid, pgid, startedAt, this.now(), hostIdentity, root, fencingToken).changes === 1;
  }

  release(hostIdentity: string, checkoutRoot: string, fencingToken: number): boolean {
    const root = normalizeWorkspacePath(hostIdentity, checkoutRoot);
    return this.core.db.prepare(`DELETE FROM checkout_writers
      WHERE host_identity = ? AND checkout_root = ? AND fencing_token = ?`)
      .run(hostIdentity, root, fencingToken).changes === 1;
  }

  isHeld(hostIdentity: string, checkoutRoot: string): boolean {
    const root = normalizeWorkspacePath(hostIdentity, checkoutRoot);
    return this.core.db.prepare("SELECT 1 FROM checkout_writers WHERE host_identity = ? AND checkout_root = ?")
      .get(hostIdentity, root) !== undefined;
  }

  /** Called after runtime ownership has been acquired. Never signal a process here. */
  reconcileStaleLocalWriters(
    currentOwnerInstanceId: string, localHostIdentity: string, isPidAlive: (pid: number) => boolean,
  ): WriterRecovery {
    const stale = this.core.db.prepare(`SELECT host_identity AS hostIdentity, checkout_root AS checkoutRoot,
      owner_epoch AS ownerEpoch, writer_turn_id AS turnId, writer_owner_instance AS ownerInstanceId,
      writer_pid AS pid, writer_pgid AS pgid, writer_started_at AS startedAt, fencing_token AS fencingToken,
      acquired_at AS acquiredAt, updated_at AS updatedAt FROM checkout_writers
      WHERE host_identity = ? AND writer_owner_instance IS NOT ? ORDER BY checkout_root`)
      .all(localHostIdentity, currentOwnerInstanceId) as unknown as CheckoutWriter[];
    // Probe outside a write transaction. Compare the stored key and the entire
    // process identity again in case a spawn callback raced the probe.
    const remove = this.core.db.prepare(`DELETE FROM checkout_writers
      WHERE host_identity = ? AND checkout_root = ? AND fencing_token = ? AND writer_owner_instance IS ?
        AND writer_pid IS ? AND writer_pgid IS ? AND writer_started_at IS ?`);
    const result: WriterRecovery = { released: [], quarantined: [] };
    for (const writer of stale) {
      if (writer.pid !== null) {
        let exited = false;
        try {
          exited = isPidAlive(writer.pid) === false;
        } catch {
          // An inconclusive probe (e.g. EPERM) cannot prove the child exited.
        }
        if (!exited) {
          result.quarantined.push(writer);
          continue;
        }
      }
      const deleted = remove.run(writer.hostIdentity, writer.checkoutRoot, writer.fencingToken, writer.ownerInstanceId,
        writer.pid, writer.pgid, writer.startedAt);
      if (deleted.changes === 1) result.released.push(writer);
    }
    return result;
  }
}
