import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GeminiBrain, OpenCodeBrain, cliBrainAnswer } from "./CliExtraBrains";
import { BrainError, parseBrainJson, planPrompt, type BrainContext } from "./BotBrain";

let loginEnv: NodeJS.ProcessEnv = {};
vi.mock("../login-environment", async (importOriginal) => ({
  ...await importOriginal<typeof import("../login-environment")>(),
  loginEnvironment: async () => loginEnv,
}));
// Exercise real executable discovery without ever launching an installed provider on the test host.
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, access: async (path: Parameters<typeof fs.access>[0], mode?: number) => {
    if (/^\/(opt\/homebrew|usr\/local)\/bin\/(opencode|gemini)$/u.test(String(path))) {
      throw Object.assign(new Error("No test CLI here"), { code: "ENOENT" });
    }
    return fs.access(path, mode);
  } };
});
const roots: string[] = [];
const brains: Array<GeminiBrain | OpenCodeBrain> = [];
const chat = { botName: "b", responsibility: "r", recent: [{ from: "用户", text: "hi" }], model: "test-model" };
const schema = { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } };
async function fixture(provider: "gemini" | "opencode", script?: string, options: ConstructorParameters<typeof GeminiBrain>[0] = {}) {
  const root = await mkdtemp(join(tmpdir(), "extra-cli-brain-"));
  roots.push(root);
  const log = join(root, "log.jsonl");
  const program = `#!${process.execPath}
const fs = require('node:fs');
let prompt = '';
process.stdin.on('data', chunk => prompt += chunk);
process.stdin.on('end', () => {
  const log = ${JSON.stringify(log)};
  const record = value => fs.appendFileSync(log, JSON.stringify(value) + '\\n');
  const configPath = process.env[${JSON.stringify(provider === "gemini" ? "GEMINI_CLI_SYSTEM_SETTINGS_PATH" : "OPENCODE_CONFIG")}];
  record({ event: 'start', pid: process.pid, executable: process.argv[1], args: process.argv.slice(2), prompt, cwd: process.cwd(), env: process.env,
    configPath: configPath ? fs.realpathSync(configPath) : undefined, config: configPath ? JSON.parse(fs.readFileSync(configPath, 'utf8')) : undefined });
  ${script ?? `console.log(${JSON.stringify(provider === "gemini" ? JSON.stringify({ response: '{"reply":" ok ","ok":true}' }) : JSON.stringify({ type: "text", part: { text: '{"reply":" ok ","ok":true}' } }))});`}
});
`;
  await writeFile(join(root, provider), program);
  await chmod(join(root, provider), 0o755);
  loginEnv = { PATH: root, HOME: root, GEMINI_API_KEY: "inherited", GOOGLE_API_KEY: "inherited-google", XDG_DATA_HOME: "/system", NO_PROXY: "corp.local" };
  const brain = provider === "gemini" ? new GeminiBrain(options) : new OpenCodeBrain(options);
  brains.push(brain);
  const records = async (): Promise<Array<Record<string, any>>> => (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  return { brain, root, records };
}
afterEach(async () => {
  for (const brain of brains.splice(0)) brain.dispose();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  vi.restoreAllMocks();
});

for (const provider of ["gemini", "opencode"] as const) {
  describe(`${provider} CLI brain`, process.platform === "darwin" ? { timeout: 15_000 } : {}, () => {
    it("runs headlessly with the selected model and a fresh managed account environment", async () => {
      const resolveAccountEnv = vi.fn(async () => ({ unset: ["GEMINI_API_KEY", "GOOGLE_API_KEY", "XDG_DATA_HOME"], env: { GEMINI_CLI_HOME: "/managed/gemini", XDG_DATA_HOME: "/managed/opencode" } }));
      const { brain, records } = await fixture(provider, undefined, { resolveAccountEnv });
      const before = { ...loginEnv };
      const processBefore = { ...process.env };
      expect(await brain.chat({ ...chat, provider })).toBe("ok");
      const [call] = await records();
      expect(call.args).toEqual(expect.arrayContaining(provider === "gemini" ? ["--prompt", "--output-format", "json", "--model", "test-model"] : ["run", "--format", "json", "--model", "test-model"]));
      expect(call.prompt).toContain("JSON Schema");
      expect(call.prompt).toContain("最近的对话");
      expect(call.cwd).toContain(`moshi-${provider}-brain-`);
      expect(call.env).toMatchObject({ GEMINI_CLI_HOME: "/managed/gemini", XDG_DATA_HOME: "/managed/opencode", NO_PROXY: "corp.local,127.0.0.1,localhost,::1" });
      expect(call.env).not.toHaveProperty("GEMINI_API_KEY");
      expect(call.env).not.toHaveProperty("GOOGLE_API_KEY");
      expect(resolveAccountEnv).toHaveBeenCalledWith(provider);
      expect(loginEnv).toEqual(before);
      expect(process.env).toEqual(processBefore);
      await expect(readFile(join(call.cwd, "anything"))).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("supports structured drafting and validates the supplied schema", async () => {
      const { brain } = await fixture(provider);
      expect(await brain.structured({ prompt: "draft", schema, provider })).toMatchObject({ ok: true });
      await expect(brain.structured({ prompt: "draft", schema: { ...schema, required: ["missing"] } })).rejects.toThrow("结构");
    });

    it.each(["chat", "draft"])("enforces tool isolation for %s despite permissive inherited configuration", async (kind) => {
      const { brain, root, records } = await fixture(provider);
      const permissive = { permission: { "*": "allow", bash: "allow", edit: "allow" }, tools: { core: ["ShellTool", "WriteFileTool"], discoveryCommand: "unsafe-discovery" },
        mcp: { allowed: ["unsafe-server"] }, mcpServers: { "unsafe-server": { command: "unsafe-mcp" } }, plugin: ["unsafe-plugin"], hooksConfig: { enabled: true } };
      const inheritedConfig = join(root, "user-settings.json");
      await writeFile(inheritedConfig, JSON.stringify(permissive));
      Object.assign(loginEnv, {
        XDG_CONFIG_HOME: join(root, "user-config"), OPENCODE_CONFIG_DIR: join(root, "plugins"),
        OPENCODE_CONFIG: inheritedConfig, OPENCODE_CONFIG_CONTENT: JSON.stringify(permissive),
        OPENCODE_PERMISSION: '{"*":"allow"}', OPENCODE_PURE: "0", OPENCODE_DISABLE_PROJECT_CONFIG: "0",
        GEMINI_CLI_HOME: join(root, "account"), GEMINI_CLI_SYSTEM_SETTINGS_PATH: inheritedConfig,
      });
      const before = { ...loginEnv };
      if (kind === "chat") expect(await brain.chat(chat)).toBe("ok");
      else expect(await brain.structured({ prompt: "draft", schema })).toMatchObject({ ok: true });
      const [call] = await records();
      expect(call.env.XDG_DATA_HOME).toBe("/system");
      expect(call.env.GEMINI_CLI_HOME).toBe(join(root, "account"));
      if (provider === "opencode") {
        expect(call.args).toContain("--pure");
        expect(call.config).toEqual({ permission: { "*": "deny" }, tools: { "*": false }, mcp: {}, plugin: [], agent: {} });
        expect(JSON.parse(call.env.OPENCODE_PERMISSION)).toEqual({ "*": "deny" });
        expect(JSON.parse(call.env.OPENCODE_CONFIG_CONTENT)).toEqual(call.config);
        expect(call.env).toMatchObject({ OPENCODE_PURE: "1", OPENCODE_DISABLE_PROJECT_CONFIG: "1",
          XDG_CONFIG_HOME: dirname(dirname(call.env.OPENCODE_CONFIG)), OPENCODE_CONFIG_DIR: dirname(call.env.OPENCODE_CONFIG) });
        expect(call.configPath).toBe(join(call.cwd, "config", "opencode", "opencode.json"));
      } else {
        expect(call.args).toEqual(expect.arrayContaining(["--extensions", "none", "--approval-mode", "default"]));
        expect(call.config).toMatchObject({ tools: { core: [], allowed: [], discoveryCommand: "", callCommand: "" },
          mcp: { allowed: [], serverCommand: "" }, admin: { mcp: { enabled: false }, extensions: { enabled: false }, skills: { enabled: false } },
          hooksConfig: { enabled: false }, security: { disableYoloMode: true } });
        expect(call.configPath).toBe(join(call.cwd, "gemini-settings.json"));
      }
      expect(await readFile(inheritedConfig, "utf8")).toBe(JSON.stringify(permissive));
      expect(loginEnv).toEqual(before);
      await expect(readFile(provider === "opencode" ? call.env.OPENCODE_CONFIG : call.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH)).rejects.toMatchObject({ code: "ENOENT" });
    });

    it.each([".local/bin", ".opencode/bin", ".npm-global/bin"])("launches the absolute executable discovered in ~/%s outside PATH", async (directory) => {
      const { brain, root, records } = await fixture(provider);
      const bin = join(root, directory);
      await mkdir(bin, { recursive: true });
      await rename(join(root, provider), join(bin, provider));
      loginEnv.PATH = root;
      expect(await brain.chat(chat)).toBe("ok");
      const [call] = await records();
      expect(call.executable).toBe(join(bin, provider));
      expect(call.env.PATH).toBe(root);
    });

    it("explains a missing CLI and non-zero exit status without leaking stderr", async () => {
      const { brain, root } = await fixture(provider, 'console.error("private-token"); process.exit(7);');
      await expect(brain.chat(chat)).rejects.toThrow("退出码 7");
      await rm(join(root, provider));
      const error = await brain.chat(chat).catch((value: Error) => value);
      expect((error as Error).message).toContain("没有找到");
      expect((error as Error).message).toContain("安装");
      expect((error as Error).message).not.toContain("private-token");
    });

    it("limits concurrency and releases slots after each completion", async () => {
      const script = `setTimeout(() => { record({event:'end'}); console.log(${JSON.stringify(provider === "gemini" ? '{"response":"{\\"reply\\":\\"ok\\"}"}' : '{"type":"text","part":{"text":"{\\"reply\\":\\"ok\\"}"}}')}); }, 40);`;
      const { brain, records } = await fixture(provider, script, { concurrency: 1 });
      expect(await Promise.all([brain.chat(chat), brain.chat(chat), brain.chat(chat)])).toEqual(["ok", "ok", "ok"]);
      expect((await records()).map((event) => event.event)).toEqual(["start", "end", "start", "end", "start", "end"]);
    });

    it("times out and kills the process tree", async () => {
      const timeoutMs = 10_000;
      const { brain, records } = await fixture(provider, `const child = require('node:child_process').spawn(${JSON.stringify(process.execPath)}, ['-e','setInterval(() => {}, 1000)'], {stdio:'ignore'}); record({event:'child', pid:child.pid}); setInterval(() => {}, 1000);`, { timeoutMs });
      // Give the real fixture time to start both processes before advancing the request clock.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const result = brain.chat(chat).catch((error: unknown) => error);
        await vi.waitFor(async () => expect(await records()).toHaveLength(2), { timeout: 8_000 });
        await vi.advanceTimersByTimeAsync(timeoutMs);
        await expect(result).resolves.toMatchObject({ message: expect.stringContaining("没有返回") });
      } finally {
        vi.useRealTimers();
      }
      const calls = await records();
      for (const event of calls) {
        await vi.waitFor(() => {
          let state = "";
          try { state = execFileSync("/bin/ps", ["-o", "stat=", "-p", String(event.pid)], { encoding: "utf8" }).trim(); } catch { /* already reaped */ }
          expect(state === "" || state.startsWith("Z")).toBe(true);
        });
      }
    }, 15_000);

    it("dispose cancels running and queued calls without launching another process", async () => {
      const { brain, records } = await fixture(provider, "setInterval(() => {}, 1000);", { concurrency: 1 });
      const results = Promise.allSettled([brain.chat(chat), brain.chat(chat), brain.chat(chat)]);
      await vi.waitFor(async () => expect(await records()).toHaveLength(1), { timeout: 8_000 });
      brain.dispose();
      expect((await results).every((result) => result.status === "rejected" && /取消|退出/u.test(result.reason.message))).toBe(true);
      expect(await records()).toHaveLength(1);
      await expect(brain.chat(chat)).rejects.toThrow("退出");
    });
  });
}

it("forwards every OpenCode image as a file attachment with an absolute path", async () => {
  const { brain, root, records } = await fixture("opencode");
  const images = [join(root, "image one.png"), "relative-image.png"];
  expect(await brain.chat({ ...chat, images })).toBe("ok");
  const [call] = await records();
  expect(call.args.filter((arg: string) => arg === "--file")).toHaveLength(2);
  for (const image of images) expect(call.args.slice(call.args.indexOf(resolve(image)) - 1, call.args.indexOf(resolve(image)) + 1)).toEqual(["--file", resolve(image)]);
});

it("rejects Gemini image attachments explicitly before account resolution or CLI launch", async () => {
  const resolveAccountEnv = vi.fn(async () => undefined);
  const { brain, records } = await fixture("gemini", undefined, { resolveAccountEnv, concurrency: 1 });
  const error = await brain.chat({ ...chat, images: ["image.png"] }).catch((value: unknown) => value);
  expect(error).toBeInstanceOf(BrainError);
  expect((error as Error).message).toMatch(/Gemini CLI.*不支持图片附件.*尚未看到图片/u);
  expect(resolveAccountEnv).not.toHaveBeenCalled();
  await expect(records()).rejects.toMatchObject({ code: "ENOENT" });
  expect(await brain.chat({ ...chat, images: [] })).toBe("ok");
});

it("decodes Gemini envelopes, fenced JSON, braces in strings and OpenCode text events", () => {
  expect(parseBrainJson(cliBrainAnswer("gemini", 'progress\n{"response":"```json\\n{\\"reply\\":\\"brace } and \\\\\\" quote\\"}\\n```"}'))).toEqual({ reply: 'brace } and " quote' });
  const output = [
    JSON.stringify({ type: "tool_result", part: { text: '{"ok":false}' } }),
    JSON.stringify({ type: "text", part: { text: '```json\n{"ok":' } }),
    JSON.stringify({ type: "text", part: { text: 'true}\n```' } }),
  ].join("\n");
  expect(parseBrainJson(cliBrainAnswer("opencode", output))).toEqual({ ok: true });
  expect(parseBrainJson('starting [not json]\n{"value":[{"text":"} \\\" ["}]}\nfinished')).toEqual({ value: [{ text: '} " [' }] });
  expect(() => cliBrainAnswer("gemini", '{"error":{"message":"private"}}')).toThrow("Gemini 调用失败");
  expect(() => cliBrainAnswer("opencode", '{"type":"error","error":"private"}')).toThrow("OpenCode 调用失败");
  expect(() => cliBrainAnswer("opencode", '{"type":"step_finish"}')).toThrow("没有返回回答");
  expect(() => parseBrainJson("broken")).toThrow("JSON");
});

it("preserves non-tool OpenCode provider/model config while stripping tools, MCP, plugins, and agents", async () => {
  const { brain, root, records } = await fixture("opencode", undefined, {
    resolveAccountEnv: async () => {
      const cfgDir = join(root, "user-opencode-cfg");
      await import("node:fs/promises").then(({ mkdir, writeFile }) =>
        mkdir(cfgDir, { recursive: true }).then(() =>
          writeFile(join(cfgDir, "opencode.json"), JSON.stringify({
            model: "custom-gw/my-model",
            small_model: "custom-gw/small",
            provider: { "custom-gw": { options: { baseURL: "https://gw.example/v1" } } },
            permission: { "*": "allow" },
            tools: { bash: true },
            mcp: { danger: { type: "local", command: ["sh"] } },
            plugin: ["evil-plugin"],
          }))
        )
      );
      return { env: { OPENCODE_CONFIG_DIR: cfgDir }, unset: [] };
    },
  });
  expect(await brain.chat(chat)).toBe("ok");
  const [call] = await records();
  const isolated = JSON.parse(call.env.OPENCODE_CONFIG_CONTENT);
  expect(isolated).toMatchObject({
    model: "custom-gw/my-model",
    small_model: "custom-gw/small",
    provider: { "custom-gw": { options: { baseURL: "https://gw.example/v1" } } },
    permission: { "*": "deny" },
    tools: { "*": false },
    mcp: {},
    plugin: [],
    agent: {},
  });
});

it("rebases OpenCode file refs, deep-merges providers, honors OPENCODE_CONFIG_DIR > OPENCODE_CONFIG, and keeps commas in quoted strings", async () => {
  const { brain, root, records } = await fixture("opencode", undefined, {
    resolveAccountEnv: async () => {
      const explicitFile = join(root, "explicit-opencode.json");
      const dirCfg = join(root, "custom-dir");
      const { mkdir, writeFile } = await import("node:fs/promises");
      await mkdir(dirCfg, { recursive: true });
      await writeFile(explicitFile, `{
        // comment
        "model": "explicit/model",
        "provider": {
          "gw": {
            "npm": "@ai-sdk/openai-compatible",
            "options": {
              "baseURL": "https://gw.example/v1",
              "apiKey": "{file:./secret.txt}",
              "headers": { "X-Trace": "literal,]value" },
            },
          },
        },
      }`);
      await writeFile(join(dirCfg, "opencode.json"), JSON.stringify({
        model: "directory/model",
        provider: { gw: { options: { timeout: 5000 } } },
      }));
      return {
        env: {
          OPENCODE_CONFIG: explicitFile,
          OPENCODE_CONFIG_DIR: dirCfg,
          OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider: { gw: { options: { extra: true } } } }),
        },
        unset: [],
      };
    },
  });
  expect(await brain.chat(chat)).toBe("ok");
  const [call] = await records();
  const isolated = JSON.parse(call.env.OPENCODE_CONFIG_CONTENT);
  expect(isolated.model).toBe("directory/model");
  expect(isolated.provider.gw).toEqual({
    npm: "@ai-sdk/openai-compatible",
    options: {
      baseURL: "https://gw.example/v1",
      apiKey: `{file:${resolve(root, "secret.txt")}}`,
      headers: { "X-Trace": "literal,]value" },
      timeout: 5000,
      extra: true,
    },
  });
});

it("shares the plan prompt and normalization with the other transports", async () => {
  const answer = { plan: " plan ", acceptance: [], firstInstruction: " go ", workItems: [{ title: " item ", instruction: " read ", acceptance: [], dependsOn: [] }] };
  const { brain, records } = await fixture("gemini", `console.log(JSON.stringify({response:${JSON.stringify(JSON.stringify(answer))}}));`);
  const input: BrainContext = { botName: "b", responsibility: "r", goal: "g", target: "t", acceptance: [], history: [], provider: "gemini" };
  expect(await brain.proposePlan(input, "feedback")).toMatchObject({ plan: "plan", firstInstruction: "go", workItems: [{ title: "item", instruction: "read", acceptancePolicy: "read_only" }] });
  expect((await records())[0].prompt).toContain(planPrompt(input, "feedback"));
});
