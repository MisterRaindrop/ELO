import { describe, expect, it, vi } from "vitest";
import type { HostRecord, HostSnapshot } from "../../shared/contracts";
import type { HostHookStatus } from "../../shared/hook-contracts";
import { HookAutoUpdater } from "./HookAutoUpdater";

const record = (id: string): HostRecord => ({ id, displayName: id, address: id, sshPort: 22, username: "root", authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "" });
const snapshot = (states: Record<string, HostSnapshot["runtimeState"]>): { hosts: HostSnapshot[] } => ({
  hosts: Object.entries(states).map(([id, runtimeState]) => ({ host: record(id), runtimeState, sessions: [] })),
});
const status = (hostId: string): HostHookStatus => ({
  hostId, scriptCurrent: true, tmuxSupported: true, installed: true,
  claude: { available: true, installedEvents: [], complete: true, untrustedEvents: [] },
  codex: { available: false, installedEvents: [], complete: false, untrustedEvents: [] },
});
const flush = async (): Promise<void> => {
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
};

describe("HookAutoUpdater", () => {
  it("checks a host when it connects, reports only real updates, and not again while it stays connected", async () => {
    const update = vi.fn(async (host: HostRecord) => ({ ...status(host.id), updated: host.id === "a" }));
    const onUpdated = vi.fn();
    const updater = new HookAutoUpdater({ installer: { update }, onUpdated });

    updater.observe(snapshot({ a: "connecting", b: "offline" }));
    expect(update).not.toHaveBeenCalled();
    updater.observe(snapshot({ a: "online", b: "online" }));
    await flush();
    expect(update.mock.calls.map(([host]) => host.id)).toEqual(["a", "b"]);
    expect(onUpdated).toHaveBeenCalledTimes(1);
    expect(onUpdated.mock.calls[0][0].id).toBe("a");
    expect(onUpdated.mock.calls[0][1]).not.toHaveProperty("updated");

    // A routine sync is not a new connection.
    updater.observe(snapshot({ a: "syncing", b: "online" }));
    updater.observe(snapshot({ a: "online", b: "online" }));
    await flush();
    expect(update).toHaveBeenCalledTimes(2);
  });

  it("checks again on a later reconnection, but not within the recheck window", async () => {
    let now = 0;
    const update = vi.fn(async (host: HostRecord) => ({ ...status(host.id), updated: false }));
    const updater = new HookAutoUpdater({ installer: { update }, onUpdated: vi.fn(), recheckAfterMs: 1_000, now: () => now });
    updater.observe(snapshot({ a: "online" }));
    await flush();
    updater.observe(snapshot({ a: "offline" }));
    now = 500;
    updater.observe(snapshot({ a: "online" }));
    await flush();
    expect(update).toHaveBeenCalledTimes(1);
    updater.observe(snapshot({ a: "offline" }));
    now = 2_000;
    updater.observe(snapshot({ a: "online" }));
    await flush();
    expect(update).toHaveBeenCalledTimes(2);
  });

  it("runs two hosts at a time, and a failed check is tried again on the next connection", async () => {
    const releases: Array<() => void> = [];
    const update = vi.fn((host: HostRecord) => new Promise<HostHookStatus & { updated: boolean }>((resolve, reject) => {
      releases.push(() => host.id === "a" ? reject(new Error("ssh failed")) : resolve({ ...status(host.id), updated: false }));
    }));
    const onError = vi.fn();
    const updater = new HookAutoUpdater({ installer: { update }, onUpdated: vi.fn(), onError });
    updater.observe(snapshot({ a: "online", b: "online", c: "online" }));
    expect(update).toHaveBeenCalledTimes(2);
    releases.shift()!();
    await flush();
    expect(update).toHaveBeenCalledTimes(3);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ id: "a" }), expect.any(Error));
    releases.splice(0).forEach((release) => release());
    await flush();

    updater.observe(snapshot({ a: "offline", b: "online", c: "online" }));
    updater.observe(snapshot({ a: "online", b: "online", c: "online" }));
    await flush();
    expect(update.mock.calls.map(([host]) => host.id)).toEqual(["a", "b", "c", "a"]);
  });
});
