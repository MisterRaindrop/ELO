// Desktop turn-level shadow checkpoints & rewind (desktop-only IPC).
// Shares the MobileCheckpoints instance and checkpoints.json store so desktop and mobile
// never race on checkpoint history.

export const checkpointChannels = {
  create: "checkpoint:create",
  list: "checkpoint:list",
  diff: "checkpoint:diff",
  restore: "checkpoint:restore",
} as const;

export const checkpointInvokeChannels: readonly string[] = Object.values(checkpointChannels);

export interface CheckpointRecord {
  id: string;
  sessionId: string;
  hostId: string;
  directory: string;
  repositoryRoot: string;
  workspaceId?: string;
  label: string;
  createdAt: number;
  treeHash: string;
  branch: string;
  summary: string;
}

export interface CheckpointCreateInput {
  hostId: string;
  directory: string;
  sessionId: string;
  label?: string;
}

export interface CheckpointCreateResult {
  checkpoint: CheckpointRecord;
}

export interface CheckpointListInput {
  sessionId: string;
  hostId?: string;
  directory?: string;
}

export interface CheckpointListResult {
  checkpoints: CheckpointRecord[];
}

export interface CheckpointDiffInput {
  checkpointId: string;
}

export interface CheckpointDiffResult {
  checkpoint: CheckpointRecord;
  filesChanged: number;
  insertions: number;
  deletions: number;
  diff: string;
  truncated: boolean;
}

export interface CheckpointRestoreInput {
  checkpointId: string;
}

export interface CheckpointRestoreResult {
  restored: CheckpointRecord;
  safetyBackup: CheckpointRecord;
}
