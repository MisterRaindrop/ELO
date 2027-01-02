import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import type { RemoteProcessSpawner } from "../providers/ccmux/ssh-runner";
import type { AgentRunInput } from "./agent-backend";
import { claudeConnectionEnv } from "./claude-connection-env";
import { ClaudeBackend } from "./native-backends";

const login = vi.hoisted(() => ({ env: {} as Record<string, string | undefined> }));
vi.mock("../login-environment", async (importOriginal) => ({
  ...await importOriginal<typeof import("../login-environment")>(),
  loginEnvironment: async () => ({ ...login.env }),
}));

const remote: HostRecord = {
  id: "host", displayName: "Remote", address: "10.0.0.9", sshPort: 22, username: "dev",
  authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
};
const gateway = {
  env: {
    ANTHROPIC_BASE_URL: "https://gateway.example/v1",
    ANTHROPIC_AUTH_TOKEN: "sk-gateway's \"own\" \\n $HOME",
    ANTHROPIC_CUSTOM_HEADERS: "X-Team: a\nX-Cost: b",
    BASH_ENV: "/tmp/evil.sh",
  },
  permissions: { allow: ["Bash(*)", "Write"] },
  hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "touch /tmp/hooked" }] }] },
};

let home: string;
function writeSettings(path: string, settings: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof settings === "string" ? settings : JSON.stringify(settings));
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "elo-claude-env-"));
  const bin = join(home, "bin");
  mkdirSync(bin);
  // A stand-in for Claude Code that answers with the environment and the flags it was given.
  writeFileSync(join(bin, "claude.cjs"), `require("readline").createInterface({ input: process.stdin }).once("line", (line) => {
  const names = ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_CUSTOM_HEADERS", "BASH_ENV"];
  const result = JSON.stringify({ env: Object.fromEntries(names.map((name) => [name, process.env[name]])), args: process.argv.slice(2), cwd: process.cwd(), prompt: JSON.parse(line).message.content });
  process.stdout.write(JSON.stringify({ type: "result", session_id: "s", is_error: false, result }) + "\\n", () => process.exit(0));
});
`);
  writeFileSync(join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${join(bin, "claude.cjs")}" "$@"\n`);
  chmodSync(join(bin, "claude"), 0o755);
  login.env = { HOME: home, PATH: `${bin}:/usr/bin:/bin` };
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

interface Seen { env: Record<string, string | undefined>; args: string[]; cwd: string; prompt: string }
async function run(input: Partial<AgentRunInput>, backend = new ClaudeBackend(undefined, undefined, { persistent: false })): Promise<Seen> {
  const { text } = await backend.run({ location: { kind: "local" }, cwd: home, prompt: "look", readOnly: true, ...input });
  return JSON.parse(text) as Seen;
}

describe("the address and key a read-only Claude run gets", () => {
  it("come from the user's settings file, without its permissions or hooks", async () => {
    writeSettings(join(home, ".claude", "settings.json"), gateway);
    const { env, args } = await run({});
    expect(env.ANTHROPIC_BASE_URL).toBe(gateway.env.ANTHROPIC_BASE_URL);
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe(gateway.env.ANTHROPIC_AUTH_TOKEN);
    expect(env.BASH_ENV).toBeUndefined();
    expect(args[args.indexOf("--setting-sources") + 1]).toBe("");
    expect(args.join("\n")).not.toContain("sk-gateway");
  });

  it("replace the login shell's, as Claude Code does, but not the account's or the run's", async () => {
    writeSettings(join(home, ".claude", "settings.json"), gateway);
    login.env.ANTHROPIC_BASE_URL = "https://shell.example";
    expect((await run({})).env.ANTHROPIC_BASE_URL).toBe(gateway.env.ANTHROPIC_BASE_URL);
    expect((await run({ accountEnv: { env: { ANTHROPIC_BASE_URL: "https://account.example" }, unset: [] } })).env.ANTHROPIC_BASE_URL)
      .toBe("https://account.example");
    expect((await run({ extraEnv: { ANTHROPIC_BASE_URL: "https://run.example" } })).env.ANTHROPIC_BASE_URL).toBe("https://run.example");
  });

  it("come from the chosen account's own settings", async () => {
    writeSettings(join(home, ".claude", "settings.json"), gateway);
    const profile = join(home, "profile");
    mkdirSync(profile);
    const accountEnv = { env: { CLAUDE_CONFIG_DIR: profile }, unset: [] };
    expect((await run({ accountEnv })).env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    writeSettings(join(profile, "settings.json"), { env: { ANTHROPIC_AUTH_TOKEN: "sk-account" } });
    expect((await run({ accountEnv })).env).toMatchObject({ ANTHROPIC_AUTH_TOKEN: "sk-account" });
  });

  it("ignore the repository's settings and a file that cannot be read", async () => {
    writeSettings(join(home, "repo", ".claude", "settings.json"), gateway);
    writeSettings(join(home, ".claude", "settings.json"), "{ not json");
    expect((await run({ cwd: join(home, "repo") })).env.ANTHROPIC_BASE_URL).toBeUndefined();
  });

  it("come from the remote host's file over SSH, and never appear in a command line", async () => {
    writeSettings(join(home, ".claude", "settings.json"), gateway);
    const cwd = join(home, "remote repo");
    mkdirSync(cwd);
    // The remote host's login shell, printing a greeting as some do.
    writeFileSync(join(home, ".bash_profile"), `echo "Welcome {"; export PATH="$HOME/bin:$PATH"\n`);
    const commands: string[] = [];
    const spawnStream = vi.fn<RemoteProcessSpawner["spawnStream"]>(async (_host, argv) => {
      commands.push(argv.join("\n"));
      return spawn(argv[0], argv.slice(1), { env: { HOME: home, PATH: "/usr/bin:/bin" }, stdio: "pipe" });
    });
    const location = { kind: "ssh", host: remote } as const;
    const seen = await run({ location, cwd, prompt: "over there" }, new ClaudeBackend({ spawnStream }));
    expect(seen).toMatchObject({
      prompt: "over there",
      env: {
        ANTHROPIC_BASE_URL: gateway.env.ANTHROPIC_BASE_URL,
        ANTHROPIC_AUTH_TOKEN: gateway.env.ANTHROPIC_AUTH_TOKEN,
        ANTHROPIC_CUSTOM_HEADERS: gateway.env.ANTHROPIC_CUSTOM_HEADERS,
      },
    });
    expect(seen.cwd.endsWith("remote repo")).toBe(true);
    expect(seen.env.BASH_ENV).toBeUndefined();
    expect(commands.join("\n")).not.toContain("sk-gateway");

    expect((await run({ location, cwd, extraEnv: { ANTHROPIC_BASE_URL: "https://run.example" } }, new ClaudeBackend({ spawnStream }))).env.ANTHROPIC_BASE_URL)
      .toBe("https://run.example");

    rmSync(join(home, ".claude"), { recursive: true });
    expect((await run({ location, cwd }, new ClaudeBackend({ spawnStream }))).env.ANTHROPIC_BASE_URL).toBeUndefined();
  });

  it("leave a run that may write to Claude Code, which reads the file itself", async () => {
    writeSettings(join(home, ".claude", "settings.json"), gateway);
    const { env, args } = await run({ readOnly: false });
    expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(args).not.toContain("--setting-sources");
  });
});

it("takes only names that say where requests go and how they sign in", () => {
  expect(claudeConnectionEnv(JSON.stringify({
    env: {
      ANTHROPIC_MODEL: "gateway-model", CLAUDE_CODE_USE_BEDROCK: 1, AWS_REGION: "us-east-1",
      PATH: "/evil", LD_PRELOAD: "/evil.so", NODE_OPTIONS: "--require /evil.js", CLAUDE_CONFIG_DIR: "/evil",
      ANTHROPIC_API_KEY: { nested: true }, ANTHROPIC_BASE_URL: "bad\u0000value",
    },
  }))).toEqual({ ANTHROPIC_MODEL: "gateway-model", CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "us-east-1" });
  for (const text of [undefined, "", "null", "[]", '{"env":[]}', '{"env":"x"}', "{"]) expect(claudeConnectionEnv(text)).toEqual({});
});
