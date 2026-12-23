import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { canonicalSandboxPath } from "./SandboxProfile";
import { probeSeatbeltAsync, seatbeltExecutable, wrapWithSeatbelt } from "./SeatbeltSandbox";
import { probeOutput } from "./probes";

vi.mock("./probes", async (importOriginal) => ({
  ...await importOriginal<typeof import("./probes")>(),
  probeOutput: vi.fn(),
}));

describe("Seatbelt", () => {
  it("shares the asynchronous Seatbelt probe on macOS", async () => {
    vi.mocked(probeOutput).mockResolvedValue("");
    const local = process.platform === "darwin";
    await expect(Promise.all([probeSeatbeltAsync(), probeSeatbeltAsync()])).resolves.toEqual([local, local]);
    expect(probeOutput).toHaveBeenCalledTimes(local ? 1 : 0);
    if (local) expect(probeOutput).toHaveBeenCalledWith(seatbeltExecutable, expect.arrayContaining(["/usr/bin/true"]));
  });

  it("grants the workspace and a private temp directory, then denies credential paths", ({ onTestFinished }) => {
    const root = mkdtempSync(join(tmpdir(), "elo-seatbelt-test-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const wrap = wrapWithSeatbelt("/bin/sh", ["-c", "echo ok"], {
      mode: "workspace-write", workspaceRoot: root, additionalWritePaths: ["cache"],
      additionalReadPaths: ["toolchain"], denyReadPaths: ["secrets"],
    });
    onTestFinished(() => wrap.cleanup?.());
    expect(wrap.command).toBe(seatbeltExecutable);
    expect(wrap.args.slice(2)).toEqual(["--", "/bin/sh", "-c", "echo ok"]);
    const sbpl = wrap.args[1];
    expect(sbpl).toContain("(version 1)\n(deny default)");
    expect(sbpl).toContain('(subpath "/usr")');
    expect(sbpl).toContain(`(subpath "${canonicalSandboxPath(join(homedir(), ".ssh"))}")`);
    expect(sbpl).toContain(`(subpath "${join(wrap.cwd, "toolchain")}")`);
    const writeRule = sbpl.split("(allow file-write*")[1].split("(deny file-read*")[0];
    expect(writeRule).toContain(`(subpath "${wrap.cwd}")`);
    expect(writeRule).toContain(`(subpath "${wrap.tempDirectory}")`);
    expect(writeRule).toContain(`(subpath "${join(wrap.cwd, "cache")}")`);
    expect(writeRule).not.toContain("toolchain");
    expect(sbpl).toContain(`(subpath "${join(wrap.cwd, "secrets")}")`);
    expect(sbpl).toContain("(deny network* system-socket)");
    wrap.cleanup?.();
    expect(existsSync(wrap.tempDirectory!)).toBe(false);
  });

  it("emits read-only, loopback-only and full-network policies", () => {
    const profile = { mode: "read-only", workspaceRoot: process.cwd(), additionalWritePaths: ["cache"] } as const;
    const input = { ...profile, additionalWritePaths: [...profile.additionalWritePaths] };
    const loopback = wrapWithSeatbelt("/usr/bin/true", [], { ...input, networkAccess: "loopback" });
    expect(loopback.tempDirectory).toBeUndefined();
    expect(loopback.args[1]).not.toContain("(allow file-write");
    expect(loopback.args[1]).toContain('(allow network-outbound (remote ip "localhost:*"))');
    expect(loopback.args[1]).toContain('(allow network-bind network-inbound (local ip "localhost:*"))');
    const full = wrapWithSeatbelt("/usr/bin/true", [], { ...input, networkAccess: "full" });
    expect(full.args[1]).toContain("(allow network* system-socket)");
  });

  it.skipIf(process.platform !== "darwin")("enforces workspace writes with the real macOS kernel", ({ onTestFinished, skip }) => {
    const parent = realpathSync.native(mkdtempSync(join(tmpdir(), "elo-seatbelt-kernel-")));
    onTestFinished(() => rmSync(parent, { recursive: true, force: true }));
    const workspaceRoot = join(parent, "workspace");
    mkdirSync(workspaceRoot);
    const inside = join(workspaceRoot, "inside");
    const outside = join(parent, "outside");
    const wrap = wrapWithSeatbelt("/bin/sh", [
      "-c", 'printf allowed > "$1" || exit 41; if (printf blocked > "$2"); then exit 42; fi',
      "sh", inside, outside,
    ], { mode: "workspace-write", workspaceRoot });
    onTestFinished(() => wrap.cleanup?.());

    const result = spawnSync(wrap.command, wrap.args, { cwd: wrap.cwd, encoding: "utf8", timeout: 3_000 });
    const nestedDenial = "sandbox_apply: Operation not permitted";
    if (result.stderr?.includes(nestedDenial)) {
      const probe = spawnSync(seatbeltExecutable, ["-p", "(version 1) (allow default)", "--", "/usr/bin/true"],
        { encoding: "utf8", timeout: 2_000 });
      if (probe.stderr?.includes(nestedDenial)) skip("This macOS runner forbids applying a nested Seatbelt profile");
    }

    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(inside, "utf8")).toBe("allowed");
    expect(existsSync(outside)).toBe(false);

    const readOnly = wrapWithSeatbelt("/bin/sh", ["-c", 'if (printf blocked > "$1"); then exit 43; fi', "sh", inside],
      { mode: "read-only", workspaceRoot });
    const readonlyResult = spawnSync(readOnly.command, readOnly.args,
      { cwd: readOnly.cwd, encoding: "utf8", timeout: 3_000 });
    expect(readonlyResult.status, readonlyResult.stderr).toBe(0);
    expect(readFileSync(inside, "utf8")).toBe("allowed");
  });
});
