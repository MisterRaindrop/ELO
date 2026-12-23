import { statSync } from "node:fs";
import { win32 } from "node:path";

interface WindowsCommandOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  isFile?: (path: string) => boolean;
}

interface WindowsCommand {
  file: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
}

function envValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  return env[Object.keys(env).find((name) => name.toUpperCase() === key) ?? key];
}

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Resolve native executables and batch shims in Windows PATH order. */
export function* windowsExecutableCandidates(command: string, { cwd, env }: Pick<WindowsCommandOptions, "cwd" | "env">): Generator<string> {
  const extensions = (envValue(env, "PATHEXT") || ".COM;.EXE;.BAT;.CMD")
    .split(";").filter((ext) => /^\.(?:com|exe|bat|cmd)$/iu.test(ext));
  const suffixes = /\.(?:com|exe|bat|cmd)$/iu.test(command) ? [""] : extensions;
  const directories = /[\\/:]/u.test(command) ? [cwd] : (envValue(env, "PATH") ?? "").split(";").filter(Boolean);
  for (const directory of directories) {
    const base = win32.resolve(cwd, directory.replace(/^"|"$/gu, ""), command);
    for (const suffix of suffixes) {
      yield base + suffix;
    }
  }
}

export function resolveWindowsExecutable(command: string, options: WindowsCommandOptions): string | undefined {
  const isFile = options.isFile ?? isRegularFile;
  for (const file of windowsExecutableCandidates(command, options)) if (isFile(file)) return file;
  return undefined;
}

function gitShell(shell: string, options: WindowsCommandOptions): string | undefined {
  const { env, isFile = isRegularFile } = options;
  const git = resolveWindowsExecutable("git.exe", options);
  const installFromPath = git && /[\\/]cmd[\\/]git\.exe$/iu.test(git) ? win32.resolve(git, "..", "..") : undefined;
  const programRoots = [env.ProgramW6432, env.ProgramFiles, env["ProgramFiles(x86)"],
    env.LOCALAPPDATA && win32.join(env.LOCALAPPDATA, "Programs")];
  const roots = [installFromPath, ...programRoots.flatMap((path) => path ? [win32.join(path, "Git")] : [])];
  for (const root of roots) {
    if (!root) continue;
    const file = win32.join(root, "bin", `${shell}.exe`);
    if (isFile(file)) return file;
  }
  // A bare System32 bash.exe is WSL's launcher. POSIX scripts here use the local Windows filesystem.
  const systemRoot = envValue(env, "SYSTEMROOT");
  const system32 = systemRoot && win32.join(systemRoot, "System32").toLowerCase();
  return resolveWindowsExecutable(`${shell}.exe`, {
    ...options,
    isFile: (path) => win32.dirname(path).toLowerCase() !== system32 && isFile(path),
  });
}

export function buildWindowsCommand(command: string, args: readonly string[], options: WindowsCommandOptions): WindowsCommand {
  const comspec = envValue(options.env, "COMSPEC") || "cmd.exe";
  if (/^(?:\/bin\/)?(?:sh|bash)$/iu.test(command)) {
    const shell = win32.basename(command).toLowerCase();
    const file = gitShell(shell, options);
    if (!file) throw new Error(`This command requires a POSIX shell. Install Git for Windows or add ${shell}.exe to PATH.`);
    return { file, args: [...args] };
  }
  if (/^cmd(?:\.exe)?$/iu.test(win32.basename(command))) {
    return { file: /[\\/:]/u.test(command) ? command : comspec, args: [...args], windowsVerbatimArguments: true };
  }

  const file = resolveWindowsExecutable(command, options) ?? command;
  if (!/\.(?:bat|cmd)[.\s]*$/iu.test(file)) return { file, args: [...args] };

  // Batch shims forward arguments through cmd again. Limit this path to words
  // that remain literal through cmd's quoting and environment expansion.
  const words = [file, ...args];
  if (words.some((word) => /["%\r\n\0]/u.test(word))) {
    throw new Error("Windows batch commands cannot pass quotes, percent signs or line breaks. Use the native executable.");
  }
  const [script, ...parameters] = words;
  const line = [`"${script}"`, ...parameters.map((word) => `"${word.replace(/\\+$/u, "$&$&")}"`)].join(" ");
  return {
    file: comspec,
    args: ["/d", "/v:off", "/s", "/c", `"${line}"`],
    windowsVerbatimArguments: true,
  };
}
