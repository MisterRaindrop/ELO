import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cacheProbe, probeOutput } from "./probes";
import {
  canonicalSandboxPath,
  escapeSbplString,
  isWithin,
  resolveSandboxProfile,
  validateCommand,
  type SandboxLaunch,
  type SandboxProfile,
} from "./SandboxProfile";

export const seatbeltExecutable = "/usr/bin/sandbox-exec";

const systemReadPaths = ["/System", "/usr", "/bin", "/sbin", "/private/etc", "/Library/Apple"];
const deviceReadPaths = ["/", "/dev/null", "/dev/zero", "/dev/random", "/dev/urandom"];
const subpath = (path: string) => `(subpath ${escapeSbplString(path)})`;
const literal = (path: string) => `(literal ${escapeSbplString(path)})`;

function emitRule(action: string, operations: string, filters: string[]): string {
  return filters.length ? `(${action} ${operations}\n  ${filters.join("\n  ")})` : "";
}

function createSeatbeltProfile(profile: ReturnType<typeof resolveSandboxProfile>, tempDirectory?: string): string {
  const { workspaceRoot, mode, denyReadPaths, networkAccess } = profile;
  const writes = mode === "workspace-write"
    ? [...profile.additionalWritePaths, workspaceRoot, ...(tempDirectory ? [tempDirectory] : [])]
    : [];
  const reads = [...new Set([...systemReadPaths, workspaceRoot, ...profile.additionalReadPaths, ...writes])];
  const networkRules = {
    none: "(deny network* system-socket)",
    loopback: [
      "(allow system-socket (socket-domain AF_INET) (socket-domain AF_INET6))",
      '(allow network-bind network-inbound (local ip "localhost:*"))',
      '(allow network-outbound (remote ip "localhost:*"))',
    ].join("\n"),
    full: '(allow network* system-socket)\n(allow mach-lookup (global-name "com.apple.TrustEvaluationAgent"))',
  };

  return [
    "(version 1)",
    "(deny default)",
    "(allow process-exec process-fork)",
    "(allow process-info* (target same-sandbox))",
    "(allow signal (target same-sandbox))",
    "(allow sysctl-read)",
    "; Read runtime files and granted paths.",
    emitRule("allow", "file-read* file-test-existence file-map-executable", [
      ...reads.map(subpath),
      ...deviceReadPaths.map(literal),
    ]),
    emitRule("allow", "file-read-metadata file-test-existence", [
      ...reads.map((path) => `(path-ancestors ${escapeSbplString(path)})`),
      ...["/etc", "/var", "/tmp"].map(literal),
    ]),
    "; Grant writes before applying credential exclusions.",
    emitRule("allow", "file-write*", [...new Set(writes)].map(subpath)),
    emitRule("deny", "file-read* file-test-existence file-map-executable file-write*", denyReadPaths.map(subpath)),
    networkRules[networkAccess],
  ].filter(Boolean).join("\n");
}

const probeArgs = [
  "-p", "(version 1) (deny default) (allow process-exec) (allow file-read* file-map-executable)", "--", "/usr/bin/true",
];

export function probeSeatbelt(): boolean {
  return process.platform === "darwin"
    && spawnSync(seatbeltExecutable, probeArgs, { timeout: 2_000, stdio: "ignore" }).status === 0;
}

const cachedProbe = cacheProbe(async (executable) => (await probeOutput(executable, probeArgs)) !== undefined);

export async function probeSeatbeltAsync(): Promise<boolean> {
  return process.platform === "darwin" && cachedProbe(seatbeltExecutable);
}

export function wrapWithSeatbelt(
  command: string, args: readonly string[], profile: SandboxProfile,
): SandboxLaunch & { tempDirectory?: string } {
  validateCommand(command, args);
  const policy = resolveSandboxProfile(profile);
  if (policy.mode === "off") throw new Error("Seatbelt requires an active sandbox mode");

  const tempDirectory = policy.mode === "workspace-write"
    ? mkdtempSync(join(canonicalSandboxPath(tmpdir()), "elo-seatbelt-"))
    : undefined;
  const cleanup = tempDirectory ? () => rmSync(tempDirectory, { recursive: true, force: true }) : undefined;
  try {
    if (tempDirectory && policy.denyReadPaths.some((path) => isWithin(tempDirectory, path))) {
      throw new Error("Seatbelt temporary directory is covered by a denied path");
    }
    return {
      command: seatbeltExecutable,
      args: ["-p", createSeatbeltProfile(policy, tempDirectory), "--", command, ...args],
      cwd: policy.workspaceRoot,
      tempDirectory,
      cleanup,
    };
  } catch (error) {
    cleanup?.();
    throw error;
  }
}
