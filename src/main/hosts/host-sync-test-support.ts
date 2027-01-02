import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished, vi } from "vitest";
import type { AppSnapshot, HostRecord } from "../../shared/contracts";
import type { HostBinding } from "../../shared/uplink/contracts";
import type { HostSyncTransport } from "./bound-host-sync";
import { HostBindingRegistry } from "./host-binding";
import { desktopId, wireId } from "./host-uplink-store";

export async function testHome() {
  const home = await mkdtemp(join(tmpdir(), "elo-host-sync-"));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  return home;
}

export function hostSyncFixture() {
  const space = { spaceId: "team", clientId: "mac", relayUrl: "https://relay.test", enabled: true, bypassSystemProxy: false };
  const registry = new HostBindingRegistry();
  const now = "2026-01-01T00:00:00.000Z";
  const bindings = ["a", "b"].map((id, index): HostBinding => ({
    localHostId: id, bindingId: "binding-" + id, bindingRevision: 1, spaceId: space.spaceId, relayUrl: space.relayUrl,
    uplinkHostId: desktopId(String(index).repeat(32)), sshLoopbackPort: 22, noisePubKey: "public",
    boundTarget: { address: id + ".test", sshPort: 22, username: "dev" }, enrolledAt: now, routePolicy: "auto",
  }));
  bindings.forEach((binding) => registry.registerBinding(binding));
  const snapshot: AppSnapshot = {
    language: "zh-CN", tasks: [], stages: [],
    hosts: bindings.map(({ localHostId: id, boundTarget }) => ({
      host: { id, ...boundTarget, displayName: id, createdAt: now, updatedAt: now, authKind: "ssh-agent", preferredTransport: "ssh" },
      runtimeState: "online",
      sessions: [{ id: "s-" + id, provider: "tmux", hostId: id, remoteSessionId: "pane", runtimeState: "failed",
        agentType: "codex", lastActivityAt: now, preview: "private transcript" }],
    })),
  };
  const run = vi.fn(async (_argv: string[], _stdin?: string, _maxBytes?: number) => "");
  const connect = vi.fn(async (_host: HostRecord, _binding: HostBinding, _current: () => boolean) => ({ run }));
  const transport: HostSyncTransport = {
    store: {
      registry,
      getCachedUplinkHostId: (id) => bindings.find((b) => b.localHostId === id)?.uplinkHostId,
      read: async () => ({ bindings, space, pendingOps: [], revision: 1, schemaVersion: 1, operations: [], checksum: "" }),
    },
    snapshot: () => snapshot, available: () => true, isLocalHost: () => false, connect,
  };
  return { snapshot, bindings, space, transport, run, connect, registry, hostId: wireId(bindings[0].uplinkHostId) };
}
