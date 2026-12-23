import { spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findExecutable } from "./executables";
import { cacheProbe, probeOutput } from "./probes";
import {
  canonicalSandboxPath,
  isWithin,
  resolveSandboxProfile,
  validateCommand,
  type NetworkAccess,
  type SandboxLaunch,
  type SandboxProfile,
} from "./SandboxProfile";

const runtimePaths = ["/usr", "/bin", "/lib", "/lib64", "/etc"];
const isolation = [
  "--unshare-all", "--unshare-user", "--disable-userns", "--die-with-parent",
  "--new-session", "--cap-drop", "ALL",
];

function runtimeMounts() {
  const paths = runtimePaths.map((path) => [path, canonicalSandboxPath(path)] as const);
  const roots = [...new Set(paths.map(([, target]) => target))];
  // Preserve usr-merge aliases instead of making duplicate bind mounts that could escape a mask.
  return {
    roots,
    argv: [
      ...roots.flatMap((path) => ["--ro-bind-try", path, path]),
      ...paths.flatMap(([path, target]) => path === target ? [] : ["--symlink", target, path]),
    ],
  };
}

function bubblewrapExecutable(networkAccess: NetworkAccess): string | undefined {
  if (process.platform !== "linux") return;
  if (networkAccess !== "full" && process.arch !== "arm64" && process.arch !== "x64") return;
  return findExecutable("bwrap");
}

function probeArgs(networkAccess: NetworkAccess): string[] {
  const network = networkAccess === "full" ? ["--share-net"] : ["--unshare-net", "--seccomp", "3"];
  return [...isolation, ...network, ...runtimeMounts().argv, "--remount-ro", "/", "--", "/bin/true"];
}

export function probeBubblewrap(networkAccess: NetworkAccess = "none"): string | undefined {
  const executable = bubblewrapExecutable(networkAccess);
  if (!executable) return;
  const args = probeArgs(networkAccess);
  const fd = networkAccess === "full" ? undefined : openNetworkFilter(networkAccess);
  try {
    const result = spawnSync(
      executable, args,
      { timeout: 2_000, stdio: ["ignore", "ignore", "ignore", ...(fd === undefined ? [] : [fd])] },
    );
    return result.status === 0 ? executable : undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const cachedProbe = cacheProbe(async (key) => {
  const [network, executable] = JSON.parse(key) as [NetworkAccess, string];
  if (network === "full") return (await probeOutput(executable, probeArgs(network))) === undefined ? undefined : executable;
  const directory = await mkdtemp(join(tmpdir(), "elo-bwrap-probe-"));
  try {
    const filter = join(directory, "seccomp");
    await writeFile(filter, networkFilter(network), { mode: 0o600 });
    // execFile has no stdio option. The shell opens FD 3 and passes the probe argv unchanged.
    const output = await probeOutput("/bin/sh", [
      "-c", 'filter=$1; shift; exec "$@" 3<"$filter"', "elo-bwrap-probe", filter, executable, ...probeArgs(network),
    ]);
    return output === undefined ? undefined : executable;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

export async function probeBubblewrapAsync(networkAccess: NetworkAccess = "none"): Promise<string | undefined> {
  const executable = bubblewrapExecutable(networkAccess);
  if (executable) return cachedProbe(JSON.stringify([networkAccess, executable])).catch(() => undefined);
}

type SockFilter = [code: number, jumpIfTrue: number, jumpIfFalse: number, value: number];

function networkFilter(network: Exclude<NetworkAccess, "full">): Buffer {
  // Linux audit architectures and native syscall numbers.
  const abi = {
    x64: { auditArch: 0xc000003e, socket: 41, socketpair: 53 },
    arm64: { auditArch: 0xc00000b7, socket: 198, socketpair: 199 },
  }[process.arch as "x64" | "arm64"];
  if (!abi) throw new Error("Restricted bubblewrap networking requires a Linux x64 or arm64 host");

  const load = (offset: number): SockFilter => [0x20, 0, 0, offset]; // BPF_LD | BPF_W | BPF_ABS
  const equal = (value: number, yes: number, no: number): SockFilter => [0x15, yes, no, value];
  const ret = (value: number): SockFilter => [0x06, 0, 0, value];
  const deny = ret(0x00050000 | 1); // SECCOMP_RET_ERRNO | EPERM
  const allow = ret(0x7fff0000);
  const filter = [
    load(4), equal(abi.auditArch, 1, 0), ret(0x80000000), // Kill foreign syscall ABIs.
    load(0), // seccomp_data.nr
    [0x35, 0, 1, 0x40000000] as SockFilter, deny, // Reject x32 syscall numbers.
    equal(425, 0, 1), deny, // io_uring_setup can create sockets outside the socket syscall.
    equal(abi.socketpair, 0, 4),
    load(16), equal(1, 0, 1), allow, deny, // Local AF_UNIX socketpairs for child IPC.
    equal(abi.socket, 0, network === "loopback" ? 5 : 1),
    ...(network === "loopback"
      ? [load(16), equal(2, 2, 0), equal(10, 1, 0), deny, allow] // AF_INET and AF_INET6 only.
      : [deny]),
    allow,
  ];
  const data = Buffer.alloc(filter.length * 8);
  filter.forEach(([code, yes, no, value], index) => {
    const offset = index * 8;
    data.writeUInt16LE(code, offset);
    data.writeUInt8(yes, offset + 2);
    data.writeUInt8(no, offset + 3);
    data.writeUInt32LE(value, offset + 4);
  });
  return data;
}

function openNetworkFilter(network: Exclude<NetworkAccess, "full">): number {
  const filter = networkFilter(network);
  const directory = mkdtempSync(join(tmpdir(), "elo-bwrap-"));
  const path = join(directory, "seccomp");
  let fd: number | undefined;
  try {
    try {
      writeFileSync(path, filter, { mode: 0o600 });
      fd = openSync(path, "r");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
    return fd;
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    throw error;
  }
}

export function wrapWithBubblewrap(
  command: string, args: readonly string[], profile: SandboxProfile, executable = "bwrap",
): SandboxLaunch {
  validateCommand(command, args);
  const policy = resolveSandboxProfile(profile);
  if (policy.mode === "off") throw new Error("bubblewrap requires an active sandbox mode");

  const { workspaceRoot, networkAccess, denyReadPaths } = policy;
  const runtime = runtimeMounts();
  const writable = policy.mode === "workspace-write" ? [workspaceRoot, ...policy.additionalWritePaths] : [];
  const mounts = new Map([workspaceRoot, ...policy.additionalReadPaths, ...writable]
    .filter((path) => !denyReadPaths.some((deny) => isWithin(path, deny)))
    .map((path) => [path, writable.some((root) => isWithin(path, root))] as const));

  const argv = [
    ...isolation,
    networkAccess === "full" ? "--share-net" : "--unshare-net",
    ...runtime.argv,
    "--tmpfs", "/tmp",
    "--proc", "/proc",
    "--dev", "/dev",
  ];
  // Install parents before children so that a later mount cannot cover a nested grant.
  for (const path of [...mounts.keys()].sort((a, b) => a.length - b.length)) {
    const write = mounts.get(path);
    if (path === "/tmp" || ["/proc", "/dev"].some((root) => isWithin(path, root)) ||
        (write && runtime.roots.some((root) => isWithin(path, root) || isWithin(root, path)))) {
      throw new Error(`Sandbox grant overlaps a bubblewrap runtime mount: ${path}`);
    }
    const stats = statSync(path);
    if (!stats.isFile() && !stats.isDirectory()) throw new Error(`Invalid bubblewrap bind path: ${path}`);
    argv.push(write ? "--bind" : "--ro-bind", path, path);
  }

  const visibleRoots = [...mounts.keys(), ...runtime.roots, "/dev", "/proc"];
  const masks: string[] = [];
  for (const deny of [...denyReadPaths].sort((a, b) => a.length - b.length)) {
    if (!visibleRoots.some((root) => isWithin(deny, root) || isWithin(root, deny)) ||
        masks.some((mask) => isWithin(deny, mask))) continue;
    const stats = statSync(deny, { throwIfNoEntry: false });
    if (!stats) continue;
    // Overlay in the sandbox mount namespace. Never truncate or chmod the host path.
    if (stats.isDirectory()) argv.push("--perms", "000", "--tmpfs", deny, "--remount-ro", deny);
    else argv.push("--ro-bind", "/dev/null", deny);
    masks.push(deny);
  }

  argv.push("--remount-ro", "/", "--chdir", workspaceRoot);
  if (networkAccess === "full") return { command: executable, args: [...argv, "--", command, ...args], cwd: workspaceRoot };

  let fd: number | undefined = openNetworkFilter(networkAccess);
  return {
    command: executable,
    args: [...argv, "--seccomp", "3", "--", command, ...args],
    cwd: workspaceRoot,
    extraStdio: [fd],
    cleanup: () => {
      if (fd === undefined) return;
      const openFd = fd;
      fd = undefined;
      closeSync(openFd);
    },
  };
}
