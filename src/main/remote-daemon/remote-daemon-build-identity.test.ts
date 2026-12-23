import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { DaemonManager } from "../daemon/daemon-manager";
import { RemoteDaemonArtifacts } from "./remote-daemon-artifacts";
import { RemoteDaemonHosts } from "./remote-daemon-hosts";
import { RemoteDaemonInstaller } from "./remote-daemon-installer";
import type { HostRecord } from "../../shared/contracts";

vi.mock("../daemon/daemon-manager", () => ({
  DaemonManager: vi.fn(class { onReconnected = vi.fn(() => () => undefined); }),
}));
let scratch: string;
afterEach(() => { if (scratch) rmSync(scratch, { recursive: true, force: true }); vi.clearAllMocks(); });

it("wires remote discovery to the installer's stamped identity instead of the app version", () => {
  scratch = mkdtempSync(join(process.cwd(), ".daemon-identity-"));
  mkdirSync(join(scratch, "artifacts"));
  const file = { file: "daemon.tar.gz", size: 1, sha256: "a".repeat(64) };
  writeFileSync(join(scratch, "artifacts/manifest.json"), JSON.stringify({
    schema: 1, version: "0.9.0", sourceHash: "b".repeat(64), buildMode: "release",
    protocolVersion: 1, nodeVersion: "24.22.3", glibcFloor: "2.28",
    targets: { "linux-x64": { daemon: file, node: { ...file, file: "node.tar.gz", dirName: "node", executableSha256: "c".repeat(64) } } },
  }));
  const transport = { run: vi.fn(), uploadFile: vi.fn(), forwardUnixSocket: vi.fn(), cancelUnixForward: vi.fn(), spawnStream: vi.fn() };
  const artifacts = RemoteDaemonArtifacts.loadSync(join(scratch, "artifacts"));
  const installer = new RemoteDaemonInstaller({ transport, artifacts });
  const hosts = new RemoteDaemonHosts({ transport, artifactsDir: artifacts.directory, profile: "moshi-hub", localDir: scratch,
    localUser: undefined, hasDaemonSessions: () => false, onChange: () => undefined });
  hosts.client({ id: "remote", address: "offline.test", username: "test", sshPort: 22, authKind: "ssh-agent" } as HostRecord);
  const options = vi.mocked(DaemonManager).mock.calls[0][0];
  expect(options.daemonVersion).not.toBe("0.9.0");
  expect(options.daemonVersion).toBe(installer.version);
  expect(transport.run).not.toHaveBeenCalled();
});
