import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { build } from "vite";
import { ensureLocalShimInstalled, localShimArgs, localShimCommandPath, sanitizeProfileName } from "./shim-installer";

describe.skipIf(process.platform === "win32")("local MCP shim installer", process.platform === "darwin" ? { timeout: 15_000 } : {}, () => {
  const roots: string[] = [];

  function fixture() {
    const root = mkdtempSync(join(tmpdir(), "mcp-install-"));
    roots.push(root);
    const homeDir = join(root, "home with spaces");
    mkdirSync(homeDir, { mode: 0o700 });
    return { root, homeDir, profile: "dev.v2_test-x", socketPath: join(root, "missing.sock"), nodeExecPath: process.execPath, entryPath: join(root, "daemon-entry.js") };
  }

  function runtime(path: string): Record<string, string> {
    return Object.fromEntries(readFileSync(path, "utf8").trimEnd().split("\n").map((line) => {
      const delimiter = line.indexOf("=");
      return [line.slice(0, delimiter), line.slice(delimiter + 1)];
    }));
  }

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
  });

  it("installs executable and private runtime files and keeps the command stable through upgrades", () => {
    const options = fixture();
    const stable = ensureLocalShimInstalled(options);
    expect(stable.commandPath).toBe(localShimCommandPath(options.homeDir));
    expect(stable.runtimePath).toBe(join(dirname(stable.commandPath), "mcp-stdio-runtime.dev.v2_test-x.env"));
    expect(localShimArgs(options.profile)).toEqual(["--profile", "dev.v2_test-x"]);
    expect(statSync(stable.commandPath).mode & 0o777).toBe(0o700);
    expect(statSync(stable.runtimePath).mode & 0o777).toBe(0o600);
    expect(runtime(stable.runtimePath)).toEqual({
      MOSHI_MCP_SOCKET: options.socketPath, MOSHI_MCP_CACHE: stable.cachePath, MOSHI_MCP_NODE: process.execPath,
      MOSHI_MCP_ENTRY: options.entryPath, MOSHI_MCP_RUN_AS_NODE: "0",
    });
    const other = ensureLocalShimInstalled({ ...options, profile: "default", entryPath: join(options.root, "default.js") });
    const upgraded = ensureLocalShimInstalled({ ...options, entryPath: join(options.root, "updated.js"), runAsNode: true });
    expect(upgraded).toEqual(stable);
    expect(other.commandPath).toBe(stable.commandPath);
    expect(other.runtimePath).not.toBe(stable.runtimePath);
    expect(other.cachePath).not.toBe(stable.cachePath);
    expect(runtime(upgraded.runtimePath)).toMatchObject({ MOSHI_MCP_ENTRY: join(options.root, "updated.js"), MOSHI_MCP_RUN_AS_NODE: "1" });
    expect(runtime(other.runtimePath).MOSHI_MCP_ENTRY).toBe(join(options.root, "default.js"));
    expect(readdirSync(dirname(stable.commandPath)).sort()).toEqual([
      "mcp-stdio-runtime.default.env", "mcp-stdio-runtime.dev.v2_test-x.env", "moshi-mcp-stdio",
    ]);
  });

  it("rejects profile traversal, shell metacharacters, and newline-delimited path injection", () => {
    const options = fixture();
    const installed = ensureLocalShimInstalled(options);
    for (const profile of ["", ".", "..", "../../test", "$(touch marker)", "x;touch marker", "x\n", "中文"]) {
      expect(() => sanitizeProfileName(profile)).toThrow("Invalid Moshi MCP profile");
      expect(() => ensureLocalShimInstalled({ ...options, profile })).toThrow("Invalid Moshi MCP profile");
      const rejected = spawnSync(installed.commandPath, ["--profile", profile], { cwd: options.root, encoding: "utf8", timeout: 2_000 });
      expect(rejected).toMatchObject({ status: 1, stdout: "", stderr: expect.stringContaining("Invalid Moshi MCP profile") });
    }
    expect(() => ensureLocalShimInstalled({ ...options, entryPath: `${options.entryPath}\nMOSHI_MCP_NODE=/bin/sh` })).toThrow("Invalid absolute path");
    expect(runtime(installed.runtimePath).MOSHI_MCP_NODE).toBe(process.execPath);
    expect(existsSync(join(options.root, "marker"))).toBe(false);
  });

  it("reports missing pointers on stderr and refuses symlinked installation directories", () => {
    const options = fixture();
    const { commandPath } = ensureLocalShimInstalled(options);
    const missing = spawnSync(commandPath, localShimArgs("missing"), { encoding: "utf8", timeout: 2_000 });
    expect(missing).toMatchObject({ status: 1, stdout: "", stderr: expect.stringContaining("runtime pointer is missing") });
    rmSync(dirname(commandPath), { recursive: true });
    const foreign = join(options.root, "foreign");
    mkdirSync(foreign);
    symlinkSync(foreign, dirname(commandPath));
    expect(() => ensureLocalShimInstalled(options)).toThrow("Untrusted Moshi MCP installation directory");
    expect(readdirSync(foreign)).toEqual([]);
  });

  it("runs initialize and ping through the real daemon build without node-pty", { timeout: 25_000 }, async () => {
    const options = fixture();
    const outDir = join(options.root, "app's $(touch marker) = runtime");
    await build({ configFile: resolve("vite.daemon.config.ts"), logLevel: "silent", build: { outDir, emptyOutDir: true } });
    expect(readdirSync(outDir).sort()).toEqual(["daemon-entry.js", "moshi-pane.js", "package.json"]);
    const entryPath = join(outDir, "daemon-entry.js");
    const installed = ensureLocalShimInstalled({ ...options, entryPath });
    appendFileSync(installed.runtimePath, "UNRECOGNIZED=$(touch marker)\n");
    writeFileSync(installed.cachePath, JSON.stringify({ profile: options.profile, mode: "local", tools: [{ name: "cached" }] }), { mode: 0o600 });
    const input = [
      { jsonrpc: "2.0", method: "initialize", id: 1, params: { protocolVersion: "2024-11-05" } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", method: "ping", id: 2 },
      { jsonrpc: "2.0", method: "tools/list", id: 3 },
    ].map((message) => `${JSON.stringify(message)}\n`).join("");
    const invoke = () => spawnSync(installed.commandPath, localShimArgs(options.profile), {
      cwd: options.root, input, encoding: "utf8", timeout: 5_000,
      env: { ...process.env, HOME: options.homeDir, MOSHI_MCP_MODE: "remote", TEST_NODE_EXEC_PATH: process.execPath },
    });
    const expected = [
      { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2024-11-05", capabilities: { tools: { listChanged: true } }, serverInfo: { name: "moshi", version: "1.0.0" } } },
      { jsonrpc: "2.0", id: 2, result: {} },
      { jsonrpc: "2.0", id: 3, result: { tools: [{ name: "cached" }] } },
    ];
    const first = invoke();
    expect(first).toMatchObject({ status: 0, stderr: "" });
    expect(first.stdout).toBe(expected.map((message) => `${JSON.stringify(message)}\n`).join(""));
    expect(existsSync(join(options.root, "marker"))).toBe(false);

    const electron = join(outDir, "Electron");
    writeFileSync(electron, '#!/bin/sh\n[ "$ELECTRON_RUN_AS_NODE" = 1 ] || exit 9\nexec "$TEST_NODE_EXEC_PATH" "$@"\n');
    chmodSync(electron, 0o700);
    ensureLocalShimInstalled({ ...options, entryPath, nodeExecPath: electron });
    const second = invoke();
    expect(second).toMatchObject({ status: 0, stderr: "", stdout: first.stdout });
  });

  it("supports native binary mode without ELECTRON_RUN_AS_NODE or daemon-entry.js while preserving legacy Node mode", () => {
    const options = fixture();
    const nativeBin = join(options.root, "bin with spaces", "moshi-daemon");
    mkdirSync(dirname(nativeBin), { recursive: true });
    writeFileSync(
      nativeBin,
      '#!/bin/sh\nprintf "ELECTRON_RUN_AS_NODE=%s\\n" "${ELECTRON_RUN_AS_NODE-unset}"\nfor arg in "$@"; do printf "ARG=%s\\n" "$arg"; done\n',
      { mode: 0o700 },
    );
    chmodSync(nativeBin, 0o700);

    const installed = ensureLocalShimInstalled({
      homeDir: options.homeDir,
      profile: options.profile,
      socketPath: options.socketPath,
      nativeExecutable: nativeBin,
    });
    expect(runtime(installed.runtimePath)).toEqual({
      MOSHI_MCP_SOCKET: options.socketPath,
      MOSHI_MCP_CACHE: installed.cachePath,
      MOSHI_MCP_BINARY: nativeBin,
    });

    const invoked = spawnSync(installed.commandPath, localShimArgs(options.profile), {
      cwd: options.root,
      encoding: "utf8",
      timeout: process.platform === "darwin" ? 10_000 : 2_000,
      env: { ...process.env, HOME: options.homeDir, ELECTRON_RUN_AS_NODE: "1" },
    });
    expect(invoked.error).toBeUndefined();
    expect(invoked).toMatchObject({ status: 0, stderr: "" });
    expect(invoked.stdout).toBe([
      "ELECTRON_RUN_AS_NODE=unset",
      "ARG=mcp-stdio",
      "ARG=--socket",
      `ARG=${options.socketPath}`,
      "ARG=--cache",
      `ARG=${installed.cachePath}`,
      "ARG=--profile",
      `ARG=${options.profile}`,
      "ARG=--mode",
      "ARG=local",
      "",
    ].join("\n"));

    // Coexisting legacy Node profile still works through the same wrapper binary.
    const legacy = ensureLocalShimInstalled({ ...options, profile: "legacy-node" });
    expect(runtime(legacy.runtimePath)).toEqual({
      MOSHI_MCP_SOCKET: options.socketPath,
      MOSHI_MCP_CACHE: legacy.cachePath,
      MOSHI_MCP_NODE: process.execPath,
      MOSHI_MCP_ENTRY: options.entryPath,
      MOSHI_MCP_RUN_AS_NODE: "0",
    });

    // Rejects invalid nativeExecutable paths and tampered relative pointers.
    expect(() => ensureLocalShimInstalled({
      homeDir: options.homeDir,
      profile: options.profile,
      socketPath: options.socketPath,
      nativeExecutable: "relative/moshi-daemon",
    })).toThrow("Invalid absolute path for MOSHI_MCP_BINARY");
    expect(() => ensureLocalShimInstalled({
      homeDir: options.homeDir,
      profile: options.profile,
      socketPath: options.socketPath,
      nativeExecutable: `${nativeBin}\nMOSHI_MCP_NODE=/bin/sh`,
    })).toThrow("Invalid absolute path for MOSHI_MCP_BINARY");

    writeFileSync(installed.runtimePath, [
      `MOSHI_MCP_SOCKET=${options.socketPath}`,
      `MOSHI_MCP_CACHE=${installed.cachePath}`,
      "MOSHI_MCP_BINARY=relative/bin",
      "",
    ].join("\n"), { mode: 0o600 });
    const rejected = spawnSync(installed.commandPath, localShimArgs(options.profile), {
      cwd: options.root,
      encoding: "utf8",
      timeout: process.platform === "darwin" ? 10_000 : 2_000,
    });
    expect(rejected).toMatchObject({
      status: 1,
      stdout: "",
      stderr: expect.stringContaining("Invalid Moshi MCP runtime pointer"),
    });
  });
});
