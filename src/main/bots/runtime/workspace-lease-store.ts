import { randomUUID } from "node:crypto";
import type { SQLInputValue } from "node:sqlite";
import type { CoreDatabase } from "../../core/database";
import { normalizeWorkspacePath } from "./checkout-writer-store";

export type WorkspaceLeaseState =
  | "provisioning" | "active" | "quarantined" | "superseded" | "archived" | "released" | "orphaned";

export interface WorkspaceLease {
  leaseId: string;
  leaseKey: string;
  ownerKind: "conversation" | "member" | "worker" | "attempt" | "schedule";
  ownerId: string;
  hostIdentity: string;
  repoCommonDir: string;
  sourceCwd: string;
  checkoutRoot: string;
  gitAdminDir: string;
  leaseNonce: string;
  creationGeneration: number;
  initialBranch: string;
  currentBranch: string | null;
  detached: boolean;
  headOid: string | null;
  originalBaseOid: string;
  comparisonBaseOid: string;
  upstreamRef: string | null;
  state: WorkspaceLeaseState;
  supersededByLeaseId: string | null;
  resetPolicy: "conversation" | "sticky_branch" | "reusable_clean_reset" | "ephemeral_fresh";
  epoch: number;
  version: number;
  createdAt: number;
  updatedAt: number;
}

export type ProvisionWorkspaceLease = Pick<WorkspaceLease,
  "leaseKey" | "ownerKind" | "ownerId" | "hostIdentity" | "repoCommonDir" | "sourceCwd" |
  "checkoutRoot" | "initialBranch" | "originalBaseOid"
> & Partial<Pick<WorkspaceLease,
  "leaseId" | "creationGeneration" | "comparisonBaseOid" | "upstreamRef" | "resetPolicy" | "epoch"
>>;

type Activation = Pick<WorkspaceLease, "gitAdminDir" | "leaseNonce" | "headOid" | "currentBranch">;
type WorkspaceHead = Pick<WorkspaceLease, "currentBranch" | "detached" | "headOid" | "comparisonBaseOid" | "upstreamRef">;

const fields = `
  lease_id AS leaseId, lease_key AS leaseKey, owner_kind AS ownerKind, owner_id AS ownerId,
  host_identity AS hostIdentity, repo_common_dir AS repoCommonDir, source_cwd AS sourceCwd,
  checkout_root AS checkoutRoot, git_admin_dir AS gitAdminDir, lease_nonce AS leaseNonce,
  creation_generation AS creationGeneration, initial_branch AS initialBranch, current_branch AS currentBranch,
  detached, head_oid AS headOid, original_base_oid AS originalBaseOid, comparison_base_oid AS comparisonBaseOid,
  upstream_ref AS upstreamRef, state, superseded_by_lease_id AS supersededByLeaseId, reset_policy AS resetPolicy,
  epoch, version, created_at AS createdAt, updated_at AS updatedAt`;

type LeaseRow = Omit<WorkspaceLease, "detached"> & { detached: number };

function fromRow(row: LeaseRow): WorkspaceLease {
  return { ...row, detached: row.detached === 1 };
}

/** Stores ownership evidence. The caller verifies Git registration and the on-disk nonce before reuse. */
export class WorkspaceLeaseStore {
  constructor(private readonly core: CoreDatabase, private readonly now: () => number = Date.now) {}

  /** Reserve the key and path before worktree add. Empty proof fields are never eligible for reuse. */
  beginProvisioning(input: ProvisionWorkspaceLease): WorkspaceLease {
    const now = this.now();
    const row = this.core.db.prepare(`INSERT INTO workspace_leases (
      lease_id, lease_key, owner_kind, owner_id, host_identity, repo_common_dir, source_cwd, checkout_root,
      git_admin_dir, lease_nonce, creation_generation, initial_branch, original_base_oid, comparison_base_oid,
      upstream_ref, state, reset_policy, epoch, version, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', '', ?, ?, ?, ?, ?, 'provisioning', ?, ?, 1, ?, ?) RETURNING ${fields}`)
      .get(input.leaseId ?? randomUUID(), input.leaseKey, input.ownerKind, input.ownerId, input.hostIdentity,
        normalizeWorkspacePath(input.hostIdentity, input.repoCommonDir), input.sourceCwd,
        normalizeWorkspacePath(input.hostIdentity, input.checkoutRoot), input.creationGeneration ?? 1,
        input.initialBranch, input.originalBaseOid, input.comparisonBaseOid ?? input.originalBaseOid,
        input.upstreamRef ?? null, input.resetPolicy ?? "sticky_branch", input.epoch ?? 1, now, now) as LeaseRow;
    return fromRow(row);
  }

  activate(leaseId: string, proof: Activation): WorkspaceLease {
    const lease = this.requireState(leaseId, "provisioning");
    if (!proof.leaseNonce.trim() || !proof.gitAdminDir.trim()) throw new Error("Missing workspace lease proof");
    return this.advance(lease, "active",
      "git_admin_dir = ?, lease_nonce = ?, head_oid = ?, current_branch = ?, detached = ?",
      normalizeWorkspacePath(lease.hostIdentity, proof.gitAdminDir), proof.leaseNonce,
      proof.headOid, proof.currentBranch, proof.currentBranch === null ? 1 : 0);
  }

  syncHead(leaseId: string, head: WorkspaceHead): WorkspaceLease {
    const lease = this.requireState(leaseId, "active");
    if (head.detached !== (head.currentBranch === null)) throw new Error("Inconsistent detached HEAD and branch");
    if (lease.currentBranch === head.currentBranch && lease.detached === head.detached && lease.headOid === head.headOid &&
        lease.comparisonBaseOid === head.comparisonBaseOid && lease.upstreamRef === head.upstreamRef) return lease;
    return this.advance(lease, "active",
      "current_branch = ?, detached = ?, head_oid = ?, comparison_base_oid = ?, upstream_ref = ?",
      head.currentBranch, head.detached ? 1 : 0, head.headOid, head.comparisonBaseOid, head.upstreamRef);
  }

  quarantine(leaseId: string, reason: string): WorkspaceLease {
    if (!reason.trim()) throw new Error("Missing workspace quarantine reason");
    return this.core.transaction(() => {
      const lease = this.requireState(leaseId, "active");
      // v43 has no reason column. Keep the diagnostic with the transition in the same transaction.
      this.core.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(`workspace_lease_quarantine:${leaseId}`, reason);
      return this.advance(lease, "quarantined");
    });
  }

  quarantineReason(leaseId: string): string | undefined {
    const row = this.core.db.prepare("SELECT value FROM meta WHERE key = ?").get(`workspace_lease_quarantine:${leaseId}`);
    return row?.value as string | undefined;
  }

  /** Only after reconciling the old writer and verifying the original proof. */
  reactivate(leaseId: string): WorkspaceLease {
    return this.core.transaction(() => this.advance(this.requireState(leaseId, "quarantined"), "active"));
  }

  supersede(oldLeaseId: string, newLeaseId: string): WorkspaceLease {
    return this.core.transaction(() => {
      const lease = this.requireState(oldLeaseId, "quarantined");
      this.requireState(newLeaseId, "active");
      return this.advance(lease, "superseded", "superseded_by_lease_id = ?", newLeaseId);
    });
  }

  archive(leaseId: string): WorkspaceLease {
    return this.advance(this.requireState(leaseId, "superseded"), "archived");
  }

  /** A failed provisioning reservation can be abandoned after the caller verifies no worktree needs recovery. */
  release(leaseId: string): WorkspaceLease {
    return this.advance(this.requireState(leaseId, "active", "archived", "provisioning"), "released");
  }

  markOrphaned(leaseId: string): WorkspaceLease {
    return this.advance(this.requireState(leaseId, "released"), "orphaned");
  }

  deleteOrphaned(leaseId: string): void {
    const lease = this.requireState(leaseId, "orphaned");
    const result = this.core.db.prepare("DELETE FROM workspace_leases WHERE lease_id = ? AND state = 'orphaned' AND version = ?")
      .run(leaseId, lease.version);
    if (!result.changes) throw new Error(`Workspace lease ${leaseId} changed during deletion`);
  }

  get(leaseId: string): WorkspaceLease | undefined {
    const row = this.core.db.prepare(`SELECT ${fields} FROM workspace_leases WHERE lease_id = ?`).get(leaseId);
    return row && fromRow(row as LeaseRow);
  }

  getActiveByKey(leaseKey: string): WorkspaceLease | undefined {
    const row = this.core.db.prepare(`SELECT ${fields} FROM workspace_leases WHERE lease_key = ? AND state = 'active'`).get(leaseKey);
    return row && fromRow(row as LeaseRow);
  }

  getActiveByPath(hostIdentity: string, checkoutRoot: string): WorkspaceLease | undefined {
    const row = this.core.db.prepare(`SELECT ${fields} FROM workspace_leases
      WHERE host_identity = ? AND checkout_root = ? AND state = 'active'`)
      .get(hostIdentity, normalizeWorkspacePath(hostIdentity, checkoutRoot));
    return row && fromRow(row as LeaseRow);
  }

  listByState(states: readonly WorkspaceLeaseState[]): WorkspaceLease[] {
    if (!states.length) return [];
    const rows = this.core.db.prepare(`SELECT ${fields} FROM workspace_leases
      WHERE state IN (${states.map(() => "?").join(", ")}) ORDER BY updated_at, lease_id`).all(...states);
    return (rows as LeaseRow[]).map(fromRow);
  }

  private requireState(leaseId: string, ...allowed: WorkspaceLeaseState[]): WorkspaceLease {
    const lease = this.get(leaseId);
    if (!lease) throw new Error(`Unknown workspace lease ${leaseId}`);
    if (!allowed.includes(lease.state)) {
      throw new Error(`Workspace lease ${leaseId} is ${lease.state}, expected ${allowed.join(" or ")}`);
    }
    return lease;
  }

  private advance(lease: WorkspaceLease, state: WorkspaceLeaseState, assignments = "", ...values: SQLInputValue[]): WorkspaceLease {
    const row = this.core.db.prepare(`UPDATE workspace_leases SET state = ?, version = version + 1, updated_at = ?
      ${assignments ? `, ${assignments}` : ""}
      WHERE lease_id = ? AND state = ? AND version = ? RETURNING ${fields}`)
      .get(state, this.now(), ...values, lease.leaseId, lease.state, lease.version);
    if (!row) throw new Error(`Workspace lease ${lease.leaseId} changed during transition to ${state}`);
    if (lease.state === "quarantined") {
      this.core.db.prepare("DELETE FROM meta WHERE key = ?").run(`workspace_lease_quarantine:${lease.leaseId}`);
    }
    return fromRow(row as LeaseRow);
  }
}
