import { execFile } from "node:child_process";
import type { HostRecord } from "../../shared/contracts";
import { serializeRemoteArgv, type RemoteCommandOptions, type RemoteCommandResult, type RemoteCommandRunner } from "../remote";

/**
 * Plain key-based SSH runner for opt-in end-to-end tests against a real host.
 * Configure with MOSHI_E2E_SSH="user@host" and MOSHI_E2E_KEY="/path/to/key"; MOSHI_E2E_PORT and
 * MOSHI_E2E_SSH_BIN reach a throwaway host (tests/lab).
 */
export const e2eTarget = process.env.MOSHI_E2E_SSH;

export const e2eHost: HostRecord = {
  id: "e2e-host",
  displayName: "e2e",
  address: e2eTarget?.split("@")[1] ?? "",
  sshPort: Number(process.env.MOSHI_E2E_PORT ?? 22),
  username: e2eTarget?.split("@")[0] ?? "",
  authKind: "private-key",
  privateKeyPath: process.env.MOSHI_E2E_KEY,
  preferredTransport: "ssh",
  createdAt: "",
  updatedAt: "",
};

export class KeySshRunner implements RemoteCommandRunner {
  run(_host: HostRecord, argv: readonly string[], options: RemoteCommandOptions = {}): Promise<RemoteCommandResult> {
    const args = ["-o", "BatchMode=yes", "-p", String(e2eHost.sshPort), ...(process.env.MOSHI_E2E_KEY ? ["-i", process.env.MOSHI_E2E_KEY] : []), e2eTarget!, serializeRemoteArgv(argv)];
    return new Promise((resolve, reject) => {
      const child = execFile(process.env.MOSHI_E2E_SSH_BIN ?? "ssh", args, { encoding: "utf8", timeout: options.timeoutMs ?? 30_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) reject(new Error(`${error.message}\n${stderr}`));
        else resolve({ stdout, stderr, exitCode: 0 });
      });
      child.stdin?.on("error", () => undefined);
      if (options.stdin !== undefined) child.stdin?.end(options.stdin);
    });
  }
}
