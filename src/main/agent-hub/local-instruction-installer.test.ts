import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GlobalInstructionsConfig } from "../../shared/settings/agent-hub-channels";
import { applyManagedFence } from "./instruction-editor";
import { composeInstructionBody, InstructionStore } from "./instruction-store";
import { findEnclosingGitRepo, LocalInstructionInstaller } from "./local-instruction-installer";

const config: GlobalInstructionsConfig = {
  schemaVersion: 1, placement: "bottom", common: "Common policy",
  byClient: { codex: "Codex policy" }, byHost: { local: "Local policy" },
};
const changed = { ok: true, changed: true };
const claudeId = "local:claude:default";
const codexId = "local:codex:default";
let scratch: string;
let home: string;
const claudePath = () => join(home, ".claude", "CLAUDE.md");
const codexPath = () => join(home, ".codex", "AGENTS.md");

beforeEach(async () => {
  scratch = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "moshi-local-instructions-"));
  home = join(scratch, "home");
  await fs.mkdir(home);
});

afterEach(async () => {
  await fs.rm(scratch, { recursive: true, force: true });
});

async function write(path: string, contents: string, mode?: number) {
  await fs.mkdir(dirname(path), { recursive: true });
  await fs.writeFile(path, contents, { mode });
}

async function mode(path: string) {
  return (await fs.stat(path)).mode & 0o777;
}

function installer(options: Partial<ConstructorParameters<typeof LocalInstructionInstaller>[0]> = {}) {
  return new LocalInstructionInstaller({ homeDir: home, profile: "stable", ...options });
}

describe("global instructions store", () => {
  it("has a read-only default and saves private, independently cloned configs", async () => {
    const store = new InstructionStore(home);
    expect(store.get()).toEqual({ schemaVersion: 1, placement: "bottom", common: "", byClient: {}, byHost: {} });
    expect(await fs.readdir(home)).toEqual([]);
    const saved = store.save({
      placement: "top", common: " General\r\none\r ", byClient: { [" codex "]: " Specific\n", unsupported: "ignored" },
      byHost: JSON.parse('{" local ":" Host \\r\\n","bad\\u0000key":"ignored","__proto__":"ignored","constructor":"ignored"}'),
    } as Parameters<InstructionStore["save"]>[0]);
    expect(saved.byClient).toEqual({ codex: " Specific\n" });
    expect(saved.byHost).toEqual({ local: " Host \r\n" });
    expect(composeInstructionBody(saved, "codex", "local")).toBe("General\none\n\nSpecific\n\nHost");
    expect(composeInstructionBody(saved, "claude", "constructor")).toBe("General\none");
    saved.byHost.local = "mutated";
    store.get().byClient.codex = "mutated";
    expect(new InstructionStore(home).get()).toEqual(store.get());
    expect(store.get().byHost.local).toBe(" Host \r\n");
    if (process.platform !== "win32") {
      expect(await mode(join(home, "agent-hub"))).toBe(0o700);
      expect(await mode(join(home, "agent-hub", "instructions.json"))).toBe(0o600);
    }
    expect(await fs.readdir(join(home, "agent-hub"))).toEqual(["instructions.json"]);
  });

  it("rejects invalid values, oversized UTF-8 payloads and reserved markers without replacing the stored source", () => {
    const store = new InstructionStore(home);
    const valid = store.save(config);
    expect(() => store.save({ ...config, byClient: { codex: 42 as unknown as string } })).toThrow();
    expect(() => store.save({ ...config, common: "字".repeat(90_000) })).toThrow("256 KiB");
    expect(() => store.save({ ...config, byHost: { local: "   <!-- moshi:managed:end -->" } })).toThrow("reserved");
    expect(() => store.save({ ...config, byClient: { codex: "<!-- moshi:managed:begin malformed -->" } })).toThrow("reserved");
    expect(() => store.save({ ...config, common: "<!-- moshi:managed:end -->" })).toThrow("reserved");
    expect(store.get()).toEqual(valid);
    expect(new InstructionStore(home).get()).toEqual(valid);
  });
});

describe.skipIf(process.platform === "win32")("local instruction installer", () => {
  it("discovers default and managed accounts and previews without creating paths", async () => {
    const account = join(home, "accounts", "work");
    const local = installer({ listManagedAccounts: async () => [
      { id: "work", provider: "codex", label: "Work", configDir: account },
      { id: "c", provider: "claude", label: "Claude Work", configDir: join(account, "claude") },
    ] });
    expect(await local.inspectAll(config)).toMatchObject([
      { targetId: claudeId, filePath: claudePath(), isDefaultAccount: true, state: "not_installed", fileExists: false },
      { targetId: codexId, filePath: codexPath(), isDefaultAccount: true, state: "not_installed", fileExists: false },
      { targetId: "local:agy:default", filePath: join(home, ".gemini/config/GEMINI.md"), state: "not_installed" },
      { targetId: "local:codex:work", accountLabel: "Work", accountId: "work", filePath: join(account, "AGENTS.md") },
      { targetId: "local:claude:c", isDefaultAccount: false, filePath: join(account, "claude", "CLAUDE.md") },
    ]);
    const preview = await local.previewTarget("local:codex:work", config);
    expect(preview).toMatchObject({ ok: true, composedBody: "Common policy\n\nCodex policy\n\nLocal policy" });
    expect(await local.removeTarget(claudeId, config)).toEqual({ ok: true, changed: false });
    expect(await fs.readdir(home)).toEqual([]);

    expect(await local.applyTarget("local:codex:work", config)).toEqual(changed);
    expect(await fs.readFile(join(account, "AGENTS.md"), "utf8")).toBe(preview.resultingPreview);
    expect(await mode(account)).toBe(0o700);
    expect(await mode(join(account, "AGENTS.md"))).toBe(0o600);
    expect((await local.inspectAll(config))[3]).toMatchObject({ fileExists: true, state: "installed" });
    expect(await local.syncDefaultTargets(config)).toEqual({
      results: [{ ...changed, targetId: claudeId }, { ...changed, targetId: codexId }, { ...changed, targetId: "local:agy:default" }],
    });
  });

  it.each(["directory", "worktree file"])("blocks a physical ancestor with a .git %s including a missing descendant", async (kind) => {
    const repo = join(scratch, "repo");
    const actual = join(repo, "deep", "CLAUDE.md");
    await write(actual, "Project instructions");
    if (kind === "directory") await fs.mkdir(join(repo, ".git"));
    else await fs.writeFile(join(repo, ".git"), "gitdir: ../modules/repo");
    await fs.mkdir(dirname(claudePath()));
    await fs.symlink(actual, claudePath());
    await fs.symlink(join(repo, "missing"), dirname(codexPath()));
    await fs.symlink(repo, join(home, ".gemini"));
    expect(await findEnclosingGitRepo(claudePath())).toBe(repo);
    expect(await findEnclosingGitRepo(codexPath())).toBe(repo);

    const local = installer();
    const detail = `目标路径指向 Git 仓库（${repo}），已拒绝修改`;
    expect(await local.inspectAll(config)).toMatchObject([
      { state: "git_repo_blocked", detail, fileExists: true },
      { state: "git_repo_blocked", detail, fileExists: false },
      { client: "agy", state: "git_repo_blocked", detail, fileExists: false },
    ]);
    expect(await local.previewTarget(claudeId, config)).toMatchObject({ ok: false, message: detail });
    expect(await local.applyTarget(claudeId, config, { force: true })).toEqual({ ok: false, message: detail });
    expect(await local.removeTarget(claudeId, config, { force: true })).toEqual({ ok: false, message: detail });
    expect(await local.applyTarget(codexId, config, { force: true })).toEqual({ ok: false, message: detail });
    expect(await fs.readdir(dirname(actual))).toEqual(["CLAUDE.md"]);
    await expect(fs.lstat(join(repo, "missing"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(actual, "utf8")).toBe("Project instructions");
  });

  it("atomically edits through a non-Git symlink with one private backup and preserves outside bytes", async () => {
    const original = "\uFEFFFirst\r\n\r\nUser content   ";
    const actual = join(scratch, "dotfiles", "actual.md");
    await write(actual, original, 0o640);
    await fs.mkdir(dirname(codexPath()));
    await fs.symlink("../../dotfiles/actual.md", codexPath());
    const inode = (await fs.stat(actual)).ino;
    const local = installer();
    const preview = await local.previewTarget(codexId, config);
    expect(preview).toMatchObject({ ok: true, target: { state: "not_installed" } });
    expect(await fs.readdir(dirname(actual))).toEqual(["actual.md"]);
    expect(await local.applyTarget(codexId, config)).toEqual(changed);
    expect(await fs.readlink(codexPath())).toBe("../../dotfiles/actual.md");
    expect(await fs.readFile(actual, "utf8")).toBe(preview.resultingPreview);
    expect((await fs.stat(actual)).ino).not.toBe(inode);
    expect(await mode(actual)).toBe(0o640);
    const backup = actual + ".moshi-backup";
    expect(await mode(backup)).toBe(0o600);
    expect(await fs.readFile(backup, "utf8")).toBe(original);
    expect(await local.removeTarget(codexId, config)).toEqual(changed);
    expect(await fs.readFile(actual, "utf8")).toBe(original);
    expect(await fs.readFile(backup, "utf8")).toBe(original);
    expect(await fs.readlink(codexPath())).toBe("../../dotfiles/actual.md");
    expect((await fs.readdir(dirname(actual))).sort()).toEqual(["actual.md", "actual.md.moshi-backup"]);
  });

  it.each(["drift", "other_profile", "malformed_fence"])("bulk sync skips %s, managed accounts and Git paths", async (state) => {
    const installed = applyManagedFence(null, {
      profile: state === "other_profile" ? "dev" : "stable",
      composedBody: composeInstructionBody(config, "claude", "local"), placement: config.placement,
    });
    if (!installed.ok) throw new Error(installed.message);
    const text = state === "drift" ? installed.nextText.replace("Common policy", "Edited")
      : state === "malformed_fence" ? installed.nextText.replace("<!-- moshi:managed:end -->", "") : installed.nextText;
    await write(claudePath(), text);
    const repo = join(scratch, "repository");
    await fs.mkdir(join(repo, ".git"), { recursive: true });
    await fs.symlink(repo, dirname(codexPath()));
    const managed = join(home, "managed");
    const local = installer({ listManagedAccounts: async () => [
      { id: "work", provider: "codex", label: "Work", configDir: managed },
    ] });
    expect((await local.inspectAll(config)).map((target) => target.state)).toEqual([
      state, "git_repo_blocked", "not_installed", "not_installed",
    ]);
    expect(await local.syncDefaultTargets(config)).toEqual({ results: [{ ...changed, targetId: "local:agy:default" }] });
    expect(await fs.readFile(claudePath(), "utf8")).toBe(text);
    expect(await fs.readdir(repo)).toEqual([".git"]);
    await expect(fs.lstat(managed)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
