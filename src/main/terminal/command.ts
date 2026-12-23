import type { HostRecord, PreferredTransport } from "../../shared/contracts";
import type { UplinkLease } from "../../shared/uplink/contracts";
import { uplinkForHost } from "../providers/ccmux/keychain-ssh-runner";
import { remoteExecutablePath, remotePathPreamble } from "../remote-environment";
import type { ResolvedTerminalTarget, TerminalCommand } from "./types";
import { shellLauncherPath } from "./shell-integration";
import { sessionBackendId, sessionTarget, type SessionBackendId } from "../sessions/session-backend";

const MIN_PORT = 1;
const MAX_PORT = 65_535;
const MAX_FIELD_LENGTH = 4_096;

function assertSafeText(value: string, field: string): void {
  if (!value || value.length > MAX_FIELD_LENGTH || /[\0\r\n]/u.test(value)) {
    throw new Error(`Invalid ${field}`);
  }
}

function assertHostAddress(address: string): void {
  assertSafeText(address, "host address");
  // Hostnames, IPv4/IPv6 literals, bracketed IPv6, and zone identifiers are supported.
  // Reject every character that could turn into another destination or command option.
  if (!/^[A-Za-z0-9._:[\]%-]+$/u.test(address) || /^-/u.test(address)) {
    throw new Error("Invalid host address");
  }
}

function assertUsername(username: string): void {
  assertSafeText(username, "SSH username");
  if (!/^[A-Za-z0-9_][A-Za-z0-9._-]*$/u.test(username)) {
    throw new Error("Invalid SSH username");
  }
}

function assertPort(port: number): void {
  if (!Number.isInteger(port) || port < MIN_PORT || port > MAX_PORT) {
    throw new Error("Invalid SSH port");
  }
}

/** POSIX quoting is needed only for strings interpreted by the remote login shell. */
export function quoteForPosixShell(value: string): string {
  assertSafeText(value, "shell value");
  return `'${value.replaceAll("'", `'\"'\"'`)}'`;
}

/** The tmux server option where an attached client of Moshi's notes its client name. */
export function tmuxClientOption(clientKey: string): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/u.test(clientKey)) throw new Error("Invalid tmux client key");
  return `@moshi_client_${clientKey.replaceAll("-", "_")}`;
}

export function buildTmuxAttachCommand(tmuxTarget: string, clientKey?: string): string {
  assertSafeText(tmuxTarget, "tmux target");
  // The client notes its own name, so Moshi can later say whether its size counts.
  const noteClient = clientKey ? ` \\; set-option -F -s ${tmuxClientOption(clientKey)} '#{client_name}'` : "";
  if (!tmuxTarget.startsWith("%")) {
    // A bare numeric target such as "8" is ambiguous to tmux and may resolve
    // to window 8 in another session. Prefixing = forces an exact session name.
    return `${remotePathPreamble}; exec tmux attach-session -f active-pane -t ${quoteForPosixShell(`=${tmuxTarget}`)}${noteClient}`;
  }
  const quotedTarget = quoteForPosixShell(tmuxTarget);
  // Moshi Hub follows native tmux semantics: the real remote session is the
  // connection unit. A pane target first selects its containing window, then
  // attaches to the original session without creating helper/group sessions.
  return [
    remotePathPreamble,
    `tmux_source=$(tmux display-message -p -t ${quotedTarget} '#S')`,
    `tmux_window=$(tmux display-message -p -t ${quotedTarget} '#I')`,
    `tmux_pane=$(tmux display-message -p -t ${quotedTarget} '#{pane_id}')`,
    `tmux select-window -t "=$tmux_source:$tmux_window"`,
    `exec tmux attach-session -f active-pane -t "=$tmux_source" \\; select-pane -t "$tmux_pane"${noteClient}`,
  ].join(" && ");
}

/**
 * How each session backend attaches a terminal client over ssh or mosh (the remote command).
 * TmuxBackend.attachCommand is the same function; this table keeps building a terminal command
 * free of backend instances.
 */
const attachCommands: Record<SessionBackendId, (target: string, clientKey?: string) => string> = {
  tmux: buildTmuxAttachCommand,
  // Daemon terminals open through the daemon itself (TerminalManager), never over ssh.
  moshi: () => {
    throw new Error("后台进程会话不经 ssh 连接");
  },
};

function sshBaseArgs(target: ResolvedTerminalTarget): string[] {
  const { host } = target;
  const args = [
    "-tt",
    "-p",
    String(host.sshPort),
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
    "-o",
    "ConnectTimeout=10",
    "-o",
    "ConnectionAttempts=1",
    "-o",
    "StrictHostKeyChecking=accept-new",
  ];

  if (host.authKind === "private-key") {
    if (!host.privateKeyPath) {
      throw new Error("A private key path is required for private-key authentication");
    }
    assertSafeText(host.privateKeyPath, "private key path");
    args.push("-i", host.privateKeyPath);
  }

  return args;
}

/** A shell started with Moshi's prompt marks when the host has them, as before otherwise. */
export function shellStartCommand(): string {
  return `if [ -r "${shellLauncherPath}" ]; then exec sh "${shellLauncherPath}"; else exec "\${SHELL:-/bin/sh}" -l; fi`;
}

/**
 * Builds a POSIX exec line for a user-configured local shell (`terminalDefaultShell` /
 * `terminalDefaultShellArgs`), mirroring Orca's Unix shell launch: `-l` when args are unset,
 * or the exact argument list (including empty) when configured.
 */
export function buildCustomLocalShellCommand(config: { defaultShell?: string; defaultShellArgs?: readonly string[] } | undefined): string | undefined {
  const shell = config?.defaultShell?.trim() ?? "";
  if (!shell || shell.length > MAX_FIELD_LENGTH || /[\0\r\n]/u.test(shell)) return undefined;
  const rawArgs = config?.defaultShellArgs;
  const args = rawArgs === undefined
    ? ["-l"]
    : rawArgs.filter((arg) => typeof arg === "string" && arg.length > 0 && arg.length <= MAX_FIELD_LENGTH && !/[\0\r\n]/u.test(arg));
  return ["exec", quoteForPosixShell(shell), ...args.map(quoteForPosixShell)].join(" ");
}

function buildRemoteShellCommand(cwd: string | undefined, shellIntegration: boolean): string | undefined {
  if (!cwd) return shellIntegration ? shellStartCommand() : undefined;
  assertSafeText(cwd, "working directory");
  return `cd ${quoteForPosixShell(cwd)} && ${shellIntegration ? shellStartCommand() : `exec "\${SHELL:-/bin/sh}" -l`}`;
}

function buildSshCommand(
  target: ResolvedTerminalTarget,
  tmuxTarget: string | undefined,
  attachCommand: string | undefined,
  shellIntegration: boolean,
): TerminalCommand {
  const { host } = target;
  const remoteCommand = attachCommand ?? buildRemoteShellCommand(target.session.cwd, shellIntegration);
  return {
    executable: "ssh",
    args: [
      ...sshBaseArgs(target),
      "-l",
      host.username,
      host.address,
      ...(remoteCommand ? [remoteCommand] : []),
    ],
    transport: "ssh",
    tmuxTarget,
  };
}

function buildMoshSshBootstrap(target: ResolvedTerminalTarget): string {
  const args = [
    "ssh",
    "-p",
    String(target.host.sshPort),
    "-o",
    "ConnectTimeout=10",
    "-o",
    "ConnectionAttempts=1",
    "-o",
    "StrictHostKeyChecking=accept-new",
  ];
  if (target.host.authKind === "private-key") {
    const keyPath = target.host.privateKeyPath;
    if (!keyPath) {
      throw new Error("A private key path is required for private-key authentication");
    }
    args.push("-i", keyPath);
  }

  return args.map(quoteForPosixShell).join(" ");
}

function buildMoshCommand(
  target: ResolvedTerminalTarget,
  tmuxTarget: string | undefined,
  attachCommand: string | undefined,
  shellIntegration: boolean,
): TerminalCommand {
  const { host } = target;
  const remoteCommand = attachCommand ?? buildRemoteShellCommand(target.session.cwd, shellIntegration);
  return {
    executable: "mosh",
    args: [
      `--ssh=${buildMoshSshBootstrap(target)}`,
      `--server=env PATH=${remoteExecutablePath} mosh-server`,
      `${host.username}@${host.address}`,
      ...(remoteCommand ? ["--", "sh", "-lc", remoteCommand] : []),
    ],
    transport: "mosh",
    tmuxTarget,
  };
}

export function buildTerminalCommand(
  target: ResolvedTerminalTarget,
  requestedTransport: PreferredTransport = target.host.preferredTransport,
  options: { shellIntegration?: boolean; tmuxClientKey?: string; uplinkLease?: UplinkLease } = {},
): TerminalCommand & { envOverrides?: Record<string, string>; moshDowngraded?: true } {
  assertHostAddress(target.host.address);
  assertUsername(target.host.username);
  assertPort(target.host.sshPort);

  // A kept session (ccmux ones live in tmux panes too) is attached; a plain shell starts a shell.
  const backendId = sessionBackendId(target.session, { includeCcmux: true });
  const tmuxTarget = backendId ? sessionTarget(target.session) : undefined;
  if (tmuxTarget) assertSafeText(tmuxTarget, "tmux target");
  const attachCommand = backendId && tmuxTarget ? attachCommands[backendId](tmuxTarget, options.tmuxClientKey) : undefined;

  const shellIntegration = options.shellIntegration === true;
  if (options.uplinkLease?.route === "uplink") {
    // The shared validator only reads host.id. An explicit ControlPath (including
    // "none" for standalone PTYs) must precede user config and all SSH defaults.
    const lease = uplinkForHost(target.host as HostRecord, options.uplinkLease)!;
    const ssh = buildSshCommand(target, tmuxTarget, attachCommand, shellIntegration);
    return {
      ...ssh,
      args: [...lease.sshPrefixArgs, "-o", "Compression=yes", ...ssh.args],
      envOverrides: lease.sshEnvOverrides,
      ...(requestedTransport === "mosh" && { moshDowngraded: true }),
    };
  }
  return requestedTransport === "mosh"
    ? buildMoshCommand(target, tmuxTarget, attachCommand, shellIntegration)
    : buildSshCommand(target, tmuxTarget, attachCommand, shellIntegration);
}
