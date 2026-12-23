import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import type { GlobalInstructionsConfig } from "../../shared/settings/agent-hub-channels";
import { serializeRemoteArgv } from "../providers/ccmux/ssh-runner";
import type { RemoteCommandResult, RemoteCommandRunner } from "../remote";
import {
  applyRemoteInstruction,
  inspectRemoteInstructions,
  previewRemoteInstruction,
  removeRemoteInstruction,
} from "./remote-instruction-installer";

const host: HostRecord = {
  id: "dev-linux", displayName: "Development Linux", address: "linux.example", sshPort: 22,
  username: "dev", authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "",
};
const config: GlobalInstructionsConfig = {
  schemaVersion: 1, placement: "bottom", common: "Common policy $(touch injected)",
  byClient: { codex: "Codex policy" }, byHost: { [host.id]: "Host policy" },
};
const changed = { ok: true, changed: true };
let scratch: string;
let home: string;
const claudePath = () => join(home, ".claude", "CLAUDE.md");
const codexPath = () => join(home, ".codex", "AGENTS.md");

function execute(argv: readonly string[], stdin?: string): Promise<RemoteCommandResult> {
  const command = serializeRemoteArgv(["/bin/sh", ...argv.slice(1)]);
  return new Promise((resolve, reject) => {
    const child = execFile("/bin/sh", ["-c", command], {
      cwd: scratch, env: { HOME: home, PATH: "/usr/bin:/bin" }, timeout: 5_000,
    }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") reject(error);
      else resolve({ stdout, stderr, exitCode: Number(error?.code ?? 0) });
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(stdin);
  });
}

function installer(hooks: { beforeCommit?: () => Promise<void>; editStdin?: (stdin: string) => string } = {}) {
  const run = vi.fn<RemoteCommandRunner["run"]>(async (_host, argv, options) => {
    expect(argv.slice(0, 2)).toEqual(["sh", "-c"]);
    let stdin = options?.stdin;
    if (stdin !== undefined) {
      await hooks.beforeCommit?.();
      stdin = hooks.editStdin?.(stdin) ?? stdin;
    }
    return execute(argv, stdin);
  });
  return { runner: { run }, profile: "stable" };
}

async function write(path: string, contents: string, mode?: number) {
  await fs.mkdir(dirname(path), { recursive: true });
  await fs.writeFile(path, contents, { mode });
}

async function mode(path: string) {
  return (await fs.stat(path)).mode & 0o777;
}

describe.skipIf(process.platform === "win32")("remote instruction installer through POSIX sh", () => {
  beforeEach(async () => {
    scratch = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "moshi-remote-instructions-"));
    home = join(scratch, "user's $HOME [test]");
    await fs.mkdir(home);
  });

  afterEach(async () => {
    await fs.rm(scratch, { recursive: true, force: true });
  });

  it("inspects all clients in one read-only command and previews without creating files", async () => {
    const options = installer();
    const user = "\uFEFF# Existing\r\n";
    await write(codexPath(), user);
    const before = await fs.stat(codexPath());
    expect(await inspectRemoteInstructions(host, config, options)).toMatchObject([
      {
        targetId: `remote:${host.id}:claude`, filePath: claudePath(), hostId: host.id,
        state: "not_installed", fileExists: false, isDefaultAccount: true,
      },
      { targetId: `remote:${host.id}:codex`, filePath: codexPath(), state: "not_installed", fileExists: true },
      { client: "agy", filePath: join(home, ".gemini/config/GEMINI.md"), state: "not_installed" },
    ]);
    expect(options.runner.run).toHaveBeenCalledTimes(1);
    expect(await previewRemoteInstruction(host, "codex", config, options)).toMatchObject({
      ok: true, composedBody: `${config.common}\n\nCodex policy\n\nHost policy`,
      target: { fileExists: true, state: "not_installed" },
      resultingPreview: expect.stringContaining(user),
    });
    expect(await previewRemoteInstruction(host, "claude", config, options)).toMatchObject({
      ok: true, target: { fileExists: false },
    });
    expect(options.runner.run.mock.calls.every(([, , commandOptions]) => commandOptions?.stdin === undefined)).toBe(true);
    expect(await fs.readdir(home, { recursive: true })).toEqual([".codex", ".codex/AGENTS.md"]);
    expect(await fs.readFile(codexPath(), "utf8")).toBe(user);
    expect(await fs.stat(codexPath())).toMatchObject({ ino: before.ino, mtimeMs: before.mtimeMs });
  });

  it.each(["directory", "worktree file"])("blocks existing and missing targets under a .git %s", async (kind) => {
    const repo = join(scratch, "repo");
    const actual = join(repo, "nested", "AGENTS.md");
    await write(actual, "Git project");
    if (kind === "directory") await fs.mkdir(join(repo, ".git"));
    else await fs.writeFile(join(repo, ".git"), "gitdir: ../worktrees/test");
    await fs.mkdir(dirname(codexPath()));
    await fs.symlink(actual, codexPath());
    await fs.symlink(repo, join(home, ".gemini"));
    await fs.symlink(join(repo, "uncreated", "nested"), dirname(claudePath()));

    const options = installer();
    const message = `目标路径指向 Git 仓库（${repo}），已拒绝修改`;
    expect(await inspectRemoteInstructions(host, config, options)).toMatchObject([
      { state: "git_repo_blocked", detail: message, fileExists: false },
      { state: "git_repo_blocked", detail: message, fileExists: true },
      { client: "agy", state: "git_repo_blocked", detail: message, fileExists: false },
    ]);
    expect(await previewRemoteInstruction(host, "claude", config, options)).toMatchObject({ ok: false, message });
    for (const client of ["claude", "codex", "agy"] as const) {
      expect(await applyRemoteInstruction(host, client, config, { ...options, force: true })).toEqual({ ok: false, message });
      expect(await removeRemoteInstruction(host, client, config, { ...options, force: true })).toEqual({ ok: false, message });
    }
    expect(options.runner.run.mock.calls.every(([, , commandOptions]) => commandOptions?.stdin === undefined)).toBe(true);
    expect(await fs.readFile(actual, "utf8")).toBe("Git project");
    expect(await fs.readdir(dirname(actual))).toEqual(["AGENTS.md"]);
    await expect(fs.lstat(join(repo, "uncreated"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rechecks the enclosing Git repo at commit time before creating a backup", async () => {
    const repo = join(scratch, "newly-initialized");
    const actual = join(repo, "nested", "instructions.md");
    await write(actual, "Original");
    await fs.mkdir(dirname(claudePath()));
    await fs.symlink(actual, claudePath());
    const options = installer({ beforeCommit: () => fs.writeFile(join(repo, ".git"), "gitdir: elsewhere") });
    expect(await applyRemoteInstruction(host, "claude", config, options)).toEqual({
      ok: false, message: `目标路径指向 Git 仓库（${repo}），已拒绝修改`,
    });
    expect(options.runner.run).toHaveBeenCalledTimes(2);
    expect(await fs.readFile(actual, "utf8")).toBe("Original");
    expect(await fs.readdir(dirname(actual))).toEqual(["instructions.md"]);
  });

  it("retries a CAS conflict against the latest user bytes and backs up that version", async () => {
    await write(claudePath(), "old");
    const newer = "\uFEFFNew user content\r\n\r\nLast line  ";
    let commits = 0;
    const options = installer({ beforeCommit: async () => {
      if (++commits === 1) await fs.writeFile(claudePath(), newer);
    } });
    expect(await applyRemoteInstruction(host, "claude", config, options)).toEqual(changed);
    expect(commits).toBe(2);
    expect(options.runner.run).toHaveBeenCalledTimes(4);
    expect(await fs.readFile(claudePath(), "utf8")).toContain(newer);
    expect(await fs.readFile(claudePath() + ".moshi-backup", "utf8")).toBe(newer);
  });

  it("gives up after three retries without overwriting recurring concurrent edits", async () => {
    await write(claudePath(), "old");
    let commits = 0;
    const options = installer({ beforeCommit: () => fs.writeFile(claudePath(), `User change ${++commits}`) });
    expect(await applyRemoteInstruction(host, "claude", config, options)).toMatchObject({ ok: false });
    expect(commits).toBe(4);
    expect(await fs.readFile(claudePath(), "utf8")).toBe("User change 4");
    expect(await fs.readdir(dirname(claudePath()))).toEqual(["CLAUDE.md"]);
  });

  it("preserves symlinks, exact user bytes, file mode, and the first private backup", async () => {
    const actual = join(scratch, "dotfiles $quoted", "user's notes\n");
    const original = "\uFEFF# User\r\n\r\nKeep trailing spaces   ";
    await write(actual, original, 0o640);
    await fs.mkdir(dirname(codexPath()));
    await fs.symlink(actual, codexPath());
    const originalInode = (await fs.stat(actual)).ino;
    const options = installer();
    const preview = await previewRemoteInstruction(host, "codex", config, options);
    expect(await applyRemoteInstruction(host, "codex", config, options)).toEqual(changed);
    expect(await fs.readFile(actual, "utf8")).toBe(preview.resultingPreview);
    expect(await fs.readlink(codexPath())).toBe(actual);
    expect((await fs.stat(actual)).ino).not.toBe(originalInode);
    expect(await mode(actual)).toBe(0o640);
    const backup = actual + ".moshi-backup";
    expect(await mode(backup)).toBe(0o600);
    expect(await fs.readFile(backup, "utf8")).toBe(original);
    expect(await applyRemoteInstruction(host, "codex", config, options)).toEqual({ ok: true, changed: false });
    expect(await removeRemoteInstruction(host, "codex", config, options)).toEqual(changed);
    expect(await fs.readFile(actual, "utf8")).toBe(original);
    expect(await fs.readlink(codexPath())).toBe(actual);
    expect(await fs.readFile(backup, "utf8")).toBe(original);
    expect((await fs.readdir(dirname(actual))).sort()).toEqual(["user's notes\n", "user's notes\n.moshi-backup"]);
    await expect(fs.lstat(join(scratch, "injected"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("creates a new private file only on apply and verifies the base64 payload before editing", async () => {
    const options = installer();
    expect(await removeRemoteInstruction(host, "claude", config, options)).toEqual({ ok: true, changed: false });
    expect(await fs.readdir(home)).toEqual([]);
    expect(await applyRemoteInstruction(host, "claude", config, options)).toEqual(changed);
    expect(await mode(dirname(claudePath()))).toBe(0o700);
    expect(await mode(claudePath())).toBe(0o600);
    const original = await fs.readFile(claudePath(), "utf8");
    const truncated = installer({ editStdin: (stdin) => stdin.slice(4) });
    expect(await applyRemoteInstruction(host, "claude", { ...config, common: "Changed" }, truncated)).toMatchObject({ ok: false });
    expect(await fs.readFile(claudePath(), "utf8")).toBe(original);
    expect(await fs.readdir(dirname(claudePath()))).toEqual(["CLAUDE.md"]);
    expect(await removeRemoteInstruction(host, "claude", config, options)).toEqual(changed);
    expect(await fs.readFile(claudePath(), "utf8")).toBe("");
  });

  it.each(["drift", "other_profile"] as const)("requires confirmation for %s on apply and remove", async (reason) => {
    const options = installer();
    const original = "User's content\n";
    await write(claudePath(), original);
    const initial = reason === "other_profile" ? { ...options, profile: "dev" } : options;
    expect(await applyRemoteInstruction(host, "claude", config, initial)).toEqual(changed);
    if (reason === "drift") {
      const installed = await fs.readFile(claudePath(), "utf8");
      await fs.writeFile(claudePath(), installed.replace("Common policy", "Manual change"));
    }
    const before = await fs.readFile(claudePath(), "utf8");
    const confirmation = {
      ok: false, needsConfirmation: true, confirmationReason: reason,
      existingManaged: expect.stringContaining(reason === "drift" ? "Manual change" : "Common policy"),
    };
    expect((await inspectRemoteInstructions(host, config, options))[0].state).toBe(reason);
    expect(await applyRemoteInstruction(host, "claude", config, options)).toMatchObject(confirmation);
    expect(await removeRemoteInstruction(host, "claude", config, options)).toMatchObject(confirmation);
    expect(await fs.readFile(claudePath(), "utf8")).toBe(before);
    expect(await removeRemoteInstruction(host, "claude", config, { ...options, force: true })).toEqual(changed);
    expect(await fs.readFile(claudePath(), "utf8")).toBe(original);
  });
});
