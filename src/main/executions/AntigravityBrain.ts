import type { Language } from "../../shared/contracts";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { resolveLaunchSelection } from "../../shared/agent-launch-selection";
import { findExecutable } from "../agents/agent-backend";
import { loginEnvironment, withLoopbackNoProxy } from "../login-environment";
import { BrainError, killTree, parseBrainJson, PromptBrain, reviewRulesWithFallback, type AutoModeRules, type BotBrain, type BrainCliOptions, type BrainCompletion, type DraftingBrain } from "./BotBrain";

interface AntigravityResult {
  status?: string;
  error?: unknown;
  structured_output?: unknown;
  response?: unknown;
}

function parseAntigravityResult<T>(output: string, language?: Language): T {
  for (const line of output.split("\n").reverse()) {
    if (!line.trimStart().startsWith("{")) continue;
    let event: { event?: string; result?: AntigravityResult };
    try { event = JSON.parse(line); } catch { continue; }
    if (event.event !== "result") continue;
    const result = event.result;
    if (!result || typeof result !== "object" || Array.isArray(result)) break;
    if (result.status !== "SUCCESS" || result.error) {
      throw new BrainError("Antigravity (AGY) failed. Check CLI sign-in, model and network settings.");
    }
    if (result.structured_output !== undefined) return result.structured_output as T;
    if (typeof result.response === "string") return parseBrainJson<T>(result.response, language);
    break;
  }
  throw new BrainError("Antigravity (AGY) did not return a usable result. Retry or check your agy CLI version.");
}

/** Each AGY turn starts in its own empty sandbox. */
export class AntigravityBrain extends PromptBrain implements BotBrain, DraftingBrain {
  private readonly children = new Set<ChildProcess>();
  private readonly waiting: Array<() => void> = [];
  private running = 0;
  private disposed = false;

  constructor(private readonly options: BrainCliOptions & { model?: string } = {}) { super(options.language); }

  dispose(): void {
    this.disposed = true;
    for (const child of this.children) killTree(child);
    for (const wake of this.waiting.splice(0)) wake();
  }

  protected reviewRules(language?: Language): Promise<AutoModeRules> {
    return reviewRulesWithFallback({ ...this.options, language }, this.children, () => this.disposed);
  }

  protected async complete<T>(call: BrainCompletion): Promise<T> {
    this.checkDisposed();
    if (call.images?.length) {
      throw new BrainError("Antigravity (AGY) headless mode does not yet support image attachments. Remove the images or choose a provider that supports them; the model has not seen these images.");
    }
    while (!this.disposed && this.running >= Math.max(1, this.options.concurrency ?? 3)) {
      await new Promise<void>((wake) => this.waiting.push(wake));
    }
    this.checkDisposed();
    this.running++;
    let directory: string | undefined;
    try {
      const env = withLoopbackNoProxy(await loginEnvironment());
      this.checkDisposed();
      const executable = await findExecutable("agy", (home) => [
        join(home || homedir(), ".local", "bin"), join(home || homedir(), ".opencode", "bin"), join(home || homedir(), ".npm-global", "bin"),
      ]);
      this.checkDisposed();
      if (!executable) throw new BrainError("Antigravity CLI (agy) was not found. Install agy and sign in from a terminal, then retry (check your login shell PATH).");
      directory = await mkdtemp(join(tmpdir(), "moshi-antigravity-brain-"));
      const cwd = join(directory, "workspace");
      await mkdir(cwd, { mode: 0o700 });
      const schemaPath = join(directory, "schema.json");
      await writeFile(schemaPath, JSON.stringify(call.schema), { mode: 0o600 });
      const selection = resolveLaunchSelection("antigravity", { model: call.model ?? this.options.model, effort: call.effort });
      if (!selection.ok) throw new BrainError(selection.error);
      const { model, effort } = selection;
      const args = ["--input-format", "stream-json", "--output-format", "stream-json", "--json-schema", schemaPath,
        "--disable-slash-commands", "--mode", "plan", "--sandbox",
        ...(model ? ["--model", model] : []),
        ...(effort ? ["--effort", effort] : [])];
      // --print consumes a prompt argument. Stream mode keeps prompts on stdin.
      const input = `${JSON.stringify({ event: "user", message: { content: call.prompt } })}\n`;
      const output = await this.run(resolve(executable), args, input, cwd, env);
      return parseAntigravityResult<T>(output, call.language);
    } catch (error) {
      if (error instanceof BrainError) throw error;
      throw new BrainError("Antigravity (AGY) could not complete the request. Check CLI installation, sign-in and network settings.");
    } finally {
      try { if (directory) await rm(directory, { recursive: true, force: true }); } finally {
        this.running--;
        this.waiting.shift()?.();
      }
    }
  }

  private checkDisposed(): void {
    if (this.disposed) throw new BrainError("Antigravity (AGY) request cancelled: Moshi is shutting down.");
  }

  private run(executable: string, args: string[], input: string, cwd: string, env: NodeJS.ProcessEnv): Promise<string> {
    this.checkDisposed();
    const timeoutMs = this.options.timeoutMs ?? 240_000;
    return new Promise((resolve, reject) => {
      const child = spawn(executable, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: true });
      this.children.add(child);
      let output = "";
      let settled = false;
      let inputFailed = false;
      const finish = (error?: BrainError) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error); else resolve(output);
      };
      const fail = (message: string) => {
        if (settled) return;
        killTree(child);
        finish(new BrainError(message));
      };
      const timer = setTimeout(() => fail(`Antigravity (AGY) timed out after ${timeoutMs} ms. Check the network or choose another model.`), timeoutMs);
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        output += chunk;
        if (output.length > 2_000_000) fail("Antigravity (AGY) response exceeded the output limit.");
      });
      // Drain stderr without exposing private prompts, credentials or provider diagnostics.
      child.stderr.resume();
      child.on("error", () => finish(new BrainError("Antigravity CLI (agy) could not be started. Check installation and executable permissions.")));
      // An early CLI exit can break the pipe. Prefer the exit status when both occur.
      child.stdin.on("error", () => { inputFailed = true; });
      child.on("close", (code) => {
        this.children.delete(child);
        if (this.disposed) finish(new BrainError("Antigravity (AGY) request cancelled: Moshi is shutting down."));
        else if (code === 2) finish(new BrainError("Antigravity CLI (agy) rejected the invocation (exit code 2). Check stream-json support and your model and effort settings."));
        else if (code !== 0) finish(new BrainError(`Antigravity (AGY) exited with code ${code ?? "unknown"}. Check CLI sign-in, model and network settings.`));
        else if (inputFailed) finish(new BrainError("Antigravity (AGY) could not receive the prompt."));
        else finish();
      });
      child.stdin.end(input);
    });
  }
}
