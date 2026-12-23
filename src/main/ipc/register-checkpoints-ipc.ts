import { checkpointChannels } from "../../shared/checkpoints";
import type { MobileCheckpoints } from "../mobile/mobile-checkpoints";

type Handle = (channel: string, listener: (event: Electron.IpcMainInvokeEvent, value: unknown) => unknown) => void;

export type CheckpointsIpcService = Pick<MobileCheckpoints, "create" | "list" | "diff" | "restore">;

/**
 * Desktop turn-level shadow checkpoints IPC.
 * register-ipc.ts lists `checkpointInvokeChannels` as desktop-only; mobile keeps its own
 * authenticated `mobile:checkpoint-*` endpoints backed by the exact same MobileCheckpoints instance.
 */
export function registerCheckpointsIpc(handle: Handle, checkpoints: CheckpointsIpcService): void {
  handle(checkpointChannels.create, (_event, value) => checkpoints.create(value));
  handle(checkpointChannels.list, (_event, value) => checkpoints.list(value));
  handle(checkpointChannels.diff, (_event, value) => checkpoints.diff(value));
  handle(checkpointChannels.restore, (_event, value) => checkpoints.restore(value));
}
