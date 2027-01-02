// The new-session page's one request: optionally a new git worktree, a kept session with the
// host's keeper (tmux or the Moshi daemon) in the chosen directory, the session in the Hub's list,
// and an Agent of the catalog (Claude Code, Codex, Gemini, …) started in it with the composer's
// text as its first message.
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { isTerminalAgentId, terminalAgent, type TerminalAgentId } from "../../shared/agent-catalog";
import { withPrivateLaunchEnvironment } from "../../shared/agent-launch-environment";
import { isResumableAgent } from "../../shared/hook-contracts";
import { resolveLaunchSelection } from "../../shared/agent-launch-selection";
import { resolveAgentPermission, type AgentLaunchDefaults } from "../../shared/agent-launch-defaults";
import {
  cloudAgentForProvider, cloudRefFromTarget, DEFAULT_CLOUD_EXECUTION_POLICY, parseCloudExecutionTarget,
  type CloudExecutionTarget, type CloudProjectRecord,
} from "../../shared/cloud-sessions";
import type { ProviderAccountLaunchEnv } from "../../shared/provider-accounts";
import type { SandboxSettings } from "../../shared/sandbox-contracts";
import { hostConnectionKey, isLocalHost, listedSessionTarget } from "../../shared/session-keeper";
import { NEW_SESSION_EFFORTS, isCustomSessionAgent } from "../../shared/contracts";
import type {
  CustomSessionAgent,
  HostRecord,
  NewSessionAgent,
  NewSessionEffort,
  NewSessionPermission,
  SessionRecord,
  StartSessionInput,
  StartSessionLaunch,
} from "../../shared/contracts";
import type { WorktreeRepoSettings } from "../../shared/worktrees";
import { checkBranchName } from "../../shared/worktrees";
import type { RemoteCommandRunner } from "../remote";
import type { NotedLaunch } from "../../daemon/protocol/daemon-protocol";
import { validateCustomAgent, type CustomAgent, type CustomAgentRegistry } from "../agent-catalog/CustomAgentRegistry";
import { showsSetupMenu } from "../executions/AgentTerminal";
import { currentLocalUser } from "../local-user";
import type { ResolvedLaunchAccount } from "../provider-accounts/ProviderAccountService";
import { isCloudAllowedForProject, type CloudExecutionPolicyStore } from "../sandbox/CloudExecutionPolicyStore";
import {
  launchPrompt, MAX_LAUNCH_PROMPT, newLaunchId, prepareSandboxedTerminalLaunch, readAgentSandboxSettings,
  requireLocalAgentSandbox, sandboxedLaunchRecipe, shellFirstCommand, shellWord, terminalAgentLaunch,
  type AgentSandboxSettingsStore, type TerminalAgentLaunch,
} from "./agent-launch";
import {
  buildAgyCloudLaunch, buildCodexCloudLaunch, resolveAgyCloudLaunchEnv, resolveCodexCloudLaunchEnv,
  validateCodexCloudImagePaths,
} from "./cloud-launch";
import type { CloudProjectStore } from "./CloudProjectStore";
import type { ManualSessionStore } from "./ManualSessionStore";
import type { SessionBackends } from "./SessionBackends";
import { pinArgs, type TerminalPin } from "../daemon/terminal-pin";
import { CREATED_TERMINAL, SessionNameTakenError, type SessionBackend } from "./session-backend";
import { prepareSessionWorktree, resolveMainCheckout, type PreparedWorktree } from "./session-worktree";

export interface NewSessionDependencies {
  backends: Pick<SessionBackends, "listAllSessions" | "createSession" | "get">;
  sessions: Pick<ManualSessionStore, "create">;
  /** Publishes the saved connection before waiting for its terminal or starting the Agent. */
  onSessionCreated?: (session: SessionRecord, worktree?: PreparedWorktree) => Promise<void>;
  /** Runs the worktree commands on the host: this Mac directly for its daemon sessions, else ssh. */
  commands: RemoteCommandRunner;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** The worktree id (`moshi/<id>`); 8 random hex digits by default, like the Bot's. */
  worktreeId?: () => string;
  /** Where worktrees go on the host; default ~/.moshi/worktrees. */
  worktreeRoot?: string;
  /** 设置 › Agent 启动: each Agent's extra arguments and environment go on every launch. */
  launchDefaults?: () => Promise<AgentLaunchDefaults>;
  sandboxSettingsStore?: AgentSandboxSettingsStore;
  cloudPolicyStore?: Pick<CloudExecutionPolicyStore, "get">;
  cloudProjects?: Pick<CloudProjectStore, "get"> & { ensureRepoStub?: CloudProjectStore["ensureRepoStub"] };
  resolveLaunchAccount?: (
    agent: TerminalAgentId,
    host: HostRecord,
    options?: { accountId?: string; savedEnv?: Readonly<Record<string, string>> },
  ) => Promise<ResolvedLaunchAccount>;
  aiProxyEnv?: () => Promise<Record<string, string> | undefined> | Record<string, string> | undefined;
  localImageDirectory?: string;
  customAgentRegistry?: Pick<CustomAgentRegistry, "get" | "list">;
  customOpenAIAdapter?: CustomOpenAIAdapter;
  isLocal?: (host: HostRecord) => boolean;
  /** 设置 › AI 提供商账户: managed profile environment (e.g. CLAUDE_CONFIG_DIR / CODEX_HOME) and masked vars for local launches. */
  accountEnv?: (agent: TerminalAgentId, host: HostRecord, accountId?: string) => Promise<ProviderAccountLaunchEnv | Record<string, string> | undefined>;
  /** Extra private environment + unset masks for a shell continuation (e.g. continuing a pinned-account chat in a terminal). */
  shellLaunchEnv?: (input: StartSessionInput, host: HostRecord) => Promise<ProviderAccountLaunchEnv | Record<string, string> | undefined>;
  /** Agent selected by an in-process continuation whose shell command is generated by the caller. */
  shellContinuationAgent?: TerminalAgentId | "agy";
  /** A repository's shared directories and setup script, by host (its machine) and main checkout. */
  worktreeSettings?: (host: HostRecord, repo: string) => Promise<Pick<WorktreeRepoSettings, "sharedDirectories" | "disableAutoSharedDefaults" | "setupScript" | "needsConfirmation"> | undefined>;
}

export type CustomOpenAIAdapter = (agent: Extract<CustomAgent, { protocol: "openai-compatible" }>) =>
  { command: string; args: readonly string[] } | Promise<{ command: string; args: readonly string[] }>;

let defaultCustomAgentRegistry: NewSessionDependencies["customAgentRegistry"];

export function setNewSessionCustomAgentRegistry(registry?: NewSessionDependencies["customAgentRegistry"]): void {
  defaultCustomAgentRegistry = registry;
}

export interface NewSessionOutcome {
  session: SessionRecord;
  launch: StartSessionLaunch;
  launchError?: string;
  worktree?: PreparedWorktree;
}

const PERMISSIONS: readonly NewSessionPermission[] = ["default", "read-only", "auto", "full"];
/** tmux's and the daemon's rule for a session name. */
const SESSION_NAME = /^[\p{L}\p{N}\p{M}_-]{1,64}$/u;
/** How long a new shell may take to draw its first prompt before the command is typed anyway. */
const PROMPT_WAIT_MS = 6_000;
const PROMPT_POLL_MS = 80;
/** Wait for Moshi's OSC 133;A shell prompt mark before falling back to screen-stability polling (Powerlevel10k instant prompt). */
const SHELL_INTEGRATION_GRACE_MS = 4_500;
/** Retry interval when a brand-new shell momentarily rejects with zero-write "busy" during startup. */
const BUSY_RETRY_MS = 150;
const MAX_BUSY_RETRIES = 25;
/** How long to watch for the Agent taking over the terminal after its launch line. */
const AGENT_START_WAIT_MS = 1_200;
/** An Agent that takes its first message once it is up: how long its screen may take to settle. */
const AFTER_START_WAIT_MS = 15_000;
const CLOUD_AFTER_START_WAIT_MS = 30_000;

function parseImagePaths(value: unknown, cloud?: CloudExecutionTarget): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 30) {
    throw new Error("图片附件必须是最多 30 项的数组 / imagePaths must be an array of at most 30 paths");
  }
  const paths: string[] = [];
  for (const path of value) {
    if (typeof path !== "string" || !isAbsolute(path) || /\p{Cc}/u.test(path)) {
      throw new Error("图片路径必须是有效的绝对路径 / Expected an absolute image path without control characters");
    }
    paths.push(path);
  }
  if (!paths.length) return undefined;
  if (!cloud) throw new Error("仅云端会话支持 imagePaths / imagePaths requires a cloud session");
  if (cloud.provider === "agy") {
    throw new Error("AGY 云端暂不支持启动时附带图片附件 / AGY Cloud does not support image attachments at launch");
  }
  return paths;
}

function normalizeWorktreeBaseRef(ref: string | undefined): string | undefined {
  if (!ref || ref === "HEAD") return undefined;
  // Older mobile clients send short local names. Leave other refs and invalid names for the worktree validator.
  if (ref.startsWith("refs/") || checkBranchName(ref) !== undefined) return ref;
  return `refs/heads/${ref}`;
}

/** Checks a request from the window; anything not as documented is refused before work starts. */
export function parseStartSessionInput(value: unknown): StartSessionInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("新建会话的请求无效");
  const input = value as Record<string, unknown>;
  const text = (key: string): string | undefined => {
    const item = input[key];
    if (item === undefined || item === null || item === "") return undefined;
    if (typeof item !== "string" || item.includes("\0")) throw new Error(`新建会话的 ${key} 无效`);
    return item;
  };
  const hostId = text("hostId")?.trim();
  if (!hostId) throw new Error("请选择主机");
  const agent = input.agent;
  if (agent !== "shell" && !isTerminalAgentId(agent) && !isCustomSessionAgent(agent)) {
    throw new Error("请选择有效的 Agent 或终端 / Select a valid agent or terminal");
  }
  const directory = text("directory")?.trim();
  const isAbsDirectory = directory !== undefined && (directory.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(directory));
  if (directory !== undefined && (!isAbsDirectory || directory.length > 4_096 || /[\u0000-\u001f\u007f]/u.test(directory))) {
    throw new Error("目录要写成主机上的绝对路径");
  }
  const checkout = input.checkout === undefined ? "current" : input.checkout;
  if (checkout !== "current" && checkout !== "worktree") throw new Error("无效的检出方式");
  const cloud = input.cloud !== undefined && input.cloud !== null ? parseCloudExecutionTarget(input.cloud) : undefined;
  if (cloud) {
    const expected = cloudAgentForProvider(cloud.provider);
    if (agent !== expected) throw new Error(`云端目标与 Agent 不匹配 / ${cloud.provider} cloud requires agent ${expected}`);
    if (checkout !== "current") throw new Error("云端会话不能新建 worktree / Cloud sessions require the current checkout");
    if (input.continueChatId !== undefined) {
      throw new Error("云端会话不能继续本地对话 / Cloud sessions do not support continueChatId");
    }
  }
  const imagePaths = parseImagePaths(input.imagePaths, cloud);
  if (checkout === "worktree" && !directory) throw new Error("新 worktree 要先选一个仓库里的目录");
  const rawBaseRef = text("baseRef")?.trim();
  const baseRemote = text("baseRemote");
  const baseCommit = text("baseCommit")?.trim().toLowerCase();
  if ([rawBaseRef, baseRemote, baseCommit].filter(Boolean).length > 1) throw new Error("新 worktree 只能有一个起点");
  const baseRef = normalizeWorktreeBaseRef(rawBaseRef);
  const taskName = text("taskName")?.trim();
  if (taskName !== undefined && taskName.length > 200) throw new Error("任务名太长（上限 200 个字）");
  const branchName = text("branchName")?.trim();
  if (branchName !== undefined) {
    const reason = checkBranchName(branchName);
    if (reason) throw new Error(reason);
  }
  if (input.runSetup !== undefined && typeof input.runSetup !== "boolean") throw new Error("新建会话的 runSetup 无效");
  const worktreeOptions = checkout === "worktree" ? {
    ...(baseRef ? { baseRef } : {}),
    ...(baseRemote ? { baseRemote } : {}),
    ...(baseCommit ? { baseCommit } : {}),
    ...(taskName ? { taskName } : {}),
    ...(branchName ? { branchName } : {}),
    ...(input.runSetup === false ? { runSetup: false } : {}),
  } : {};
  const name = text("name")?.trim();
  if (name !== undefined && !SESSION_NAME.test(name)) throw new Error("会话名只能包含文字、数字、_ 和 -，最多 64 个字");
  const requestedEffort = text("effort");
  const effort = requestedEffort === "auto" ? undefined : requestedEffort as NewSessionEffort | undefined;
  if (effort !== undefined && !NEW_SESSION_EFFORTS.includes(effort)) throw new Error("无效的思考深度");
  const permission = text("permission") as NewSessionPermission | undefined;
  if (permission !== undefined && !PERMISSIONS.includes(permission)) throw new Error("无效的权限模式");
  const prompt = text("prompt");
  if (prompt !== undefined && prompt.length > MAX_LAUNCH_PROMPT) throw new Error(`内容太长（上限 ${MAX_LAUNCH_PROMPT} 字）`);
  const model = text("model");
  const continueChatId = text("continueChatId")?.trim();
  if (continueChatId !== undefined && continueChatId.length > 200) throw new Error("新建会话的 continueChatId 无效");
  const taskId = text("taskId");
  return {
    hostId,
    agent,
    ...(directory ? { directory } : {}),
    checkout,
    ...(cloud ? { cloud } : {}),
    ...(imagePaths ? { imagePaths } : {}),
    ...worktreeOptions,
    ...(name ? { name } : {}),
    ...(agent !== "shell" && model ? { model } : {}),
    ...(agent !== "shell" && effort ? { effort } : {}),
    ...(agent !== "shell" && permission ? { permission } : {}),
    ...(prompt?.trim() ? { prompt } : {}),
    ...(continueChatId ? { continueChatId } : {}),
    ...(taskId ? { taskId } : {}),
  };
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;

async function customTerminalLaunch(
  id: CustomSessionAgent, dependencies: NewSessionDependencies, local: boolean, prompt?: string,
): Promise<TerminalAgentLaunch & { env?: Record<string, string>; executable: string }> {
  const key = id.slice(7);
  const registry = dependencies.customAgentRegistry ?? defaultCustomAgentRegistry;
  const definition = await registry?.get(key);
  if (!definition || definition.id !== key) throw new Error(`Custom agent "${key}" was not found / 找不到自定义 Agent「${key}」`);
  const validated = validateCustomAgent(definition);
  if (!validated.ok) throw new Error(`Invalid custom agent "${key}" / 自定义 Agent 配置无效: ${validated.error}`);
  const agent = validated.agent;
  let env: Record<string, string> | undefined;
  let names: readonly string[];
  let executable: string;
  let args: readonly string[];
  let cwd: string | undefined;
  if (agent.protocol === "openai-compatible") {
    if (!dependencies.customOpenAIAdapter || !local) {
      throw new Error(`Custom agent "${key}" requires a local OpenAI-compatible terminal adapter / 自定义 Agent「${key}」需要本地 OpenAI 兼容终端适配器`);
    }
    env = { OPENAI_BASE_URL: agent.baseUrl, OPENAI_MODEL: agent.model };
    if (agent.apiKeyEnv) {
      const apiKey = process.env[agent.apiKeyEnv];
      if (typeof apiKey !== "string" || !apiKey) throw new Error(`Missing environment variable ${agent.apiKeyEnv} for custom agent "${key}" / 自定义 Agent 缺少 API 密钥环境变量`);
      env.OPENAI_API_KEY = apiKey;
    }
    names = Object.keys(env);
    ({ command: executable, args } = await dependencies.customOpenAIAdapter(agent));
    if (!executable || executable.startsWith("-") || [executable, ...args].some((value) => value.includes("\0"))) {
      throw new Error(`Invalid executable or arguments for the OpenAI-compatible adapter / OpenAI 兼容适配器的命令或参数无效`);
    }
  } else {
    ({ command: executable, args } = agent);
    names = agent.envKeys ?? [];
    if (local) {
      env = Object.fromEntries(names.flatMap((name) => {
        const value = process.env[name];
        return typeof value === "string" ? [[name, value]] : [];
      }));
      names = Object.keys(env);
    }
    if (agent.workingDirectory?.kind === "home") cwd = '"$HOME"';
    if (agent.workingDirectory?.kind === "absolute") cwd = shellWord(agent.workingDirectory.path);
  }
  // Export only the declared variables, even when the terminal's login profile exports others.
  // The inner shell also preserves executable paths containing "=" through env's argv parser.
  const words = ["/bin/sh", "-c", 'unset PWD SHLVL _; exec "$@"', "elo-custom-agent", executable, ...args];
  const body = [
    ...(cwd ? [`cd ${cwd} || exit 1`] : []),
    `set -- ${words.map(shellWord).join(" ")}`,
    ...names.map((name) => `if [ "\${${name}+x}" = x ]; then set -- "${name}=\${${name}}" "$@"; fi`),
    'exec /usr/bin/env -i "$@"',
  ].join("; ");
  const command = ["/bin/sh", "-c", body].map(shellWord).join(" ");
  if (agent.protocol === "acp" && prompt?.trim()) {
    throw new Error("ACP requires a client to send prompts / ACP Agent 需要通过客户端发送第一条消息");
  }
  const afterStart = prompt ? launchPrompt(prompt).trim() : undefined;
  return { executable, command: env ? withPrivateLaunchEnvironment(command, env) : command, env, afterStart };
}

function unpackAccountEnv(
  value: ProviderAccountLaunchEnv | Record<string, string> | undefined,
): { env: Record<string, string>; unset: string[] } {
  if (!value) return { env: {}, unset: [] };
  if ("env" in value && typeof (value as { env?: unknown }).env === "object" && (value as { env?: unknown }).env !== null) {
    const spec = value as ProviderAccountLaunchEnv;
    return { env: { ...spec.env }, unset: [...(spec.unset ?? [])] };
  }
  return { env: { ...(value as Record<string, string>) }, unset: [] };
}

interface PreparedSessionLaunch extends TerminalAgentLaunch {
  launchAgent: NewSessionAgent;
  mergedEnv?: Record<string, string>;
  resolvedAccountId?: string;
  verifyProjectBeforePrompt?: string;
  customExecutable?: string;
  sandboxable: boolean;
  settings?: SandboxSettings;
}

async function prepareCloudLaunch(
  dependencies: NewSessionDependencies,
  host: HostRecord,
  input: StartSessionInput,
  cloud: CloudExecutionTarget,
  project?: CloudProjectRecord,
): Promise<PreparedSessionLaunch> {
  const sandboxSettings = await readAgentSandboxSettings(dependencies.sandboxSettingsStore);
  if (sandboxSettings && sandboxSettings.mode !== "off") {
    const policy = dependencies.cloudPolicyStore ? await dependencies.cloudPolicyStore.get() : DEFAULT_CLOUD_EXECUTION_POLICY;
    if (!isCloudAllowedForProject(policy, input.directory)) {
      throw new Error("请在设置 › 沙箱中为此项目开启云端执行 / Enable allowCloudExecution for this project in Settings › Sandbox");
    }
  }

  // A saved profile override changes account ownership. A failed read must also stop the launch.
  const saved = (await dependencies.launchDefaults?.())?.agents[cloudAgentForProvider(cloud.provider)];
  let resolvedAccountId: string | undefined;
  let account: ProviderAccountLaunchEnv | undefined;
  let isManagedAccount = false;
  if (cloud.provider === "codex") {
    if (dependencies.resolveLaunchAccount) {
      const resolved = await dependencies.resolveLaunchAccount("codex", host, { savedEnv: saved?.env });
      if (resolved.status === "missing" || resolved.status === "unavailable") throw new Error(resolved.reason);
      if (resolved.status === "system" || resolved.status === "managed") resolvedAccountId = resolved.accountId;
      isManagedAccount = resolved.status === "managed";
      account = resolved;
    } else {
      account = unpackAccountEnv(await dependencies.accountEnv?.("codex", host));
      isManagedAccount = Boolean(account.env.CODEX_HOME);
    }
  }

  const aiProxyEnv = await dependencies.aiProxyEnv?.();
  const validatedImages = cloud.provider === "codex"
    ? await validateCodexCloudImagePaths(input.imagePaths ?? [], { imageDirectory: dependencies.localImageDirectory })
    : undefined;
  const envOptions = { savedEnv: saved?.env, aiProxyEnv, stripMoshiHooks: true };
  const cloudEnv = cloud.provider === "codex"
    ? resolveCodexCloudLaunchEnv({ ...envOptions, accountEnv: account?.env, accountUnset: account?.unset, isManagedAccount })
    : resolveAgyCloudLaunchEnv(envOptions);
  const options = {
    model: input.model, prompt: input.prompt, commandOverride: saved?.commandOverride,
    env: cloudEnv.env, unsetEnv: cloudEnv.unset, envInSession: Object.keys(cloudEnv.env).length > 0,
  };
  const workingDirectory = cloud.provider === "codex" && !cloud.envId && project?.repo
    ? await dependencies.cloudProjects?.ensureRepoStub?.(project.repo)
    : undefined;
  const launch = cloud.provider === "codex"
    ? buildCodexCloudLaunch({ ...options, envId: cloud.envId, workingDirectory, imagePaths: validatedImages, launchId: newLaunchId() })
    : buildAgyCloudLaunch({ ...options, project: cloud.project, effort: input.effort, launchId: newLaunchId() });
  return {
    ...launch, launchAgent: input.agent, sandboxable: false, resolvedAccountId,
    mergedEnv: options.envInSession ? cloudEnv.env : undefined,
  };
}

async function prepareLocalLaunch(
  dependencies: NewSessionDependencies,
  host: HostRecord,
  input: StartSessionInput,
  local: boolean,
): Promise<PreparedSessionLaunch> {
  const continuation = input.agent === "shell" && (input.continueChatId || dependencies.shellContinuationAgent) && input.prompt
    ? shellFirstCommand(input.prompt) : undefined;
  // A native fork starts via a shell command. Preserve its agent before hooks arrive,
  // just as for direct CLI launches, so the resulting pane can switch back to chat.
  const launchAgent = continuation && input.continueChatId && /^(?:claude --resume |codex fork )/u.test(continuation)
    ? (continuation.startsWith("claude ") ? "claude" : "codex") : input.agent;
  const sandboxable = input.agent !== "shell" || Boolean(continuation);
  const settings = sandboxable ? await readAgentSandboxSettings(dependencies.sandboxSettingsStore) : undefined;
  requireLocalAgentSandbox(settings, local);
  let continuationRecipe: NotedLaunch | undefined;
  if (continuation && settings && settings.mode !== "off") {
    const executable = dependencies.shellContinuationAgent ?? continuation.split(/\s/u, 1)[0];
    const agent = executable === "agy" ? "antigravity" : executable;
    if (isResumableAgent(agent)) {
      continuationRecipe = { agent, args: [], env: {}, launchId: newLaunchId() };
    } else if (!dependencies.shellContinuationAgent) {
      throw new Error("无法确定要在沙箱中继续的 Agent / Unknown agent for sandboxed continuation");
    }
  }
  const builtin = isTerminalAgentId(input.agent) ? input.agent : undefined;
  const custom = isCustomSessionAgent(input.agent)
    ? await customTerminalLaunch(input.agent, dependencies, local, input.prompt)
    : undefined;
  const allDefaults = builtin ? await dependencies.launchDefaults?.().catch(() => undefined) : undefined;
  const saved = builtin ? allDefaults?.agents[builtin] : undefined;
  const effectivePermission = builtin ? input.permission ?? resolveAgentPermission(builtin, allDefaults) : undefined;
  const resolvedAccount = input.agent === "shell"
    ? unpackAccountEnv(await (input.continueChatId
      ? dependencies.shellLaunchEnv?.(input, host)
      : dependencies.shellLaunchEnv?.(input, host).catch(() => undefined)))
    : unpackAccountEnv(builtin
      ? await (input.continueChatId
        ? dependencies.accountEnv?.(builtin, host)
        : dependencies.accountEnv?.(builtin, host).catch(() => undefined))
      : undefined);
  // OpenCode quota lookup applies both the managed data directory and its masks last.
  const preferAccount = builtin === "opencode";
  const unsetVars = resolvedAccount.unset.filter((name) =>
    ENV_NAME.test(name) && (preferAccount || !saved?.env || !Object.hasOwn(saved.env, name)));
  const mergedEnv = (() => {
    const combined = preferAccount
      ? { ...saved?.env, ...resolvedAccount.env }
      : { ...resolvedAccount.env, ...custom?.env, ...saved?.env };
    for (const name of unsetVars) delete combined[name];
    return Object.keys(combined).length > 0 ? combined : undefined;
  })();
  const wrapShellLaunch = (commandLine: string): string => {
    if (!commandLine) return "";
    let wrapped = mergedEnv ? withPrivateLaunchEnvironment(commandLine, mergedEnv) : commandLine;
    if (unsetVars.length > 0) {
      const unsetFlags = unsetVars.map((name) => `-u ${name}`).join(" ");
      wrapped = wrapped.startsWith("env ")
        ? `env ${unsetFlags} ${wrapped.slice(4)}`
        : `env ${unsetFlags} ${wrapped}`;
    }
    return wrapped;
  };
  if (input.agent !== "shell" && !builtin && !custom) throw new Error("无效的 Agent / Invalid agent");
  const shellCommand = input.agent === "shell" && input.prompt ? shellFirstCommand(input.prompt) : "";
  const selection = builtin ? resolveLaunchSelection(builtin, { model: input.model, effort: input.effort }) : undefined;
  if (selection && !selection.ok) throw new Error(selection.error);
  const launch: TerminalAgentLaunch = input.agent === "shell"
    ? continuationRecipe
      ? { command: wrapShellLaunch(`env MOSHI_LAUNCH_ID=${continuationRecipe.launchId} ${shellCommand}`), recipe: continuationRecipe }
      : { command: wrapShellLaunch(shellCommand) }
    : custom ?? terminalAgentLaunch(builtin!, {
      model: selection?.model,
      effort: selection?.effort,
      ...(effectivePermission !== undefined ? { permission: effectivePermission } : {}),
      ...(input.prompt ? { prompt: input.prompt } : {}),
      ...(saved?.commandOverride ? { commandOverride: saved.commandOverride } : {}),
      ...(saved?.extraArgs ? { extraArgs: saved.extraArgs } : {}),
      ...(mergedEnv ? { env: mergedEnv, envInSession: true } : {}),
      ...(unsetVars.length > 0 ? { unsetEnv: unsetVars } : {}),
      ...(isResumableAgent(input.agent) ? { launchId: newLaunchId() } : {}),
    });
  return { ...launch, launchAgent, mergedEnv, sandboxable, settings, customExecutable: custom?.executable };
}

/**
 * Makes the session and starts its Agent. `taken` are names the Hub already uses on the host, so
 * a generated name never lands on one of them. A session that was made is returned even when
 * its Agent could not be started; `launch` says what became of that.
 */
export async function startNewSession(
  dependencies: NewSessionDependencies,
  host: HostRecord,
  input: StartSessionInput,
  taken: Iterable<string> = [],
): Promise<NewSessionOutcome> {
  if (input.hostId !== host.id) throw new Error("Session host does not match");
  // In-process callers can construct a StartSessionInput without passing through the IPC parser.
  if (input.cloud !== undefined || input.imagePaths !== undefined) input = parseStartSessionInput(input);
  const local = dependencies.isLocal?.(host) ?? isLocalHost(host, currentLocalUser());
  if (input.cloud && !local) throw new Error("云端会话仅支持通过本机启动 / Cloud sessions can only be started from the local host");
  // Resolve once so the cloud policy, CLI and saved session use the same directory and target.
  const project = input.cloud?.projectId ? await dependencies.cloudProjects?.get(input.cloud.projectId) : undefined;
  if (input.cloud?.projectId && dependencies.cloudProjects) {
    if (!project) throw new Error("找不到指定的云端项目 / Cloud project not found");
    const { cloud } = input;
    // Saved selections carry a project ID. Only a manually supplied Codex environment overrides it.
    input = {
      ...input,
      directory: project.localDirectory ?? project.localPath,
      cloud: cloud.provider === "codex"
        ? { provider: "codex", projectId: project.id, envId: cloud.envId ?? project.codexEnvId }
        : { provider: "agy", projectId: project.id, project: project.agyProject ?? project.name },
    };
  }
  const launch = input.cloud
    ? await prepareCloudLaunch(dependencies, host, input, input.cloud, project)
    : await prepareLocalLaunch(dependencies, host, input, local);
  let command = launch.command;
  const { launchAgent, mergedEnv, resolvedAccountId, sandboxable, settings, afterStart } = launch;
  // An Agent that takes its first message only once it is up cannot be given it after a setup
  // script of any length without guessing when that ends: refused before anything is made. When
  // the repository's settings cannot be read, whether a setup script would run is unknown, so that
  // is refused too (going on without the setup would quietly skip what the user set up). What was
  // vetted here is what the worktree then gets, not a second read.
  let worktreeSettings = dependencies.worktreeSettings;
  let vettedRepo: string | undefined;
  if (input.checkout === "worktree" && afterStart && input.runSetup !== false && worktreeSettings) {
    const read = worktreeSettings;
    let vetted: { repo: string; settings: Awaited<ReturnType<typeof read>> } | undefined;
    try {
      const repo = await resolveMainCheckout(dependencies.commands, host, input.directory!);
      if (repo) vetted = { repo, settings: await read(host, repo) };
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      throw new Error(`没能确认这个仓库有没有设置脚本（${why.slice(0, 200)}），所以没有开始；请稍后再试，或在新 worktree 的选项里关掉「先运行设置脚本」。`);
    }
    // No repository found: nothing could be vetted, and no worktree could be made there anyway.
    if (!vetted) throw new Error(`${input.directory} 不在 git 仓库里，不能新建 worktree`);
    if (vetted.settings?.setupScript?.trim() && !vetted.settings.needsConfirmation) throw new Error(setupWithAfterStartError(input.agent));
    vettedRepo = vetted.repo;
    const settings = vetted.settings;
    worktreeSettings = async () => settings;
  }
  const listed = new Set((await dependencies.backends.listAllSessions(host)).map((session) => session.name));
  if (input.name && listed.has(input.name)) {
    throw new Error(`这台主机上已有名为“${input.name}”的会话，请换一个名字，或在下方“接入已有会话”里打开它`);
  }

  let cwd = input.directory;
  let worktree: PreparedWorktree | undefined;
  if (input.checkout === "worktree") {
    worktree = await prepareSessionWorktree(dependencies.commands, host, input.directory!, {
      id: (dependencies.worktreeId ?? (() => randomBytes(4).toString("hex")))(),
      ...(input.baseRef ? { baseRef: input.baseRef } : {}),
      ...(input.baseRemote ? { baseRemote: input.baseRemote } : {}),
      ...(input.baseCommit ? { baseCommit: input.baseCommit } : {}),
      ...(input.taskName ? { taskName: input.taskName } : {}),
      ...(input.branchName ? { branchName: input.branchName } : {}),
      ...(dependencies.worktreeRoot ? { root: dependencies.worktreeRoot } : {}),
      ...(worktreeSettings ? { settings: worktreeSettings } : {}),
      ...(vettedRepo ? { expectedMain: vettedRepo } : {}),
      terminal: true,
      ...(input.runSetup === false ? { runSetup: false } : {}),
    });
    cwd = worktree.worktree.cwd;
  }

  const inWorktree = (error: unknown): Error => {
    const text = error instanceof Error ? error.message : String(error);
    return new Error(worktree ? `${text}（新 worktree 已建好：${worktree.worktree.path}，分支 ${worktree.worktree.branch}）` : text);
  };
  const sandboxed = !sandboxable
    ? undefined
    : await prepareSandboxedTerminalLaunch(command, cwd ?? homedir(), settings, local).catch((error) => { throw inWorktree(error); });
  const recipe = sandboxed && launch.recipe && "launchId" in launch.recipe ? sandboxedLaunchRecipe(launch.recipe) : launch.recipe;
  if (sandboxed) {
    command = sandboxed.command;
    cwd ??= homedir();
  }
  // Setup uses the terminal's host shell. Its failure must also discard the unused launcher.
  if (worktree?.setup) {
    let setup = `${worktree.setup.shell} ${shellWord(worktree.setup.runner)}`;
    if (sandboxed) setup = `/bin/sh -c ${shellWord(`${setup} || { ${sandboxed.discardCommand}; exit 1; }`)}`;
    const gated = input.agent === "shell" ? `eval ${shellWord(command)}` : command;
    command = command ? `${setup} && ${gated}` : setup;
  }
  let launchAccepted = false;
  try {
    // Made exclusively: a name taken since the list above is refused rather than reused (typing the
    // launch line into someone else's session). A generated name then moves on to the next free one.
    const avoid = new Set([...listed, ...taken]);
    const nameSource = project?.name ?? cwd;
    let name = input.name ?? freeSessionName(nameSource, launchAgent, avoid);
    let created;
    for (let attempt = 1; ; attempt += 1) {
      try {
        created = await dependencies.backends.createSession(host, { hostId: host.id, name, ...(cwd ? { cwd } : {}), ...(mergedEnv ? { launchEnv: mergedEnv } : {}), exclusive: true });
        break;
      } catch (error) {
        if (!(error instanceof SessionNameTakenError) || input.name || attempt >= 3) throw inWorktree(error);
        avoid.add(name);
        for (const session of await dependencies.backends.listAllSessions(host).catch(() => [])) avoid.add(session.name);
        name = freeSessionName(nameSource, launchAgent, avoid);
      }
    }
    const kind = created.backend === "moshi" ? "moshi" : "tmux";
    const backend = dependencies.backends.get(kind);
    const target = kind === "moshi" ? listedSessionTarget(created) : name;
    let session: SessionRecord;
    try {
      session = await dependencies.sessions.create(host, {
        hostId: host.id,
        kind,
        name,
        tmuxTarget: target,
        ...(cwd ? { cwd } : {}),
        // Keep the launch identity even before hooks report or after the Agent exits.
        ...(launchAgent !== "shell" ? { agentType: launchAgent } : {}),
        ...(input.cloud ? { cloud: cloudRefFromTarget(input.cloud, project) } : {}),
        ...(resolvedAccountId ? { accountId: resolvedAccountId } : {}),
        ...(worktree ? {
          worktree: {
            repo: worktree.worktree.main,
            path: worktree.worktree.path,
            branch: worktree.worktree.branch,
            connectionKey: hostConnectionKey(host),
            createdAt: Date.now(),
          },
        } : {}),
      });
    } catch (error) {
      // Not in the Hub, nothing typed into it yet: end it, so a retry does not leave a second one behind.
      await backend.killSession(host, target, ...pinArgs(created[CREATED_TERMINAL])).catch(() => undefined);
      throw inWorktree(error);
    }
    await dependencies.onSessionCreated?.(session, worktree);
    // The repository asks for its setup first and it could not be prepared: nothing starts on its
    // own, and that is said even for a terminal with nothing to type.
    if (worktree?.outcome.setup === "failed") {
      return {
        session,
        launch: "failed",
        launchError: "这个仓库的设置脚本没能准备好，所以没有自动启动；新 worktree 和会话都在，请在终端里自己完成设置后再启动。",
        worktree,
      };
    }
    if (!command) return { session, launch: "none", ...(worktree ? { worktree } : {}) };

    try {
      const result = await typeIntoNewShell(backend, host, target, name, { ...launch, command, recipe }, input.agent,
        dependencies, Boolean(worktree?.setup), () => { launchAccepted = true; }, created[CREATED_TERMINAL]);
      return { session, ...result, ...(worktree ? { worktree } : {}) };
    } catch (error) {
      return { session, launch: "failed", launchError: error instanceof Error ? error.message : String(error), ...(worktree ? { worktree } : {}) };
    }
  } finally {
    if (!launchAccepted) await sandboxed?.cleanup();
  }
}

const SHELL_COMMAND = /^-?(?:bash|zsh|sh|fish|dash|ksh|tcsh)$/u;

/**
 * Finds the new session's terminal, waits until its shell has drawn a prompt (the screen shows
 * something and stays the same for one poll), then types the command. After a while it types
 * anyway: a shell that draws no prompt still reads what was typed once it is ready. For an Agent
 * it then watches briefly: the Agent in front of the shell is a start; the shell saying it has no
 * such command means the host does not have it (the line is typed without a `command -v` check,
 * since the user's own PATH, not Moshi's, decides where the Agent is found). An Agent that takes
 * its first message only once it is up gets it pasted then (`afterStart`).
 */
async function typeIntoNewShell(
  backend: SessionBackend,
  host: HostRecord,
  target: string,
  name: string,
  launch: PreparedSessionLaunch,
  agent: NewSessionAgent,
  dependencies: NewSessionDependencies,
  setupFirst = false,
  onTyped?: () => void,
  terminal?: TerminalPin,
): Promise<{ launch: StartSessionLaunch; launchError?: string }> {
  if (!backend.typeCommand) throw new Error("这种会话还不能自动启动 Agent");
  const { command, recipe, afterStart, customExecutable, verifyProjectBeforePrompt } = launch;
  const sleep = dependencies.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = dependencies.now ?? Date.now;
  const deadline = now() + PROMPT_WAIT_MS;
  let paneId: string | undefined;
  while (!paneId) {
    paneId = backend.resolveTarget(await backend.panes(host), target, backend.id)?.paneId;
    if (paneId) break;
    if (now() >= deadline) throw new Error(`找不到新会话“${name}”的终端`);
    await sleep(PROMPT_POLL_MS);
  }
  const waitStartedAt = now();
  let previous: string | undefined;
  let sawPromptReady = false;
  let promptProbeSupported = typeof backend.shellPromptReady === "function";
  while (now() < deadline) {
    if (promptProbeSupported && backend.shellPromptReady) {
      const readiness = await backend.shellPromptReady(host, paneId).catch(() => "unsupported" as const);
      if (readiness === "ready") {
        sawPromptReady = true;
        break;
      }
      if (readiness === "unsupported") {
        promptProbeSupported = false;
      } else if (now() - waitStartedAt < SHELL_INTEGRATION_GRACE_MS) {
        await sleep(PROMPT_POLL_MS);
        continue;
      }
    }
    const screen = await backend.capture(host, paneId, { lines: 20 }).catch(() => undefined);
    if (screen?.trim() && screen === previous) break;
    previous = screen;
    await sleep(PROMPT_POLL_MS);
  }
  let typed: Awaited<ReturnType<NonNullable<SessionBackend["typeCommand"]>>>;
  let busyAttempts = 0;
  const busyDeadline = promptProbeSupported ? deadline : Math.min(deadline, waitStartedAt + SHELL_INTEGRATION_GRACE_MS);
  for (;;) {
    const noted = recipe && "launchId" in recipe ? recipe : undefined;
    typed = noted || terminal
      ? await backend.typeCommand(host, paneId, command, noted, ...pinArgs(terminal))
      : await backend.typeCommand(host, paneId, command);
    if (typed !== "busy") break;
    busyAttempts += 1;
    if (busyAttempts >= MAX_BUSY_RETRIES || now() + BUSY_RETRY_MS > busyDeadline) break;
    await sleep(BUSY_RETRY_MS);
    if (now() >= busyDeadline) break;
    if (!sawPromptReady) {
      // Without a prompt mark, even a partially typed command can leave the shell in front.
      const foreground = backend.getForegroundCommand
        ? await backend.getForegroundCommand(paneId, { fresh: true, host }).catch(() => undefined)
        : (await backend.panes(host).catch(() => [])).find((pane) => pane.paneId === paneId)?.currentCommand;
      if (!foreground || !SHELL_COMMAND.test(foreground) || previous === undefined) break;
      const screen = await backend.capture(host, paneId, { lines: 20 }).catch(() => undefined);
      if (screen !== previous) break;
    }
    if (promptProbeSupported && backend.shellPromptReady) {
      const state = await backend.shellPromptReady(host, paneId).catch(() => "unsupported" as const);
      if (sawPromptReady && state !== "ready") break;
      sawPromptReady = state === "ready";
    }
    if (now() >= busyDeadline) break;
  }
  if (typed === "sent") onTyped?.();
  if (typed !== "sent" || agent === "shell") return { launch: typed };
  // The setup script runs before the Agent, for as long as it takes: what is in front of the shell
  // says nothing about the Agent yet, so it is not watched, and a first message that goes in after
  // the start cannot be timed.
  if (setupFirst) {
    return afterStart
      ? { launch: "sent", launchError: `${terminalAgent(agent)?.label ?? agent} 会在设置脚本跑完后启动，第一条消息没有发出；请等它启动后在终端里发送。` }
      : { launch: "sent" };
  }
  const executable = escapeRegExp(customExecutable ?? terminalAgent(agent)?.launch[0] ?? agent);
  const missing = new RegExp(`command not found:?\\s*${executable}\\b|\\b${executable}: (?:command )?not found|Unknown command:?\\s*['"]?${executable}\\b|\\benv: [‘'"]?${executable}[’'"]?: No such file`, "iu");
  const watchUntil = now() + AGENT_START_WAIT_MS;
  let started = false;
  while (now() < watchUntil) {
    await sleep(PROMPT_POLL_MS);
    const foreground = verifyProjectBeforePrompt && backend.getForegroundCommand
      ? await backend.getForegroundCommand(paneId, { fresh: true }).catch(() => undefined)
      : (await backend.panes(host).catch(() => [])).find((pane) => pane.paneId === paneId)?.currentCommand;
    if (foreground && !SHELL_COMMAND.test(foreground)) {
      started = true;
      break;
    }
    const screen = await backend.capture(host, paneId, { lines: verifyProjectBeforePrompt ? 30 : 6 }).catch(() => "");
    const tail = screen.split("\n").slice(-4).join("\n");
    if (missing.test(tail)) {
      return { launch: "unavailable", launchError: `这台主机上找不到 ${missingName(agent)}。请先在主机上安装，或在终端里用完整路径启动。` };
    }
    // A warning may disappear before the keeper reports the foreground process change.
    if (verifyProjectBeforePrompt && agyProjectStatus(screen, verifyProjectBeforePrompt) === "blocked") {
      return unverifiedAgyProject(verifyProjectBeforePrompt);
    }
  }
  if (!afterStart) return { launch: "sent" };
  if (started || verifyProjectBeforePrompt) {
    return deliverAfterStart(backend, host, paneId, afterStart, agent, dependencies, verifyProjectBeforePrompt, terminal);
  }
  return {
    launch: "sent",
    launchError: `${terminalAgent(agent)?.label ?? agent} 还没有启动好，第一条消息没有发出；请等它启动后在终端里发送。`,
  };
}

function agyProjectStatus(screen: string, project: string): "waiting" | "matched" | "blocked" {
  if (showsSetupMenu(screen) || /Project\s+Not\s+Found|Do you trust the contents of this project\?/iu.test(screen) ||
      (!project.startsWith("CLI Project") && /\bremote\s*·\s*CLI Project\s*\(/iu.test(screen))) {
    return "blocked";
  }
  let matched = false;
  let loading = false;
  for (let line of screen.split("\n")) {
    const field = /(?:^|[\s│|])remote\s*·\s*(.+)$/iu.exec(line);
    const status = field?.[1].trim();
    if (field && status) {
      // Match a complete, case-sensitive status field, including names with spaces or punctuation.
      const rest = status.slice(project.length);
      if (!status.startsWith(project) || !/^(?:\s+[·│|]|$)/u.test(rest)) return "blocked";
      matched = true;
      line = line.slice(0, field.index) + rest;
    }
    // An optimistic project label can coexist with a real loading message. Ignore only the name.
    if (/\b(?:Signing\s+in|Initializing)\b/iu.test(line)) loading = true;
  }
  return matched && !loading ? "matched" : "waiting";
}

function unverifiedAgyProject(project: string) {
  return {
    launch: "sent" as const,
    launchError: `未能确认 AGY 云端已进入目标项目「${project}」（可能发生回退或仍在等待确认），第一条消息未自动发出，请确认终端状态栏项目后手动发送。`,
  };
}

/**
 * Pastes the first message into an Agent that just took over the terminal, once its screen has
 * stayed the same for a poll (Orca waits for each Agent's own ready mark; Moshi has only the
 * screen). A first-run question on screen (trust this folder, pick a theme) is left to the user:
 * Enter would answer it, so nothing is sent then.
 */
async function deliverAfterStart(
  backend: SessionBackend,
  host: HostRecord,
  paneId: string,
  text: string,
  agent: NewSessionAgent,
  dependencies: NewSessionDependencies,
  project?: string,
  terminal?: TerminalPin,
): Promise<{ launch: StartSessionLaunch; launchError?: string }> {
  const sleep = dependencies.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = dependencies.now ?? Date.now;
  const label = terminalAgent(agent)?.label ?? agent;
  const notSent = (why: string) => ({ launch: "sent" as const, launchError: `${why}第一条消息没有发出，请在终端里发送。` });
  const deadline = now() + (project ? CLOUD_AFTER_START_WAIT_MS : AFTER_START_WAIT_MS);
  let previous = "";
  while (now() < deadline) {
    await sleep(PROMPT_POLL_MS * 2);
    const screen = (await backend.capture(host, paneId, { lines: 30 }).catch(() => "")).replace(/\s+$/u, "");
    if (project) {
      const status = agyProjectStatus(screen, project);
      if (status === "blocked" || now() >= deadline) return unverifiedAgyProject(project);
      if (status === "waiting") {
        previous = "";
        continue;
      }
    }
    if (!screen || screen !== previous) {
      previous = screen;
      continue;
    }
    if (showsSetupMenu(screen)) return notSent(`${label} 在等你回答一个首次启动的问题，`);
    const pane = project && backend.getForegroundCommand && backend.inputPane
      ? await backend.inputPane(host, paneId).catch(() => undefined)
      : (await backend.panes(host).catch(() => [])).find((candidate) => candidate.paneId === paneId);
    if (!pane) return project ? unverifiedAgyProject(project) : notSent(`${label} 已经退出，`);
    if (project) {
      // The pane cache can still say zsh after the AGY status has settled. Recheck both on each poll.
      const foreground = backend.getForegroundCommand
        ? await backend.getForegroundCommand(paneId, { fresh: true }).catch(() => undefined)
        : pane.currentCommand;
      if (!foreground || SHELL_COMMAND.test(foreground) || now() >= deadline) continue;
    } else if (SHELL_COMMAND.test(pane.currentCommand)) {
      return notSent(`${label} 已经退出，`);
    }
    const sent = await (terminal ? backend.sendText(host, paneId, text, pane.seq, { terminal })
      : backend.sendText(host, paneId, text, pane.seq)).catch(() => "failed" as const);
    if (sent === "sent") return { launch: "sent" };
    return notSent(sent === "copy_mode" ? "终端正在滚动查看历史，" : `没能把内容填进 ${label}，`);
  }
  return project ? unverifiedAgyProject(project) : notSent(`${label} 的画面一直在变，`);
}

/** Why a first message and a setup script cannot go together for an Agent that takes the message after it starts. */
export function setupWithAfterStartError(agent: NewSessionAgent): string {
  const label = agent === "shell" ? agent : terminalAgent(agent)?.label ?? agent;
  return `${label} 要等启动后才能收第一条消息，没法排在这个仓库的设置脚本后面自动发出：请在新 worktree 的选项里关掉「先运行设置脚本」，或者先不写第一条消息，等它启动后再发。`;
}

function missingName(agent: NewSessionAgent): string {
  if (agent === "claude") return "Claude Code（claude）";
  if (agent === "codex") return "Codex（codex）";
  const spec = terminalAgent(agent);
  return spec ? `${spec.label}（${spec.launch[0]}）` : agent;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/**
 * A name for the session no session on the host has: the directory's last part, with the Agent
 * after it (`example-repo-claude`), numbered from 2 when taken. A plain terminal in the home
 * directory is `moshi-<n>`, as the terminals opened from the host list always were.
 */
export function freeSessionName(cwd: string | undefined, agent: NewSessionAgent, taken: ReadonlySet<string>): string {
  const leaf = (cwd ?? "").replace(/\/+$/u, "").split("/").pop() ?? "";
  const word = leaf.replace(/[^\p{L}\p{N}\p{M}_-]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 40);
  const base = isCustomSessionAgent(agent)
    ? `${(word || "moshi").slice(0, 60 - agent.slice(7).length)}-${agent.slice(7)}`
    : agent === "shell" ? word : `${word || "moshi"}-${agent}`;
  if (!base) {
    let sequence = 1;
    while (taken.has(`moshi-${sequence}`)) sequence += 1;
    return `moshi-${sequence}`;
  }
  if (!taken.has(base)) return base;
  let sequence = 2;
  while (taken.has(`${base}-${sequence}`)) sequence += 1;
  return `${base}-${sequence}`;
}
