import type { Language } from "../../shared/contracts";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { findExecutable } from "../agents/agent-backend";
import { withLoopbackNoProxy } from "../login-environment";
import { brainEnvironment, BrainError, killTree, parseBrainJson, PromptBrain, reviewRulesWithFallback, type AutoModeRules, type BrainCliOptions, type BrainCompletion } from "./BotBrain";

type ExtraProvider = "gemini" | "opencode";

/** Parse JSON/JSONC OpenCode config leniently while keeping quoted URLs and literal strings intact. */
function parseOpenCodeConfig(raw: string): Record<string, unknown> | undefined {
  try {
    const stripped = raw
      .replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//gu, (token) => token.startsWith('"') ? token : "")
      .replace(/"(?:\\.|[^"\\])*"|,\s*(?=[}\]])/gu, (token) => token.startsWith('"') ? token : "");
    const parsed: unknown = JSON.parse(stripped);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function deepMergeObjects(base: Record<string, unknown>, next: Record<string, unknown>): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(next)) {
    merged[key] = isPlainObject(merged[key]) && isPlainObject(value)
      ? deepMergeObjects(merged[key], value)
      : value;
  }
  return merged;
}

/** Rebase OpenCode `{file:./rel}` references against the original config directory before relocation. */
function rebaseOpenCodeFileRefs(value: unknown, baseDir: string): unknown {
  if (typeof value === "string") {
    return value.replace(/\{file:([^}]+)\}/gu, (full, rawTarget: string) => {
      const target = rawTarget.trim();
      if (!target || target.startsWith("~") || isAbsolute(target)) return full;
      return `{file:${resolve(baseDir, target)}}`;
    });
  }
  if (Array.isArray(value)) return value.map((item) => rebaseOpenCodeFileRefs(item, baseDir));
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rebaseOpenCodeFileRefs(v, baseDir)]));
  }
  return value;
}

/** Preserve model/provider connection settings from user OpenCode config while dropping all tool/MCP/plugin keys. */
async function preservedOpenCodeModelSettings(env: NodeJS.ProcessEnv): Promise<Record<string, unknown>> {
  const home = env.HOME?.trim() || homedir();
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
  // Match OpenCode's precedence: XDG config -> explicit OPENCODE_CONFIG -> OPENCODE_CONFIG_DIR -> OPENCODE_CONFIG_CONTENT.
  const candidates = [
    join(xdgConfig, "opencode", "opencode.json"),
    join(xdgConfig, "opencode", "opencode.jsonc"),
    ...(env.OPENCODE_CONFIG?.trim() ? [env.OPENCODE_CONFIG.trim()] : []),
    ...(env.OPENCODE_CONFIG_DIR?.trim() ? [join(env.OPENCODE_CONFIG_DIR.trim(), "opencode.json"), join(env.OPENCODE_CONFIG_DIR.trim(), "opencode.jsonc")] : []),
  ];
  const preserved: Record<string, unknown> = {};
  const mergeConfig = (parsed: Record<string, unknown> | undefined, baseDir?: string): void => {
    if (!parsed) return;
    if (typeof parsed.model === "string" && parsed.model.trim()) preserved.model = parsed.model.trim();
    if (typeof parsed.small_model === "string" && parsed.small_model.trim()) preserved.small_model = parsed.small_model.trim();
    if (Array.isArray(parsed.enabled_providers)) {
      preserved.enabled_providers = parsed.enabled_providers.filter((item): item is string => typeof item === "string");
    }
    if (Array.isArray(parsed.disabled_providers)) {
      preserved.disabled_providers = parsed.disabled_providers.filter((item): item is string => typeof item === "string");
    }
    if (isPlainObject(parsed.provider)) {
      const nextProvider = baseDir ? rebaseOpenCodeFileRefs(parsed.provider, baseDir) as Record<string, unknown> : parsed.provider;
      preserved.provider = isPlainObject(preserved.provider)
        ? deepMergeObjects(preserved.provider, nextProvider)
        : nextProvider;
    }
  };
  for (const file of candidates) {
    const raw = await readFile(file, "utf8").catch(() => "");
    if (raw) mergeConfig(parseOpenCodeConfig(raw), dirname(resolve(file)));
  }
  if (env.OPENCODE_CONFIG_CONTENT?.trim()) {
    mergeConfig(parseOpenCodeConfig(env.OPENCODE_CONFIG_CONTENT));
  }
  return preserved;
}

/** Override account/user settings only in the child; keep the account's credential stores. */
async function isolateTools(provider: ExtraProvider, directory: string, env: NodeJS.ProcessEnv): Promise<void> {
  if (provider === "opencode") {
    // OpenCode merges configs (including plugin arrays); an empty overlay alone is insufficient.
    // Preserve model/provider connection entries from the user's config while stripping tools/MCP/plugins.
    // https://opencode.ai/v1/docs/config/
    const preserved = await preservedOpenCodeModelSettings(env);
    const configDirectory = join(directory, "config", "opencode");
    await mkdir(configDirectory, { recursive: true });
    const config = JSON.stringify({
      ...preserved,
      permission: { "*": "deny" },
      tools: { "*": false },
      mcp: {},
      plugin: [],
      agent: {},
    });
    const configPath = join(configDirectory, "opencode.json");
    await writeFile(configPath, config);
    Object.assign(env, {
      XDG_CONFIG_HOME: join(directory, "config"),
      OPENCODE_CONFIG_DIR: configDirectory,
      OPENCODE_CONFIG: configPath,
      OPENCODE_CONFIG_CONTENT: config,
      OPENCODE_PERMISSION: JSON.stringify({ "*": "deny" }),
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      OPENCODE_PURE: "1",
    });
  } else {
    // System settings have priority over user/workspace settings, without replacing GEMINI_CLI_HOME.
    // https://geminicli.com/docs/reference/configuration/
    const settingsPath = join(directory, "gemini-settings.json");
    await writeFile(settingsPath, JSON.stringify({
      tools: { core: [], allowed: [], discoveryCommand: "", callCommand: "" },
      mcp: { allowed: [], serverCommand: "" },
      admin: { mcp: { enabled: false }, extensions: { enabled: false }, skills: { enabled: false } },
      hooksConfig: { enabled: false },
      skills: { enabled: false },
      security: { disableYoloMode: true },
    }));
    env.GEMINI_CLI_SYSTEM_SETTINGS_PATH = settingsPath;
  }
}

/** Decode CLI transport envelopes before parsing the model's JSON (never tool-result JSON). */
export function cliBrainAnswer(provider: ExtraProvider, output: string, language?: Language): string {
  if (provider === "gemini") {
    const envelope = parseBrainJson<Record<string, unknown>>(output);
    if (envelope.error) throw new BrainError((language === "en" ? "The local Gemini CLI call failed. Check sign-in, model, and network settings." : "本机 Gemini 调用失败，请检查登录、模型和网络。"));
    return typeof envelope.response === "string" ? envelope.response : JSON.stringify(envelope);
  }
  const text: string[] = [];
  let events = false;
  for (const line of output.split(/\r?\n/u)) {
    let event: { type?: string; part?: { type?: string; text?: string } };
    try { event = JSON.parse(line); } catch { continue; }
    if (!event || typeof event !== "object") continue;
    if (event.type === "error") throw new BrainError((language === "en" ? "The local OpenCode CLI call failed. Check sign-in, model, and network settings." : "本机 OpenCode 调用失败，请检查登录、模型和网络。"));
    if (typeof event.type === "string") events = true;
    if (event.type === "text" && typeof event.part?.text === "string") text.push(event.part.text);
  }
  if (events && !text.length) throw new BrainError((language === "en" ? "The local OpenCode CLI gave no answer. Check the model and sign-in status." : "本机 OpenCode 没有返回回答，请检查模型和登录状态。"));
  return events ? text.join("") : output;
}

abstract class ExtraCliBrain extends PromptBrain {
  abstract readonly provider: ExtraProvider;
  private readonly children = new Set<ChildProcess>();
  private readonly waiting: Array<() => void> = [];
  private running = 0;
  private disposed = false;

  constructor(private readonly options: BrainCliOptions = {}) { super(options.language); }

  dispose(): void {
    this.disposed = true;
    for (const child of this.children) killTree(child);
    this.children.clear();
    for (const wake of this.waiting.splice(0)) wake();
  }

  protected reviewRules(language?: Language): Promise<AutoModeRules> {
    return reviewRulesWithFallback({ ...this.options, language }, this.children, () => this.disposed);
  }

  protected async complete<T>(call: BrainCompletion): Promise<T> {
    const { language } = call;
    while (!this.disposed && this.running >= Math.max(1, this.options.concurrency ?? 3)) {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
    this.checkDisposed(language);
    if (this.provider === "gemini" && call.images?.length) {
      throw new BrainError((language === "en" ? "The Gemini CLI cannot accept images in noninteractive mode with tools disabled. Remove the attachment or switch to a provider that supports images." : "本机 Gemini CLI 的无工具非交互模式不支持图片附件，模型尚未看到图片。请移除图片或切换支持图片的提供商。"));
    }
    this.running++;
    let directory: string | undefined;
    try {
      const env = withLoopbackNoProxy(await brainEnvironment(this.provider, this.options.resolveAccountEnv));
      this.checkDisposed(language);
      const executable = await findExecutable(this.provider, (home) => [
        join(home, ".local", "bin"), join(home, ".opencode", "bin"), join(home, ".npm-global", "bin"),
      ]);
      this.checkDisposed(language);
      if (!executable) throw this.missingCli(language);
      directory = await mkdtemp(join(tmpdir(), `moshi-${this.provider}-brain-`));
      await isolateTools(this.provider, directory, env);
      this.checkDisposed(language);
      const prompt = (language === "en" ? `${call.prompt}\n\nOutput only JSON that conforms to this schema. Write human-facing text in English. Do not call tools.\n${JSON.stringify(call.schema)}` : `${call.prompt}\n\n只输出符合以下 JSON Schema 的 JSON，不要输出其他文字，不要调用工具。\n${JSON.stringify(call.schema)}`);
      const args = this.provider === "gemini"
        ? ["--prompt", (language === "en" ? "Use the task and JSON schema from standard input. Do not call tools." : "请仅根据标准输入中的任务和 JSON Schema 回答，不要调用工具。"), "--output-format", "json", "--approval-mode", "default", "--extensions", "none", ...(call.model ? ["--model", call.model] : [])]
        : ["run", "--pure", "--format", "json", ...(call.model ? ["--model", call.model] : []), ...(call.images ?? []).flatMap((image) => ["--file", resolve(image)])];
      const output = await this.run(resolve(executable), args, prompt, directory, env, language);
      return parseBrainJson<T>(cliBrainAnswer(this.provider, output, language), language);
    } finally {
      // Always release the slot, including failed account resolution and directory cleanup.
      try { if (directory) await rm(directory, { recursive: true, force: true }); } finally {
        this.running--;
        this.waiting.shift()?.();
      }
    }
  }

  private checkDisposed(language?: Language): void {
    if (this.disposed) throw new BrainError((language === "en" ? "Moshi is shutting down. The CLI request was canceled." : "Moshi 正在退出，CLI 请求已取消。"));
  }

  private missingCli(language?: Language): BrainError {
    const name = this.provider === "gemini" ? "Gemini" : "OpenCode";
    return new BrainError((language === "en" ? `The local ${name} CLI was not found. Install ${this.provider}, sign in from the terminal, and check the login shell's PATH.` : `没有找到本机 ${name} CLI。请先安装 ${this.provider}，在终端登录后重试（检查登录 shell 的 PATH）。`));
  }

  private run(executable: string, args: string[], prompt: string, cwd: string, env: NodeJS.ProcessEnv, language?: Language): Promise<string> {
    const name = this.provider === "gemini" ? "Gemini" : "OpenCode";
    const timeoutMs = this.options.timeoutMs ?? 240_000;
    return new Promise((resolve, reject) => {
      this.checkDisposed(language);
      const child = spawn(executable, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: true });
      this.children.add(child);
      let output = "";
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(output.trim());
      };
      const timer = setTimeout(() => {
        killTree(child);
        finish(new BrainError((language === "en" ? `The local ${name} CLI did not respond within ${Math.round(timeoutMs / 1000)} seconds. Check your network or switch models.` : `本机 ${name} 超过 ${Math.round(timeoutMs / 1000)} 秒没有返回，请检查网络或更换模型。`)));
      }, timeoutMs);
      child.stdout.on("data", (chunk: Buffer) => {
        output += chunk.toString("utf8");
        if (output.length > 2_000_000) {
          killTree(child);
          finish(new BrainError((language === "en" ? `The local ${name} CLI returned too much output. Narrow the task and try again.` : `本机 ${name} 返回内容过长，请缩小任务后重试。`)));
        }
      });
      // Drain stderr, but never include it in errors: provider CLIs may echo credentials.
      child.stderr.resume();
      child.on("error", (error: NodeJS.ErrnoException) => {
        this.children.delete(child);
        finish(error.code === "ENOENT" ? this.missingCli(language) : new BrainError((language === "en" ? `Could not start the local ${name} CLI. Check the installation and execute permissions.` : `无法启动本机 ${name} CLI，请检查安装和执行权限。`)));
      });
      child.on("close", (code) => {
        this.children.delete(child);
        // Some wrappers leave helpers running even after their own process exits.
        killTree(child);
        if (this.disposed) finish(new BrainError((language === "en" ? `The local ${name} CLI request was canceled.` : `本机 ${name} 请求已取消。`)));
        else if (code !== 0) finish(new BrainError((language === "en" ? `The local ${name} CLI call failed (${code === null ? "terminated by the operating system" : `exit code ${code}`}). Check sign-in, model, and network settings.` : `本机 ${name} 调用失败（${code === null ? "被系统终止" : `退出码 ${code}`}），请检查登录、模型和网络。`)));
        else finish();
      });
      child.stdin.on("error", () => {}); // EPIPE is reported by the process's error/close event.
      child.stdin.end(prompt);
    });
  }
}

export class GeminiBrain extends ExtraCliBrain {
  readonly provider = "gemini" as const;
}

export class OpenCodeBrain extends ExtraCliBrain {
  readonly provider = "opencode" as const;
}
