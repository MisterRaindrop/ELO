import { describe, expect, it } from "vitest";

import type { HostRecord } from "../../../shared/contracts";
import {
  OpenSshRunner,
  serializeRemoteArgv,
  type LocalProcessRunner,
  type RemoteCommandOptions,
} from "./ssh-runner";

const host: HostRecord = {
  id: "host-1",
  displayName: "Build server",
  address: "100.64.0.10",
  sshPort: 2222,
  username: "developer",
  authKind: "private-key",
  privateKeyPath: "/Users/me/.ssh/key with spaces",
  preferredTransport: "ssh",
  createdAt: "2026-09-08T00:00:00.000Z",
  updatedAt: "2026-09-08T00:00:00.000Z",
};

class RecordingProcessRunner implements LocalProcessRunner {
  calls: Array<{
    file: string;
    args: readonly string[];
    options: RemoteCommandOptions;
  }> = [];

  async run(
    file: string,
    args: readonly string[],
    options: RemoteCommandOptions,
  ) {
    this.calls.push({ file, args: [...args], options });
    return { stdout: "", stderr: "", exitCode: 0 };
  }
}

describe("OpenSshRunner", () => {
  it("executes ssh as a file with separate local argv", async () => {
    const processRunner = new RecordingProcessRunner();
    const runner = new OpenSshRunner(processRunner);

    await runner.run(
      host,
      ["ccmux", "spawn", "codex", "--cwd", "/tmp/a; touch /tmp/pwned"],
      { timeoutMs: 1234 },
    );

    expect(processRunner.calls).toEqual([
      {
        file: "/usr/bin/ssh",
        args: [
          "-T",
          "-o",
          "BatchMode=yes",
          "-o",
          "ConnectTimeout=10",
          "-o",
          "ConnectionAttempts=1",
          "-o",
          "StrictHostKeyChecking=accept-new",
          "-p",
          "2222",
          "-i",
          "/Users/me/.ssh/key with spaces",
          "--",
          "developer@100.64.0.10",
          "'ccmux' 'spawn' 'codex' '--cwd' '/tmp/a; touch /tmp/pwned'",
        ],
        options: { timeoutMs: 1234 },
      },
    ]);
  });

  it("encodes quotes so each value remains one remote POSIX shell word", () => {
    expect(serializeRemoteArgv(["plain", "don't", "$(nope)"])).toBe(
      `'plain' 'don'"'"'t' '$(nope)'`,
    );
  });

  it("rejects newline injection in the SSH target", () => {
    const runner = new OpenSshRunner(new RecordingProcessRunner());
    expect(() =>
      runner.run({ ...host, address: "server\nProxyCommand=bad" }, ["ccmux"]),
    ).toThrow(/address/);
  });
});
