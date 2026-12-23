import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ModelBudgetSnapshot, ModelPurpose, ModelStatus } from "../../../plugins/knowledge/src/host-api";
import { isPluginCliBudget, pluginModelPurposes, type PluginCliFallbackSettings } from "../../shared/plugins/plugin-model-settings";
import { PluginCallError, type PluginErrorCode } from "../../shared/plugins/plugin-protocol";
import { isSafeAccountId, SYSTEM_ACCOUNT_ID } from "../../shared/provider-accounts";
import { resolveIsolatedNativeCliLaunch, type ResolvedDailyCliLaunch } from "../daily-chat/adapters/native-cli-env";
import {
  isolatedCliArgs, readIsolatedCliConfig, readIsolatedCliOutput, removeIsolatedCliDirectory, spawnIsolatedCli,
} from "../daily-chat/daily-chat-cli-title";
import { findDailyChatCli } from "../daily-chat/daily-chat-models";
import { killTree } from "../executions/BotBrain";
import { loginEnvironment } from "../login-environment";
import { ProviderAccountService } from "../provider-accounts/ProviderAccountService";
import { ProviderAccountStore } from "../provider-accounts/ProviderAccountStore";
import type { PluginCompleteRequest } from "./plugin-model";

const TIMEOUT_MS = 105_000;
const MAX_OUTPUT_BYTES = 256 * 1024;
const BUDGET_SCHEMA = `
  CREATE TABLE IF NOT EXISTS cli_attempts (
    plugin_key TEXT NOT NULL,
    purpose TEXT NOT NULL,
    account_key TEXT NOT NULL,
    local_date TEXT NOT NULL,
    used INTEGER NOT NULL,
    PRIMARY KEY (plugin_key, purpose, account_key, local_date)
  ) STRICT`;

type Provider = PluginCliFallbackSettings["provider"];
type CliStatus = NonNullable<ModelStatus["cliFallback"]>;
type CliLaunch = ResolvedDailyCliLaunch & { accountLabel?: string };

export interface PluginCliFallbackOptions {
  budgetFilePath: string;
  /** Resolve the exact account locally. This must never launch inference or refresh remote auth. */
  resolveCliLaunch(provider: Provider, accountId: string): CliLaunch | undefined | Promise<CliLaunch | undefined>;
  now?: () => Date;
  spawnImpl?: typeof spawn;
  timeoutMs?: number;
  managedClaudeSettingsPaths?: readonly string[];
}

function localDate(now: Date): string {
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()].join("-");
}

function untilMidnight(now: Date): number {
  const reset = new Date(now);
  reset.setHours(24, 0, 0, 0);
  return reset.getTime() - now.getTime();
}

function unavailable(): PluginCallError {
  return new PluginCallError("unavailable", "本机 CLI 不可用，请检查所选账户的安装和登录状态");
}

function invalidOutput(): PluginCallError {
  return new PluginCallError("invalid_output", "本机 CLI 没有返回有效结果，或输出超过 256 KiB");
}

function cliFailure(diagnostic: string): PluginCallError {
  if (/\b(?:429|rate[_ -]limit(?:ed|[_ -]exceeded)?|usage[_ -]limit(?:[_ -]reached)?|too many requests|quota exceeded|out of extra usage)\b|you(?:'ve| have) hit your limit/iu.test(diagnostic)) {
    return new PluginCallError("rate_limited", "本机 CLI 账户已限流，稍后再试", 60_000);
  }
  return unavailable();
}

function codexDiagnostic(stdout: string): string {
  const errors: string[] = [];
  for (const line of stdout.split("\n")) {
    try {
      const event = JSON.parse(line) as { type?: string; message?: unknown; error?: { message?: unknown } } | null;
      const message = event?.type === "error" ? event.message : event?.type === "turn.failed" ? event.error?.message : undefined;
      if (typeof message === "string") errors.push(message);
    } catch { /* Ignore non-event lines. */ }
  }
  return errors.join("\n");
}

function runCompletion(
  spawnImpl: typeof spawn, provider: Provider, launch: ResolvedDailyCliLaunch, args: string[],
  cwd: string, input: string, signal: AbortSignal,
): Promise<{ text: string; bytes: number }> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawnIsolatedCli(spawnImpl, provider, launch, args, cwd);
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let bytes = 0;
    let done = false;
    let killed = false;
    const kill = () => {
      if (killed) return;
      killed = true;
      killTree(child);
    };
    const finish = (error?: unknown, output = "") => {
      if (done) return;
      done = true;
      signal.removeEventListener("abort", abort);
      kill();
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      if (error) reject(error);
      else resolve({ text: output, bytes });
    };
    const abort = () => finish(signal.reason);
    const collect = (destination: Buffer[]) => (chunk: Buffer) => {
      if (done) return;
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT_BYTES) finish(invalidOutput());
      else destination.push(chunk);
    };
    child.on("error", () => finish(unavailable()));
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      // A CLI that exits before reading stdin can still report a login or rate limit error.
      if (error.code !== "EPIPE") finish(unavailable());
    });
    child.stdout.on("error", () => finish(unavailable()));
    child.stderr.on("error", () => finish(unavailable()));
    child.stdout.on("data", collect(stdout));
    child.stderr.on("data", collect(stderr));
    child.once("exit", kill);
    child.once("close", (code) => {
      if (done) return;
      const output = Buffer.concat(stdout).toString("utf8");
      if (code === 0) {
        finish(undefined, output);
        return;
      }
      const diagnostic = provider === "codex" ? codexDiagnostic(output) : output;
      finish(cliFailure(`${diagnostic}\n${Buffer.concat(stderr).toString("utf8")}`));
    });
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    else {
      try {
        child.stdin.end(input);
      } catch {
        finish(unavailable());
      }
    }
  });
}

function claudeAnswer(output: string): string | undefined {
  let response: { is_error?: unknown; result?: unknown; errors?: unknown } | null;
  try {
    response = JSON.parse(output);
  } catch {
    throw invalidOutput();
  }
  if (response?.is_error === true) {
    const diagnostic = [response.result, ...(Array.isArray(response.errors) ? response.errors : [])]
      .filter((value): value is string => typeof value === "string").join("\n");
    throw cliFailure(diagnostic);
  }
  return typeof response?.result === "string" ? response.result : undefined;
}

function responseText(output: string | undefined, json: boolean | undefined): string {
  const text = output?.trim();
  if (!text) throw invalidOutput();
  if (!json) return text;
  const content = /^```(?:json)?[^\S\n]*\n([\s\S]*?)\n?```$/iu.exec(text)?.[1].trim() ?? text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw invalidOutput();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw invalidOutput();
  return content;
}

function accountKey(settings: PluginCliFallbackSettings): string | undefined {
  const { provider, accountId } = settings;
  if (provider !== "claude" && provider !== "codex") return undefined;
  if (accountId !== SYSTEM_ACCOUNT_ID && !isSafeAccountId(accountId)) return undefined;
  return `${provider}:${accountId}`;
}

// The Hub owns the executor. Share the account gate across instances in the same main process.
const activeAccounts = new Set<string>();

export class PluginCliFallback {
  constructor(private readonly options: PluginCliFallbackOptions) {}

  async status(settings: PluginCliFallbackSettings, pluginKey?: string): Promise<{ available: boolean; cliFallback: CliStatus }> {
    const { enabled, consented, provider, accountId } = settings;
    const cliFallback: CliStatus = { enabled, consented, provider, accountId };
    const account = accountKey(settings);
    if (!account || !accountId) return { available: false, cliFallback };
    try {
      if (pluginKey) cliFallback.budgets = this.budgetSnapshot(settings, pluginKey, account);
      if (!enabled || !consented) return { available: false, cliFallback };
      const deadline = AbortSignal.timeout(5_000);
      let abort!: () => void;
      const elapsed = new Promise<never>((_, reject) => {
        abort = () => reject(deadline.reason);
        deadline.addEventListener("abort", abort, { once: true });
      });
      try {
        const launch = await Promise.race([this.resolve(provider, accountId, deadline), elapsed]);
        if (launch.accountLabel) cliFallback.accountLabel = launch.accountLabel;
        return { available: true, cliFallback };
      } finally {
        deadline.removeEventListener("abort", abort);
      }
    } catch {
      return { available: false, cliFallback };
    }
  }

  async complete(
    settings: PluginCliFallbackSettings, request: PluginCompleteRequest, pluginKey: string, signal?: AbortSignal,
  ): Promise<string> {
    if (signal?.aborted) throw new PluginCallError("cancelled", "已取消");
    const account = accountKey(settings);
    const { provider, accountId } = settings;
    const purpose = request.purpose ?? "summary";
    if (!settings.enabled || !settings.consented || !account || !accountId || !pluginKey || !pluginModelPurposes.includes(purpose)) throw unavailable();
    if (activeAccounts.has(account)) throw new PluginCallError("rate_limited", "本机 CLI 账户正忙，稍后再试", 1_000);
    activeAccounts.add(account);
    const timeout = AbortSignal.timeout(this.options.timeoutMs ?? TIMEOUT_MS);
    const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let abort!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(deadline.reason);
      deadline.addEventListener("abort", abort, { once: true });
    });
    let cwd: string | undefined;
    try {
      deadline.throwIfAborted();
      const launch = await Promise.race([this.resolve(provider, accountId, deadline), cancelled]);
      const directory = mkdtemp(join(tmpdir(), "moshi-kb-cli-"));
      try {
        cwd = await Promise.race([directory, cancelled]);
      } catch (error) {
        void directory.then(removeIsolatedCliDirectory, () => undefined);
        throw error;
      }
      const outputPath = join(cwd, "response.txt");
      const args = isolatedCliArgs(provider, outputPath);
      if (provider === "codex") args.splice(1, 0, "--json");
      const instructions = [request.system];
      if (request.json) instructions.push("Respond with a single JSON object and no other text.");
      if (request.maxOutputTokens) instructions.push(`Limit the answer to ${request.maxOutputTokens} tokens.`);
      const input = [...instructions, request.prompt].join("\n\n");
      deadline.throwIfAborted();
      this.reserve(settings, pluginKey, purpose, account);
      const output = await runCompletion(this.options.spawnImpl ?? spawn, provider, launch, args, cwd, input, deadline);
      deadline.throwIfAborted();
      if (provider === "claude") return responseText(claudeAnswer(output.text), request.json);
      const diagnostic = codexDiagnostic(output.text);
      const text = await Promise.race([
        readIsolatedCliOutput(outputPath, MAX_OUTPUT_BYTES - output.bytes, deadline).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT" && diagnostic) throw cliFailure(diagnostic);
          return undefined;
        }),
        cancelled,
      ]);
      deadline.throwIfAborted();
      return responseText(text, request.json);
    } catch (error) {
      if (signal?.aborted) throw new PluginCallError("cancelled", "已取消");
      if (timeout.aborted) throw new PluginCallError("timeout", "本机 CLI 没有及时回应");
      if (error instanceof PluginCallError) throw error;
      throw unavailable();
    } finally {
      deadline.removeEventListener("abort", abort);
      try {
        if (cwd) await removeIsolatedCliDirectory(cwd);
      } finally {
        activeAccounts.delete(account);
      }
    }
  }

  private async resolve(provider: Provider, accountId: string, signal: AbortSignal): Promise<CliLaunch> {
    let accountLabel: string | undefined;
    const launch = await resolveIsolatedNativeCliLaunch(provider, accountId, async (id, selected) => {
      const resolved = await this.options.resolveCliLaunch(id, selected);
      accountLabel = resolved?.accountLabel;
      return resolved;
    });
    // System profiles can pick up a shell-level route; keep transmissions on the named provider.
    const alternateRoute = provider === "claude"
      ? ["ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"]
      : ["OPENAI_BASE_URL"];
    if (alternateRoute.some((key) => launch.env[key])) throw unavailable();
    await readIsolatedCliConfig(provider, launch, signal, this.options.managedClaudeSettingsPaths);
    return { ...launch, accountLabel };
  }

  private budgetSnapshot(settings: PluginCliFallbackSettings, pluginKey: string, account: string): Record<ModelPurpose, ModelBudgetSnapshot> {
    const { budgetFilePath } = this.options;
    const used = new Map<string, number>();
    if (existsSync(budgetFilePath)) {
      const db = new DatabaseSync(budgetFilePath, { readOnly: true });
      try {
        const rows = db.prepare("SELECT purpose, used FROM cli_attempts WHERE plugin_key = ? AND account_key = ? AND local_date = ?")
          .all(pluginKey, account, localDate(this.options.now?.() ?? new Date()));
        for (const row of rows) used.set(String(row.purpose), Number(row.used));
      } finally {
        db.close();
      }
    }
    return Object.fromEntries(pluginModelPurposes.map((purpose) => {
      const limit = settings.budgets[purpose];
      const attempts = used.get(purpose) ?? 0;
      return [purpose, { used: attempts, limit, remaining: Math.max(0, limit - attempts) }];
    })) as Record<ModelPurpose, ModelBudgetSnapshot>;
  }

  private reserve(settings: PluginCliFallbackSettings, pluginKey: string, purpose: ModelPurpose, account: string): void {
    const now = this.options.now?.() ?? new Date();
    const limit = settings.budgets[purpose];
    const exhausted = () => new PluginCallError("rate_limited", "本机 CLI 账户已达到该用途的每日预算", untilMidnight(now));
    if (!isPluginCliBudget(limit) || limit === 0) throw exhausted();
    const { budgetFilePath } = this.options;
    mkdirSync(dirname(budgetFilePath), { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(budgetFilePath);
    try {
      db.exec("PRAGMA busy_timeout = 250");
      db.exec(BUDGET_SCHEMA);
      // SQLite commits this conditional insert/increment atomically, including across Hub processes.
      const { changes } = db.prepare(`
        INSERT INTO cli_attempts (plugin_key, purpose, account_key, local_date, used) VALUES (?, ?, ?, ?, 1)
        ON CONFLICT (plugin_key, purpose, account_key, local_date)
        DO UPDATE SET used = used + 1 WHERE used < ?
      `).run(pluginKey, purpose, account, localDate(now), limit);
      if (!changes) throw exhausted();
    } finally {
      db.close();
    }
  }
}

export function createLocalPluginCliFallback(dataDirectory: string): PluginCliFallback {
  return new PluginCliFallback({
    budgetFilePath: join(dataDirectory, "plugin-cli-budgets.sqlite"),
    resolveCliLaunch: async (provider, accountId) => {
      const env = { ...await loginEnvironment() };
      const executable = await findDailyChatCli(provider, env);
      if (!executable) return undefined;
      // Read fresh account data so a deleted profile never silently inherits the system login.
      const store = new ProviderAccountStore({ dataDirectory });
      const service = new ProviderAccountService({ store, dataDirectory, env: () => env });
      const accountEnv = await service.resolveLaunchEnv(provider, accountId);
      if (accountId !== SYSTEM_ACCOUNT_ID && !accountEnv) return undefined;
      const state = (await service.getSnapshot()).providers[provider];
      const account = state.accounts.find((item) => item.id === accountId);
      const authenticated = accountId === SYSTEM_ACCOUNT_ID
        ? state.systemAuthenticated || Boolean(provider === "codex"
          ? env.CODEX_API_KEY || env.OPENAI_API_KEY
          : env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN)
        : account?.authenticated;
      if (!authenticated) return undefined;
      return { executable, env: { ...env, ...accountEnv?.env }, unset: accountEnv?.unset, accountLabel: account?.label };
    },
  });
}
