import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AntigravityBrain } from "./AntigravityBrain";
import { BrainError } from "./BotBrain";

let loginEnv: NodeJS.ProcessEnv = {};
vi.mock("../login-environment", async (importOriginal) => ({
  ...await importOriginal<typeof import("../login-environment")>(),
  loginEnvironment: async () => loginEnv,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, access: async (file: Parameters<typeof fs.access>[0], mode?: number) => {
    // Never fall through to a real authenticated CLI on the test machine.
    if (!loginEnv.HOME || !String(file).startsWith(`${loginEnv.HOME}/`)) throw new Error("Outside fixture");
    return fs.access(file, mode);
  } };
});

const roots: string[] = [];
const brains: AntigravityBrain[] = [];
const chat = { botName: "b", responsibility: "r", recent: [{ from: "用户", text: "hello" }] };
const schema = { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } };
interface CallRecord {
  event: string; pid: number; args: string[]; executable: string; cwd: string; directory: string; files: string[];
  env: NodeJS.ProcessEnv; schema: object; schemaPath: string; prompt: string;
}

function successfulResult(answer: object): string {
  return `emitResult(${JSON.stringify({ status: "SUCCESS", response: JSON.stringify(answer), structured_output: answer })});`;
}

async function fixture(
  script = successfulResult({ reply: "ok" }),
  options: ConstructorParameters<typeof AntigravityBrain>[0] = {},
  beforeInput = "",
) {
  const root = await mkdtemp(join(tmpdir(), "antigravity-brain-test-"));
  roots.push(root);
  const log = join(root, "calls.jsonl");
  await writeFile(join(root, "agy"), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const flagValue = flag => args[args.indexOf(flag) + 1];
if (args.includes('--print') && flagValue('--print') === '--output-format') {
  console.error('Error: --print took "--output-format" as its prompt');
  process.exit(2);
}
if (flagValue('--input-format') !== 'stream-json' || flagValue('--output-format') !== 'stream-json' ||
    args.some(arg => arg === '--print' || arg.startsWith('--print='))) {
  console.error('Expected stream-json flags without a print prompt');
  process.exit(2);
}
${beforeInput}
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => input += chunk);
process.stdin.on('end', () => {
  const lines = input.split('\\n');
  if (lines.length !== 2 || lines[1] !== '') process.exit(2);
  const event = JSON.parse(lines[0]);
  if (event.event !== 'user' || typeof event.message?.content !== 'string') process.exit(2);
  const prompt = event.message.content;
  const record = value => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(value) + '\\n');
  const schemaPath = flagValue('--json-schema');
  record({event:'start', pid:process.pid, args, executable:process.argv[1], cwd:process.cwd(),
    directory:fs.realpathSync(require('node:path').dirname(schemaPath)), files:fs.readdirSync(process.cwd()),
    env:process.env, prompt, schemaPath, schema:JSON.parse(fs.readFileSync(schemaPath, 'utf8'))});
  const emitResult = result => console.log(JSON.stringify({event:'result', result}));
  ${script}
});
`);
  await chmod(join(root, "agy"), 0o755);
  loginEnv = { HOME: root, PATH: root, HTTP_PROXY: "http://proxy.invalid", NO_PROXY: "internal", no_proxy: "service" };
  const brain = new AntigravityBrain(options);
  brains.push(brain);
  return { root, brain, records: async (): Promise<CallRecord[]> => (await readFile(log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) };
}

afterEach(async () => {
  for (const brain of brains.splice(0)) brain.dispose();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe("AntigravityBrain", process.platform === "darwin" ? { timeout: 15_000 } : {}, () => {
  it("runs a non-interactive, isolated native AGY turn with stdin and a schema file", async () => {
    const { brain, records } = await fixture();
    const before = { ...loginEnv };
    const parentProxy = process.env.NO_PROXY;
    expect(await brain.chat({ ...chat, model: "gemini-4-neon-high", effort: "xhigh" })).toBe("ok");
    const [call] = await records();
    expect(call!.args).toEqual(["--input-format", "stream-json", "--output-format", "stream-json", "--json-schema", call!.schemaPath,
      "--disable-slash-commands", "--mode", "plan", "--sandbox", "--model", "gemini-4-neon-high"]);
    expect(call!.files).toEqual([]);
    expect(dirname(call!.cwd)).toBe(call!.directory);
    expect(call!.schema).toMatchObject({ required: ["reply"], properties: { reply: { type: "string" } } });
    expect(call!.prompt).toContain("hello");
    expect(call!.env).toMatchObject({ HTTP_PROXY: "http://proxy.invalid", NO_PROXY: "internal,127.0.0.1,localhost,::1", no_proxy: "service,127.0.0.1,localhost,::1" });
    expect(loginEnv).toEqual(before);
    expect(process.env.NO_PROXY).toBe(parentProxy);
    await expect(readFile(call!.schemaPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("sends a dash-prefixed, multiline prompt verbatim in one stdin event", async () => {
    const { brain, records } = await fixture(successfulResult({ ok: true }));
    const prompt = '--output-format json\n"引号", \\ and $HOME';
    expect(await brain.structured({ prompt, schema })).toEqual({ ok: true });
    const [call] = await records();
    expect(call!.prompt).toBe(prompt);
    expect(call!.args.join(" ")).not.toContain(prompt);
  });

  it.each([".local/bin", ".opencode/bin", ".npm-global/bin"])("finds agy in ~/%s for Finder launches", async (directory) => {
    const { brain, root, records } = await fixture();
    const executable = join(root, directory, "agy");
    await mkdir(dirname(executable), { recursive: true });
    await rename(join(root, "agy"), executable);
    expect(await brain.chat(chat)).toBe("ok");
    expect((await records())[0]!.executable).toBe(executable);
  });

  it.each(["low", "medium", "high", "xhigh", "max"] as const)("forwards supported effort %s", async (effort) => {
    const { brain, records } = await fixture();
    await brain.chat({ ...chat, effort });
    expect((await records())[0]!.args.slice(-2)).toEqual(["--effort", effort]);
  });

  it.each([
    ["gemini-4-neon-xhigh", ["--model", "gemini-4-neon-xhigh"]],
    ["gemini-pro-orchestrator-neon", ["--model", "gemini-pro-orchestrator-neon"]],
    ["gemini-4-neon", ["--model", "gemini-4-neon", "--effort", "high"]],
  ] as const)("launches %s with compatible flags", async (model, flags) => {
    const { brain, records } = await fixture(undefined, { model });
    await brain.chat({ ...chat, effort: "high" });
    const { args } = (await records())[0]!;
    expect(args.slice(args.indexOf("--sandbox") + 1)).toEqual(flags);
  });

  it("omits auto/unspecified effort and supports constructor and per-call models", async () => {
    const { brain, records } = await fixture(undefined, { model: "default-model" });
    await brain.chat({ ...chat, effort: "auto" });
    await brain.chat({ ...chat, model: "override-model" });
    const calls = await records();
    expect(calls[0]!.args.slice(-2)).toEqual(["--model", "default-model"]);
    expect(calls[1]!.args.slice(-2)).toEqual(["--model", "override-model"]);
    expect(calls.every((call) => !call.args.includes("--effort"))).toBe(true);
  });

  it("reads structured_output from the final result event after progress events", async () => {
    const { brain } = await fixture(`
console.log('progress...');
console.log(JSON.stringify({event:'init', init:{}}));
console.log(JSON.stringify({event:'step_update', step_update:{text_delta:'{"ok":false}'}}));
emitResult({status:'SUCCESS', response:'{"ok":false}', structured_output:{ok:true}});`);
    expect(await brain.structured({ prompt: "hi", schema })).toEqual({ ok: true });
  });

  it("parses the result response when structured_output is absent", async () => {
    const { brain } = await fixture(`emitResult({status:'SUCCESS', response:'{"ok":true}'});`);
    expect(await brain.structured({ prompt: "hi", schema })).toEqual({ ok: true });
  });

  it("preserves schema fields named result, response or text", async () => {
    const answer = { result: "a", response: "b", text: "c" };
    const { brain } = await fixture(successfulResult(answer));
    expect(await brain.structured({ prompt: "hi", schema: { type: "object", required: ["result", "response", "text"], properties: { result: { type: "string" }, response: { type: "string" }, text: { type: "string" } } } })).toEqual(answer);
  });

  it.each([
    'console.log(JSON.stringify({event:"step_update", step_update:{text_delta:"private-output"}}));',
    'emitResult({status:"SUCCESS", response:"not-json"});',
    successfulResult({ ok: "wrong-type" }),
  ])("rejects missing, malformed or schema-incompatible results", async (script) => {
    const { brain } = await fixture(script);
    await expect(brain.structured({ prompt: "hi", schema })).rejects.toBeInstanceOf(BrainError);
  });

  it("rejects images before starting AGY instead of silently dropping them", async () => {
    const { brain, records } = await fixture();
    await expect(brain.chat({ ...chat, images: ["/tmp/image.png"] })).rejects.toThrow("does not yet support image attachments");
    expect(await records()).toEqual([]);
    expect(await brain.chat(chat)).toBe("ok");
  });

  it("reports missing executables, provider errors and exit codes without leaking private output", async () => {
    const { brain, root } = await fixture('console.error("private-token", prompt); process.exit(7);');
    await expect(brain.structured({ prompt: "private-prompt", schema })).rejects.toHaveProperty(
      "message",
      "Antigravity (AGY) exited with code 7. Check CLI sign-in, model and network settings.",
    );
    await rm(join(root, "agy"));
    await expect(brain.chat(chat)).rejects.toThrow("was not found");
    const failed = await fixture('emitResult({status:"ERROR", error:"private-token", response:prompt});');
    const error = await failed.brain.structured({ prompt: "private-prompt", schema }).catch((error: Error) => error);
    expect(error).toBeInstanceOf(BrainError);
    expect(String(error)).not.toContain("private-token");
    expect(String(error)).not.toContain("private-prompt");
  });

  it("reports an early exit code 2 even if the CLI closes stdin during a large write", async () => {
    const { brain } = await fixture(undefined, {}, 'console.error("private-token"); process.exit(2);');
    const prompt = "private-prompt".repeat(80_000);
    const error = await brain.structured({ prompt, schema }).catch((error: Error) => error);
    expect(error).toBeInstanceOf(BrainError);
    expect(String(error)).toContain("exit code 2");
    expect(String(error)).not.toContain("private-token");
    expect(String(error)).not.toContain("private-prompt");
  });

  it("limits concurrency and releases slots after successful completions", async () => {
    const { brain, records } = await fixture(`setTimeout(() => { record({event:"end"}); ${successfulResult({ reply: "ok" })} }, 35);`, { concurrency: 1 });
    expect(await Promise.all([brain.chat(chat), brain.chat(chat), brain.chat(chat)])).toEqual(["ok", "ok", "ok"]);
    expect((await records()).map((event) => event.event)).toEqual(["start", "end", "start", "end", "start", "end"]);
  });

  it("releases slots after failure and removes per-call temporary files", async () => {
    const { brain, records } = await fixture('console.log("invalid-json");', { concurrency: 1 });
    const results = await Promise.allSettled([brain.chat(chat), brain.chat(chat)]);
    expect(results.every((result) => result.status === "rejected")).toBe(true);
    const calls = await records();
    expect(calls).toHaveLength(2);
    expect(calls[0]!.cwd).not.toBe(calls[1]!.cwd);
    for (const call of calls) await expect(readFile(call.schemaPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["timeout", "dispose"] as const)("kills child process trees on %s and cancels queued work on disposal", async (mode) => {
    const timeoutMs = 10_000;
    const { brain, records } = await fixture(`
const helper = require('node:child_process').spawn(${JSON.stringify(process.execPath)}, ['-e','setInterval(() => {}, 1000)'], {stdio:'ignore'});
record({event:'child', pid:helper.pid}); setInterval(() => {}, 1000);`, { timeoutMs, concurrency: 1 });
    if (mode === "timeout") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const results = Promise.allSettled(mode === "timeout" ? [brain.chat(chat)] : [brain.chat(chat), brain.chat(chat), brain.chat(chat)]);
      await vi.waitFor(async () => expect(await records()).toHaveLength(2), { timeout: 8_000 });
      if (mode === "timeout") await vi.advanceTimersByTimeAsync(timeoutMs);
      else brain.dispose();
      for (const result of await results) {
        expect(result.status).toBe("rejected");
        if (result.status === "rejected") expect(result.reason.message).toMatch(mode === "timeout" ? /timed out/u : /cancelled/u);
      }
    } finally {
      if (mode === "timeout") vi.useRealTimers();
    }
    const calls = await records();
    expect(calls).toHaveLength(2);
    for (const { pid } of calls) await vi.waitFor(() => {
      let state = "";
      try { state = execFileSync("/bin/ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { /* reaped */ }
      expect(!state || state.startsWith("Z")).toBe(true);
    });
    if (mode === "dispose") await expect(brain.chat(chat)).rejects.toThrow("shutting down");
  }, 15_000);
});
