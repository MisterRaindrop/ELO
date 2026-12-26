import { once } from "node:events";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { HostRecord } from "../../../shared/contracts";
import type { UplinkLease } from "../../../shared/uplink/contracts";
import { buildUplinkControlPath, KeychainSshRunner } from "./keychain-ssh-runner";

const host: HostRecord = {
  id: "host-1",
  displayName: "Build server",
  address: "100.64.0.10",
  sshPort: 2222,
  username: "developer",
  authKind: "ssh-agent",
  preferredTransport: "ssh",
  createdAt: "2026-09-08T00:00:00.000Z",
  updatedAt: "2026-09-08T00:00:00.000Z",
};

const passwordHost: HostRecord = { ...host, authKind: "password", authRef: "keychain://test" };
const askpass = { acquireForHost: async () => ({ env: {}, dispose: async () => {} }) };

let directory: string | undefined;
afterEach(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = undefined;
});

/** A stand-in ssh that records its argv and prints a payload, like a remote `cat`. */
async function fakeSsh(): Promise<{ sshPath: string; argvFile: string }> {
  directory = await mkdtemp(join(tmpdir(), "moshi-ssh-"));
  const sshPath = join(directory, "ssh");
  const argvFile = join(directory, "argv");
  await writeFile(sshPath, `#!/bin/sh\nprintf '%s\\n' "$@" > "${argvFile}"\nprintf payload\n`);
  await chmod(sshPath, 0o755);
  return { sshPath, argvFile };
}

function optionValues(argv: string[]): string[] {
  return argv.flatMap((part, index) => (argv[index - 1] === "-o" ? [part] : []));
}

describe("KeychainSshRunner", () => {
  it("closes a shared SSH master asynchronously and waits for its exit", async () => {
    const { sshPath } = await fakeSsh();
    const marker = join(directory!, "closed");
    await writeFile(sshPath, `#!/bin/sh\nif [ "$1" = "-O" ]; then sleep 0.1; printf closed > "${marker}"; exit 0; fi\nprintf payload\n`);
    const runner = new KeychainSshRunner(askpass, sshPath, join(directory!, "control", "%C"));
    await runner.run(host, ["true"]);
    const closing = runner.closeHost(host);
    expect(closing).toBeInstanceOf(Promise);
    expect(await readFile(marker, "utf8").catch(() => "")).toBe("");
    await closing;
    expect(await readFile(marker, "utf8")).toBe("closed");
  });

  it("asks ssh to detect a dead connection so a transfer cannot hang forever", async () => {
    const { sshPath, argvFile } = await fakeSsh();
    const runner = new KeychainSshRunner(askpass, sshPath, join(directory!, "control", "%C"));
    const target = join(directory!, "downloaded");

    await runner.downloadFile(host, "/srv/big.tar", target);

    expect(await readFile(target, "utf8")).toBe("payload");
    const options = optionValues((await readFile(argvFile, "utf8")).trim().split("\n"));
    expect(options).toContain("ServerAliveInterval=15");
    expect(options).toContain("ServerAliveCountMax=4");
  });

  it("applies the same keepalive to ordinary commands, which may open the shared master", async () => {
    const { sshPath, argvFile } = await fakeSsh();
    const runner = new KeychainSshRunner(askpass, sshPath, join(directory!, "control", "%C"));

    await runner.run(host, ["true"]);

    const options = optionValues((await readFile(argvFile, "utf8")).trim().split("\n"));
    expect(options).toEqual(expect.arrayContaining(["ServerAliveInterval=15", "ServerAliveCountMax=4"]));
  });

  it.each(["upload", "download"])("aborts a live SSH %s and disposes its credential lease", async (direction) => {
    const { sshPath, argvFile } = await fakeSsh();
    await writeFile(sshPath, `#!/bin/sh\nprintf '%s' "$$" > "${argvFile}"\nexec sleep 30\n`);
    const dispose = vi.fn(async () => {});
    const runner = new KeychainSshRunner({ acquireForHost: async () => ({ env: {}, dispose }) }, sshPath, join(directory!, "control", "%C"));
    const file = join(directory!, "file");
    const controller = new AbortController();
    const options = { signal: controller.signal };
    if (direction === "upload") await writeFile(file, "tiny");
    const transfer = direction === "upload"
      ? runner.uploadFile(passwordHost, file, "/remote", options)
      : runner.downloadFile(passwordHost, "/remote", file, options);
    const rejected = expect(transfer).rejects.toMatchObject({ name: "AbortError" });
    try {
      await vi.waitFor(async () => expect(await readFile(argvFile, "utf8")).toMatch(/^\d+$/u), { timeout: 8_000 });
    } finally {
      controller.abort();
      await rejected;
    }
    expect(dispose).toHaveBeenCalledOnce();
    const pid = Number(await readFile(argvFile, "utf8"));
    expect(() => process.kill(pid, 0)).toThrow();
    await expect(runner.downloadFile(host, "/another", join(directory!, "other"), options)).rejects.toMatchObject({ name: "AbortError" });
  });

  it("reports upload progress and gives up on an upload that stalls", async () => {
    const { sshPath } = await fakeSsh();
    const source = join(directory!, "source.bin");
    await writeFile(source, Buffer.alloc(300_000, 1));
    const received = join(directory!, "received.bin");
    await writeFile(sshPath, `#!/bin/sh\ncat > "${received}"\n`);
    const runner = new KeychainSshRunner(askpass, sshPath, join(directory!, "control", "%C"));
    const progress: number[] = [];
    await runner.uploadFile(host, source, "/remote/file", { onProgress: (sent, total) => progress.push(sent / total), idleTimeoutMs: 5_000 });
    expect(progress.at(-1)).toBe(1);
    expect((await readFile(received)).length).toBe(300_000);

    // A remote end that never reads: the pipe fills, nothing more is sent, the upload gives up.
    await writeFile(sshPath, "#!/bin/sh\nsleep 30\n");
    await expect(runner.uploadFile(host, source, "/remote/file", { idleTimeoutMs: 300 })).rejects.toThrow(/stalled/u);
  });

  it("forwards a unix socket through the shared master, starting it first", async () => {
    const { sshPath, argvFile } = await fakeSsh();
    const log = join(directory!, "calls");
    await writeFile(sshPath, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\n`);
    const runner = new KeychainSshRunner(askpass, sshPath, join(directory!, "control", "%C"));
    const local = join(directory!, "l.sock");
    await writeFile(local, "stale");
    await runner.forwardUnixSocket(host, local, "/remote/d.sock");
    const calls = (await readFile(log, "utf8")).trim().split("\n");
    expect(calls[0]).toContain("ControlMaster=auto");
    expect(calls[1]).toBe(`-O forward -L ${local}:/remote/d.sock -o ControlPath=${join(directory!, "control", "%C")} -p 2222 -- developer@100.64.0.10`);
    await expect(readFile(local)).rejects.toThrow();
    await runner.cancelUnixForward(host, local, "/remote/d.sock");
    expect((await readFile(log, "utf8")).trim().split("\n")[2]).toContain("-O cancel -L");
    await expect(runner.forwardUnixSocket(host, local, "/remote/a:b.sock")).rejects.toThrow(/':'/u);
    void argvFile;
  });
});

const identity = {
  profile: "fork", username: host.username, address: host.address, sshPort: host.sshPort,
  uplinkHostId: "host_0123456789abcdef", bindingRevision: 1, generation: 2,
};

function uplink(bindingRevision = 1, generation = 2): UplinkLease {
  const controlPath = buildUplinkControlPath(directory!, { ...identity, bindingRevision, generation });
  return {
    leaseId: `lease-${bindingRevision}-${generation}`, profile: "fork", localHostId: host.id, bindingId: "binding",
    bindingRevision, route: "uplink", generation, disableMosh: true, controlPath, sshEnvOverrides: { SHELL: "/bin/sh" },
    sshPrefixArgs: [
      "-o", `ProxyCommand='/app/elo-uplink' proxy --socket '/run/sock' --host '${identity.uplinkHostId}' --deadline-ms 30000`,
      "-o", "StrictHostKeyChecking=yes", "-o", `ControlPath=${controlPath}`, "-o", "ConnectTimeout=30",
    ],
  };
}

describe("buildUplinkControlPath", () => {
  it("uses exactly 12 hex characters and all seven identity fields", () => {
    const path = buildUplinkControlPath("/tmp/base", identity);
    expect(path).toMatch(/^\/tmp\/base\/[a-f0-9]{12}$/u);
    expect(buildUplinkControlPath("/tmp/base", { ...identity })).toBe(path);
    for (const change of [
      { profile: "other" }, { username: "admin" }, { address: "other" }, { sshPort: 22 },
      { uplinkHostId: "host_fedcba9876543210" }, { bindingRevision: 2 }, { generation: 3 },
    ]) expect(buildUplinkControlPath("/tmp/base", { ...identity, ...change })).not.toBe(path);
  });
  it.each(["host_short", "host_0123456789abcdef,abc", "host_0123456789abcdef'", "../host_0123456789abcdef"])(
    "rejects invalid host id %s", (uplinkHostId) => {
      expect(() => buildUplinkControlPath("/tmp/base", { ...identity, uplinkHostId })).toThrow(/uplinkHostId/u);
    },
  );
});

describe("KeychainSshRunner lease lifetime", () => {
  it("keeps the original direct argv for absent, undefined and direct resolvers", async () => {
    const { sshPath, argvFile } = await fakeSsh();
    const direct = join(directory!, "cm-%C");
    for (const resolver of [undefined, async () => undefined, async () => ({ ...uplink(), route: "direct" as const })]) {
      const runner = new KeychainSshRunner(askpass, sshPath, direct, resolver);
      await runner.run(host, ["true"]);
      expect((await readFile(argvFile, "utf8")).trim().split("\n")).toEqual([
        "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ConnectionAttempts=1",
        "-o", "StrictHostKeyChecking=accept-new", "-o", "NumberOfPasswordPrompts=1",
        "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4", "-o", "ControlMaster=auto",
        "-o", "ControlPersist=300", "-o", `ControlPath=${direct}`, "-p", "2222", "--", "developer@100.64.0.10", "'true'",
      ]);
    }
  });

  it("prepends all four options, even before extra args, for commands, streams and both transfers", async () => {
    const { sshPath, argvFile } = await fakeSsh();
    await writeFile(sshPath, `#!/bin/sh
printf '%s\\n' "$SHELL" "$@" > "${argvFile}"
case "$*" in *moshi-hub-upload*) cat >/dev/null ;; *) printf payload ;; esac
`);
    const lease = uplink();
    Object.freeze(lease.sshPrefixArgs);
    Object.freeze(lease.sshEnvOverrides);
    const resolve = vi.fn(async () => Object.freeze(lease));
    const dispose = vi.fn(async () => {});
    const acquireForHost = vi.fn(async () => ({ env: { DISPLAY: "test" }, dispose }));
    const runner = new KeychainSshRunner({ acquireForHost }, sshPath, join(directory!, "%C"), resolve);
    const check = async () => {
      const [shell, ...args] = (await readFile(argvFile, "utf8")).trim().split("\n");
      expect(shell).toBe("/bin/sh");
      expect(args.slice(0, 8)).toEqual(lease.sshPrefixArgs);
      expect(args).toContain("BatchMode=no");
      expect(args).toContain("Compression=yes");
      expect(args).toContain("ControlMaster=auto");
      expect(args.indexOf("StrictHostKeyChecking=accept-new")).toBeGreaterThan(7);
      expect(args.indexOf("ConnectTimeout=10")).toBeGreaterThan(7);
      expect(args.join(" ")).not.toContain("%C");
      return args;
    };
    await runner.run(passwordHost, ["echo", "ok"]);
    await check();
    const stream = await runner.spawnStream(passwordHost, ["cat"], { extraSshArgs: ["-o", "ExitOnForwardFailure=yes"] });
    await once(stream, "close");
    expect((await check()).slice(8, 10)).toEqual(["-o", "ExitOnForwardFailure=yes"]);
    const file = join(directory!, "payload");
    await runner.downloadFile(passwordHost, "/remote", file);
    await check();
    await runner.uploadFile(passwordHost, file, "/remote");
    await check();
    expect(resolve).toHaveBeenCalledTimes(4);
    expect(dispose.mock.calls.length).toBe(acquireForHost.mock.calls.length);
  });

  it("pins forward/cancel and exit to the opened generations, leaving the direct master alone", async () => {
    const { sshPath } = await fakeSsh();
    const log = join(directory!, "calls");
    await writeFile(sshPath, `#!/bin/sh\nprintf '%s\\n' "$SHELL $*" >> "${log}"\n`);
    const direct = join(directory!, "direct-%C");
    const first = uplink(), second = uplink(2), third = uplink(2, 3);
    const resolve = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second).mockResolvedValueOnce(third);
    const runner = new KeychainSshRunner(askpass, sshPath, direct, resolve);
    const local = join(directory!, "local.sock");
    await runner.forwardUnixSocket(host, local, "/remote");
    await runner.run(host, ["echo", "second"]);
    await runner.cancelUnixForward(host, local, "/remote");
    await runner.run(host, ["echo", "third"]);
    await runner.closeDirectMaster(host);
    await runner.closeHost(host);
    await runner.closeAll();
    const calls = (await readFile(log, "utf8")).trim().split("\n");
    const prefix = (lease: UplinkLease) => "/bin/sh " + lease.sshPrefixArgs.join(" ");
    for (const command of ["forward", "cancel"]) {
      expect(calls.find((call) => call.includes(`-O ${command}`))).toBe(
        `${prefix(first)} -O ${command} -L ${local}:/remote -p 2222 -- developer@100.64.0.10`,
      );
    }
    expect(resolve).toHaveBeenCalledTimes(3);
    const exits = calls.filter((line) => line.includes("-O exit"));
    expect(exits).toHaveLength(4);
    expect(exits[0]).toContain(`-O exit -o ControlPath=${direct}`);
    for (const lease of [first, second, third]) {
      expect(exits).toContain(`${prefix(lease)} -O exit -p 2222 -- developer@100.64.0.10`);
    }
  });

  it("shares a cold start across short probes and keeps their individual execution timeouts", async () => {
    const { sshPath } = await fakeSsh();
    const log = join(directory!, "warmups");
    await writeFile(sshPath, `#!/bin/sh
case "$*" in *"'true'") echo warm >> "${log}"; sleep 0.25 ;; *) echo ready ;; esac
`);
    const runner = new KeychainSshRunner(askpass, sshPath, undefined, async () => uplink());
    const results = await Promise.all([1, 2, 3].map(() => runner.run(host, ["probe"], { timeoutMs: 150 })));
    expect(results.map((result) => result.stdout.trim())).toEqual(["ready", "ready", "ready"]);
    expect(await readFile(log, "utf8")).toBe("warm\n");
  });

  it("refuses an old master path reused by another binding revision or generation", async () => {
    const { sshPath } = await fakeSsh();
    const lease = uplink();
    const resolve = vi.fn().mockResolvedValueOnce(lease)
      .mockResolvedValueOnce({ ...lease, bindingRevision: lease.bindingRevision + 1 })
      .mockResolvedValueOnce({ ...lease, generation: lease.generation + 1 });
    const runner = new KeychainSshRunner(askpass, sshPath, undefined, resolve);
    await runner.run(host, ["true"]);
    await expect(runner.run(host, ["true"])).rejects.toThrow(/control path/u);
    await expect(runner.run(host, ["true"])).rejects.toThrow(/control path/u);
    await runner.closeAll();
    expect(resolve).toHaveBeenCalledTimes(3);
  });

  it("does not unlink a replacement forward when the old cancellation completes", async () => {
    const { sshPath } = await fakeSsh();
    const local = join(directory!, "one.sock");
    const pending = join(directory!, "cancel-started");
    await writeFile(sshPath, `#!/bin/sh
case "$*" in
  *"-O cancel"*) echo cancel > "${pending}"; sleep 0.3 ;;
  *"-O forward"*) echo forward > "${local}" ;;
esac
`);
    const resolve = vi.fn().mockResolvedValueOnce(uplink()).mockResolvedValueOnce(uplink(2));
    const runner = new KeychainSshRunner(askpass, sshPath, undefined, resolve);
    await runner.forwardUnixSocket(host, local, "/remote");
    const cancelling = runner.cancelUnixForward(host, local, "/remote");
    await vi.waitFor(async () => expect(await readFile(pending, "utf8")).toBe("cancel\n"));
    await runner.forwardUnixSocket(host, local, "/remote");
    await cancelling;
    expect(await readFile(local, "utf8")).toBe("forward\n");
  });

  it("ignores late releases by handle after a forward was rebound at the same address", async () => {
    const { sshPath, argvFile } = await fakeSsh();
    const local = join(directory!, "one.sock");
    const first = uplink(), next = uplink(2);
    const resolve = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(next);
    const runner = new KeychainSshRunner(askpass, sshPath, undefined, resolve);
    const old = await runner.acquireUnixForward(host, local, "/remote");
    const current = await runner.acquireUnixForward(host, local, "/remote");
    expect(old).toMatchObject({ leaseId: first.leaseId, bindingRevision: 1 });
    expect(Object.isFrozen(old)).toBe(true);
    await writeFile(local, "replacement");
    await runner.cancelUnixForward(host, local, "/remote", old);
    expect(await readFile(local, "utf8")).toBe("replacement");
    await runner.closeHost(host, old);
    expect(await readFile(argvFile, "utf8")).toContain(`ControlPath=${first.controlPath}`);
    await runner.cancelUnixForward(host, local, "/remote", current);
    expect(await readFile(argvFile, "utf8")).toContain(`ControlPath=${next.controlPath}`);
    await expect(readFile(local)).rejects.toMatchObject({ code: "ENOENT" });
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it.each([
    [255, "Host key verification failed"], [255, "Permission denied"], [1, "connection reset by peer"],
  ])("never changes route for authentication, host keys or program stderr (%i, %s)", async (code, message) => {
    const { sshPath } = await fakeSsh();
    await writeFile(sshPath, `#!/bin/sh\necho "${message}" >&2\nexit ${code}\n`);
    const feedback = { routeSignal: vi.fn(), onDirectMasterEnded: vi.fn() };
    const resolve = vi.fn(async () => ({ ...uplink(), route: "direct" as const }));
    const runner = new KeychainSshRunner(askpass, sshPath, undefined, resolve, feedback);
    await expect(runner.run(host, ["read"], { retryableRead: true })).rejects.toMatchObject({ exitCode: code });
    expect(resolve).toHaveBeenCalledOnce();
    expect(feedback.onDirectMasterEnded).not.toHaveBeenCalled();
  });

  it("does not replay across a changed binding or retry a failing Uplink", async () => {
    const { sshPath, argvFile } = await fakeSsh();
    await writeFile(sshPath, `#!/bin/sh
echo "$*" >> "${argvFile}"
case "$*" in *true*) exit 0 ;; esac
echo "Connection closed by remote host" >&2
exit 255
`);
    for (const revision of [1, 2]) {
      await writeFile(argvFile, "");
      const feedback = { routeSignal: vi.fn(), onDirectMasterEnded: vi.fn(async () => {}) };
      const resolve = vi.fn().mockResolvedValueOnce({ ...uplink(), route: "direct" }).mockResolvedValue(uplink(revision));
      const runner = new KeychainSshRunner(askpass, sshPath, undefined, resolve, feedback);
      await expect(runner.run(host, ["safe-read"], { retryableRead: true })).rejects.toMatchObject({ exitCode: 255 });
      expect((await readFile(argvFile, "utf8")).match(/safe-read/gu)).toHaveLength(revision === 1 ? 2 : 1);
      expect(feedback.onDirectMasterEnded).toHaveBeenCalledOnce();
      expect(resolve).toHaveBeenCalledTimes(2);
    }
  });

  it("does not dial or look up a credential for a mismatched lease", async () => {
    const { sshPath } = await fakeSsh();
    const acquireForHost = vi.fn(askpass.acquireForHost);
    for (const change of [{ localHostId: "other" }, { controlPath: "/tmp/other" }, { sshPrefixArgs: [] }]) {
      const runner = new KeychainSshRunner({ acquireForHost }, sshPath, undefined, async () => ({ ...uplink(), ...change }));
      await expect(runner.run(passwordHost, ["true"])).rejects.toThrow(/lease/u);
    }
    expect(acquireForHost).not.toHaveBeenCalled();
  });

  it("releases credentials on exec, spawn, transfer and synchronous startup errors", async () => {
    const { sshPath } = await fakeSsh();
    const dispose = vi.fn(async () => {});
    const acquireForHost = vi.fn(async () => ({ env: { DISPLAY: "test" }, dispose }));
    const runner = new KeychainSshRunner({ acquireForHost }, sshPath + "-missing");
    await expect(runner.run(passwordHost, ["true"])).rejects.toThrow();
    const stream = await runner.spawnStream(passwordHost, ["cat"]);
    await once(stream, "error");
    await expect(runner.downloadFile(passwordHost, "/file", join(directory!, "download"))).rejects.toThrow();
    const invalid = new KeychainSshRunner({ acquireForHost }, "invalid\0path");
    await expect(invalid.spawnStream(passwordHost, ["echo"])).rejects.toThrow();
    await expect(invalid.uploadFile(passwordHost, sshPath, "/file")).rejects.toThrow();
    expect(dispose).toHaveBeenCalledTimes(5);
  });
});
