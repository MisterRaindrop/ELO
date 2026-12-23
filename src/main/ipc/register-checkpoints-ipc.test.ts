import { describe, expect, it, vi } from "vitest";
import { checkpointChannels, checkpointInvokeChannels } from "../../shared/checkpoints";
import { registerCheckpointsIpc, type CheckpointsIpcService } from "./register-checkpoints-ipc";

describe("registerCheckpointsIpc", () => {
  it("registers all four desktop checkpoint channels and forwards requests to the shared service", async () => {
    const handlers = new Map<string, (event: Electron.IpcMainInvokeEvent, value: unknown) => unknown>();
    const sample = {
      id: "11111111-1111-1111-1111-111111111111",
      sessionId: "chat-1",
      hostId: "local",
      directory: "/repo",
      repositoryRoot: "/repo",
      label: "Before edit",
      createdAt: 1_700_000_000_000,
      treeHash: "a".repeat(40),
      branch: "main",
      summary: "1 file modified",
    };
    const checkpoints: CheckpointsIpcService = {
      create: vi.fn(async () => ({ checkpoint: sample })),
      list: vi.fn(async () => ({ checkpoints: [sample] })),
      diff: vi.fn(async () => ({ checkpoint: sample, filesChanged: 1, insertions: 3, deletions: 1, diff: "+hello", truncated: false })),
      restore: vi.fn(async () => ({ restored: sample, safetyBackup: { ...sample, id: "22222222-2222-2222-2222-222222222222", label: "回滚前自动备份" } })),
    };

    registerCheckpointsIpc((channel, listener) => {
      handlers.set(channel, listener);
    }, checkpoints);

    expect([...handlers.keys()].sort()).toEqual([...checkpointInvokeChannels].sort());

    const fakeEvent = {} as Electron.IpcMainInvokeEvent;
    await expect(handlers.get(checkpointChannels.create)!(fakeEvent, { hostId: "local", directory: "/repo", sessionId: "chat-1" }))
      .resolves.toEqual({ checkpoint: sample });
    await expect(handlers.get(checkpointChannels.list)!(fakeEvent, { sessionId: "chat-1" }))
      .resolves.toEqual({ checkpoints: [sample] });
    await expect(handlers.get(checkpointChannels.diff)!(fakeEvent, { checkpointId: sample.id }))
      .resolves.toMatchObject({ filesChanged: 1, insertions: 3, deletions: 1 });
    await expect(handlers.get(checkpointChannels.restore)!(fakeEvent, { checkpointId: sample.id }))
      .resolves.toMatchObject({ restored: sample, safetyBackup: { label: "回滚前自动备份" } });

    expect(checkpoints.create).toHaveBeenCalledWith({ hostId: "local", directory: "/repo", sessionId: "chat-1" });
    expect(checkpoints.list).toHaveBeenCalledWith({ sessionId: "chat-1" });
    expect(checkpoints.diff).toHaveBeenCalledWith({ checkpointId: sample.id });
    expect(checkpoints.restore).toHaveBeenCalledWith({ checkpointId: sample.id });
  });
});
