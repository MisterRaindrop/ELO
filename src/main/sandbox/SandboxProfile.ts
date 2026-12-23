import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { isSandboxFilesystemRoot } from "../../shared/project-contract";

export type SandboxMode = "off" | "read-only" | "workspace-write";
export type SandboxBackend = "auto" | "seatbelt" | "bubblewrap" | "devcontainer" | "none";
export type NetworkAccess = "none" | "loopback" | "full";

export interface SandboxProfile {
  mode: SandboxMode;
  backend?: SandboxBackend;
  required?: boolean;
  workspaceRoot: string;
  additionalReadPaths?: string[];
  additionalWritePaths?: string[];
  denyReadPaths?: string[];
  networkAccess?: NetworkAccess;
  envAllowlist?: string[];
}

export interface SandboxLaunch {
  command: string;
  args: string[];
  cwd: string;
  /** Append these descriptors to the child's stdin, stdout, and stderr entries. */
  extraStdio?: number[];
  cleanup?: () => void;
}

export const defaultDeniedPaths = [
  "~/.ssh", "~/.aws", "~/.gnupg", "~/Library/Keychains", "~/.config/gh", "~/.kube",
] as const;

export function normalizeSandboxPath(path: string, base = process.cwd()): string {
  if (typeof path !== "string" || path.length === 0 || /[\u0000-\u001f\u007f]/u.test(path)) {
    throw new Error("Sandbox paths must be non-empty and contain no control characters");
  }
  if (path === "~" || path.startsWith("~/")) return resolve(homedir(), `.${path.slice(1)}`);
  return resolve(base, path);
}

/** Canonicalize existing ancestors too, so a future path under a symlink uses its target. */
export function canonicalSandboxPath(path: string, base?: string): string {
  let current = normalizeSandboxPath(path, base);
  const missing: string[] = [];
  for (;;) {
    try {
      return normalizeSandboxPath(join(realpathSync.native(current), ...missing.reverse()));
    } catch (error) {
      const parent = dirname(current);
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === current) throw error;
      missing.push(basename(current));
      current = parent;
    }
  }
}

export function isWithin(path: string, root: string): boolean {
  const fromRoot = relative(root, path);
  return fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot);
}

export function escapeSbplString(value: string): string {
  if (/[\u0000-\u001f\u007f]/u.test(value)) throw new Error("Invalid control character in SBPL string");
  return `"${value.replace(/["\\]/gu, "\\$&")}"`;
}

export function validateCommand(command: string, args: readonly string[]): void {
  if (!command || command.startsWith("-") || [command, ...args].some((arg) => arg.includes("\0"))) {
    throw new Error("Invalid sandbox command or argument");
  }
}

export function resolveSandboxProfile(profile: SandboxProfile) {
  if (!["off", "read-only", "workspace-write"].includes(profile.mode) ||
      !["auto", "seatbelt", "bubblewrap", "devcontainer", "none"].includes(profile.backend ?? "auto") ||
      !["none", "loopback", "full"].includes(profile.networkAccess ?? "none") ||
      (profile.required !== undefined && typeof profile.required !== "boolean")) {
    throw new Error("Invalid sandbox policy");
  }

  const workspaceRoot = canonicalSandboxPath(profile.workspaceRoot);
  const paths = (entries: readonly string[] = []) => [...new Set(entries.map((path) => {
    if (isSandboxFilesystemRoot(path)) throw new Error("Sandbox grants cannot use the filesystem root");
    return canonicalSandboxPath(path, workspaceRoot);
  }))];
  const enabled = profile.mode !== "off";
  const additionalReadPaths = enabled ? paths(profile.additionalReadPaths) : [];
  const additionalWritePaths = enabled ? paths(profile.additionalWritePaths) : [];
  const denyReadPaths = enabled ? paths([...defaultDeniedPaths, ...(profile.denyReadPaths ?? [])]) : [];
  if (enabled && (
    [workspaceRoot, ...additionalReadPaths, ...additionalWritePaths].some((path) => path === parse(path).root) ||
    !statSync(workspaceRoot, { throwIfNoEntry: false })?.isDirectory() ||
    denyReadPaths.some((path) => isWithin(workspaceRoot, path))
  )) {
    throw new Error("Sandbox workspace must be an existing, non-denied directory and grants cannot use the filesystem root");
  }

  return {
    ...profile,
    workspaceRoot,
    additionalReadPaths,
    additionalWritePaths,
    denyReadPaths,
    networkAccess: profile.networkAccess ?? "none",
  };
}

export function filterSandboxEnv(env: NodeJS.ProcessEnv, allowlist?: readonly string[]): NodeJS.ProcessEnv {
  if (allowlist === undefined) return { ...env };
  const names = new Set(allowlist);
  return Object.fromEntries(Object.entries(env).filter(([key, value]) => names.has(key) && value !== undefined));
}
