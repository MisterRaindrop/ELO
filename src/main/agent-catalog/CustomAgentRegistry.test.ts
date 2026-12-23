import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CustomAgentRegistry } from "./CustomAgentRegistry";

const cli = {
  id: "my-cli", displayName: "My CLI", protocol: "cli",
  command: "my-agent", args: ["--project", "a directory", ""],
  envKeys: ["MY_AGENT_TOKEN"], workingDirectory: { kind: "workspace" },
};
const acp = {
  id: "my-acp", displayName: "My ACP", protocol: "acp",
  command: "/opt/My Agents/acp", args: ["serve", "--stdio"],
  workingDirectory: { kind: "absolute", path: "/projects/demo" },
};
const api = {
  id: "my-api", displayName: "My API", protocol: "openai-compatible",
  baseUrl: "http://127.0.0.1:8080/v1", model: "org/model", apiKeyEnv: "LOCAL_API_KEY",
};

let directory: string;
let registry: CustomAgentRegistry;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "elo-custom-agents-"));
  registry = new CustomAgentRegistry({ dataDirectory: directory });
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe("CustomAgentRegistry", () => {
  it("adds, edits, persists and removes all three agent protocols", async () => {
    expect(await registry.list()).toEqual([]);
    expect(await registry.get("absent")).toBeUndefined();
    expect(await registry.remove("absent")).toBe(false);
    await expect(stat(registry.filePath)).rejects.toHaveProperty("code", "ENOENT");
    await Promise.all([registry.upsert(cli), registry.upsert(acp), registry.upsert(api)]);
    await registry.upsert({ ...acp, displayName: "Edited" });

    const reopened = new CustomAgentRegistry({ dataDirectory: directory });
    expect(await reopened.list()).toEqual([cli, { ...acp, displayName: "Edited" }, api]);
    expect(await reopened.get(api.id)).toEqual(api);
    expect(await registry.remove(cli.id)).toBe(true);
    expect(await reopened.get(cli.id)).toBeUndefined();
    expect(JSON.parse(await readFile(registry.filePath, "utf8"))).toEqual({
      version: 1, agents: [{ ...acp, displayName: "Edited" }, api],
    });
    if (process.platform !== "win32") expect((await stat(registry.filePath)).mode & 0o777).toBe(0o600);
  });

  it("sees declarative file updates at runtime and isolates returned values", async () => {
    await writeFile(registry.filePath, JSON.stringify({ version: 1, agents: [cli] }));
    const [agent] = await registry.list();
    agent.displayName = "Unsaved edit";
    expect(await registry.get(cli.id)).toEqual(cli);
    await writeFile(registry.filePath, JSON.stringify({ version: 1, agents: [api] }));
    expect(await registry.list()).toEqual([api]);
  });

  it("normalizes display names and empty argument lists and accepts supported cwd rules", () => {
    const windows = { ...acp, command: "C:\\Tools\\acp.exe", workingDirectory: { kind: "absolute", path: "D:\\projects\\demo" } };
    expect(registry.validate(windows)).toEqual({ ok: true, agent: windows });
    expect(registry.validate({ ...cli, displayName: "  My CLI ", workingDirectory: { kind: "home" }, args: undefined })).toMatchObject({
      ok: true, agent: { displayName: "My CLI", args: [], workingDirectory: { kind: "home" } },
    });
    expect(registry.validate({ ...cli, id: "a".repeat(48) })).toMatchObject({ ok: true });
  });

  it.each(["claude", "codex", "gemini", "cursor", "opencode", "antigravity", "qwen-code"])("rejects the built-in ID %s", (id) => {
    expect(registry.validate({ ...cli, id })).toMatchObject({ ok: false, error: expect.stringContaining("built-in") });
  });

  it.each([
    { ...cli, id: "a" },
    { ...cli, id: "a".repeat(49) },
    { ...cli, id: "My CLI" },
    { ...cli, id: "foo_bar" },
    { ...cli, displayName: " " },
    { ...cli, displayName: "x".repeat(81) },
    { ...cli, displayName: "a\nb" },
    { ...cli, protocol: "unsupported" },
    { ...cli, command: undefined },
    { ...cli, command: "agent --flag" },
    { ...cli, command: "./agent" },
    { ...acp, command: "/usr/bin/../agent" },
    { ...acp, args: [1] },
    { ...acp, args: ["\0"] },
    { ...cli, args: "serve --stdio" },
    { ...cli, envKeys: ["NAME=secret"] },
    { ...cli, envKeys: ["TOKEN", "TOKEN"] },
    { ...cli, env: { TOKEN: "secret" } },
    { ...cli, workingDirectory: { kind: "absolute", path: "~/project" } },
    { ...cli, workingDirectory: { kind: "absolute", path: "C:project" } },
    { ...cli, workingDirectory: { kind: "absolute", path: "/project/../cc" } },
    { ...cli, workingDirectory: { kind: "home", path: "/project" } },
    { ...api, baseUrl: "file:///v1" },
    { ...api, baseUrl: "https:example.com" },
    { ...api, baseUrl: "https://user:pass@example.com/v1" },
    { ...api, baseUrl: "https://example.com/v1?key=x" },
    { ...api, baseUrl: "https://example.com/v1#" },
    { ...api, model: "" },
    { ...api, apiKeyEnv: "123-KEY" },
    { ...api, command: "agent" },
    { ...api, workingDirectory: { kind: "home" } },
    null,
  ])("rejects invalid definitions (%j)", (input) => {
    expect(registry.validate(input)).toMatchObject({ ok: false, error: expect.any(String) });
  });

  it.each([
    "{",
    JSON.stringify({ version: 2, agents: [] }),
    JSON.stringify({ version: 1, agents: [cli, cli] }),
    JSON.stringify({ version: 1, agents: [{ ...cli, command: null }] }),
  ])("preserves unreadable or invalid storage during a write", async (invalid) => {
    await writeFile(registry.filePath, invalid);
    await expect(registry.upsert(api)).rejects.toThrow();
    expect(await readFile(registry.filePath, "utf8")).toBe(invalid);
    await rm(registry.filePath);
    await expect(registry.upsert(api)).resolves.toEqual(api);
  });
});
