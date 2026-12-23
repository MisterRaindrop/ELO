import { fstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { probeBubblewrap, probeBubblewrapAsync, wrapWithBubblewrap } from "./BubblewrapSandbox";
import { canonicalSandboxPath } from "./SandboxProfile";

function containsArgv(args: string[], sequence: string[]): boolean {
  return args.some((_, index) => sequence.every((value, offset) => args[index + offset] === value));
}

describe.skipIf(process.platform === "win32")("bubblewrap", () => {
  let workspaceRoot: string;

  beforeEach(() => {
    workspaceRoot = canonicalSandboxPath(mkdtempSync(join(tmpdir(), "elo-bwrap-test-")));
  });
  afterEach(() => rmSync(workspaceRoot, { recursive: true, force: true }));

  it("mounts the OS read-only and isolates a read-only workspace and network", ({ onTestFinished }) => {
    const read = join(workspaceRoot, "read");
    const write = join(workspaceRoot, "write");
    mkdirSync(read);
    mkdirSync(write);
    const wrap = wrapWithBubblewrap("/bin/sh", ["-c", "true"], {
      mode: "read-only", workspaceRoot, additionalReadPaths: [read], additionalWritePaths: [write],
    });
    onTestFinished(() => wrap.cleanup?.());

    for (const option of ["--unshare-all", "--disable-userns", "--die-with-parent", "--new-session", "--unshare-net"]) {
      expect(wrap.args).toContain(option);
    }
    for (const [option, path] of [["--tmpfs", "/tmp"], ["--dev", "/dev"], ["--proc", "/proc"]]) {
      expect(containsArgv(wrap.args, [option, path])).toBe(true);
    }
    for (const path of ["/usr", "/bin", "/lib", "/lib64", "/etc"]) {
      const target = canonicalSandboxPath(path);
      expect(containsArgv(wrap.args, ["--ro-bind-try", target, target])).toBe(true);
      if (target !== path) expect(containsArgv(wrap.args, ["--symlink", target, path])).toBe(true);
    }
    expect(wrap.args).not.toContain("--bind");
    expect(wrap.args).not.toContain("--share-net");
    expect(wrap.args).not.toContain(write);
    expect(containsArgv(wrap.args, ["--ro-bind", workspaceRoot, workspaceRoot])).toBe(true);
    expect(containsArgv(wrap.args, ["--ro-bind", read, read])).toBe(true);
    expect(wrap.args.slice(-6)).toEqual(["--seccomp", "3", "--", "/bin/sh", "-c", "true"]);
    const fd = wrap.extraStdio![0];
    expect(fstatSync(fd).size).toBeGreaterThan(0);
    wrap.cleanup?.();
    expect(() => fstatSync(fd)).toThrow();
  });

  it("mounts write grants and keeps the host network only for full access", () => {
    const extra = join(workspaceRoot, "out");
    mkdirSync(extra);
    const wrap = wrapWithBubblewrap("node", ["--version"], {
      mode: "workspace-write", workspaceRoot, additionalWritePaths: ["out"], networkAccess: "full",
    }, "/usr/bin/bwrap");
    expect(wrap.command).toBe("/usr/bin/bwrap");
    expect(wrap.args).toContain("--share-net");
    expect(wrap.args).not.toContain("--unshare-net");
    expect(wrap.args).not.toContain("--seccomp");
    expect(wrap.extraStdio).toBeUndefined();
    expect(containsArgv(wrap.args, ["--bind", workspaceRoot, workspaceRoot, "--bind", extra, extra])).toBe(true);
    expect(wrap.args.slice(-5)).toEqual(["--chdir", workspaceRoot, "--", "node", "--version"]);
  });

  it("masks denied dirs and files after grants and skips grants under a denied parent", () => {
    const keys = join(workspaceRoot, "keys");
    const nested = join(keys, "nested");
    const token = join(workspaceRoot, "token");
    mkdirSync(nested, { recursive: true });
    writeFileSync(token, "placeholder");
    const wrap = wrapWithBubblewrap("true", [], {
      mode: "workspace-write", workspaceRoot, networkAccess: "full",
      denyReadPaths: ["keys", "keys/nested", "token", "absent"],
      additionalReadPaths: [nested], additionalWritePaths: [keys, token],
    });
    expect(containsArgv(wrap.args, [
      "--bind", workspaceRoot, workspaceRoot,
      "--perms", "000", "--tmpfs", keys, "--remount-ro", keys, "--ro-bind", "/dev/null", token,
    ])).toBe(true);
    expect(wrap.args).not.toContain(nested);
    expect(wrap.args).not.toContain(join(workspaceRoot, "absent"));
    expect(() => wrapWithBubblewrap("true", [], {
      mode: "read-only", workspaceRoot, denyReadPaths: [workspaceRoot],
    })).toThrow(/non-denied directory/);
  });

  it("keeps loopback in its own namespace", ({ onTestFinished }) => {
    const wrap = wrapWithBubblewrap("true", [], { mode: "read-only", workspaceRoot, networkAccess: "loopback" });
    onTestFinished(() => wrap.cleanup?.());
    expect(wrap.args).toContain("--unshare-net");
    expect(wrap.args).not.toContain("--share-net");
    expect(containsArgv(wrap.args, ["--seccomp", "3"])).toBe(true);
  });

  it.skipIf(process.platform === "linux")("reports unavailable off Linux", async () => {
    expect(probeBubblewrap()).toBeUndefined();
    await expect(probeBubblewrapAsync()).resolves.toBeUndefined();
  });

  it.skipIf(process.arch !== "arm64" && process.arch !== "x64")("opens a seccomp descriptor for the async restricted-network probe", async ({ onTestFinished }) => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "linux" });
    vi.stubEnv("PATH", workspaceRoot);
    onTestFinished(() => {
      vi.unstubAllEnvs();
      Object.defineProperty(process, "platform", platform);
    });
    const executable = join(workspaceRoot, "bwrap");
    writeFileSync(executable, "#!/bin/sh\ntest -n \"$(/usr/bin/od -N8 -An -t x1 <&3)\"\n", { mode: 0o700 });
    await expect(probeBubblewrapAsync("none")).resolves.toBe(executable);
    await expect(probeBubblewrapAsync("full")).resolves.toBeUndefined();
  });
});
