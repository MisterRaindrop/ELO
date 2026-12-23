import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import { coreHostId } from "../../shared/execution-contracts";
import { serializeRemoteArgv, type RemoteCommandRunner } from "../remote";
import { MobileProjectScripts } from "./mobile-project-scripts";

const execute = promisify(execFile);
const local = { id: coreHostId } as HostRecord;
const ssh = { id: "ssh", address: "work.example", sshPort: 22, username: "agent" } as HostRecord;
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "moshi-project-scripts-"));
  roots.push(root);
  const directory = join(root, "project ' $(touch injected)");
  const workflows = join(directory, ".moshi", "workflows");
  await mkdir(workflows, { recursive: true });
  return { root, directory, workflows, input: { hostId: local.id, directory } };
}

function projectScripts(run = vi.fn<RemoteCommandRunner["run"]>(), hosts = [local, ssh]) {
  return { run, service: new MobileProjectScripts({ runner: { run }, findHost: (id) => hosts.find((host) => host.id === id) }) };
}

describe.skipIf(process.platform === "win32")("mobile project scripts", () => {
  it("lists runnable local scripts, deduplicates Make targets, and ignores symlinks and malformed workflows", async () => {
    const { root, directory, workflows, input } = await fixture();
    await Promise.all([
      writeFile(join(directory, "package.json"), JSON.stringify({ scripts: { test: "vitest run", "build:dev": "vite build", invalid: 42, "--silent": "npm run build" } })),
      writeFile(join(directory, "pnpm-lock.yaml"), ""),
      writeFile(join(directory, "Makefile"), ".PHONY: build test\nbuild: dep\nbuild: dep2\ntest-fast: test\njob_2.o::\n\tfake:\nVAR:=value\nOTHER::=value\nTHIRD:::=value\n../bad:\n$(generated):\ndefine example\nphantom:\nendef\nX = a \\\ncontinued:\nbuild bundle :"),
      writeFile(join(workflows, "bootstrap.json"), JSON.stringify({ name: "Bootstrap", command: "pnpm install", description: "Install dependencies" })),
      writeFile(join(workflows, "smoke check.sh"), "#!/bin/bash\ntouch ran-workflow\n"),
      writeFile(join(workflows, "broken.json"), "[not json]"),
      writeFile(join(workflows, "no-command.json"), '{"name":"No command"}'),
      writeFile(join(workflows, "control.json"), JSON.stringify({ command: "echo test\u001b" })),
      writeFile(join(workflows, "ignored.txt"), "ignored"),
      writeFile(join(root, "outside.sh"), "#!/bin/sh\n"),
    ]);
    await symlink(join(root, "outside.sh"), join(workflows, "link.sh"));
    await mkdir(join(workflows, "directory.sh"));
    const { service, run } = projectScripts();
    expect(await service.list(input)).toEqual({ directory, packageManager: "pnpm", scripts: [
      { id: "package.json:test", name: "test", command: "pnpm run test", source: "package.json", description: "vitest run" },
      { id: "package.json:build:dev", name: "build:dev", command: "pnpm run build:dev", source: "package.json", description: "vite build" },
      { id: "Makefile:build", name: "build", command: "make -f Makefile build", source: "Makefile" },
      { id: "Makefile:test-fast", name: "test-fast", command: "make -f Makefile test-fast", source: "Makefile" },
      { id: "Makefile:job_2.o", name: "job_2.o", command: "make -f Makefile job_2.o", source: "Makefile" },
      { id: "Makefile:bundle", name: "bundle", command: "make -f Makefile bundle", source: "Makefile" },
      { id: "workflow:bootstrap.json", name: "Bootstrap", command: "pnpm install", source: "workflow", description: "Install dependencies" },
      { id: "workflow:smoke check.sh", name: "smoke check", command: "bash './.moshi/workflows/smoke check.sh'", source: "workflow" },
    ] });
    expect(run).not.toHaveBeenCalled();
    await expect(access(join(directory, "ran-workflow"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([["pnpm-lock.yaml", "pnpm"], ["yarn.lock", "yarn"], ["bun.lockb", "bun"], ["bun.lock", "bun"], ["package-lock.json", "npm"]])
    ("detects %s and chooses %s commands", async (lockfile, packageManager) => {
      const { directory, input } = await fixture();
      await writeFile(join(directory, lockfile), "");
      await writeFile(join(directory, "package.json"), '{"scripts":{"test":"some test"}}');
      await expect(projectScripts().service.list(input)).resolves.toMatchObject({ packageManager,
        scripts: [{ name: "test", command: `${packageManager} run test` }],
      });
    });

  it("falls back to npm commands without a known manager and honors a declaration without a lockfile", async () => {
    const { directory, input } = await fixture();
    const { service } = projectScripts();
    await expect(service.list(input)).resolves.toEqual({ directory, packageManager: null, scripts: [] });
    const name = "a'b $(touch injected)";
    const manifest = join(directory, "package.json");
    await writeFile(manifest, JSON.stringify({ scripts: { [name]: "test" } }));
    await expect(service.list(input)).resolves.toMatchObject({ packageManager: null,
      scripts: [{ name, command: String.raw`npm run 'a'\''b $(touch injected)'` }],
    });
    await writeFile(manifest, '{"packageManager":"yarn@4.0.0","scripts":{"test":"test"}}');
    await expect(service.list(input)).resolves.toMatchObject({ packageManager: "yarn", scripts: [{ command: "yarn run test" }] });
  });

  it("caps results across sources and skips oversized metadata", async () => {
    const { directory, workflows, input } = await fixture();
    const manifest = join(directory, "package.json");
    const scripts = Object.fromEntries(Array.from({ length: 48 }, (_, index) => [`script${index}`, "test"]));
    await writeFile(manifest, JSON.stringify({ scripts }));
    await writeFile(join(directory, "Makefile"), "test:\n");
    await writeFile(join(workflows, "a.json"), JSON.stringify({ command: "x".repeat(8192) }));
    await writeFile(join(workflows, "b.sh"), "");
    await writeFile(join(workflows, "c.sh"), "");
    const { service } = projectScripts();
    const result = await service.list(input);
    expect(result.scripts).toHaveLength(50);
    expect(result.scripts.slice(-2).map(({ id }) => id)).toEqual(["Makefile:test", "workflow:b.sh"]);
    await writeFile(manifest, JSON.stringify({ scripts, padding: "x".repeat(128 * 1024) }));
    expect((await service.list(input)).scripts.map(({ id }) => id)).toEqual(["Makefile:test", "workflow:b.sh", "workflow:c.sh"]);
  });

  it("uses one literal SSH invocation and produces the same discovery results as the local path", async () => {
    const { root, directory, workflows, input } = await fixture();
    await writeFile(join(directory, "package.json"), '{"scripts":{"check":"a b"}}');
    await writeFile(join(directory, "bun.lock"), "");
    await writeFile(join(directory, "Makefile"), ".PHONY: test\ntest:\n");
    await writeFile(join(workflows, "deploy ' $(touch injected).json"), '{"command":"printf hello","description":"deploy"}');
    await writeFile(join(workflows, "smoke.sh"), "touch injected");
    const runner = vi.fn<RemoteCommandRunner["run"]>(async (_host, argv) => ({
      ...await execute("/bin/sh", ["-c", serializeRemoteArgv(argv)], { cwd: root }), exitCode: 0,
    }));
    const { service } = projectScripts(runner);
    const expected = await service.list(input);
    expect(expected.scripts).toHaveLength(4);
    expect(await service.list({ ...input, hostId: ssh.id })).toEqual(expected);
    expect(runner).toHaveBeenCalledExactlyOnceWith(ssh, expect.arrayContaining([directory]), { timeoutMs: 5000 });
    await expect(access(join(root, "injected"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(join(directory, "injected"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects invalid requests and missing hosts before accessing the filesystem or SSH", async () => {
    const { directory, input } = await fixture();
    const { service, run } = projectScripts();
    for (const value of [null, [], "input", { ...input, hostId: "" }, { ...input, hostId: "\0" }, { ...input, hostId: "unknown" },
      ...["relative", "~/work", "/root\nrepo", "/root\rrepo", "/root\0repo", `/${"a".repeat(4096)}`].map((path) => ({ hostId: ssh.id, directory: path }))]) {
      await expect(service.list(value)).rejects.toThrow(/invalid|host not found/iu);
    }
    const file = join(directory, "file.txt");
    await writeFile(file, "text");
    await expect(service.list({ ...input, directory: file })).rejects.toThrow("Invalid project scripts directory");
    expect(run).not.toHaveBeenCalled();
  });

  it("distinguishes the current user from a loopback SSH port forward and rejects incomplete remote output", async () => {
    const { directory } = await fixture();
    const loopback = { ...ssh, id: "loopback", address: "127.0.0.1", username: userInfo().username };
    const forwarded = { ...loopback, id: "forwarded", sshPort: 2222 };
    const { service, run } = projectScripts(vi.fn<RemoteCommandRunner["run"]>().mockResolvedValue({
      stdout: "\nMOSHI_RESULT\t0\t1048577\t\t\n", stderr: "", exitCode: 0,
    }), [loopback, forwarded]);
    await expect(service.list({ directory, hostId: loopback.id })).resolves.toMatchObject({ scripts: [] });
    expect(run).not.toHaveBeenCalled();
    await expect(service.list({ directory, hostId: forwarded.id })).rejects.toThrow("Incomplete host output");
    expect(run).toHaveBeenCalledTimes(1);
  });
});
