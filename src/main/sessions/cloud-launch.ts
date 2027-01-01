import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import type { NotedLaunch } from "../../daemon/protocol/daemon-protocol";
import { type AgentLaunchDefault, isAgentModelId, parseCommandOverride } from "../../shared/agent-launch-defaults";
import { withPrivateLaunchEnvironment } from "../../shared/agent-launch-environment";
import { isLaunchId } from "../../shared/hook-contracts";
import {
  CODEX_CLOUD_MAX_IMAGES_BASE64_BYTES, type CloudProvider, estimateBase64Bytes,
  isValidCloudEnvId, isValidCloudProject, isValidCloudRemoteId,
} from "../../shared/cloud-sessions";
import type { NewSessionEffort } from "../../shared/contracts";
import { buildConfiguredProxyEnv } from "../../shared/network/network-proxy";
import { currentAiProxySettings, loginEnvironment } from "../login-environment";
import { resolveRuntimeProfile, resolveTestProfileId, testProfileRoot } from "../runtime-profile";
import { localImageDirectory } from "../terminal/image-files";
import { launchPrompt, shellWord, type TerminalAgentLaunch } from "./agent-launch";

export const CLOUD_RECOVERY_COMMAND = ["/usr/bin/false", "elo-cloud-session"] as const;
export const AGY_CLOUD_SETTINGS_ARGS = ["--settings", '{"modelProvider":""}'] as const;

const MOSHI_HOOKS = ["MOSHI_PANE", "MOSHI_DAEMON"];
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;
const EFFORTS: readonly NewSessionEffort[] = ["low", "medium", "high", "xhigh", "max"];

// The daemon may persist this record. Never put live argv, credentials or a resumable command in it.
export function cloudPlaceholderRecipe(agent: "codex" | "antigravity", launchId: string): NotedLaunch {
  return { agent, launchId, args: [], env: {}, command: [...CLOUD_RECOVERY_COMMAND] };
}

export function isCloudPlaceholderRecipe(launch: NotedLaunch | null | undefined): boolean {
  return launch?.command?.length === CLOUD_RECOVERY_COMMAND.length &&
    CLOUD_RECOVERY_COMMAND.every((word, index) => launch.command?.[index] === word);
}

// Only forms that forward the remaining argv verbatim. A CLI argument could itself be named "codex".
const CLOUD_WRAPPERS = [
  ["mise", "exec", "--"], ["npx"], ["npx", "--yes"], ["pnpm", "exec"], ["env"],
];

export function resolveCloudExecutableWords(provider: CloudProvider, commandOverride?: string): string[] {
  if (!commandOverride?.trim()) return [provider];
  const error = new Error(
    "请在设置 › Agent 启动中仅保留可执行文件路径或受支持的包装命令，移除 CLI 后的参数。" +
    " / In Settings › Agent Launch, use an executable or supported wrapper without trailing CLI arguments.",
  );
  let words: string[];
  try {
    words = parseCommandOverride(commandOverride);
  } catch {
    throw error;
  }
  if (words.some((word) => CONTROL.test(word))) throw error;
  if (words.length === 1) return words;
  const binary = words[words.length - 1];
  if (basename(binary) !== provider || binary.startsWith("-") || binary.includes("=")) throw error;
  const wrapper = [basename(words[0]), ...words.slice(1, -1)];
  if (!CLOUD_WRAPPERS.some((allowed) =>
    allowed.length === wrapper.length && allowed.every((word, index) => wrapper[index] === word),
  )) throw error;
  return words;
}

export function shouldPassAgyEffort(model?: string): boolean {
  return !/orchestrator|-(?:low|medium|high|xhigh|max)$/iu.test(model ?? "");
}

function modelFlags(model?: string): string[] {
  if (!model) return [];
  if (!isAgentModelId(model) || model.startsWith("-")) throw new Error("无效的模型名称 / Invalid model ID");
  return ["--model", model];
}

interface CodexCloudFlags {
  envId?: string;
  /** Optional local directory (or GitHub repo stub) passed via `-C` so `codex --cloud` resolves `origin`. */
  workingDirectory?: string;
  model?: string;
  /** Canonical paths returned by validateCodexCloudImagePaths. */
  imagePaths?: readonly string[];
}

function validateWorkingDirectory(workingDirectory: string): void {
  if (!workingDirectory || workingDirectory.startsWith("-") || !isAbsolute(workingDirectory) || CONTROL.test(workingDirectory)) {
    throw new Error("无效的工作目录 / Invalid working directory");
  }
}

export function codexCloudLaunchFlags({ envId, workingDirectory, model, imagePaths }: CodexCloudFlags): string[] {
  const flags = ["--cloud"];
  if (envId) {
    if (!isValidCloudEnvId(envId)) throw new Error("无效的 Codex 云端环境 ID / Invalid Codex cloud envId");
    flags.push("--env", envId);
  }
  if (workingDirectory !== undefined) {
    validateWorkingDirectory(workingDirectory);
    flags.push("-C", workingDirectory);
  }
  flags.push(...modelFlags(model));
  for (const path of imagePaths ?? []) {
    if (!path || path.startsWith("-") || CONTROL.test(path)) throw new Error("无效的图片路径 / Invalid image path");
    flags.push("-i", path);
  }
  return flags;
}

interface AgyCloudFlags {
  project?: string;
  model?: string;
  effort?: NewSessionEffort;
}

export function agyCloudLaunchFlags(
  { project, model, effort, settingsOverride }: AgyCloudFlags & { settingsOverride?: boolean },
): string[] {
  const flags = ["--remote-agent"];
  if (settingsOverride !== false) flags.push(...AGY_CLOUD_SETTINGS_ARGS);
  if (project) {
    if (!isValidCloudProject(project)) throw new Error("无效的 AGY 云端项目 / Invalid AGY cloud project");
    flags.push("--project", project);
  }
  flags.push(...modelFlags(model));
  if (effort !== undefined) {
    if (!EFFORTS.includes(effort)) throw new Error("无效的思考深度 / Invalid reasoning effort");
    if (shouldPassAgyEffort(model)) flags.push("--effort", effort);
  }
  return flags;
}

async function defaultImageDirectory(): Promise<string> {
  // IPC normally supplies the bootstrapped profile's path. Keep the fallback isolated by profile too.
  const { app } = await import("electron");
  const root = testProfileRoot();
  const profile = resolveRuntimeProfile(
    root ? undefined : process.env.ELECTRON_RENDERER_URL,
    process.env.MOSHI_HUB_DEV_SLOT,
    app?.getVersion(),
    root ? resolveTestProfileId(root, process.env.MOSHI_TEST_PROFILE_ID) : undefined,
  );
  return localImageDirectory(profile.sshControlDirectoryPrefix);
}

export async function validateCodexCloudImagePaths(
  imagePaths: readonly string[], options: { imageDirectory?: string; additionalBase64Bytes?: number } = {},
): Promise<string[]> {
  const invalid = new Error("仅支持 ELO 暂存的 PNG、JPG、GIF 或 WebP 图片 / Expected a staged ELO image");
  if (!Array.isArray(imagePaths)) throw invalid;
  // Include validated mobile uploads in the budget before writing any of them.
  let encodedSize = options.additionalBase64Bytes ?? 0;
  const tooLarge = () => new Error("Codex 云端图片经 Base64 编码后合计不能超过 4 MiB / Codex Cloud images exceed 4 MiB total after Base64 encoding");
  if (encodedSize > CODEX_CLOUD_MAX_IMAGES_BASE64_BYTES) throw tooLarge();
  if (!imagePaths.length) return [];
  const directory = await realpath(options.imageDirectory ?? await defaultImageDirectory()).catch(() => undefined);
  if (!directory) throw invalid;
  const validated: string[] = [];
  for (const path of imagePaths) {
    if (typeof path !== "string" || CONTROL.test(path)) throw invalid;
    const file = await realpath(path).catch(() => undefined);
    if (!file || CONTROL.test(file) || dirname(file) !== directory || !/^image-[0-9a-f-]+\.(?:png|jpg|gif|webp)$/iu.test(basename(file))) {
      throw invalid;
    }
    const info = await stat(file).catch(() => undefined);
    if (!info?.isFile()) throw invalid;
    encodedSize += estimateBase64Bytes(info.size);
    if (encodedSize > CODEX_CLOUD_MAX_IMAGES_BASE64_BYTES) throw tooLarge();
    validated.push(file);
  }
  return validated;
}

type Env = Readonly<Record<string, string>>;
interface CloudEnvOptions {
  savedEnv?: Env;
  aiProxyEnv?: Env;
  stripMoshiHooks?: boolean;
}
type CloudEnv = { env: Record<string, string>; unset: string[] };

function cloudProxyEnv(): Record<string, string> {
  return buildConfiguredProxyEnv(currentAiProxySettings(), { includeLoopback: true });
}

function maskEnvironment(env: Record<string, string>, names: readonly string[]): CloudEnv {
  const unset = [...new Set(names)];
  for (const name of unset) {
    if (!ENV_NAME.test(name)) throw new Error("无效的环境变量名 / Invalid environment name");
    delete env[name];
  }
  for (const [name, value] of Object.entries(env)) {
    if (!ENV_NAME.test(name) || typeof value !== "string" || CONTROL.test(value)) {
      throw new Error("无效的环境变量 / Invalid environment variable");
    }
  }
  return { env, unset };
}

export function resolveCodexCloudLaunchEnv(options: CloudEnvOptions & {
  accountEnv?: Env;
  accountUnset?: readonly string[];
  isManagedAccount?: boolean;
}): CloudEnv {
  const { savedEnv, accountEnv, aiProxyEnv = cloudProxyEnv() } = options;
  return maskEnvironment({ ...aiProxyEnv, ...accountEnv, ...savedEnv }, [
    ...(options.stripMoshiHooks === false ? [] : MOSHI_HOOKS),
    ...(options.accountUnset ?? []).filter((name) => !savedEnv || !Object.hasOwn(savedEnv, name)),
    ...(options.isManagedAccount ? ["CODEX_ACCESS_TOKEN"] : []),
  ]);
}

export function resolveAgyCloudLaunchEnv(options: CloudEnvOptions): CloudEnv {
  const { savedEnv, aiProxyEnv = cloudProxyEnv() } = options;
  return maskEnvironment({ AGY_CLI_DISABLE_AUTO_UPDATE: "true", ...aiProxyEnv, ...savedEnv }, [
    ...(options.stripMoshiHooks === false ? [] : MOSHI_HOOKS),
    "AGY_ADC_AUTH",
  ]);
}

interface CloudCommandOptions {
  commandOverride?: string;
  env?: Env;
  unsetEnv?: readonly string[];
  /** The terminal has been provisioned with privateLaunchEnvironment(env). */
  envInSession?: boolean;
}

function cloudCommand(
  provider: CloudProvider, options: CloudCommandOptions, args: string[], launchId?: string,
): string {
  const executable = resolveCloudExecutableWords(provider, options.commandOverride);
  // The caller already provisioned the resolved account/proxy env in this terminal. Reapply the
  // provider defaults and mandatory masks, without reading a possibly changed proxy a second time.
  const input = { savedEnv: options.env, aiProxyEnv: {} };
  const resolved = provider === "agy" ? resolveAgyCloudLaunchEnv(input) : resolveCodexCloudLaunchEnv(input);
  const { env, unset } = options.unsetEnv?.length
    ? maskEnvironment(resolved.env, [...resolved.unset, ...options.unsetEnv]) : resolved;
  const prefix = ["env", ...unset.flatMap((name) => ["-u", name])];
  if (launchId !== undefined) {
    if (!isLaunchId(launchId)) throw new Error("无效的启动标识 / Invalid launch ID");
    delete env.MOSHI_LAUNCH_ID;
    prefix.push("MOSHI_LAUNCH_ID=" + launchId);
  }
  // The public default also works for a shell without private variables on manual reconnect.
  if (provider === "agy" && env.AGY_CLI_DISABLE_AUTO_UPDATE === "true") {
    delete env.AGY_CLI_DISABLE_AUTO_UPDATE;
    prefix.push("AGY_CLI_DISABLE_AUTO_UPDATE=true");
  }
  const command = [...executable, ...args].map(shellWord).join(" ");
  if (options.envInSession && Object.keys(env).length) {
    // Put -u before assignments in the single "env" invocation created by the shared helper.
    return withPrivateLaunchEnvironment(command, env).replace(/^env /u, () => prefix.map(shellWord).join(" ") + " ");
  }
  const assignments = Object.entries(env).map(([name, value]) => name + "=" + value);
  return [...prefix, ...assignments].map(shellWord).join(" ") + " " + command;
}

export function buildCodexCloudLaunch(
  options: CloudCommandOptions & CodexCloudFlags & { prompt?: string; launchId?: string },
): TerminalAgentLaunch {
  const flags = codexCloudLaunchFlags(options);
  const prompt = options.prompt === undefined ? "" : launchPrompt(options.prompt).trim();
  if (prompt) flags.push("--", prompt);
  return {
    command: cloudCommand("codex", options, flags, options.launchId),
    recipe: options.launchId ? cloudPlaceholderRecipe("codex", options.launchId) : undefined,
  };
}

export function buildAgyCloudLaunch(
  options: CloudCommandOptions & AgyCloudFlags & { prompt?: string; launchId?: string },
): TerminalAgentLaunch & { verifyProjectBeforePrompt?: string } {
  const { project, model, effort, launchId } = options;
  const flags = agyCloudLaunchFlags({ project, model, effort });
  const prompt = options.prompt === undefined ? "" : launchPrompt(options.prompt);
  // AGY falls back to a different project on lookup failure. Keep the prompt out of argv until verified.
  if (!project && prompt) flags.push("--prompt-interactive", prompt.startsWith(" -") ? prompt : prompt.trim());
  return {
    command: cloudCommand("agy", options, flags, launchId),
    ...(launchId ? { recipe: cloudPlaceholderRecipe("antigravity", launchId) } : {}),
    ...(project && prompt ? { afterStart: prompt.trim(), verifyProjectBeforePrompt: project } : {}),
  };
}

export function buildCodexCloudReconnectCommand(
  options: CloudCommandOptions & { threadId?: string; envId?: string; workingDirectory?: string },
): string {
  const { threadId, envId, workingDirectory } = options;
  if (threadId && !isValidCloudRemoteId(threadId)) throw new Error("无效的云端线程 ID / Invalid cloud thread ID");
  if (threadId) return cloudCommand("codex", options, ["--cloud", "resume", threadId]);
  return cloudCommand("codex", options, codexCloudLaunchFlags({ envId, workingDirectory: envId ? undefined : workingDirectory }));
}

export function buildAgyCloudReconnectCommand(
  options: CloudCommandOptions & { conversationId?: string; project?: string },
): string {
  const { conversationId, project } = options;
  const flags = agyCloudLaunchFlags({ project: conversationId ? undefined : project });
  if (conversationId) {
    if (!isValidCloudRemoteId(conversationId)) throw new Error("无效的云端对话 ID / Invalid cloud conversation ID");
    flags.push("--conversation", conversationId);
  }
  return cloudCommand("agy", options, flags);
}

// Status commands use argv directly, never an interactive shell or a persisted recipe.
export interface CloudProbeResult {
  code: number | null;
  timedOut?: boolean;
  stdout?: string;
  stderr?: string;
}

type CloudProbeRunner = (request: {
  program: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  stdio: "pipe" | "ignore";
}) => Promise<CloudProbeResult>;

export interface CloudProbeOptions {
  saved?: AgentLaunchDefault;
  aiProxyEnv?: Env;
  baseEnv?: NodeJS.ProcessEnv;
  runCommand?: CloudProbeRunner;
  realpath?: (path: string) => Promise<string>;
  stat?: (path: string) => Promise<{ mtimeMs: number; size: number; isFile?: () => boolean; mode?: number }>;
}

const runCloudProbe: CloudProbeRunner = ({ program, args, env, timeoutMs, stdio }) => {
  const options = { env, timeout: timeoutMs, killSignal: "SIGKILL" as const, windowsHide: true };
  if (stdio === "ignore") {
    // AGY prints the account email. Do not even create pipes for this process.
    return new Promise((resolve) => {
      const child = spawn(program, args, { ...options, stdio: "ignore" });
      child.once("error", () => resolve({ code: null }));
      child.once("close", (code) => resolve({ code, timedOut: child.killed }));
    });
  }
  return new Promise((resolve) => {
    execFile(program, args, { ...options, encoding: "utf8", maxBuffer: 512 * 1024 }, (error, stdout, stderr) => {
      const code = !error ? 0 : typeof error.code === "number" ? error.code : null;
      resolve({ code, stdout, stderr, timedOut: error?.killed });
    }).stdin?.end();
  });
};

/** Share concurrent checks. Only cache parsed capabilities or auth kinds, never command output. */
export class CloudProbeCache<T> {
  private readonly entries = new Map<string, { expires: number; value: Promise<T>; runner?: CloudProbeRunner }>();

  constructor(private readonly ttlMs: number) {}

  async get(key: string, runner: CloudProbeRunner | undefined, read: () => Promise<T>): Promise<T> {
    const cached = this.entries.get(key);
    if (cached && cached.runner === runner && cached.expires > Date.now()) return cached.value;
    if (this.entries.size >= 32) this.entries.clear();
    const entry = { value: read(), expires: Infinity, runner };
    this.entries.set(key, entry);
    try {
      const result = await entry.value;
      entry.expires = Date.now() + this.ttlMs;
      return result;
    } catch (error) {
      if (this.entries.get(key) === entry) this.entries.delete(key);
      throw error;
    }
  }

  clear(): void {
    this.entries.clear();
  }
}

const capabilities = new CloudProbeCache<{ supported: boolean; cliVersion?: string }>(Infinity);

export async function prepareCloudProbe(
  provider: CloudProvider, words: string[], launch: CloudEnv, options: CloudProbeOptions,
) {
  const env = { ...(options.baseEnv ?? await loginEnvironment()), ...launch.env };
  for (const key of launch.unset) delete env[key];

  async function fileIdentity(path: string, executable = false) {
    try {
      const real = await (options.realpath ?? realpath)(path);
      const info = await (options.stat ?? stat)(real);
      if (info.isFile && !info.isFile()) return;
      if (executable && info.mode !== undefined && !(info.mode & 0o111)) return;
      return [real, info.mtimeMs, info.size] as const;
    } catch {
      return undefined;
    }
  }

  async function findExecutable(word: string) {
    if (word.includes("/")) return fileIdentity(word, true);
    for (const dir of (env.PATH ?? "/usr/bin:/bin").split(delimiter)) {
      const file = await fileIdentity(join(dir, word), true);
      if (file) return file;
    }
  }

  const [program, ...prefix] = words;
  const binary = await findExecutable(program);
  if (!binary) return;
  // Keep the wrapper's argv and the target (when on PATH) in the key. Run the original alias
  // so a shim which dispatches by argv[0] sees exactly the name used by the launch.
  const target = prefix.length ? await findExecutable(words[words.length - 1]) : undefined;
  const cliKey = JSON.stringify([provider, binary, words, target]);
  const run = (args: readonly string[], timeoutMs: number, stdio: "pipe" | "ignore" = "pipe") =>
    (options.runCommand ?? runCloudProbe)({ program, args: [...prefix, ...args], env, timeoutMs, stdio });

  const help = await capabilities.get(cliKey, options.runCommand, async () => {
    const result = await run(["--help"], 8_000);
    if (result.timedOut || result.code !== 0) throw new Error("CLI help unavailable");
    const flags = new Set(((result.stdout ?? "") + "\n" + (result.stderr ?? "")).match(/(?<![\w-])--[\w-]+/gu));
    if (provider === "agy") return { supported: flags.has("--remote-agent") && flags.has("--settings") };
    const supported = flags.has("--cloud") && flags.has("--env");
    const version = await run(["--version"], 3_000).catch(() => undefined);
    const cliVersion = version?.code === 0 && !version.timedOut
      ? /\b\d+\.\d+\.\d+\b/u.exec((version.stdout ?? "") + "\n" + (version.stderr ?? ""))?.[0] : undefined;
    return { supported, cliVersion };
  }).catch(() => ({ supported: false, cliVersion: undefined }));

  // Account/profile or proxy changes must not reuse another environment's auth result.
  const authKey = createHash("sha256").update(cliKey).update(JSON.stringify(env)).digest("hex");
  return { ...help, env, authKey, fileIdentity, run };
}
