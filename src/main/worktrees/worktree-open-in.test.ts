import { describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import { detectLocalOpenInApps, expandLocalPath, openWorktreeInApp, parseWorktreeOpenInInput } from "./worktree-open-in";

const localHost: HostRecord = {
  id: "local",
  displayName: "Mac",
  address: "localhost",
  sshPort: 22,
  username: "me",
  authKind: "ssh-agent",
  preferredTransport: "ssh",
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:00:00.000Z",
};

const remoteHost: HostRecord = {
  ...localHost,
  id: "remote",
  displayName: "Prod",
  address: "10.0.0.5",
  username: "ubuntu",
};

const dirStat = () => ({ isDirectory: () => true, isSymbolicLink: () => false });
const fileStat = () => ({ isDirectory: () => false, isSymbolicLink: () => false });

describe("worktree-open-in", () => {
  it("detects installed macOS apps asynchronously via app bundles and CLI fallbacks (including agy)", async () => {
    const apps = await detectLocalOpenInApps({
      platform: "darwin",
      home: "/Users/me",
      envPath: "/usr/bin",
      access: async (candidate) => {
        if (
          candidate === "/Applications/Cursor.app"
          || candidate === "/usr/local/bin/code"
          || candidate === "/opt/homebrew/bin/agy"
        ) return;
        throw new Error("ENOENT");
      },
    });
    expect(apps).toEqual([
      { id: "finder", label: "Finder", labelZh: "访达", available: true },
      { id: "terminal", label: "Terminal", labelZh: "终端", available: true },
      { id: "vscode", label: "VS Code", labelZh: "VS Code", available: true },
      { id: "cursor", label: "Cursor", labelZh: "Cursor", available: true },
      { id: "antigravity", label: "Antigravity", labelZh: "Antigravity", available: true },
    ]);

    const minimal = await detectLocalOpenInApps({
      platform: "darwin",
      home: "/Users/me",
      envPath: "",
      access: async () => { throw new Error("ENOENT"); },
    });
    expect(minimal.filter((app) => app.available).map((app) => app.id)).toEqual(["finder", "terminal"]);
  });

  it("opens iTerm when Terminal.app is unavailable and iTerm is installed", async () => {
    const spawnProcess = vi.fn(async () => undefined);
    const deps = {
      platform: "darwin" as const, home: "/Users/me", exists: (name: string) => name === "/Applications/iTerm.app",
      localUser: "me", lstatSync: dirStat, statSync: dirStat, realpathSync: (p: string) => p, spawnProcess,
    };
    await expect(openWorktreeInApp({ hostId: "local", path: "~/repo", target: "terminal" }, localHost, deps)).resolves.toEqual({ ok: true });
    expect(spawnProcess).toHaveBeenCalledWith("open", ["-a", "iTerm", "/Users/me/repo"]);
  });

  it("validates and parses open-in requests", () => {
    expect(parseWorktreeOpenInInput({ hostId: "local", path: "~/repo", target: "finder" })).toEqual({
      hostId: "local",
      path: "~/repo",
      target: "finder",
    });
    expect(expandLocalPath("~/repo", "/Users/me", "darwin")).toBe("/Users/me/repo");
    expect(() => parseWorktreeOpenInInput({ hostId: "local", path: "relative/path", target: "finder" })).toThrow();
    expect(() => parseWorktreeOpenInInput({ hostId: "local", path: "/repo", target: "unknown" })).toThrow();
  });

  it("detects and opens Linux files and editors and reports missing binaries", async () => {
    const spawnProcess = vi.fn(async () => undefined);
    const deps = {
      platform: "linux" as const, home: "/home/me", envPath: "/opt/bin:/usr/bin",
      exists: (name: string) => ["/usr/bin/xdg-open", "/opt/bin/code", "/home/me/.local/bin/cursor", "/usr/bin/konsole"].includes(name),
      localUser: "me", lstatSync: dirStat, statSync: dirStat, realpathSync: (p: string) => p, spawnProcess,
    };
    expect((await detectLocalOpenInApps(deps)).filter((app) => app.available).map((app) => app.id)).toEqual(["finder", "terminal", "vscode", "cursor"]);
    const input = { hostId: "local", path: "~/work tree" };
    for (const target of ["finder", "terminal", "vscode", "cursor"]) {
      await expect(openWorktreeInApp({ ...input, target }, localHost, deps)).resolves.toEqual({ ok: true });
    }
    expect(spawnProcess.mock.calls).toEqual([
      ["/usr/bin/xdg-open", ["/home/me/work tree"]],
      ["/usr/bin/konsole", ["--workdir", "/home/me/work tree"], { cwd: "/home/me/work tree" }],
      ["/opt/bin/code", ["/home/me/work tree"]],
      ["/home/me/.local/bin/cursor", ["--new-window", "/home/me/work tree"]],
    ]);
    const missing = { ...deps, exists: () => false };
    expect((await detectLocalOpenInApps(missing)).every((app) => !app.available)).toBe(true);
    await expect(openWorktreeInApp({ ...input, target: "terminal" }, localHost, missing)).resolves.toMatchObject({ ok: false });
  });

  it.each([
    ["x-terminal-emulator", []],
    ["gnome-terminal", ["--working-directory", "/home/me/repo"]],
    ["kitty", ["--directory", "/home/me/repo"]],
    ["alacritty", ["--working-directory", "/home/me/repo"]],
  ] as const)("starts %s in the worktree", async (terminal, args) => {
    const spawnProcess = vi.fn(async () => undefined);
    const deps = {
      platform: "linux" as const, home: "/home/me", which: (name: string) => name === terminal,
      localUser: "me", lstatSync: dirStat, statSync: dirStat, realpathSync: (p: string) => p, spawnProcess,
    };
    await expect(openWorktreeInApp({ hostId: "local", path: "~/repo", target: "terminal" }, localHost, deps)).resolves.toEqual({ ok: true });
    expect(spawnProcess).toHaveBeenCalledWith(terminal, args, { cwd: "/home/me/repo" });
  });

  it("detects and launches Windows Explorer, Terminal, VS Code batch shim and Cursor", async () => {
    const spawnProcess = vi.fn(async () => undefined);
    const home = String.raw`C:\Users\me`;
    const directory = String.raw`C:\Users\me\my %repo% & tools; !`;
    const code = String.raw`D:\Program Files\VS Code\bin\code.cmd`;
    const cursor = String.raw`C:\Users\me\AppData\Local\Programs\Cursor\Cursor.exe`;
    const wt = String.raw`C:\Users\me\AppData\Local\Microsoft\WindowsApps\wt.exe`;
    const explorer = String.raw`C:\Windows\explorer.exe`;
    const cmd = String.raw`C:\Windows\System32\cmd.exe`;
    const deps = {
      platform: "win32" as const, home, envPath: String.raw`"D:\Program Files\VS Code\bin";C:\Tools`,
      env: { ComSpec: cmd }, exists: (name: string) => [code, cursor, explorer, wt].includes(name),
      localUser: "me", lstatSync: dirStat, statSync: dirStat, realpathSync: (p: string) => p, spawnProcess,
    };
    expect((await detectLocalOpenInApps(deps)).filter((app) => app.available).map((app) => app.id)).toEqual(["finder", "terminal", "vscode", "cursor"]);
    await expect(openWorktreeInApp({ hostId: "local", path: String.raw`~\my %repo% & tools; !`, target: "finder" }, localHost, deps)).resolves.toEqual({ ok: true });
    expect(spawnProcess).toHaveBeenCalledWith(explorer, [directory]);
    await expect(openWorktreeInApp({ hostId: "local", path: directory, target: "terminal" }, localHost, deps)).resolves.toEqual({ ok: true });
    expect(spawnProcess).toHaveBeenCalledWith(wt, ["-d", "."], { cwd: directory });
    await expect(openWorktreeInApp({ hostId: "local", path: directory, target: "vscode" }, localHost, deps)).resolves.toEqual({ ok: true });
    expect(spawnProcess).toHaveBeenCalledWith(cmd, ["/d", "/v:off", "/s", "/c", '""%MOSHI_OPEN_IN_EXECUTABLE%" "%MOSHI_OPEN_IN_DIRECTORY%""'], {
      windowsVerbatimArguments: true,
      env: { ComSpec: cmd, MOSHI_OPEN_IN_EXECUTABLE: code, MOSHI_OPEN_IN_DIRECTORY: directory },
    });
    const unc = String.raw`\\host\share\work tree`;
    await expect(openWorktreeInApp({ hostId: "local", path: unc, target: "cursor" }, localHost, deps)).resolves.toEqual({ ok: true });
    expect(spawnProcess).toHaveBeenCalledWith(cursor, ["--new-window", unc]);
    expect(() => parseWorktreeOpenInInput({ hostId: "local", path: "C:relative", target: "finder" }, "win32")).toThrow("Invalid worktree path");
  });

  it.each(["pwsh.exe", "powershell.exe"])("starts %s in a new Windows console when Windows Terminal is absent", async (terminal) => {
    const spawnProcess = vi.fn(async () => undefined);
    const directory = String.raw`C:\Work (2026)\Repo`;
    const deps = {
      platform: "win32" as const, env: {}, which: (name: string) => name === terminal,
      localUser: "me", lstatSync: dirStat, statSync: dirStat, realpathSync: (p: string) => p, spawnProcess,
    };
    await expect(openWorktreeInApp({ hostId: "local", path: directory, target: "terminal" }, localHost, deps)).resolves.toEqual({ ok: true });
    expect(spawnProcess).toHaveBeenCalledWith(String.raw`C:\Windows\System32\cmd.exe`,
      ["/d", "/v:off", "/s", "/c", expect.stringContaining("Set-Location -LiteralPath $env:MOSHI_OPEN_IN_DIRECTORY")], {
        windowsVerbatimArguments: true,
        env: { MOSHI_OPEN_IN_EXECUTABLE: terminal, MOSHI_OPEN_IN_DIRECTORY: directory },
      });
  });

  it("opens Finder via explicit Finder launch (never shell.openPath on macOS), Terminal, VS Code, Cursor, and Antigravity", async () => {
    const openPath = vi.fn(async () => "");
    const spawnProcess = vi.fn(async () => undefined);
    const access = async (candidate: string) => {
      if (
        candidate === "/Applications/Visual Studio Code.app"
        || candidate === "/opt/homebrew/bin/agy"
        || candidate === "/usr/local/bin/cursor"
      ) return;
      throw new Error("ENOENT");
    };

    const deps = {
      localUser: "me",
      platform: "darwin" as const,
      home: "/Users/me",
      envPath: "",
      access,
      lstatSync: () => dirStat(),
      statSync: () => dirStat(),
      realpathSync: (p: string) => p,
      openPath,
      spawnProcess,
    };

    await expect(openWorktreeInApp({ hostId: "local", path: "~/repo", target: "finder" }, localHost, deps)).resolves.toEqual({ ok: true });
    expect(openPath).not.toHaveBeenCalled();
    expect(spawnProcess).toHaveBeenCalledWith("open", ["-a", "Finder", "/Users/me/repo"]);

    const showItemInFolder = vi.fn();
    await expect(openWorktreeInApp({ hostId: "local", path: "~/repo", target: "finder" }, localHost, { ...deps, showItemInFolder })).resolves.toEqual({ ok: true });
    expect(showItemInFolder).toHaveBeenCalledWith("/Users/me/repo");

    await expect(openWorktreeInApp({ hostId: "local", path: "/Users/me/repo", target: "terminal" }, localHost, deps)).resolves.toEqual({ ok: true });
    expect(spawnProcess).toHaveBeenCalledWith("open", ["-a", "Terminal", "/Users/me/repo"]);

    await expect(openWorktreeInApp({ hostId: "local", path: "/Users/me/repo", target: "vscode" }, localHost, deps)).resolves.toEqual({ ok: true });
    expect(spawnProcess).toHaveBeenCalledWith("open", ["-a", "/Applications/Visual Studio Code.app", "/Users/me/repo"]);

    // Falls back to resolved CLI binary when app bundle is absent
    await expect(openWorktreeInApp({ hostId: "local", path: "/Users/me/repo", target: "cursor" }, localHost, deps)).resolves.toEqual({ ok: true });
    expect(spawnProcess).toHaveBeenCalledWith("/usr/local/bin/cursor", ["--new-window", "/Users/me/repo"]);

    // Falls back to agy CLI when Antigravity.app and antigravity CLI are absent
    await expect(openWorktreeInApp({ hostId: "local", path: "/Users/me/repo", target: "antigravity" }, localHost, deps)).resolves.toEqual({ ok: true });
    expect(spawnProcess).toHaveBeenCalledWith("/opt/homebrew/bin/agy", ["/Users/me/repo"]);
  });

  it("rejects .app bundles, symlinks to .app bundles, regular files/executables, remote hosts, and missing paths", async () => {
    const spawnProcess = vi.fn(async () => undefined);
    const openPath = vi.fn(async () => "");
    const baseDeps = {
      localUser: "me",
      platform: "darwin" as const,
      home: "/Users/me",
      spawnProcess,
      openPath,
    };

    // Direct .app bundle
    const resBundle = await openWorktreeInApp(
      { hostId: "local", path: "/Applications/Calculator.app", target: "finder" },
      localHost,
      { ...baseDeps, lstatSync: dirStat, statSync: dirStat, realpathSync: (p) => p },
    );
    expect(resBundle.ok).toBe(false);

    // Symlink pointing to an .app bundle
    const resSymlinkBundle = await openWorktreeInApp(
      { hostId: "local", path: "/Users/me/sneaky-link", target: "finder" },
      localHost,
      {
        ...baseDeps,
        lstatSync: () => ({ isDirectory: () => false, isSymbolicLink: () => true }),
        statSync: dirStat,
        realpathSync: () => "/Applications/Evil.app",
      },
    );
    expect(resSymlinkBundle.ok).toBe(false);

    // Ordinary file / executable
    const resFile = await openWorktreeInApp(
      { hostId: "local", path: "/Users/me/run.sh", target: "finder" },
      localHost,
      { ...baseDeps, lstatSync: fileStat, statSync: fileStat, realpathSync: (p) => p },
    );
    expect(resFile.ok).toBe(false);

    // Remote host
    const resRemote = await openWorktreeInApp(
      { hostId: "remote", path: "/srv/app", target: "finder" },
      remoteHost,
      { ...baseDeps, lstatSync: dirStat, statSync: dirStat, realpathSync: (p) => p },
    );
    expect(resRemote.ok).toBe(false);

    // Missing path
    const resMissing = await openWorktreeInApp(
      { hostId: "local", path: "/missing/path", target: "finder" },
      localHost,
      {
        ...baseDeps,
        lstatSync: () => { throw new Error("ENOENT"); },
        statSync: () => { throw new Error("ENOENT"); },
        realpathSync: () => { throw new Error("ENOENT"); },
      },
    );
    expect(resMissing.ok).toBe(false);

    expect(spawnProcess).not.toHaveBeenCalled();
    expect(openPath).not.toHaveBeenCalled();
  });
});
