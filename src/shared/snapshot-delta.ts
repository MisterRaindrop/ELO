import type { AppSnapshot } from "./contracts";

/** Reserved for a preload with delta delivery and ACK support. The current
 * preload receives full snapshots even when a renderer requests deltas. */
export const snapshotDeltaChannels = { changed: "snapshot:delta", ack: "snapshot:ack" } as const;

export interface SnapshotBaseline {
  snapshot: AppSnapshot;
  revision: number;
}

/** Upsert changed records. When membership or order changes, ids is the
 * authoritative ordered list (discard all other records). Hosts key by host.id. */
export interface SnapshotDomainDelta<T> {
  changed: T[];
  ids?: string[];
}

export interface SnapshotDelta {
  baseRevision: number;
  revision: number;
  hosts?: SnapshotDomainDelta<AppSnapshot["hosts"][number]>;
  tasks?: SnapshotDomainDelta<AppSnapshot["tasks"][number]>;
  stages?: SnapshotDomainDelta<AppSnapshot["stages"][number]>;
  language?: AppSnapshot["language"];
}
