import type { AppSnapshot } from "./contracts";

/** Opt in with snapshot:get { subscribe: true, delta: true }. Repeat for a new
 * full baseline on any revision mismatch. ACK each applied delta by revision. */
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
