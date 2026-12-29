// The command line that starts Claude Code or Codex in a terminal at a shell: the Bot's startAgent
// and the new-session page both type it, so the flags and their quoting live in one place. The
// other catalog Agents (shared/agent-catalog) are launched by `terminalAgentLaunch` below.
import { withPrivateLaunchEnvironment } from "../../shared/agent-launch-environment";
import { terminalAgent, type TerminalAgentId } from "../../shared/agent-catalog";
import { resolveLaunchSelection } from "../../shared/agent-launch-selection";
import { isAgentModelId, parseCommandOverride, parseExtraArgs } from "../../shared/agent-launch-defaults";
import { startupUpdateSuppressionArgs, startupUpdateSuppressionEnv } from "../../shared/agent-startup-update-prompt";
import { NEW_SESSION_EFFORTS, type NewSessionEffort, type NewSessionPermission } from "../../shared/contracts";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentLaunchRecipe, NotedLaunch } from "../../daemon/protocol/daemon-protocol";
import type { ProjectContract } from "../../shared/project-contract";
import type { SandboxSettings } from "../../shared/sandbox-contracts";
import { findProjectContract, loadProjectContract } from "../project-contract/ProjectContractLoader";
import { wrapCommandAsync, type WrappedSandboxCommand } from "../sandbox/SandboxManager";
import type { SandboxProfile } from "../sandbox/SandboxProfile";
import type { SandboxSettingsStore } from "../sandbox/SandboxSettingsStore";

export type LaunchAgent = "claude" | "codex";

export interface AgentLaunchOptions {
  /** A model id of the Agent's own CLI; absent: its configured default. */
  model?: string;
  /** Absent: the Agent's own default. */
  effort?: NewSessionEffort;
  /** Absent or "default": no permission flag, the Agent's own settings decide. */
  permission?: NewSessionPermission;
  /** The first message, given as the CLI's prompt argument; the Agent sends it once it is up. */
  prompt?: string;
}

const NETWORK_ACCESS_ORDER: Record<SandboxSettings["networkAccess"], number> = { none: 0, loopback: 1, full: 2 };
const HOST_LOADER_ENV = /^(?:LD_|DYLD_|_RLD|GLIBC_TUNABLES$|GCONV_PATH$)/u;

export type AgentSandboxSettingsStore = Pick<SandboxSettingsStore, "get">;

let defaultSandboxSettingsStore: AgentSandboxSettingsStore | undefined;

/** The main process supplies its settings store once for terminal and structured launches. */
export function setAgentSandboxSettingsStore(store?: AgentSandboxSettingsStore): void {
  defaultSandboxSettingsStore = store;
}

export function readAgentSandboxSettings(
  store = defaultSandboxSettingsStore,
): Promise<SandboxSettings> | undefined {
  return store?.get();
}

export function requireLocalAgentSandbox(settings: SandboxSettings | undefined, local: boolean): void {
  if (settings && settings.mode !== "off" && !local) {
    throw new Error("Required OS sandbox is unavailable for this remote host / 此远程主机无法使用必需的 OS 沙箱");
  }
}

/** Global settings opt in. The project can tighten the active mode and network ceiling. */
export function resolveEffectiveSandboxProfile(
  workspaceRoot: string,
  settings: SandboxSettings,
  projectContract?: ProjectContract,
): SandboxProfile {
  const { mode, networkAccess } = settings;
  if (mode === "off") return { workspaceRoot, mode, networkAccess };

  const policy = settings.autoApplyProjectContract ? projectContract?.sandbox : undefined;
  const effectiveMode = mode === "read-only" || policy?.mode === "read-only" ? "read-only" : "workspace-write";
  const projectNetwork = policy?.network;
  return {
    workspaceRoot,
    mode: effectiveMode,
    required: true,
    networkAccess: projectNetwork && NETWORK_ACCESS_ORDER[projectNetwork] < NETWORK_ACCESS_ORDER[networkAccess]
      ? projectNetwork : networkAccess,
    ...(policy?.additionalReadPaths ? { additionalReadPaths: [...policy.additionalReadPaths] } : {}),
    ...(effectiveMode === "workspace-write" && policy?.additionalWritePaths
      ? { additionalWritePaths: [...policy.additionalWritePaths] } : {}),
  };
}

/**
 * Prepare a local launch using argv. Pass cwd, env and extraStdio to the spawning process and
 * call cleanup after exit or launch failure. Project path grants are relative to workspaceRoot.
 */
export async function wrapAgentCommandWithSandbox(
  command: string,
  args: readonly string[],
  workspaceRoot: string,
  settings: SandboxSettings,
  options: { projectContract?: ProjectContract; env?: NodeJS.ProcessEnv } = {},
): Promise<WrappedSandboxCommand> {
  if (settings.mode === "off") {
    return { command, args: [...args], cwd: workspaceRoot, env: { ...(options.env ?? process.env) }, backend: "none" };
  }
  let contract = options.projectContract;
  if (!contract && settings.autoApplyProjectContract) {
    const path = await findProjectContract(workspaceRoot);
    if (path) contract = await loadProjectContract(path);
  }
  // The wrapper runs on the host before the kernel applies the profile.
  const env = Object.fromEntries(Object.entries(options.env ?? process.env).filter(([name]) => !HOST_LOADER_ENV.test(name)));
  return wrapCommandAsync(command, args, resolveEffectiveSandboxProfile(workspaceRoot, settings, contract), { env });
}

export async function applySandboxToCommand(
  command: string,
  args: readonly string[],
  workspaceRoot: string,
  options: { settings?: SandboxSettings; local: boolean; env?: NodeJS.ProcessEnv },
): Promise<WrappedSandboxCommand> {
  requireLocalAgentSandbox(options.settings, options.local);
  if (!options.settings || options.settings.mode === "off") {
    return { command, args: [...args], cwd: workspaceRoot, env: { ...(options.env ?? process.env) }, backend: "none" };
  }
  const wrapped = await wrapAgentCommandWithSandbox(command, args, workspaceRoot, options.settings, { env: options.env });
  if (wrapped.backend === "none") {
    wrapped.cleanup?.();
    throw new Error(wrapped.fallbackReason ?? "Required OS sandbox is unavailable");
  }
  return wrapped;
}

/**
 * An existing PTY cannot inherit Node's descriptors. Give its shell a private, one-use script
 * that opens equivalent descriptors before launching the sandbox and keeps its temp directory
 * until the command exits. The line pasted into the terminal contains only the script path.
 */
export async function prepareSandboxedTerminalLaunch(
  commandLine: string, workspaceRoot: string, settings: SandboxSettings | undefined, local: boolean,
): Promise<{ command: string; discardCommand: string; cleanup: () => Promise<void> } | undefined> {
  if (!settings || settings.mode === "off") return;
  const wrapped = await applySandboxToCommand("/bin/sh", ["-c", `exec ${commandLine}`], workspaceRoot, { settings, local, env: {} });
  let stagingDirectory: string | undefined;
  let ownsWrapper = true;
  const cleanup = async () => {
    try {
      if (stagingDirectory) await rm(stagingDirectory, { recursive: true, force: true });
    } finally {
      if (ownsWrapper) {
        ownsWrapper = false;
        wrapped.cleanup?.();
      }
    }
  };
  try {
    const directory = stagingDirectory = await mkdtemp(join(tmpdir(), "elo-terminal-launch-"));
    const script = join(directory, "launch.sh");
    const descriptors = await Promise.all((wrapped.extraStdio ?? []).map(async (fd, index) => {
      const path = join(directory, `fd-${index + 3}`);
      await writeFile(path, readFileSync(fd), { mode: 0o600, flag: "wx" });
      return `${index + 3}<${shellWord(path)}`;
    }));
    if (wrapped.extraStdio?.length) {
      wrapped.cleanup?.();
      ownsWrapper = false;
    }

    const removeStage = `/bin/rm -rf -- ${shellWord(directory)}`;
    const temp = wrapped.backend === "seatbelt" ? wrapped.env.TMPDIR : undefined;
    const removeTemp = temp ? `/bin/rm -rf -- ${shellWord(temp)}` : undefined;
    const onExit = [removeStage, removeTemp].filter(Boolean).join("\n");
    const env = Object.entries(wrapped.env).map(([name, value]) => `${name}=${shellWord(value ?? "")}`);
    await writeFile(script, [
      `/bin/mkdir ${shellWord(join(directory, "claimed"))} || exit 1`,
      `trap ${shellWord(onExit)} 0`,
      '[ "${1-}" != --discard ] || exit 0',
      `cd ${shellWord(wrapped.cwd)} || exit 1`,
      ...(descriptors.length ? [`exec ${descriptors.join(" ")}`] : []),
      `${removeStage} || exit 1`,
      [...env, ...[wrapped.command, ...wrapped.args].map(shellWord)].join(" "),
      "",
    ].join("\n"), { mode: 0o600, flag: "wx" });
    const command = `/bin/sh ${shellWord(script)}`;
    return { command, discardCommand: `${command} --discard`, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

const SANDBOX_RECOVERY_COMMAND = ["/usr/bin/false", "elo-required-os-sandbox"];

/** Cold recovery cannot reconstruct the current policy. Keep it from replaying bare argv. */
export function sandboxedLaunchRecipe(launch: NotedLaunch): NotedLaunch {
  return { agent: launch.agent, launchId: launch.launchId, args: [], env: {}, command: [...SANDBOX_RECOVERY_COMMAND] };
}

export function isSandboxedLaunchRecipe(launch: NotedLaunch | null): boolean {
  return launch?.command?.length === SANDBOX_RECOVERY_COMMAND.length &&
    SANDBOX_RECOVERY_COMMAND.every((word, index) => launch.command?.[index] === word);
}

const PERMISSIONS: readonly NewSessionPermission[] = ["default", "read-only", "auto", "full"];
/** Long enough for a pasted spec; the line is pasted into the shell, never sent as one ssh argument. */
export const MAX_LAUNCH_PROMPT = 32_000;

/**
 * Each mode as the CLI applies it at launch. Claude Code: plan mode reads and plans without
 * changing anything, auto mode lets its classifier approve, and --dangerously-skip-permissions
 * skips every check. Codex: its sandbox and approval policy, as its own Read Only / Auto / Full
 * Access presets set them.
 */
const PERMISSION_FLAGS: Record<LaunchAgent, Record<Exclude<NewSessionPermission, "default">, readonly string[]>> = {
  claude: {
    "read-only": ["--permission-mode", "plan"],
    auto: ["--permission-mode", "auto"],
    full: ["--dangerously-skip-permissions"],
  },
  codex: {
    "read-only": ["--sandbox", "read-only", "--ask-for-approval", "on-request"],
    auto: ["--sandbox", "workspace-write", "--ask-for-approval", "on-request"],
    full: ["--sandbox", "danger-full-access", "--ask-for-approval", "never"],
  },
};

/**
 * `claude` or `codex` with the chosen flags, as one shell command line. With only a model (the
 * Bot's case) it is exactly `<agent> --model <id>`, as before this builder. Throws on a value the
 * CLI would not take, before anything is typed anywhere.
 */
export function agentLaunchCommand(agent: LaunchAgent, options: AgentLaunchOptions = {}): string {
  const words: string[] = [agent, ...agentLaunchFlags(agent, options)];
  const prompt = options.prompt === undefined ? "" : launchPrompt(options.prompt);
  if (prompt) words.push(prompt);
  return words.map(shellWord).join(" ");
}

function launchSelection(agent: TerminalAgentId, options: AgentLaunchOptions, configuredArgs?: readonly string[]) {
  if (options.model && !isAgentModelId(options.model)) throw new Error("无效的模型名称");
  if (options.effort && !NEW_SESSION_EFFORTS.includes(options.effort)) throw new Error("无效的思考深度");
  const result = resolveLaunchSelection(agent, {
    model: options.model, effort: options.effort, configuredArgs,
    mode: agent === "antigravity" ? "normalize" : "strict",
  });
  if (!result.ok) throw new Error(result.error);
  return result;
}

/**
 * The flags of `agentLaunchCommand` (model, effort, permission) as separate words, without the
 * Agent's name or the prompt. A structured chat starts the same CLI with them, so they are
 * decided in this one place. Throws on a value the CLI would not take.
 */
export function agentLaunchFlags(agent: LaunchAgent, options: Omit<AgentLaunchOptions, "prompt"> = {}, configuredArgs?: readonly string[]): string[] {
  if (agent !== "claude" && agent !== "codex") throw new Error("只能启动 Claude Code 或 Codex");
  const words: string[] = [];
  const { model, effort } = launchSelection(agent, options, configuredArgs);
  if (model) words.push("--model", model);
  if (effort) {
    if (agent === "claude") words.push("--effort", effort);
    else words.push("-c", `model_reasoning_effort=${effort}`);
  }
  if (options.permission !== undefined && !PERMISSIONS.includes(options.permission)) throw new Error("无效的权限模式");
  if (options.permission && options.permission !== "default") words.push(...PERMISSION_FLAGS[agent][options.permission]);
  return words;
}

/**
 * The prompt as the Agent's positional argument. Line ends become \n; tabs become spaces (a shell
 * that takes the line as typed would complete on a tab); other control characters are dropped.
 * One that starts with "-", or is a single word, gets a leading space, so the CLI never reads it
 * as an option or as one of its subcommands (`claude update`, `codex login`).
 */
export function launchPrompt(text: string): string {
  if (typeof text !== "string") throw new Error("无效的第一条消息");
  if (text.length > MAX_LAUNCH_PROMPT) throw new Error(`第一条消息太长（上限 ${MAX_LAUNCH_PROMPT} 字）`);
  const clean = text
    .replace(/\r\n?/gu, "\n")
    .replace(/\t/gu, "    ")
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/gu, "")
    .trim();
  if (!clean) return "";
  return clean.startsWith("-") || !/\s/u.test(clean) ? ` ${clean}` : clean;
}

/**
 * A command line typed into a new shell as it is (the "终端" choice's first command). Line ends
 * become \n so each line runs in turn, as if typed; other control characters are dropped.
 */
export function shellFirstCommand(text: string): string {
  if (typeof text !== "string") throw new Error("无效的命令");
  if (text.length > MAX_LAUNCH_PROMPT) throw new Error(`命令太长（上限 ${MAX_LAUNCH_PROMPT} 字）`);
  return text
    .replace(/\r\n?/gu, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, "")
    .trim();
}

/**
 * A word as POSIX shells (and fish) read it: as it is when it holds only characters no shell
 * treats specially, single-quoted otherwise. Inside the quotes nothing is expanded, newlines
 * included; a quote is closed, escaped and reopened.
 */
export function shellWord(value: string): string {
  if (/^[A-Za-z0-9._:/=@%+,-]+$/u.test(value)) return value;
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export interface TerminalAgentLaunchOptions extends AgentLaunchOptions {
  commandOverride?: string;
  /** Values are inherited as private shell variables; type references into the terminal. */
  envInSession?: boolean;
  /** Extra arguments as written in 设置 › Agent 启动 (shell-style words); each word is quoted again. */
  extraArgs?: string;
  /** Environment for the Agent only, given through `env NAME=value …`. */
  env?: Readonly<Record<string, string>>;
  /** Shell environment variables masked with `env -u NAME` (retained in resume recipes). */
  unsetEnv?: readonly string[];
  /** Skip interactive updater prompts on startup (enabled by default). */
  suppressUpdatePrompt?: boolean;
  /**
   * Claude Code and Codex: this launch's id (newLaunchId), put in the Agent's environment as
   * MOSHI_LAUNCH_ID so that only this Agent keeps the recipe for its resume after a crash.
   */
  launchId?: string;
}

/** A fresh id for one Agent launch (16 hex digits, the daemon's MOSHI_LAUNCH_ID). */
export function newLaunchId(): string {
  return randomBytes(8).toString("hex");
}

export interface TerminalAgentLaunch {
  /** The line typed at the new shell. */
  command: string;
  /** The first message, for an Agent that takes it only once it is up (pasted into its input then). */
  afterStart?: string;
  /**
   * Claude Code's or Codex's flags and environment without the first message, for a resume after
   * a crash, with the launch's id when it has one (then the daemon keeps the recipe for it).
   */
  recipe?: AgentLaunchRecipe | NotedLaunch;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;

/**
 * The line that starts any catalog Agent, with its flags, extra arguments, environment and first
 * message, after Orca's TUI launch command (https://github.com/stablyai/orca,
 * src/shared/agent-launch/startup/tui-agent-launch-command.ts and tui-agent-startup.ts; MIT,
 * Copyright (c) 2026 Lovecast Inc.). Throws on a value the CLI would not take, or a level the
 * Agent has no flag for, before anything is typed anywhere.
 */
export function terminalAgentLaunch(agent: TerminalAgentId, options: TerminalAgentLaunchOptions = {}): TerminalAgentLaunch {
  const spec = terminalAgent(agent);
  if (!spec) throw new Error("不认识这个 Agent");
  const command = options.commandOverride?.trim() ? parseCommandOverride(options.commandOverride) : undefined;
  const extra = options.extraArgs?.trim() ? parseExtraArgs(options.extraArgs) : [];
  const userEnv = Object.entries(options.env ?? {});
  for (const [name, value] of userEnv) {
    if (!ENV_NAME.test(name) || typeof value !== "string" || /[\u0000-\u001f\u007f]/u.test(value)) throw new Error(`无效的环境变量 ${name.slice(0, 40)}`);
  }
  const unsetEnv: string[] = [];
  for (const name of options.unsetEnv ?? []) {
    if (!ENV_NAME.test(name)) throw new Error(`无效的环境变量 ${name.slice(0, 40)}`);
    if (!unsetEnv.includes(name)) unsetEnv.push(name);
  }
  const suppressionEnv = options.suppressUpdatePrompt === false ? [] :
    Object.entries(startupUpdateSuppressionEnv(agent, options.env)).filter(([name]) => !unsetEnv.includes(name));
  const configuredArgs = [...(command?.slice(1) ?? []), ...extra];
  // Never append CLI-specific suppression flags onto a user's custom commandOverride wrapper
  // unless explicitly opted in via suppressUpdatePrompt: true.
  const injectSuppressionArgs = options.suppressUpdatePrompt === true || (options.suppressUpdatePrompt !== false && !command);
  const suppressionArgs = injectSuppressionArgs ? startupUpdateSuppressionArgs(agent, configuredArgs) : [];
  // Only saved values have private variables provisioned by the caller. The built-in defaults are public literals.
  const visibleEnv = [...(options.envInSession ? [] : userEnv), ...suppressionEnv];
  const applyUnset = (commandLine: string): string => {
    if (unsetEnv.length === 0 || !commandLine) return commandLine;
    const unsetFlags = unsetEnv.map((name) => `-u ${name}`).join(" ");
    return commandLine.startsWith("env ")
      ? `env ${unsetFlags} ${commandLine.slice(4)}`
      : `env ${unsetFlags} ${commandLine}`;
  };
  const visible = (commandLine: string): string => applyUnset(
    options.envInSession ? withPrivateLaunchEnvironment(commandLine, options.env ?? {}) : commandLine,
  );
  if (agent === "claude" || agent === "codex") {
    const launchId = options.launchId !== undefined && /^[0-9a-f]{16}$/u.test(options.launchId) ? options.launchId : undefined;
    if (options.launchId !== undefined && !launchId) throw new Error("无效的启动标识");
    const args = [...agentLaunchFlags(agent, options, configuredArgs), ...suppressionArgs, ...extra];
    const recipe: AgentLaunchRecipe = {
      agent,
      args,
      env: Object.fromEntries([...userEnv, ...suppressionEnv]),
      ...(unsetEnv.length ? { unset: unsetEnv } : {}),
      ...(command ? { command } : {}),
    };
    // The launch's id first, so the daemon knows the Agent (and its hooks) by it.
    const envWords = [...(launchId ? [`MOSHI_LAUNCH_ID=${launchId}`] : []), ...visibleEnv.map(([name, value]) => `${name}=${value}`)];
    const words = [...(envWords.length ? ["env", ...envWords] : []), ...(command ?? [agent]), ...args];
    const prompt = options.prompt === undefined ? "" : launchPrompt(options.prompt);
    if (prompt) words.push(prompt);
    return { command: visible(words.map(shellWord).join(" ")), recipe: launchId ? { ...recipe, launchId } : recipe };
  }

  const flags: string[] = [];
  const { model, effort } = launchSelection(agent, options, configuredArgs);
  if (model) {
    if (!spec.modelFlag) throw new Error(`${spec.label} 不能在启动时选模型`);
    flags.push(spec.modelFlag, model);
  }
  if (effort) {
    if (!spec.effortFlag || !spec.efforts?.includes(effort)) throw new Error(`${spec.label} 不能在启动时设这个思考深度`);
    flags.push(spec.effortFlag, effort);
  }
  if (options.permission !== undefined && !PERMISSIONS.includes(options.permission)) throw new Error("无效的权限模式");
  let levelEnv: Array<[string, string]> = [];
  if (options.permission && options.permission !== "default") {
    const level = options.permission;
    if (!spec.permissions[level]?.length && !spec.permissionEnv?.[level]) throw new Error(`${spec.label} 没有这个权限模式`);
    flags.push(...(spec.permissions[level] ?? []));
    // The user's own value for the same variable wins over the level's.
    levelEnv = Object.entries(spec.permissionEnv?.[level] ?? {}).filter(([name]) => !userEnv.some(([own]) => own === name));
  }
  const pairs = [...levelEnv, ...visibleEnv];
  const env = pairs.length ? ["env", ...pairs.map(([name, value]) => `${name}=${value}`)] : [];
  const words = [...env, ...(command ?? spec.launch), ...flags, ...suppressionArgs, ...extra];
  const prompt = options.prompt === undefined ? "" : launchPrompt(options.prompt);
  if (!prompt) return { command: visible(words.map(shellWord).join(" ")) };
  switch (spec.prompt) {
    case "argv":
      words.push(...(spec.promptSeparator ? [spec.promptSeparator] : []), prompt);
      break;
    case "flag-prompt":
      words.push("--prompt", prompt);
      break;
    case "prompt-interactive":
      words.push("--prompt-interactive", prompt);
      break;
    case "interactive":
      words.push("-i", prompt);
      break;
    case "after-start":
      return { command: visible(words.map(shellWord).join(" ")), afterStart: prompt.trim() };
  }
  return { command: visible(words.map(shellWord).join(" ")) };
}
