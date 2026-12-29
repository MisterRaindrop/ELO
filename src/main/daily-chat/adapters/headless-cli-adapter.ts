import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { resolveLaunchSelection } from "../../../shared/agent-launch-selection";
import { brainProviderLabels } from "../../../shared/bot-contracts";
import type { Language } from "../../../shared/contracts";
import type {
  DailyChatAdapterContract, DailyChatAdapterOutcome, DailyChatAdapterUpdate,
  DailyChatHeadlessCliDriver, DailyChatTargetBinding,
} from "../../../shared/daily-chat";
import { killTree, parseBrainJson } from "../../executions/BotBrain";
import { withLoopbackNoProxy } from "../../login-environment";
import { JsonLineFramer } from "../../structured-chat/json-lines";
import { dailyChatReplyLanguage, type LocalizedDailyChatTurn } from "../daily-chat-language";
import { priorDailyChatTurns } from "./api-adapter";

const TIMEOUT_MS = 240_000;
const MAX_OUTPUT_BYTES = 2_000_000;

type Emit = (update: DailyChatAdapterUpdate) => void;
type Binding = Extract<DailyChatTargetBinding, { kind: "cli" }> & { provider: DailyChatHeadlessCliDriver };
type Launch = { executable: string; env: NodeJS.ProcessEnv };

export interface HeadlessCliDailyChatAdapterOptions {
  binding: Binding;
  resolveCliLaunch: (provider: DailyChatHeadlessCliDriver, accountId: string) => Promise<Launch | undefined>;
  timeoutMs?: number;
}

function conversationPrompt(turn: LocalizedDailyChatTurn): string {
  const english = turn.language === "en";
  const [userLabel, assistantLabel] = english ? ["User:", "Assistant:"] : ["用户：", "助手："];
  const formatExchange = (text: string, answer: string): string =>
    `${userLabel}\n${text}\n\n${answer ? `${assistantLabel}\n${answer}\n\n` : ""}`;
  const prior = priorDailyChatTurns(turn, (user, answer) => formatExchange(user.text, answer).length);
  const history = prior.map(({ user, answer }) => formatExchange(user.text, answer)).join("");
  const language = dailyChatReplyLanguage(turn.language);
  const instruction = english ? "Answer the last user message in the conversation. Do not call tools." : "请回答对话中的最后一条用户消息。不要调用工具。";
  return `${instruction}${language ? ` ${language}` : ""}\n\n${history}${formatExchange(turn.text, "")}${assistantLabel}\n`;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseOpenCodeConfig(raw: string): Record<string, unknown> | undefined {
  try {
    const json = raw
      .replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//gu, (token) => token.startsWith('"') ? token : " ")
      .replace(/"(?:\\.|[^"\\])*"|,\s*(?=[}\]])/gu, (token) => token.startsWith('"') ? token : "");
    const parsed: unknown = JSON.parse(json);
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function rebaseOpenCodeFileRefs(value: unknown, baseDir: string): unknown {
  if (typeof value === "string") {
    return value.replace(/\{file:([^}]+)\}/gu, (reference, target: string) => {
      const path = target.trim();
      return !path || path.startsWith("~") || isAbsolute(path) ? reference : `{file:${resolve(baseDir, path)}}`;
    });
  }
  if (Array.isArray(value)) return value.map((item) => rebaseOpenCodeFileRefs(item, baseDir));
  if (isObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, rebaseOpenCodeFileRefs(item, baseDir)]));
  }
  return value;
}

function mergeOpenCodeProviders(base: Record<string, unknown>, overrides: Record<string, unknown>): Record<string, unknown> {
  const entries = Object.entries(overrides).map(([key, value]) => {
    const previous = Object.hasOwn(base, key) ? base[key] : undefined;
    return [key, isObject(previous) && isObject(value) ? mergeOpenCodeProviders(previous, value) : value];
  });
  return { ...base, ...Object.fromEntries(entries) };
}

/** Keep the same model/provider config layers as the Bot CLI, including relative credential references. */
async function preservedOpenCodeModelSettings(env: NodeJS.ProcessEnv): Promise<Record<string, unknown>> {
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || join(env.HOME?.trim() || homedir(), ".config");
  const configDir = env.OPENCODE_CONFIG_DIR?.trim();
  const files = [
    join(xdgConfig, "opencode", "opencode.json"),
    join(xdgConfig, "opencode", "opencode.jsonc"),
    env.OPENCODE_CONFIG?.trim(),
    ...(configDir ? [join(configDir, "opencode.json"), join(configDir, "opencode.jsonc")] : []),
  ];
  const configs: Array<{ raw: string; directory?: string }> = [];
  for (const file of files) {
    if (file) configs.push({ raw: await readFile(file, "utf8").catch(() => ""), directory: dirname(resolve(file)) });
  }
  if (env.OPENCODE_CONFIG_CONTENT) configs.push({ raw: env.OPENCODE_CONFIG_CONTENT });

  const preserved: Record<string, unknown> = {};
  let providers: Record<string, unknown> | undefined;
  for (const { raw, directory } of configs) {
    const config = parseOpenCodeConfig(raw);
    if (!config) continue;
    for (const key of ["model", "small_model"]) {
      const value = config[key];
      if (typeof value === "string" && value.trim()) preserved[key] = value.trim();
    }
    for (const key of ["enabled_providers", "disabled_providers"]) {
      const value = config[key];
      if (Array.isArray(value)) preserved[key] = value.filter((item) => typeof item === "string");
    }
    const value = directory ? rebaseOpenCodeFileRefs(config.provider, directory) : config.provider;
    if (isObject(value)) providers = mergeOpenCodeProviders(providers ?? {}, value);
  }
  return providers ? { ...preserved, provider: providers } : preserved;
}

async function isolateTools(provider: DailyChatHeadlessCliDriver, directory: string, env: NodeJS.ProcessEnv): Promise<void> {
  if (provider === "gemini") {
    const path = join(directory, "gemini-settings.json");
    await writeFile(path, JSON.stringify({
      tools: { core: [], allowed: [], discoveryCommand: "", callCommand: "" },
      mcp: { allowed: [], serverCommand: "" },
      admin: { mcp: { enabled: false }, extensions: { enabled: false }, skills: { enabled: false } },
      hooksConfig: { enabled: false },
      skills: { enabled: false },
      security: { disableYoloMode: true },
    }), { mode: 0o600 });
    env.GEMINI_CLI_SYSTEM_SETTINGS_PATH = path;
  } else if (provider === "opencode") {
    const preserved = await preservedOpenCodeModelSettings(env);
    const configHome = join(directory, "config");
    const configDir = join(configHome, "opencode");
    await mkdir(configDir, { recursive: true });
    const permission = { "*": "deny" };
    const config = JSON.stringify({ ...preserved, permission, tools: { "*": false }, mcp: {}, plugin: [], agent: {} });
    const path = join(configDir, "opencode.json");
    await writeFile(path, config, { mode: 0o600 });
    Object.assign(env, {
      XDG_CONFIG_HOME: configHome,
      OPENCODE_CONFIG_DIR: configDir,
      OPENCODE_CONFIG: path,
      OPENCODE_CONFIG_CONTENT: config,
      OPENCODE_PERMISSION: JSON.stringify(permission),
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      OPENCODE_PURE: "1",
    });
  }
}

function invocation(binding: Binding, prompt: string, language?: Language): { args: string[]; input: string } {
  const { provider, model, effort } = binding;
  const modelArgs = model ? ["--model", model] : [];
  switch (provider) {
    case "gemini":
      return {
        args: ["--prompt", language === "en" ? "Answer directly using the conversation on standard input. Do not call tools." : "请仅根据标准输入中的对话直接回答，不要调用工具。",
          "--output-format", "json", "--approval-mode", "default", "--extensions", "none", ...modelArgs],
        input: prompt,
      };
    case "opencode":
      return { args: ["run", "--pure", "--format", "json", ...modelArgs], input: prompt };
    case "antigravity": {
      const selection = resolveLaunchSelection("antigravity", { model, effort });
      if (!selection.ok) throw new Error(selection.error);
      return {
        args: ["--input-format", "stream-json", "--output-format", "stream-json",
          "--disable-slash-commands", "--mode", "plan", "--sandbox",
          ...(selection.model ? ["--model", selection.model] : []),
          ...(selection.effort ? ["--effort", selection.effort] : [])],
        input: `${JSON.stringify({ event: "user", message: { content: prompt } })}\n`,
      };
    }
  }
}

function antigravityText(event: Record<string, unknown>): string {
  const content = isObject(event.message) ? event.message.content : event.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => isObject(part) && part.type === "text" && typeof part.text === "string" ? part.text : "").join("");
  }
  return typeof event.text === "string" ? event.text : "";
}

export class HeadlessCliDailyChatAdapter implements DailyChatAdapterContract {
  private readonly binding: Binding;
  private readonly active = new Map<string, { controller: AbortController; outcome: Promise<DailyChatAdapterOutcome> }>();
  private closed = false;

  constructor(private readonly options: HeadlessCliDailyChatAdapterOptions) {
    this.binding = { ...options.binding };
  }

  sendTurn(turn: LocalizedDailyChatTurn, emit: Emit): Promise<DailyChatAdapterOutcome> {
    if (this.closed) return Promise.resolve({ state: "stopped" });
    if (turn.images?.length) return Promise.resolve({ state: "failed", error: "这个 CLI 模型不支持图片，请移除图片后重试。" });
    if (this.active.has(turn.turnId)) return Promise.resolve({ state: "failed", error: "这条消息正在生成回复。" });

    const controller = new AbortController();
    const outcome = this.runTurn(turn, emit, controller.signal).finally(() => this.active.delete(turn.turnId));
    this.active.set(turn.turnId, { controller, outcome });
    return outcome;
  }

  async stopTurn(turnId: string): Promise<void> {
    const active = this.active.get(turnId);
    active?.controller.abort();
    await active?.outcome;
  }

  async close(): Promise<void> {
    this.closed = true;
    const active = [...this.active.values()];
    for (const { controller } of active) controller.abort();
    await Promise.all(active.map(({ outcome }) => outcome));
  }

  isRunning(): boolean {
    return this.active.size > 0;
  }

  private async runTurn(turn: LocalizedDailyChatTurn, emit: Emit, stop: AbortSignal): Promise<DailyChatAdapterOutcome> {
    const { provider, model, accountId } = this.binding;
    const name = brainProviderLabels[provider].en;
    const timeout = AbortSignal.timeout(this.options.timeoutMs ?? TIMEOUT_MS);
    const signal = AbortSignal.any([stop, timeout]);
    let directory: string | undefined;
    let answer = "";
    const publish = (text: string) => {
      if (!text || answer === text || signal.aborted) return;
      answer = text;
      emit({ kind: "events", upsert: [{ id: `${turn.turnId}:assistant`, kind: "assistant", text, model }] });
    };
    let cancelLaunch = () => {};
    try {
      const cancelled = new Promise<never>((_resolve, reject) => {
        cancelLaunch = () => reject(signal.reason);
        signal.addEventListener("abort", cancelLaunch, { once: true });
      });
      const launch = await Promise.race([cancelled, this.options.resolveCliLaunch(provider, accountId)]);
      signal.removeEventListener("abort", cancelLaunch);
      signal.throwIfAborted();
      if (!launch) return { state: "failed", error: `未找到 ${name} CLI 或所选账号，请检查安装和登录状态。` };

      const env = withLoopbackNoProxy(launch.env);
      directory = await mkdtemp(join(tmpdir(), "moshi-daily-chat-cli-"));
      const cwd = join(directory, "workspace");
      await mkdir(cwd, { mode: 0o700 });
      await isolateTools(provider, directory, env);
      signal.throwIfAborted();
      const { args, input } = invocation(this.binding, conversationPrompt(turn), turn.language);
      await this.runProcess({ executable: launch.executable, env }, args, input, cwd, signal, publish);
      signal.throwIfAborted();
      return answer.trim() ? { state: "completed" } : { state: "failed", error: `${name} CLI 没有返回回答，请检查模型和登录状态。` };
    } catch {
      if (stop.aborted) return { state: "stopped" };
      if (timeout.aborted) return { state: "failed", error: `${name} CLI 回复超时，请检查网络或更换模型。` };
      // The provider can include the prompt or secrets in exceptions and process output.
      return { state: "failed", error: `${name} CLI 调用失败，请检查安装、账号、模型和网络。` };
    } finally {
      signal.removeEventListener("abort", cancelLaunch);
      if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
    }
  }

  private runProcess(
    launch: Launch, args: string[], input: string, cwd: string, signal: AbortSignal, publish: (text: string) => void,
  ): Promise<void> {
    const { provider } = this.binding;
    return new Promise((resolveProcess, reject) => {
      signal.throwIfAborted();
      const child = spawn(resolve(launch.executable), args, { cwd, env: launch.env, stdio: "pipe", detached: true });
      let bytes = 0;
      const output: Buffer[] = [];
      let answer = "";
      let terminal: "completed" | "failed" | undefined;
      const terminate = (state: "completed" | "failed") => {
        terminal ??= state;
        killTree(child);
      };
      const framer = new JsonLineFramer((line) => {
        if (terminal || signal.aborted || line.kind !== "frame") return;
        const event = line.value;
        if (provider === "opencode") {
          if (event.type === "error") terminate("failed");
          if (event.type === "text" && isObject(event.part) && typeof event.part.text === "string") {
            answer += event.part.text;
            publish(answer);
          }
        } else if (event.event === "result") {
          const result = event.result;
          if (isObject(result) && result.status === "SUCCESS" && !result.error && typeof result.response === "string") {
            publish(result.response);
            terminate("completed");
          } else {
            terminate("failed");
          }
        } else if (event.event === "assistant") {
          // Full assistant snapshots replace earlier snapshots. Deltas extend the current text.
          answer = typeof event.delta === "string" ? answer + event.delta : antigravityText(event);
          publish(answer);
        }
      }, MAX_OUTPUT_BYTES);
      const abort = () => killTree(child);
      signal.addEventListener("abort", abort, { once: true });
      child.stdout.on("data", (chunk: Buffer) => {
        if (terminal || signal.aborted) return;
        bytes += chunk.length;
        if (bytes > MAX_OUTPUT_BYTES) return terminate("failed");
        try {
          if (provider === "gemini") output.push(chunk);
          else framer.push(chunk);
        } catch {
          terminate("failed");
        }
      });
      child.stderr.resume();
      child.stdin.on("error", () => {}); // Early exits can close the pipe before Node finishes writing.
      child.on("error", () => terminate("failed"));
      child.on("exit", () => killTree(child)); // A wrapper's helpers may still be holding its stdio open.
      child.on("close", (code) => {
        signal.removeEventListener("abort", abort);
        killTree(child);
        try {
          signal.throwIfAborted();
          if (provider !== "gemini") framer.end();
          if (terminal === "failed" || (terminal !== "completed" && (code !== 0 || provider === "antigravity"))) {
            throw new Error("CLI exited without a usable result");
          }
          if (provider === "gemini") {
            const envelope = parseBrainJson<{ response?: unknown; error?: unknown }>(Buffer.concat(output).toString("utf8"));
            if (envelope.error || typeof envelope.response !== "string") throw new Error("Invalid Gemini CLI response");
            publish(envelope.response);
          }
          resolveProcess();
        } catch (error) {
          reject(error);
        }
      });
      child.stdin.end(input);
    });
  }
}
