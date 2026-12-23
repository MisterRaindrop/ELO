import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findProjectContract, formatDefaultContract, loadProjectContract, parseProjectContract } from "./ProjectContractLoader";

const header = "version: 1\nname: Demo\n";

describe("ProjectContractLoader", () => {
  let root: string;
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "elo-contract-")); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it("discovers and loads the nearest contract from within a Git checkout", async () => {
    await writeFile(join(root, ".git"), "gitdir: /unused");
    const nested = join(root, "one", "two");
    await mkdir(nested, { recursive: true });
    const path = join(root, "elo.yaml");
    await writeFile(path, [
      "\uFEFF# Project settings",
      "version: 1 # contract revision",
      'name: "Demo #1"',
      "description: 'It''s a demo'",
      "workspace:",
      "  defaultBranch: main",
      "  setupCommands:",
      '    - "echo ready: yes"',
      "  worktreeCopyFiles: []",
      "agents:",
      "  default: codex",
      '  allowed: [codex, "example.custom"]',
      "mcp:",
      "  servers:",
      "    stdio-example:",
      "      transport: stdio",
      "      command: node",
      "      args: [server.js, --token, ${MCP_TOKEN}]",
      "      env:",
      "        MCP_TOKEN: ${MCP_TOKEN}",
      "    http-example:",
      "      transport: http",
      "      url: http://localhost:7070/mcp",
      "      headers:",
      '        Authorization: "Bearer ${MCP_TOKEN}"',
      "",
    ].join("\r\n"));
    expect(await findProjectContract(nested)).toBe(path);
    await expect(loadProjectContract(path)).resolves.toMatchObject({
      name: "Demo #1",
      description: "It's a demo",
      workspace: { setupCommands: ["echo ready: yes"], worktreeCopyFiles: [] },
      agents: { allowed: ["codex", "example.custom"] },
      mcp: { servers: { "stdio-example": { env: { MCP_TOKEN: "${MCP_TOKEN}" } } } },
    });
    await writeFile(join(root, "one", ".git"), "gitdir: /unused");
    expect(await findProjectContract(nested)).toBeUndefined();
  });

  it("round-trips the commented scaffold with quoted project names", () => {
    const name = 'Demo #1: "quoted"';
    const template = formatDefaultContract(name);
    expect(template).toContain("# Add your typecheck");
    expect(parseProjectContract(template)).toMatchObject({ version: 1, name, verify: { commands: [] } });
  });

  it.each([
    ["version: 2\nname: Demo\n", "1: version:"],
    [header + "verify:\n  timeoutSeconds: 0\n", "4: verify.timeoutSeconds:"],
    [header + "workspace:\n  setupComands: []\n", "4: workspace.setupComands: Unknown field."],
    [header + "workspace:\n\tsetupCommands: []\n", "4: Indent with spaces"],
    [header + "name: Duplicate\n", "3: Duplicate field name."],
    [header + "workspace: &anchor\n", "3: workspace: unsupported YAML syntax."],
    [header + "verify:\n  commands:\n    - 7\n", "5: verify.commands[0]:"],
    [header + "mcp:\n  servers:\n    bad:\n      transport: webhook\n", "6: mcp.servers.bad.transport:"],
  ])("reports the line and a useful explanation for invalid YAML or fields", (source, message) => {
    expect(() => parseProjectContract(source, "elo.yaml")).toThrow(`elo.yaml:${message}`);
  });

  it("points to an inline credential without echoing the credential", () => {
    const source = header + "mcp:\n  servers:\n    example:\n      transport: stdio\n      command: node\n      env:\n        AUTH: my-fake-secret-value\n";
    let message = "";
    try {
      parseProjectContract(source);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("9: mcp.servers.example.env.AUTH: Use an environment reference");
    expect(message).not.toContain("my-fake-secret-value");
  });

  it("fails on missing, non-file and oversized input", async () => {
    const path = join(root, "elo.yaml");
    await expect(loadProjectContract(path)).rejects.toThrow("Run 'elo init'");
    await expect(loadProjectContract(root)).rejects.toThrow("Expected a regular file");
    await writeFile(path, " ".repeat(256 * 1024 + 1));
    await expect(loadProjectContract(path)).rejects.toThrow("exceeds 256 KiB");
  });
});
