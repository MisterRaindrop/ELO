// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// Detect and launch external local apps (Finder, Terminal, VS Code, Cursor, Antigravity)
// for a worktree path on this machine.
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { constants as fsConstants, lstatSync, realpathSync, statSync } from "node:fs";
import { access as fsAccess } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import path from "node:path";
import type { HostRecord } from "../../shared/contracts";
import { isLocalHost } from "../../shared/session-keeper";
import type { WorktreeOpenInAppInfo, WorktreeOpenInInput, WorktreeOpenInResult, WorktreeOpenInTarget } from "../../shared/worktrees";

const VALID_TARGETS = new Set<WorktreeOpenInTarget>(["finder", "terminal", "vscode", "cursor", "antigravity"]);
const LINUX_TERMINALS = ["x-terminal-emulator", "gnome-terminal", "konsole", "kitty", "alacritty"] as const;
const WINDOWS_TERMINALS = ["wt.exe", "pwsh.exe", "pwsh", "powershell.exe", "powershell"] as const;

type EditorTarget = Exclude<WorktreeOpenInTarget, "finder" | "terminal">;

export interface PathStatLike {
  isDirectory(): boolean;
  isSymbolicLink?(): boolean;
}

export interface OpenInDetectionDeps {
  platform?: NodeJS.Platform;
  home?: string;
  envPath?: string;
  env?: NodeJS.ProcessEnv;
  access?: (candidate: string, mode?: number) => Promise<void>;
  exists?: (candidate: string) => boolean;
  which?: (command: string) => boolean | Promise<boolean>;
}

export interface OpenInLaunchDeps extends OpenInDetectionDeps {
  localUser?: string;
  lstatSync?: (targetPath: string) => PathStatLike;
  statSync?: (targetPath: string) => PathStatLike;
  realpathSync?: (targetPath: string) => string;
  openPath?: (targetPath: string) => Promise<string>;
  showItemInFolder?: (targetPath: string) => void;
  spawnProcess?: typeof spawnDetached;
}

const APP_BUNDLES: Record<EditorTarget, {
  macApps: readonly string[];
  cli: readonly string[];
  extraCliArgs?: readonly string[];
}> = {
  vscode: {
    macApps: ["/Applications/Visual Studio Code.app", "Applications/Visual Studio Code.app"],
    cli: ["code"],
  },
  cursor: {
    macApps: ["/Applications/Cursor.app", "Applications/Cursor.app"],
    cli: ["cursor"],
    extraCliArgs: ["--new-window"],
  },
  antigravity: {
    macApps: ["/Applications/Antigravity.app", "Applications/Antigravity.app"],
    cli: ["antigravity", "agy"],
  },
};

function isAppBundlePath(targetPath: string): boolean {
  const trimmed = targetPath.replace(/[/\\]+$/u, "");
  return /\.app$/iu.test(path.basename(trimmed));
}

async function pathAccessible(candidate: string, mode: number, deps: OpenInDetectionDeps): Promise<boolean> {
  if (deps.access) {
    try {
      await deps.access(candidate, mode);
      return true;
    } catch {
      return false;
    }
  }
  if (deps.exists) {
    return deps.exists(candidate);
  }
  try {
    await fsAccess(candidate, mode);
    return true;
  } catch {
    return false;
  }
}

function searchPathDirs(home: string, platform: NodeJS.Platform, deps: OpenInDetectionDeps): string[] {
  const env = deps.env ?? process.env;
  const paths = platform === "win32" ? path.win32 : path.posix;
  const fromEnv = (deps.envPath ?? env.PATH ?? "").split(paths.delimiter)
    .map((dir) => dir.replace(/^"(.*)"$/u, "$1"))
    .filter((dir) => paths.isAbsolute(dir));
  const extras = platform === "win32" ? [
    env.SystemRoot || "C:\\Windows",
    path.win32.join(env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0"),
    path.win32.join(env.LOCALAPPDATA || path.win32.join(home, "AppData", "Local"), "Microsoft", "WindowsApps"),
  ] : [
    ...(platform === "darwin" ? ["/opt/homebrew/bin"] : []),
    "/usr/local/bin", "/usr/bin", path.posix.join(home, ".local", "bin"),
  ];
  return [...new Set([...fromEnv, ...extras])];
}

async function findCliBinary(
  commands: readonly string[],
  platform: NodeJS.Platform,
  home: string,
  deps: OpenInDetectionDeps,
): Promise<string | undefined> {
  const dirs = searchPathDirs(home, platform, deps);
  const paths = platform === "win32" ? path.win32 : path.posix;
  const mode = platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK;
  for (const command of commands) {
    const names = platform === "win32" && !paths.extname(command)
      ? [`${command}.exe`, `${command}.cmd`, `${command}.bat`, command]
      : [command];
    if (deps.which) {
      for (const name of names) if (await deps.which(name)) return name;
      continue;
    }
    for (const dir of dirs) {
      for (const name of names) {
        const full = paths.join(dir, name);
        if (await pathAccessible(full, mode, deps)) return full;
      }
    }
  }
  return undefined;
}

async function resolveEditorCli(target: EditorTarget, platform: NodeJS.Platform, home: string, deps: OpenInDetectionDeps): Promise<string | undefined> {
  const cli = await findCliBinary(APP_BUNDLES[target].cli, platform, home, deps);
  if (cli || platform !== "win32" || target === "antigravity") return cli;
  const env = deps.env ?? process.env;
  const local = env.LOCALAPPDATA || path.win32.join(home, "AppData", "Local");
  const app = target === "vscode" ? ["Microsoft VS Code", "Code.exe"] : ["Cursor", "Cursor.exe"];
  for (const root of [path.win32.join(local, "Programs"), env.ProgramFiles, env["ProgramFiles(x86)"]]) {
    if (!root) continue;
    const candidate = path.win32.join(root, ...app);
    if (await pathAccessible(candidate, fsConstants.F_OK, deps)) return candidate;
  }
  return undefined;
}

function fileManagerCommand(platform: NodeJS.Platform): readonly string[] {
  if (platform === "linux") return ["xdg-open"];
  if (platform === "win32") return ["explorer.exe"];
  return [];
}

function terminalCommands(platform: NodeJS.Platform): readonly string[] {
  if (platform === "linux") return LINUX_TERMINALS;
  if (platform === "win32") return WINDOWS_TERMINALS;
  return [];
}

async function resolveMacAppBundle(
  target: EditorTarget,
  home: string,
  deps: OpenInDetectionDeps,
): Promise<string | undefined> {
  for (const candidate of APP_BUNDLES[target].macApps) {
    const resolved = candidate.startsWith("/") ? candidate : path.join(home, candidate);
    if (await pathAccessible(resolved, fsConstants.F_OK, deps)) return resolved;
  }
  return undefined;
}

export async function detectLocalOpenInApps(deps: OpenInDetectionDeps = {}): Promise<WorktreeOpenInAppInfo[]> {
  const platform = deps.platform ?? process.platform;
  const home = deps.home ?? homedir();

  const hasEditor = async (target: EditorTarget): Promise<boolean> => {
    if (platform === "darwin" && await resolveMacAppBundle(target, home, deps)) return true;
    return Boolean(await resolveEditorCli(target, platform, home, deps));
  };

  const [vscodeAvailable, cursorAvailable, antigravityAvailable, fileManager, terminal] = await Promise.all([
    hasEditor("vscode"),
    hasEditor("cursor"),
    hasEditor("antigravity"),
    findCliBinary(fileManagerCommand(platform), platform, home, deps),
    findCliBinary(terminalCommands(platform), platform, home, deps),
  ]);

  return [
    {
      id: "finder",
      label: platform === "darwin" ? "Finder" : platform === "win32" ? "Explorer" : "Files",
      labelZh: platform === "darwin" ? "访达" : "文件管理器",
      available: platform === "darwin" || Boolean(fileManager),
    },
    {
      id: "terminal",
      label: "Terminal",
      labelZh: "终端",
      available: platform === "darwin" || Boolean(terminal),
    },
    {
      id: "vscode",
      label: "VS Code",
      labelZh: "VS Code",
      available: vscodeAvailable,
    },
    {
      id: "cursor",
      label: "Cursor",
      labelZh: "Cursor",
      available: cursorAvailable,
    },
    {
      id: "antigravity",
      label: "Antigravity",
      labelZh: "Antigravity",
      available: antigravityAvailable,
    },
  ];
}

export function parseWorktreeOpenInInput(value: unknown, platform = process.platform): WorktreeOpenInInput {
  const record = typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const hostId = typeof record.hostId === "string" && record.hostId.trim() && record.hostId.length <= 200 && !/[\0\r\n]/u.test(record.hostId)
    ? record.hostId
    : undefined;
  const rawPath = typeof record.path === "string" && record.path.trim() && record.path.length <= 4_096 && !/[\u0000-\u001f\u007f]/u.test(record.path)
    ? record.path.trim()
    : undefined;
  const target = typeof record.target === "string" && VALID_TARGETS.has(record.target as WorktreeOpenInTarget)
    ? record.target as WorktreeOpenInTarget
    : undefined;
  if (!hostId || !rawPath || !target) throw new Error("Invalid open-in request");
  const absolute = platform === "win32"
    ? /^(?:[a-z]:[/\\]|[/\\]{2}[^/\\]+[/\\][^/\\]+)/iu.test(rawPath)
    : path.posix.isAbsolute(rawPath);
  if (!(absolute || rawPath === "~" || rawPath.startsWith("~/") || (platform === "win32" && rawPath.startsWith("~\\")))) {
    throw new Error("Invalid worktree path");
  }
  return { hostId, path: rawPath, target };
}

export function expandLocalPath(rawPath: string, home = homedir(), platform = process.platform): string {
  if (rawPath === "~") return home;
  if (platform === "win32" && /^~[/\\]/u.test(rawPath)) return path.win32.join(home, rawPath.slice(2));
  if (rawPath.startsWith("~/")) return path.posix.join(home, rawPath.slice(2));
  return rawPath;
}

export function spawnDetached(command: string, args: string[], options?: Pick<SpawnOptions, "cwd" | "env" | "windowsVerbatimArguments">): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(command, args, { ...options, detached: true, stdio: "ignore" });
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    let settled = false;
    const done = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      child.off("error", onError);
      child.off("spawn", onSpawn);
      callback();
    };
    const onError = (error: Error): void => done(() => reject(error));
    const onSpawn = (): void => {
      child.unref();
      done(resolve);
    };
    child.once("error", onError);
    child.once("spawn", onSpawn);
  });
}

function resolveValidatedDirectory(
  resolvedPath: string,
  deps: OpenInLaunchDeps,
): { ok: true; canonicalPath: string } | { ok: false; error: string } {
  if (isAppBundlePath(resolvedPath)) {
    return { ok: false, error: `不允许打开应用程序包：${resolvedPath}` };
  }
  const readLstat = deps.lstatSync ?? lstatSync;
  const readStat = deps.statSync ?? statSync;
  const readRealpath = deps.realpathSync ?? realpathSync;

  try {
    readLstat(resolvedPath);
  } catch {
    return { ok: false, error: `路径不存在：${resolvedPath}` };
  }

  let statResult: PathStatLike;
  try {
    statResult = readStat(resolvedPath);
  } catch {
    return { ok: false, error: `路径不存在：${resolvedPath}` };
  }
  if (!statResult.isDirectory()) {
    return { ok: false, error: `目标不是目录：${resolvedPath}` };
  }

  let canonicalPath: string;
  try {
    canonicalPath = readRealpath(resolvedPath);
  } catch {
    return { ok: false, error: `无法解析目录路径：${resolvedPath}` };
  }
  if (isAppBundlePath(canonicalPath)) {
    return { ok: false, error: `不允许打开应用程序包：${canonicalPath}` };
  }
  return { ok: true, canonicalPath };
}

function runWindowsCommand(
  runSpawn: typeof spawnDetached,
  script: string,
  launcher: string,
  directory: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  if (/["\u0000-\u001f]/u.test(launcher + directory)) throw new Error("Invalid Windows launch path");
  const cmd = env.ComSpec || path.win32.join(env.SystemRoot || "C:\\Windows", "System32", "cmd.exe");
  // The command text is fixed. Expand paths once inside quotes, with delayed expansion off.
  return runSpawn(cmd, ["/d", "/v:off", "/s", "/c", `"${script}"`], {
    windowsVerbatimArguments: true,
    env: { ...env, MOSHI_OPEN_IN_EXECUTABLE: launcher, MOSHI_OPEN_IN_DIRECTORY: directory },
  });
}

export async function openWorktreeInApp(
  value: unknown,
  host: HostRecord | undefined,
  deps: OpenInLaunchDeps = {},
): Promise<WorktreeOpenInResult> {
  const platform = deps.platform ?? process.platform;
  const input = parseWorktreeOpenInInput(value, platform);
  if (!host) return { ok: false, error: "这台主机已从 Moshi 中删除" };
  const localUser = deps.localUser ?? (() => {
    try { return userInfo().username; } catch { return undefined; }
  })();
  if (!isLocalHost(host, localUser)) {
    return { ok: false, error: "仅支持在本机打开外部应用" };
  }
  const home = deps.home ?? homedir();
  const runSpawn = deps.spawnProcess ?? spawnDetached;
  const resolvedPath = expandLocalPath(input.path, home, platform);
  const validated = resolveValidatedDirectory(resolvedPath, deps);
  if (!validated.ok) return validated;
  const { canonicalPath } = validated;

  try {
    if (input.target === "finder") {
      if (platform === "darwin") {
        if (deps.showItemInFolder) {
          deps.showItemInFolder(canonicalPath);
          return { ok: true };
        }
        await runSpawn("open", ["-a", "Finder", canonicalPath]);
        return { ok: true };
      }
      const manager = await findCliBinary(fileManagerCommand(platform), platform, home, deps);
      if (manager) {
        try {
          await runSpawn(manager, [canonicalPath]);
          return { ok: true };
        } catch (error) {
          if (!deps.openPath) throw error;
        }
      }
      if (deps.openPath) {
        const err = await deps.openPath(canonicalPath);
        if (err) return { ok: false, error: err };
        return { ok: true };
      }
      return { ok: false, error: "未找到系统文件管理器" };
    }

    if (input.target === "terminal") {
      if (platform === "darwin") {
        const hasTerminal = await pathAccessible("/System/Applications/Utilities/Terminal.app", fsConstants.F_OK, deps)
          || await pathAccessible("/Applications/Utilities/Terminal.app", fsConstants.F_OK, deps);
        const hasITerm = !hasTerminal && (await pathAccessible("/Applications/iTerm.app", fsConstants.F_OK, deps)
          || await pathAccessible(path.posix.join(home, "Applications/iTerm.app"), fsConstants.F_OK, deps));
        await runSpawn("open", ["-a", hasITerm ? "iTerm" : "Terminal", canonicalPath]);
        return { ok: true };
      }
      let terminal = await findCliBinary(terminalCommands(platform), platform, home, deps);
      if (!terminal) return { ok: false, error: "未找到可用的系统终端" };
      if (platform === "win32") {
        if (path.win32.basename(terminal).toLowerCase() === "wt.exe") {
          try {
            await runSpawn(terminal, ["-d", "."], { cwd: canonicalPath });
            return { ok: true };
          } catch (error) {
            terminal = await findCliBinary(WINDOWS_TERMINALS.slice(1), platform, home, deps);
            if (!terminal) throw error;
          }
        }
        await runWindowsCommand(runSpawn, 'start "" "%MOSHI_OPEN_IN_EXECUTABLE%" -NoLogo -NoExit -Command "Set-Location -LiteralPath $env:MOSHI_OPEN_IN_DIRECTORY"',
          terminal, canonicalPath, deps.env ?? process.env);
      } else {
        const name = path.posix.basename(terminal);
        const args = name === "konsole" ? ["--workdir", canonicalPath]
          : name === "kitty" ? ["--directory", canonicalPath]
            : name === "gnome-terminal" || name === "alacritty" ? ["--working-directory", canonicalPath] : [];
        await runSpawn(terminal, args, { cwd: canonicalPath });
      }
      return { ok: true };
    }

    const spec = APP_BUNDLES[input.target];
    if (platform === "darwin") {
      const bundle = await resolveMacAppBundle(input.target, home, deps);
      if (bundle) {
        await runSpawn("open", ["-a", bundle, canonicalPath]);
        return { ok: true };
      }
    }
    const cli = await resolveEditorCli(input.target, platform, home, deps) ?? (platform === "darwin" ? spec.cli[0] : undefined);
    if (!cli) return { ok: false, error: "未找到外部编辑器" };
    const extraArgs = spec.extraCliArgs ?? [];
    if (platform === "win32" && /\.(?:cmd|bat)$/iu.test(cli)) {
      // A trailing separator would escape the closing quote in the editor's native argv.
      const directory = /[/\\]$/u.test(canonicalPath) ? `${canonicalPath}.` : canonicalPath;
      await runWindowsCommand(runSpawn, ['"%MOSHI_OPEN_IN_EXECUTABLE%"', ...extraArgs, '"%MOSHI_OPEN_IN_DIRECTORY%"'].join(" "),
        cli, directory, deps.env ?? process.env);
    } else {
      await runSpawn(cli, [...extraArgs, canonicalPath]);
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
