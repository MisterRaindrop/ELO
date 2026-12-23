import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inspectClaudeMcpConfig, inspectCodexMcpConfig } from "./config-editor";
import { withFileLock } from "./file-mutex";
import { LocalMcpInstaller, type LocalMcpInstallerOptions } from "./local-mcp-installer";

const expected = {
  command: "/Users/alice/.moshi/bin/moshi-mcp-stdio",
  profile: "stable",
  args: ["--profile", "stable"],
};

let home: string;

beforeEach(async () => {
  home = await fs.mkdtemp(join(tmpdir(), "moshi-mcp-installer-"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(home, { recursive: true, force: true });
});

function installer(options: Partial<LocalMcpInstallerOptions> = {}) {
  return new LocalMcpInstaller({ expected, homeDir: home, pathEnv: "", verifyAfterMs: 0, ...options });
}

async function fileMode(path: string): Promise<number> {
  return (await fs.stat(path)).mode & 0o777;
}

describe("withFileLock", () => {
  it("serializes a key across rejection and lets a different key progress independently", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const events: string[] = [];
    const first = withFileLock("local\0/config-a", async () => {
      events.push("first");
      await held;
      throw new Error("write failed");
    });
    const failure = expect(first).rejects.toThrow("write failed");
    const second = withFileLock("local\0/config-a", () => events.push("second"));
    try {
      await withFileLock("local\0/config-b", () => events.push("independent"));
      expect(events).toEqual(["first", "independent"]);
    } finally {
      release();
    }
    await failure;
    await second;
    expect(events).toEqual(["first", "independent", "second"]);
  });
});

describe("LocalMcpInstaller", () => {
  it.each(["", " \r\n\t"])("installs into a blank Antigravity mcp_config.json (%j)", async raw => {
    const service = installer();
    const path = join(home, ".gemini/config/mcp_config.json");
    await fs.mkdir(join(home, ".gemini/config"), { recursive: true });
    await fs.writeFile(path, raw);
    expect((await service.inspectAll())[2]).toMatchObject({ state: "not_installed", configPath: path });
    expect(await service.uninstallTarget("agy:default")).toEqual({ ok: true, changed: false });
    expect(await fs.readFile(path, "utf8")).toBe(raw);
    expect(await service.installTarget("agy:default")).toEqual({ ok: true, changed: true });
    const config = { mcpServers: { moshi: { command: expected.command, args: expected.args } } };
    expect(await fs.readFile(path, "utf8")).toBe(JSON.stringify(config, null, 2) + "\n");
    expect(await service.uninstallTarget("agy:default")).toEqual({ ok: true, changed: true });
    expect(JSON.parse(await fs.readFile(path, "utf8"))).toEqual({ mcpServers: {} });
  });

  it("does not infer agy from Gemini or a skill placement alone", async () => {
    await fs.mkdir(join(home, ".gemini/config/skills"), { recursive: true });
    const configDir = join(home, "work");
    await fs.mkdir(configDir);
    const service = installer({ listManagedAccounts: async () => [{ id: "work", provider: "agy", configDir, label: "Work" }] });
    expect((await service.inspectAll()).slice(2).map(item => item.cliInstalled)).toEqual([false, false]);
    await fs.writeFile(join(configDir, "mcp_config.json"), "{}");
    expect((await service.inspectAll()).slice(2).map(item => item.cliInstalled)).toEqual([false, true]);
    await fs.mkdir(join(home, ".gemini/antigravity-cli"));
    expect((await installer().inspectAll())[2].cliInstalled).toBe(true);
  });

  it.each(["https://name:value@host.test/", "https://host.test/?key=value", "https://host.test/?auth=value"])(
    "suppresses backups of third-party URLs containing credentials in %s", async url => {
      await fs.mkdir(join(home, ".claude"));
      const config = join(home, ".claude.json");
      await fs.writeFile(config, JSON.stringify({ mcpServers: { other: { url } } }));
      expect(await installer().installTarget("claude:default")).toEqual({ ok: true, changed: true });
      await expect(fs.stat(config + ".moshi-backup")).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it("discovers Antigravity via its MCP config and installs the exact stdio shim through installAllDefaults", async () => {
    const service = installer();
    const path = join(home, ".gemini/config/mcp_config.json");
    await fs.mkdir(join(home, ".gemini/config"), { recursive: true });
    const other = { url: "https://example.test", headers: { "X-User": "keep" } };
    await fs.writeFile(path, JSON.stringify({ state: 3, mcpServers: { other } }));
    expect(await service.installAllDefaults()).toEqual([{ targetId: "agy:default", result: { ok: true, changed: true } }]);
    expect(JSON.parse(await fs.readFile(path, "utf8"))).toEqual({
      state: 3, mcpServers: { other, moshi: { command: expected.command, args: expected.args } },
    });
    expect((await service.inspectAll())[2]).toMatchObject({ state: "installed", configPath: path });
    await service.uninstallTarget("agy:default");
    expect(JSON.parse(await fs.readFile(path, "utf8"))).toEqual({ state: 3, mcpServers: { other } });
  });

  it.skipIf(process.platform === "win32")("atomically replaces a dotfile's real target and protects a one-time backup", async () => {
    const initial = '{"numStartups":42,"projects":{}}\n';
    const dotfiles = join(home, "dotfiles");
    const target = join(dotfiles, "claude.json");
    const config = join(home, ".claude.json");
    await fs.mkdir(dotfiles);
    await fs.mkdir(join(home, ".claude"));
    await fs.writeFile(target, initial);
    await fs.chmod(target, 0o640);
    const originalInode = (await fs.stat(target)).ino;
    const link = "dotfiles/claude.json";
    await fs.symlink(link, config);

    const service = installer();
    expect(await service.installTarget("claude:default")).toEqual({ ok: true, changed: true });
    expect(await fs.readlink(config)).toBe(link);
    expect(await fs.realpath(config)).toBe(await fs.realpath(target));
    expect((await fs.stat(target)).ino).not.toBe(originalInode);
    expect(await fileMode(target)).toBe(0o640);
    expect(await fs.readFile(target + ".moshi-backup", "utf8")).toBe(initial);
    expect(await fileMode(target + ".moshi-backup")).toBe(0o600);
    await expect(fs.lstat(config + ".moshi-backup")).rejects.toMatchObject({ code: "ENOENT" });
    expect(inspectClaudeMcpConfig(await fs.readFile(config, "utf8"), expected).state).toBe("installed");

    expect(await service.installTarget("claude:default")).toEqual({ ok: true, changed: false });
    expect(await service.uninstallTarget("claude:default")).toEqual({ ok: true, changed: true });
    expect(JSON.parse(await fs.readFile(config, "utf8"))).toEqual({ ...JSON.parse(initial), mcpServers: {} });
    expect(await fs.readFile(target + ".moshi-backup", "utf8")).toBe(initial);
    expect((await fs.readdir(dotfiles)).sort()).toEqual(["claude.json", "claude.json.moshi-backup"]);
  });

  it.skipIf(process.platform === "win32")("creates a private config if only the CLI executable is detected", async () => {
    const bin = join(home, "bin");
    await fs.mkdir(bin);
    const cli = join(bin, "codex");
    await fs.writeFile(cli, "#!/bin/sh\nexit 0\n", { mode: 0o700 });

    const service = installer({ pathEnv: bin });
    expect(await service.inspectAll()).toMatchObject([
      { targetId: "claude:default", cliInstalled: false, state: "cli_missing" },
      { targetId: "codex:default", cliInstalled: true, state: "not_installed" },
      { targetId: "agy:default", cliInstalled: false, state: "cli_missing" },
    ]);
    expect(await service.installTarget("codex:default")).toEqual({ ok: true, changed: true });
    const config = join(home, ".codex", "config.toml");
    expect(await fileMode(config)).toBe(0o600);
    expect(inspectCodexMcpConfig(await fs.readFile(config, "utf8"), expected).state).toBe("installed");
    await expect(fs.lstat(config + ".moshi-backup")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.skipIf(process.platform === "win32")("rejects a symlinked backup without touching either file", async () => {
    const config = join(home, ".claude.json");
    const elsewhere = join(home, "elsewhere");
    await fs.mkdir(join(home, ".claude"));
    await fs.writeFile(config, "{}");
    await fs.writeFile(elsewhere, "unchanged");
    await fs.symlink(elsewhere, config + ".moshi-backup");

    expect(await installer().installTarget("claude:default")).toMatchObject({ ok: false, message: expect.stringContaining(".moshi-backup") });
    expect(await fs.readFile(config, "utf8")).toBe("{}");
    expect(await fs.readFile(elsewhere, "utf8")).toBe("unchanged");
    expect(await fs.readlink(config + ".moshi-backup")).toBe(elsewhere);
    expect((await fs.readdir(home)).every((name) => !name.endsWith(".tmp"))).toBe(true);
  });

  it("re-reads and merges a change during the original CAS attempt", async () => {
    const config = join(home, ".claude.json");
    await fs.mkdir(join(home, ".claude"));
    await fs.writeFile(config, '{"numStartups":1}');
    const createBackup = fs.link.bind(fs);
    const backup = vi.spyOn(fs, "link").mockImplementationOnce(async (source, destination) => {
      await createBackup(source, destination);
      await fs.writeFile(config, '{"numStartups":2,"projects":{"external":{}}}');
    });
    const rename = vi.spyOn(fs, "rename");

    expect(await installer().installTarget("claude:default")).toEqual({ ok: true, changed: true });
    expect(backup).toHaveBeenCalledTimes(1);
    expect(rename).toHaveBeenCalledTimes(1);
    const installed = await fs.readFile(config, "utf8");
    expect(JSON.parse(installed)).toMatchObject({ numStartups: 2, projects: { external: {} } });
    expect(inspectClaudeMcpConfig(installed, expected).state).toBe("installed");
    expect(await fs.readFile(config + ".moshi-backup", "utf8")).toBe('{"numStartups":1}');
  });

  it("stops after three retries if the file keeps changing", async () => {
    const config = join(home, ".claude.json");
    await fs.mkdir(join(home, ".claude"));
    await fs.writeFile(config, "{}");
    const open = fs.open.bind(fs);
    let changes = 0;
    vi.spyOn(fs, "open").mockImplementation(async (path, flags, mode) => {
      const handle = await open(path, flags, mode);
      if (flags === "wx" && basename(String(path)).startsWith(".claude.json.") && String(path).endsWith(".tmp")) {
        await fs.writeFile(config, JSON.stringify({ changes: ++changes }));
      }
      return handle;
    });
    const rename = vi.spyOn(fs, "rename");

    expect(await installer().installTarget("claude:default")).toMatchObject({ ok: false, message: expect.stringContaining("持续") });
    expect(changes).toBe(4);
    expect(rename).not.toHaveBeenCalled();
    expect(await fs.readFile(config, "utf8")).toBe('{"changes":4}');
    expect((await fs.readdir(home)).every((name) => !name.endsWith(".tmp"))).toBe(true);
  });

  it("retries if an external rename leaves the final read on the previous inode", async () => {
    const config = join(home, ".claude.json");
    const replacement = join(home, "external-save");
    await fs.mkdir(join(home, ".claude"));
    await fs.writeFile(config, '{"numStartups":1}');
    await fs.writeFile(replacement, '{"numStartups":2}');
    const physical = await fs.realpath(config);
    const open = fs.open.bind(fs);
    let reads = 0;
    vi.spyOn(fs, "open").mockImplementation(async (path, flags, mode) => {
      const handle = await open(path, flags, mode);
      if (path === physical && typeof flags === "number" && ++reads === 3) {
        await fs.rename(replacement, physical);
      }
      return handle;
    });

    expect(await installer().installTarget("claude:default")).toEqual({ ok: true, changed: true });
    const installed = await fs.readFile(config, "utf8");
    expect(JSON.parse(installed)).toMatchObject({ numStartups: 2 });
    expect(inspectClaudeMcpConfig(installed, expected).state).toBe("installed");
  });

  it("reports immediate Claude Code writeback after atomic publication", async () => {
    const config = join(home, ".claude.json");
    await fs.mkdir(join(home, ".claude"));
    await fs.writeFile(config, '{"numStartups":1}');
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, "rename").mockImplementationOnce(async (source, destination) => {
      await rename(source, destination);
      await fs.writeFile(config, '{"numStartups":2}');
    });

    expect(await installer().installTarget("claude:default")).toEqual({
      ok: false,
      message: "检测到运行中的 Claude Code 回写了配置，请关闭后重试或稍后重试。",
    });
    expect(await fs.readFile(config, "utf8")).toBe('{"numStartups":2}');
    expect(await fs.readFile(config + ".moshi-backup", "utf8")).toBe('{"numStartups":1}');
  });

  it.skipIf(process.platform === "win32")("serializes different account paths that resolve to one physical file", async () => {
    const managed = join(home, "managed");
    const config = join(home, ".claude.json");
    await fs.mkdir(join(home, ".claude"));
    await fs.mkdir(managed);
    await fs.writeFile(config, "{}");
    await fs.symlink(config, join(managed, ".claude.json"));
    const service = installer({
      listManagedAccounts: async () => [{ id: "work", provider: "claude", label: "Work", configDir: managed }],
    });
    const rename = vi.spyOn(fs, "rename");

    const results = await Promise.all([service.installTarget("claude:default"), service.installTarget("claude:work")]);
    expect(results).toContainEqual({ ok: true, changed: true });
    expect(results).toContainEqual({ ok: true, changed: false });
    expect(rename).toHaveBeenCalledTimes(1);
    expect(await fs.readFile(config + ".moshi-backup", "utf8")).toBe("{}");
  });

  it("discovers and edits each managed account independently", async () => {
    const work = join(home, "profiles", "work");
    const personal = join(home, "profiles", "personal");
    await fs.mkdir(work, { recursive: true });
    await fs.mkdir(personal, { recursive: true });
    const service = installer({
      listManagedAccounts: async () => [
        { id: "work", provider: "claude", label: "Work", configDir: work },
        { id: "personal", provider: "codex", label: "Personal", configDir: personal },
      ],
    });
    expect(await service.inspectAll()).toMatchObject([
      { targetId: "claude:default", isDefaultAccount: true, state: "cli_missing" },
      { targetId: "codex:default", isDefaultAccount: true, state: "cli_missing" },
      { targetId: "agy:default", isDefaultAccount: true, state: "cli_missing" },
      { targetId: "claude:work", accountId: "work", accountLabel: "Work", isDefaultAccount: false, configPath: join(work, ".claude.json"), state: "not_installed" },
      { targetId: "codex:personal", accountId: "personal", accountLabel: "Personal", isDefaultAccount: false, configPath: join(personal, "config.toml"), state: "not_installed" },
    ]);
    expect(await service.installAllDefaults()).toEqual([]);
    expect(await service.installTarget("claude:work")).toEqual({ ok: true, changed: true });
    expect(await service.installTarget("codex:personal")).toEqual({ ok: true, changed: true });
    expect((await service.inspectAll()).filter(entry => !entry.isDefaultAccount).map((entry) => entry.state)).toEqual(["installed", "installed"]);
    expect(await service.uninstallTarget("claude:work")).toEqual({ ok: true, changed: true });
    expect(await service.uninstallTarget("codex:personal")).toEqual({ ok: true, changed: true });
    expect((await service.inspectAll()).filter(entry => !entry.isDefaultAccount).map((entry) => entry.state)).toEqual(["not_installed", "not_installed"]);
    expect(await service.uninstallTarget("codex:missing")).toMatchObject({ ok: false });
  });

  it("installs only eligible defaults and requires confirmation to replace a custom entry", async () => {
    const managed = join(home, "managed");
    const claude = join(home, ".claude.json");
    const codex = join(home, ".codex", "config.toml");
    const conflict = '{"mcpServers":{"moshi":{"command":"custom"}}}';
    await fs.mkdir(join(home, ".claude"));
    await fs.mkdir(join(home, ".codex"));
    await fs.mkdir(managed);
    await fs.writeFile(claude, conflict);
    const service = installer({
      listManagedAccounts: async () => [{ id: "work", provider: "codex", label: "Work", configDir: managed }],
    });

    expect(await service.installAllDefaults()).toEqual([
      { targetId: "codex:default", result: { ok: true, changed: true } },
    ]);
    expect(await service.installAllDefaults()).toEqual([]);
    expect(await fs.readFile(claude, "utf8")).toBe(conflict);
    await expect(fs.lstat(join(managed, "config.toml"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(inspectCodexMcpConfig(await fs.readFile(codex, "utf8"), expected).state).toBe("installed");
    expect(await service.uninstallTarget("claude:default")).toMatchObject({ ok: false });
    expect(await service.installTarget("claude:default")).toMatchObject({ ok: false, needsConfirmation: true, confirmationReason: "conflict" });
    expect(await service.installTarget("claude:default", { force: true })).toEqual({ ok: true, changed: true });
  });

  it("skips the other profile while migrating a known legacy default", async () => {
    const knownHostedUrl = "http://127.0.0.1:42340/mcp";
    const claude = join(home, ".claude.json");
    const codex = join(home, ".codex", "config.toml");
    await fs.mkdir(join(home, ".claude"));
    await fs.mkdir(join(home, ".codex"));
    await fs.writeFile(claude, JSON.stringify({
      mcpServers: { moshi: { type: "http", url: knownHostedUrl, headers: { Authorization: "Bearer old" } } },
    }));
    const dev = '[mcp_servers.moshi]\ncommand = "' + expected.command + '"\nargs = ["--profile", "dev"]\n';
    await fs.writeFile(codex, dev);

    const service = installer({ knownHostedUrl });
    expect((await service.inspectAll()).map(({ state }) => state)).toEqual(["outdated", "other_profile", "cli_missing"]);
    expect(await service.installAllDefaults()).toEqual([
      { targetId: "claude:default", result: { ok: true, changed: true } },
    ]);
    expect(await fs.readFile(codex, "utf8")).toBe(dev);
    expect(inspectClaudeMcpConfig(await fs.readFile(claude, "utf8"), expected).state).toBe("installed");
  });
});
