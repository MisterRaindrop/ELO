import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdtemp, open, readFile, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { providerAccountSpec } from "../../shared/provider-accounts";
import { killTree } from "../executions/BotBrain";
import { applyNativeCliSpawnEnv, resolveIsolatedNativeCliLaunch, type ResolvedDailyCliLaunch } from "./adapters/native-cli-env";
import {
  buildAutoTitleMessages, prepareAutoTitleInput, sanitizeGeneratedTitle, type DailyChatAutoTitleGenerator,
  type DailyChatAutoTitleCliTarget,
} from "./daily-chat-title";

type TitleProvider = DailyChatAutoTitleCliTarget["provider"];

export interface CliDailyChatTitleOptions {
  resolveCliLaunch(provider: TitleProvider, accountId: string):
    ResolvedDailyCliLaunch | undefined | Promise<ResolvedDailyCliLaunch | undefined>;
  timeoutMs?: number;
  maxOutputBytes?: number;
  spawnImpl?: typeof spawn;
  managedClaudeSettingsPaths?: readonly string[];
}

const claudeArgs = [
  "--print", "--output-format", "json", "--no-session-persistence", "--restricted", "--tools", "",
  "--setting-sources", "", "--strict-mcp-config", "--mcp-config", JSON.stringify({ mcpServers: {} }), "--disable-slash-commands",
  "--settings", JSON.stringify({ disableAllHooks: true, autoMemoryEnabled: false }),
  "--model", "haiku",
];

const defaultManagedClaudeSettingsPaths: readonly string[] = process.platform === "darwin"
  ? ["/Library/Application Support/ClaudeCode/managed-settings.json"]
  : process.platform === "linux" ? ["/etc/claude-code/managed-settings.json"] : [];

const authEnvKeys: Record<TitleProvider, readonly string[]> = {
  codex: ["CODEX_API_KEY", "OPENAI_API_KEY", "OPENAI_BASE_URL"],
  claude: [
    "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_SECURESTORAGE_CONFIG_DIR", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY",
  ],
};

function cliProfileDir(provider: TitleProvider, env: NodeJS.ProcessEnv): string {
  const profileKey = providerAccountSpec(provider).profileEnvVar;
  return (profileKey && env[profileKey]) || join(env.HOME || homedir(), `.${provider}`);
}

async function readOptionalText(path: string, signal?: AbortSignal): Promise<string | undefined> {
  try {
    return await readFile(path, { encoding: "utf8", signal });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

const codexGatewayKeys = new Set([
  "model_providers", "openai_base_url", "chatgpt_base_url", "experimental_realtime_ws_base_url",
  "base_url", "api_base_url", "gateway", "gateway_url",
]);
const defaultCodexConnectionValues = new Map([
  ["model_provider", "openai"],
  ["cli_auth_credentials_store", "file"],
]);

function tomlKey(token: string): string {
  if (token.startsWith("'")) return token.slice(1, -1);
  if (!token.startsWith('"')) return token;
  return token.slice(1, -1).replace(/\\(?:u([\da-fA-F]{4})|U([\da-fA-F]{8}))/gu,
    (_, short, long) => String.fromCodePoint(Number.parseInt(short ?? long, 16)));
}

function hasCustomCodexConnection(config: string): boolean {
  // Tokenize strings and comments together so examples in them aren't mistaken for settings.
  const tokens = config.match(/#[^\r\n]*|"""(?:\\[\s\S]|[^\\])*?"""{1,3}|'''[\s\S]*?'''|"(?:\\.|[^"\\\r\n])*"|'[^'\r\n]*'|[\w-]+|\n|[^\s]/gu)
    ?.filter((token) => !token.startsWith("#")) ?? [];
  let table: string | undefined;
  let statementKey: string | undefined;
  let depth = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    const separator = tokens[index + 1];
    if (depth === 0 && token !== "\n" && (index === 0 || tokens[index - 1] === "\n")) {
      if (token === "[") {
        table = tomlKey((separator === "[" ? tokens[index + 2] : separator) ?? "");
        if (defaultCodexConnectionValues.has(table) || codexGatewayKeys.has(table)) return true;
      } else {
        statementKey = tomlKey(token);
      }
    }
    if (token === "[" || token === "{") depth += 1;
    if (token === "]" || token === "}") depth -= 1;
    if (separator !== "=" && separator !== ".") continue;
    const key = tomlKey(token);
    // Only root settings and profile overrides can change the model route or credential store.
    if (table !== "profiles" && !(table === undefined && (statementKey === key || statementKey === "profiles"))) continue;
    if (codexGatewayKeys.has(key)) return true;
    const defaultValue = defaultCodexConnectionValues.get(key);
    if (defaultValue && (separator !== "=" || ![`"${defaultValue}"`, `'${defaultValue}'`].includes(tokens[index + 2]))) return true;
  }
  return false;
}

async function allowsClaudeTitle(paths: readonly string[], env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<boolean> {
  const settingsPaths = new Set(paths);
  if (env.CLAUDE_CODE_MANAGED_SETTINGS_PATH) settingsPaths.add(env.CLAUDE_CODE_MANAGED_SETTINGS_PATH);
  for (const path of settingsPaths) {
    const text = await readOptionalText(path, signal);
    if (text === undefined) continue;
    const settings = JSON.parse(text) as { hooks?: unknown; mcpServers?: unknown } | null;
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) return false;
    for (const value of [settings.hooks, settings.mcpServers]) {
      if (value !== undefined && (!value || typeof value !== "object" || Object.keys(value).length > 0)) return false;
    }
  }
  return true;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

async function authFileRevision(path: string): Promise<[number, number] | "ENOENT"> {
  try {
    const info = await stat(path);
    if (!info.isFile()) throw new Error("CLI credentials path is not a file");
    return [info.mtimeMs, info.size];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "ENOENT";
    throw error;
  }
}

async function fingerprintLaunch(
  { provider, accountId }: DailyChatAutoTitleCliTarget, launch: ResolvedDailyCliLaunch,
  profile: string, codexConfig: string | undefined,
): Promise<string> {
  const credentialPath = join(profile, provider === "codex" ? "auth.json" : ".credentials.json");
  const configRevision = provider === "codex" ? (codexConfig === undefined ? "ENOENT" : sha256(codexConfig)) : null;
  const envRevision = sha256(JSON.stringify(authEnvKeys[provider].map((key) => launch.env[key])));
  return sha256(JSON.stringify([
    provider, accountId, launch.executable, profile, configRevision, await authFileRevision(credentialPath), envRevision,
  ]));
}

export async function resolveCliTitleAuthFingerprint(
  options: Pick<CliDailyChatTitleOptions, "resolveCliLaunch">, target: DailyChatAutoTitleCliTarget,
): Promise<string | undefined> {
  try {
    const { provider, accountId } = target;
    if (!accountId) return undefined;
    const launch = await resolveIsolatedNativeCliLaunch(provider, accountId, (provider, id) => options.resolveCliLaunch(provider, id));
    const profile = cliProfileDir(provider, launch.env);
    const config = provider === "codex" ? await readOptionalText(join(profile, "config.toml")) : undefined;
    return await fingerprintLaunch(target, launch, profile, config);
  } catch {
    return undefined;
  }
}

export async function removeIsolatedCliDirectory(cwd: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      rm(cwd, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, 1_000); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function readIsolatedCliOutput(path: string, maxBytes: number, signal: AbortSignal): Promise<string | undefined> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > maxBytes) return undefined;
    // Leave room for one extra byte to reject a file that grew after stat.
    const buffer = Buffer.alloc(info.size + 1);
    let size = 0;
    while (size < buffer.length) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(buffer, size, buffer.length - size);
      if (!bytesRead) return buffer.toString("utf8", 0, size);
      size += bytesRead;
    }
    return undefined;
  } finally {
    await file.close();
  }
}

/** Check local settings before launching with user hooks, rules, and MCP disabled. */
export async function readIsolatedCliConfig(
  provider: TitleProvider, launch: ResolvedDailyCliLaunch, signal: AbortSignal,
  managedClaudeSettingsPaths = defaultManagedClaudeSettingsPaths,
): Promise<string | undefined> {
  if (provider === "codex") {
    const config = await readOptionalText(join(cliProfileDir(provider, launch.env), "config.toml"), signal);
    if (config !== undefined && hasCustomCodexConnection(config)) throw new Error("Unsupported Codex configuration");
    return config;
  }
  if (!await allowsClaudeTitle(managedClaudeSettingsPaths, launch.env, signal)) throw new Error("Unsupported Claude configuration");
}

export function isolatedCliArgs(provider: TitleProvider, outputPath: string, model?: string): string[] {
  return provider === "codex"
    ? [
      "exec", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check", "--ephemeral", "--sandbox", "read-only",
      "-c", 'model_reasoning_effort="low"', "-c", "features.codex_hooks=false", "-c", "features.plugins=false",
      "-c", "features.memories=false", "-c", "features.shell_tool=false", "-c", "features.unified_exec=false",
      ...(model ? ["-m", model] : []),
      "-o", outputPath, "-",
    ]
    : [...claudeArgs];
}

export function spawnIsolatedCli(
  spawnImpl: typeof spawn, provider: TitleProvider, launch: ResolvedDailyCliLaunch, args: string[], cwd: string,
): ChildProcessWithoutNullStreams {
  return spawnImpl(launch.executable, args, {
    cwd, env: applyNativeCliSpawnEnv(provider, launch), detached: true, stdio: ["pipe", "pipe", "pipe"],
  });
}

function runTitleProcess(
  spawnImpl: typeof spawn, provider: TitleProvider, launch: ResolvedDailyCliLaunch, args: string[],
  cwd: string, prompt: string, maxBytes: number, signal: AbortSignal,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    signal.throwIfAborted();
    const child = spawnIsolatedCli(spawnImpl, provider, launch, args, cwd);
    const chunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let treeKilled = false;
    let finished = false;
    const kill = () => {
      if (treeKilled) return;
      treeKilled = true;
      killTree(child);
    };
    const finish = (output?: string) => {
      if (finished) return;
      finished = true;
      signal.removeEventListener("abort", fail);
      kill();
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      resolve(output);
    };
    const fail = () => finish();
    child.on("error", fail);
    child.stdin.on("error", fail);
    child.stdout.on("error", fail);
    child.stderr.on("error", fail);
    child.stdout.on("data", (chunk: Buffer) => {
      if (finished) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxBytes) return fail();
      if (provider === "claude") chunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes > maxBytes) fail();
    });
    child.once("exit", (code) => {
      // Kill helpers on exit even while their inherited pipes are still open.
      kill();
      if (code !== 0) fail();
    });
    child.once("close", (code) => {
      if (finished) return;
      if (code !== 0 || signal.aborted) return fail();
      finish(provider === "claude" ? Buffer.concat(chunks, stdoutBytes).toString("utf8") : "");
    });
    signal.addEventListener("abort", fail, { once: true });
    if (signal.aborted) return fail();
    try {
      child.stdin.end(prompt);
    } catch {
      fail();
    }
  });
}

export function createCliDailyChatTitleGenerator(options: CliDailyChatTitleOptions): DailyChatAutoTitleGenerator {
  return async (input, target, signal) => {
    if (target.kind !== "cli" || (target.provider !== "codex" && target.provider !== "claude")) return undefined;
    const { provider, accountId, model } = target;
    if (!accountId || signal.aborted) return undefined;
    const maxBytes = options.maxOutputBytes ?? 65_536;
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) return undefined;

    let cwd: string | undefined;
    let deadline: AbortSignal | undefined;
    let onAbort = () => {};
    try {
      const prepared = prepareAutoTitleInput(input);
      if (!prepared) return undefined;
      deadline = AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs ?? 15_000)]);
      const cancelled = new Promise<undefined>((resolve) => { onAbort = () => resolve(undefined); });
      deadline.addEventListener("abort", onAbort, { once: true });
      deadline.throwIfAborted();
      const launch = await Promise.race([
        resolveIsolatedNativeCliLaunch(provider, accountId, (provider, id) => options.resolveCliLaunch(provider, id)),
        cancelled,
      ]);
      if (!launch || deadline.aborted) return undefined;

      const directory = mkdtemp(join(tmpdir(), "moshi-daily-title-"));
      cwd = await Promise.race([directory, cancelled]);
      if (cwd === undefined) {
        void directory.then(removeIsolatedCliDirectory, () => undefined);
        return undefined;
      }
      deadline.throwIfAborted();

      const codexConfig = await Promise.race([
        readIsolatedCliConfig(provider, launch, deadline, options.managedClaudeSettingsPaths), cancelled,
      ]);
      deadline.throwIfAborted();

      const expectedFingerprint = (input as { authFingerprint?: string }).authFingerprint;
      if (expectedFingerprint !== undefined) {
        const actualFingerprint = await Promise.race([
          fingerprintLaunch(target, launch, cliProfileDir(provider, launch.env), codexConfig), cancelled,
        ]);
        if (actualFingerprint !== expectedFingerprint) return undefined;
      }

      deadline.throwIfAborted();
      const outputPath = join(cwd, "title.txt");
      const args = isolatedCliArgs(provider, outputPath, model);
      const { system, prompt } = buildAutoTitleMessages(prepared);
      const output = await runTitleProcess(options.spawnImpl ?? spawn, provider, launch, args, cwd,
        `${system}\n\n${prompt}`, maxBytes, deadline);
      if (output === undefined || deadline.aborted) return undefined;
      if (provider === "codex") {
        const title = await Promise.race([readIsolatedCliOutput(outputPath, maxBytes, deadline), cancelled]);
        return title === undefined || deadline.aborted ? undefined : sanitizeGeneratedTitle(title);
      }
      const envelope = JSON.parse(output) as { is_error?: unknown; result?: unknown } | null;
      if (!envelope?.is_error && typeof envelope?.result === "string") return sanitizeGeneratedTitle(envelope.result);
      return undefined;
    } catch {
      return undefined;
    } finally {
      deadline?.removeEventListener("abort", onAbort);
      if (cwd) await removeIsolatedCliDirectory(cwd);
    }
  };
}
