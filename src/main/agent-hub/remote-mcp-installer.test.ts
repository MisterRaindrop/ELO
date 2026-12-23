import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import { serializeRemoteArgv } from "../providers/ccmux/ssh-runner";
import type { RemoteCommandResult, RemoteCommandRunner } from "../remote";
import {
  ensureRemoteShimInstalled,
  inspectRemoteHost,
  installRemoteMcp,
  uninstallRemoteMcp,
} from "./remote-mcp-installer";

const host: HostRecord = {
  id: "dev-linux", displayName: "Development Linux", address: "linux.example", sshPort: 22,
  username: "dev", authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "",
};
const profile = "stable";
const knownHostedUrl = "http://127.0.0.1:53111/mcp";
const actionChanged = { ok: true, changed: true };
const actionUnchanged = { ok: true, changed: false };

function execute(file: string, args: readonly string[], env: NodeJS.ProcessEnv, stdin?: string): Promise<RemoteCommandResult> {
  return new Promise((resolve, reject) => {
    const child = execFile(file, [...args], { env, timeout: 4_000 }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") reject(error);
      else resolve({ stdout, stderr, exitCode: Number(error?.code ?? 0) });
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(stdin);
  });
}

let scratch: string;
let home: string;
const shimPath = () => join(home, ".moshi/bin/moshi-mcp-stdio");

function shellRunner(options: {
  home?: string;
  path?: string;
  beforeCommit?: () => void | Promise<void>;
  editStdin?: (stdin: string) => string;
} = {}) {
  const run = vi.fn<RemoteCommandRunner["run"]>(async (_host, argv, commandOptions) => {
    expect(argv.slice(0, 2)).toEqual(["sh", "-c"]);
    let stdin = commandOptions?.stdin;
    if (stdin !== undefined) {
      await options.beforeCommit?.();
      stdin = options.editStdin?.(stdin) ?? stdin;
    }
    const command = serializeRemoteArgv(["/bin/sh", ...argv.slice(1)]);
    return execute("/bin/sh", ["-c", command], { HOME: options.home ?? home, PATH: options.path ?? "/usr/bin:/bin" }, stdin);
  });
  return { run };
}

function installer(runner = shellRunner()) {
  return { runner, profile, knownHostedUrl };
}

async function write(path: string, contents: string | Buffer, mode?: number) {
  await fs.mkdir(dirname(path), { recursive: true });
  await fs.writeFile(path, contents, { mode });
}

async function mode(path: string) {
  return (await fs.stat(path)).mode & 0o777;
}

const fixtures = [
  {
    client: "claude", path: ".claude.json", dir: ".claude",
    hosted: `{"mcpServers":{"moshi":{"type":"http","url":"${knownHostedUrl}","headers":{"Authorization":"Bearer an-old-token"}}}}\n`,
    conflict: '{"mcpServers":{"moshi":{"command":"/custom/daemon","args":["--custom"]}}}\n',
    other: '{"mcpServers":{"moshi":{"command":"/old/moshi-mcp-stdio","args":["--profile","preview"]}}}\n',
    unrelated: '{"locale":"中文","mcpServers":{"other":{"command":"my-other-mcp"}}}\n',
  },
  {
    client: "codex", path: ".codex/config.toml", dir: ".codex",
    hosted: `[mcp_servers.moshi]\nurl = "${knownHostedUrl}"\nhttp_headers = { Authorization = "Bearer an-old-token" }\n`,
    conflict: '[mcp_servers.moshi]\ncommand = "/custom/daemon"\nargs = ["--custom"]\n',
    other: '[mcp_servers.moshi]\ncommand = "/old/moshi-mcp-stdio"\nargs = ["--profile", "preview"]\n',
    unrelated: '# settings preserved\nmodel = "model-x"\n\n[mcp_servers.other]\ncommand = "my-other-mcp"\n',
  },
] as const;

describe.skipIf(process.platform === "win32")("remote MCP installer through POSIX sh", () => {
  beforeEach(async () => {
    scratch = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "moshi-remote-mcp-"));
    home = join(scratch, "user's $HOME [test]");
    await fs.mkdir(home);
  });

  afterEach(async () => {
    await fs.rm(scratch, { recursive: true, force: true });
  });

  it("inspects all clients in one read-only call using remote HOME and CLI detection", async () => {
    await fs.mkdir(join(home, ".gemini/config/skills"), { recursive: true });
    expect((await inspectRemoteHost(host, installer())).agyDetected).toBe(false);
    await fs.mkdir(join(home, ".gemini/antigravity-cli"));
    const searchPath = join(scratch, "cli-bin");
    await write(join(searchPath, "claude"), "#!/bin/sh\nexit 1\n", 0o700);
    const config = join(home, ".codex/config.toml");
    await write(config, fixtures[1].unrelated);
    const beforeStat = await fs.stat(config);
    const before = await fs.readdir(home, { recursive: true });
    const runner = shellRunner({ path: searchPath });
    expect(await inspectRemoteHost(host, installer(runner))).toEqual({
      remoteHome: home, shimPath: shimPath(), claudeDetected: true, codexDetected: true, agyDetected: true,
      mcpTargets: [...fixtures, { client: "agy", path: ".gemini/config/mcp_config.json" }].map(({ client, path }) => ({
        targetId: `remote:${host.id}:${client}`, client, isDefaultAccount: true,
        accountLabel: host.displayName, configPath: join(home, path), cliInstalled: true, state: "not_installed",
      })),
    });
    expect(runner.run).toHaveBeenCalledTimes(1);
    expect(await fs.readdir(home, { recursive: true })).toEqual(before);
    expect(await fs.readFile(config, "utf8")).toBe(fixtures[1].unrelated);
    expect(await fs.stat(config)).toMatchObject({ ino: beforeStat.ino, mtimeMs: beforeStat.mtimeMs });
  });

  it("detects agy in PATH and guards profile, conflict and invalid JSON on the nested MCP path", async () => {
    const bin = join(scratch, "tools");
    await write(join(bin, "agy"), "#!/bin/sh\nexit 0\n", 0o700);
    const options = installer(shellRunner({ path: bin }));
    const inspect = async () => (await inspectRemoteHost(host, options)).mcpTargets[2];
    const path = join(home, ".gemini/config/mcp_config.json");
    expect(await inspect()).toMatchObject({ state: "not_installed", configPath: path, cliInstalled: true });
    await write(path, fixtures[0].other);
    expect(await inspect()).toMatchObject({ state: "other_profile", detectedProfile: "preview" });
    await write(path, fixtures[0].conflict);
    expect(await inspect()).toMatchObject({ state: "conflict" });
    expect(await installRemoteMcp(host, "agy", options)).toMatchObject({ needsConfirmation: true });
    expect(await installRemoteMcp(host, "agy", { ...options, force: true })).toEqual(actionChanged);
    expect(await inspect()).toMatchObject({ state: "installed" });
    expect(JSON.parse(await fs.readFile(path, "utf8")).mcpServers.moshi).toEqual({ command: shimPath(), args: ["--profile", profile] });
    expect(await uninstallRemoteMcp(host, "agy", options)).toEqual(actionChanged);
    await write(path, "{");
    expect(await inspect()).toMatchObject({ state: "parse_error" });
    expect(await installRemoteMcp(host, "agy", { ...options, force: true })).toMatchObject({ ok: false });
    expect(await fs.readFile(path, "utf8")).toBe("{");
  });

  it("rejects a relative remote HOME", async () => {
    await expect(inspectRemoteHost(host, installer(shellRunner({ home: "relative" })))).rejects.toThrow();
    expect(await fs.readdir(home)).toEqual([]);
  });

  it("reports invalid UTF-8 and nonregular files as per-client read failures without modifying them", async () => {
    const invalid = Buffer.from([0xef, 0xff, 0x80]);
    const claudePath = join(home, ".claude.json");
    await fs.mkdir(join(home, ".claude"));
    await write(claudePath, invalid);
    await fs.mkdir(join(home, ".codex/config.toml"), { recursive: true });
    const options = installer();
    expect((await inspectRemoteHost(host, options)).mcpTargets.map(({ state }) => state)).toEqual(["parse_error", "parse_error", "cli_missing"]);
    expect(await installRemoteMcp(host, "claude", { ...options, force: true })).toMatchObject({ ok: false });
    expect(await fs.readFile(claudePath)).toEqual(invalid);
    expect(await fs.stat(join(home, ".codex/config.toml")).then((entry) => entry.isDirectory())).toBe(true);
  });

  describe.each(fixtures)("$client configuration", ({ client, path, dir, hosted, conflict, other, unrelated }) => {
    async function status(options = installer()) {
      return (await inspectRemoteHost(host, options)).mcpTargets.find((target) => target.client === client);
    }

    it("creates a private config on first install and is idempotent", async () => {
      const config = join(home, path);
      const options = installer();
      expect(await uninstallRemoteMcp(host, client, options)).toEqual(actionUnchanged);
      expect(await fs.readdir(home)).toEqual([]);
      expect(await installRemoteMcp(host, client, options)).toEqual(actionChanged);
      await fs.mkdir(join(home, dir), { recursive: true });
      expect(await mode(config)).toBe(0o600);
      expect(await fs.stat(`${config}.moshi-backup`).catch(() => null)).toBeNull();
      expect(await status(options)).toMatchObject({ state: "installed" });
      const before = await fs.stat(config);
      expect(await installRemoteMcp(host, client, options)).toEqual(actionUnchanged);
      expect((await fs.stat(config)).ino).toBe(before.ino);
      expect(await uninstallRemoteMcp(host, client, options)).toEqual(actionChanged);
      expect(await status(options)).toMatchObject({ state: "not_installed" });
      expect(await fs.readFile(config, "utf8")).not.toContain("moshi");
      expect(await uninstallRemoteMcp(host, client, options)).toEqual(actionUnchanged);
    });

    it("migrates the known legacy HTTP entry and leaves no active hosted credentials", async () => {
      const config = join(home, path);
      await fs.mkdir(join(home, dir));
      await write(config, hosted, 0o644);
      const options = installer();
      expect(await status(options)).toMatchObject({ state: "outdated" });
      expect(await installRemoteMcp(host, client, options)).toEqual(actionChanged);
      expect(await status(options)).toMatchObject({ state: "installed" });
      const edited = await fs.readFile(config, "utf8");
      expect(edited).not.toContain("an-old-token");
      expect(edited).not.toContain(knownHostedUrl);
      expect(await mode(config)).toBe(0o600);
      await expect(fs.stat(config + ".moshi-backup")).rejects.toMatchObject({ code: "ENOENT" });
      expect(await uninstallRemoteMcp(host, client, options)).toEqual(actionChanged);
      expect(await fs.readFile(config, "utf8")).not.toContain("moshi");
      expect(await fs.readFile(config + ".moshi-backup", "utf8")).not.toContain("an-old-token");
    });

    it.each(["conflict", "other_profile"] as const)("requires confirmation for %s and preserves it on uninstall", async (reason) => {
      const config = join(home, path);
      const original = reason === "conflict" ? conflict : other;
      await fs.mkdir(join(home, dir));
      await write(config, original);
      const options = installer();
      expect(await status(options)).toMatchObject({ state: reason });
      expect(await installRemoteMcp(host, client, options)).toMatchObject({
        ok: false, needsConfirmation: true, confirmationReason: reason,
      });
      expect(await uninstallRemoteMcp(host, client, options)).toMatchObject({ ok: false });
      expect(await fs.readFile(config, "utf8")).toBe(original);
      expect(await installRemoteMcp(host, client, { ...options, force: true })).toEqual(actionChanged);
      expect(await status(options)).toMatchObject({ state: "installed" });
      expect(await uninstallRemoteMcp(host, client, options)).toEqual(actionChanged);
      expect(await fs.readFile(config, "utf8")).not.toContain("moshi");
    });

    it("atomically replaces a linked config's real file and precisely uninstalls around external entries", async () => {
      const config = join(home, path);
      const actual = join(home, "dotfiles $quoted", `user's-${client}\n`);
      await fs.mkdir(join(home, dir));
      await write(actual, unrelated, 0o640);
      await fs.symlink(actual, config);
      const original = await fs.stat(actual);
      const options = installer();
      expect(await installRemoteMcp(host, client, options)).toEqual(actionChanged);
      expect(await status(options)).toMatchObject({ state: "installed" });
      expect(await fs.readlink(config)).toBe(actual);
      expect((await fs.stat(actual)).ino).not.toBe(original.ino);
      expect(await mode(actual)).toBe(0o640);
      expect(await mode(`${actual}.moshi-backup`)).toBe(0o600);
      expect(await fs.readFile(`${actual}.moshi-backup`, "utf8")).toBe(unrelated);
      expect(await uninstallRemoteMcp(host, client, options)).toEqual(actionChanged);
      expect(await fs.readFile(actual, "utf8")).toBe(unrelated);
      expect(await fs.readlink(config)).toBe(actual);
      expect((await fs.readdir(dirname(actual))).sort()).toEqual([`user's-${client}\n`, `user's-${client}\n.moshi-backup`]);
    });
  });

  it("reprobes and edits the new bytes when a concurrent writer changes the hash", async () => {
    const config = join(home, ".claude.json");
    const newer = '{"editedByAnotherProcess":true}\n';
    await write(config, '{}\n');
    let commits = 0;
    const runner = shellRunner({ beforeCommit: async () => {
      if (++commits === 1) await fs.writeFile(config, newer);
    } });
    expect(await installRemoteMcp(host, "claude", installer(runner))).toEqual(actionChanged);
    expect(commits).toBe(2);
    expect(runner.run).toHaveBeenCalledTimes(4);
    expect(JSON.parse(await fs.readFile(config, "utf8"))).toMatchObject({
      editedByAnotherProcess: true, mcpServers: { moshi: { command: shimPath() } },
    });
    expect(await fs.readFile(`${config}.moshi-backup`, "utf8")).toBe(newer);
  });

  it("checks the physical target even when the replacement link points to identical bytes", async () => {
    const config = join(home, ".claude.json");
    const first = join(home, "first.json");
    const second = join(home, "second.json");
    await write(first, '{}\n');
    await write(second, '{}\n');
    await fs.symlink("first.json", config);
    let commits = 0;
    const runner = shellRunner({ beforeCommit: async () => {
      if (++commits !== 1) return;
      await fs.unlink(config);
      await fs.symlink("second.json", config);
    } });
    expect(await installRemoteMcp(host, "claude", installer(runner))).toEqual(actionChanged);
    expect(commits).toBe(2);
    expect(await fs.readFile(first, "utf8")).toBe('{}\n');
    expect(await fs.readFile(second, "utf8")).toContain("moshi-mcp-stdio");
    expect(await fs.readlink(config)).toBe("second.json");
  });

  it("retries if a previously missing config appears as an empty file", async () => {
    const config = join(home, ".codex/config.toml");
    let commits = 0;
    const runner = shellRunner({ beforeCommit: async () => {
      if (++commits === 1) await write(config, "", 0o640);
    } });
    expect(await installRemoteMcp(host, "codex", installer(runner))).toEqual(actionChanged);
    expect(commits).toBe(2);
    expect(await mode(config)).toBe(0o640);
    expect(await fs.readFile(`${config}.moshi-backup`, "utf8")).toBe("");
  });

  it("stops after at most three retries when the remote config keeps changing", async () => {
    const config = join(home, ".claude.json");
    await write(config, '{}\n');
    let commits = 0;
    const runner = shellRunner({ beforeCommit: () => fs.writeFile(config, `{"revision":${++commits}}\n`) });
    expect(await installRemoteMcp(host, "claude", installer(runner))).toMatchObject({ ok: false, message: expect.stringContaining("持续") });
    expect(commits).toBe(4);
    expect(await fs.readFile(config, "utf8")).toBe('{"revision":4}\n');
    expect(await fs.readdir(home)).toEqual([".claude.json"]);
  });

  it("serializes competing actions on the same host and relative path", async () => {
    const runner = shellRunner();
    const options = installer(runner);
    expect(await Promise.all([
      installRemoteMcp(host, "codex", options), installRemoteMcp(host, "codex", options),
    ])).toEqual([actionChanged, actionUnchanged]);
    expect(runner.run).toHaveBeenCalledTimes(3);
  });

  it("rejects a symlink backup and preserves the original file and backup destination", async () => {
    const config = join(home, ".claude.json");
    await write(config, '{}\n');
    const destination = join(scratch, "backup-victim");
    await write(destination, "unchanged");
    await fs.symlink(destination, `${config}.moshi-backup`);
    expect(await installRemoteMcp(host, "claude", installer())).toMatchObject({ ok: false, message: expect.stringContaining(".moshi-backup") });
    expect(await fs.readFile(config, "utf8")).toBe('{}\n');
    expect(await fs.readFile(destination, "utf8")).toBe("unchanged");
    expect(await fs.readlink(`${config}.moshi-backup`)).toBe(destination);
    expect((await fs.readdir(home)).sort()).toEqual([".claude.json", ".claude.json.moshi-backup"]);
  });

  it("rejects truncated stdin before publishing the config or its backup and cleans up temps", async () => {
    const config = join(home, ".claude.json");
    await write(config, '{}\n');
    const runner = shellRunner({ editStdin: (stdin) => stdin.slice(0, -1) });
    expect(await installRemoteMcp(host, "claude", installer(runner))).toMatchObject({ ok: false });
    expect(await fs.readFile(config, "utf8")).toBe('{}\n');
    expect(await fs.readdir(home)).toEqual([".claude.json"]);
  });

  it("deploys and executes the shared wrapper for Rust and Node profiles with private permissions", async () => {
    const rust = join(scratch, "install 'v1'", "moshi-daemon");
    const node = join(scratch, "node runtime/bin/node");
    const entry = join(scratch, "install $(ignored)", "daemon-entry.js");
    const runtimeDir = join(home, ".moshi/daemon/run/profile with spaces");
    const stub = '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$TEST_ARGV"\nprintf \'%s\\n\' \'{"jsonrpc":"2.0","id":1,"result":{}}\'\n';
    await write(rust, stub, 0o700);
    await write(node, stub, 0o700);
    await write(entry, "// entry");
    await fs.mkdir(dirname(shimPath()), { recursive: true, mode: 0o755 });
    const runner = shellRunner();
    const rustShim = await ensureRemoteShimInstalled(host, { runner, profile, engine: "rust", execPath: rust, runtimeDir, remoteHome: home });
    const nodeShim = await ensureRemoteShimInstalled(host, { runner, profile: "preview.2-rc", engine: "node", execPath: node, entryPath: entry, runtimeDir });
    expect(rustShim.commandPath).toBe(shimPath());
    expect(nodeShim.commandPath).toBe(rustShim.commandPath);
    expect(await mode(join(home, ".moshi"))).toBe(0o700);
    expect(await mode(dirname(shimPath()))).toBe(0o700);
    expect(await mode(shimPath())).toBe(0o700);
    const output = join(scratch, "argv");
    for (const [engine, execPath, entryPath, name, shim] of [
      ["rust", rust, "", profile, rustShim], ["node", node, entry, "preview.2-rc", nodeShim],
    ] as const) {
      expect(shim.runtimePath).toBe(join(dirname(shimPath()), `mcp-stdio-runtime.${name}.env`));
      expect(await mode(shim.runtimePath)).toBe(0o600);
      expect(await fs.readFile(shim.runtimePath, "utf8")).toBe([
        `MOSHI_MCP_ENGINE=${engine}`, `MOSHI_MCP_EXEC=${execPath}`, `MOSHI_MCP_ENTRY=${entryPath}`,
        `MOSHI_MCP_PROXY_DIR=${runtimeDir}/mcp-proxies`, `MOSHI_MCP_CACHE=${runtimeDir}/mcp-tools-cache.json`, "",
      ].join("\n"));
      const result = await execute(shimPath(), ["--profile", name], { HOME: home, TEST_ARGV: output });
      expect(result).toEqual({ stdout: '{"jsonrpc":"2.0","id":1,"result":{}}\n', stderr: "", exitCode: 0 });
      expect((await fs.readFile(output, "utf8")).trimEnd().split("\n")).toEqual([
        ...(entryPath ? [entryPath] : []), "mcp-stdio", "--proxy-dir", shim.proxyDir,
        "--cache", shim.cachePath, "--profile", name, "--mode", "remote",
      ]);
    }
    for (const name of ["", "..", "../../preview", "stable $(printf invalid)", "stable\npreview"]) {
      const result = await execute(shimPath(), ["--profile", name], { HOME: home, TEST_ARGV: output });
      expect(result).toEqual({ stdout: "", stderr: expect.stringContaining("Invalid Moshi MCP profile"), exitCode: 1 });
    }
    await expect(ensureRemoteShimInstalled(host, { runner, profile: "../other", engine: "rust", execPath: rust, runtimeDir })).rejects.toThrow("Invalid Moshi MCP profile");
    expect(runner.run).toHaveBeenCalledTimes(2);
    expect((await fs.readdir(dirname(shimPath()))).sort()).toEqual([
      "mcp-stdio-runtime.preview.2-rc.env", "mcp-stdio-runtime.stable.env", "moshi-mcp-stdio",
    ]);
  });

  it.each([".moshi", ".moshi/bin"])("refuses to deploy through a symlink at %s", async (relative) => {
    const directory = join(scratch, "external-directory");
    await fs.mkdir(directory, { mode: 0o755 });
    await fs.chmod(directory, 0o755);
    const linked = join(home, relative);
    await fs.mkdir(dirname(linked), { recursive: true });
    await fs.symlink(directory, linked);
    const execPath = join(scratch, "moshi-daemon");
    await write(execPath, "#!/bin/sh\nexit 0\n", 0o700);
    await expect(ensureRemoteShimInstalled(host, { runner: shellRunner(), profile, engine: "rust", execPath, runtimeDir: scratch })).rejects.toThrow();
    expect(await fs.readlink(linked)).toBe(directory);
    expect(await fs.readdir(directory)).toEqual([]);
    expect(await mode(directory)).toBe(0o755);
  });
});
