import { describe, expect, it } from "vitest";
import { parseProjectContract } from "../main/project-contract/ProjectContractLoader";
import { projectContractSchema } from "./project-contract";

const project = { version: 1, name: "Example" };
const docker = {
  label: "Docker",
  provider: "docker",
  connection: "docker-exec",
  lifecycle: { create: "./create.sh", destroy: "./destroy.sh" },
};

describe("projectContractSchema", () => {
  it("reads named environments and optional hibernation from elo.yaml", () => {
    const contract = parseProjectContract(`version: 1
name: Example
environments:
  Docker.local:
    id: Docker.local
    label: Docker
    provider: docker
    connection: docker-exec
    default: true
    autoSuspendIdleMinutes: 15
    lifecycle:
      create:
        command: ./create.sh
        timeoutSeconds: 120
        envAllowlist: [DOCKER_HOST]
      destroy: ./destroy.sh
hibernation:
  enabled: true
  idleMinutes: 2000
`);
    expect(contract.environments?.["Docker.local"]).toEqual({
      ...docker, id: "Docker.local", default: true, autoSuspendIdleMinutes: 15,
      lifecycle: { ...docker.lifecycle, create: { command: "./create.sh", timeoutSeconds: 120, envAllowlist: ["DOCKER_HOST"] } },
    });
    expect(contract.hibernation).toEqual({ enabled: true, idleMinutes: 1440 });
    expect(parseProjectContract("version: 1\nname: Example\n")).toEqual(project);
    expect(projectContractSchema.parse({ ...project, hibernation: { idleMinutes: 0 } }).hibernation).toEqual({ idleMinutes: 1 });
  });

  it.each([
    { ["a".repeat(49)]: docker },
    { "invalid/id": docker },
    { docker: { ...docker, id: "wrong" } },
    { docker: { ...docker, provider: "unknown" } },
    { docker: { ...docker, connection: "unknown" } },
    { docker: { ...docker, autoSuspendIdleMinutes: 0 } },
    { docker: { ...docker, lifecycle: { destroy: "./destroy.sh" } } },
    { docker: { ...docker, lifecycle: { create: "./create.sh" } } },
    { docker: { ...docker, default: true }, second: { ...docker, default: true } },
  ])("rejects invalid environment recipes %j", (environments) => {
    expect(projectContractSchema.safeParse({ ...project, environments }).success).toBe(false);
  });

  it.each(["  ", "run\nmore", "run\tmore", "run\u0085more", { command: "run", timeoutSeconds: 0 },
    { command: "run", envAllowlist: ["TOKEN=value"] },
  ])("rejects invalid lifecycle commands %j", (create) => {
    const environments = { docker: { ...docker, lifecycle: { ...docker.lifecycle, create } } };
    expect(projectContractSchema.safeParse({ ...project, environments }).success).toBe(false);
  });

  it("accepts the version-1 contract and runtime custom agent IDs", () => {
    const contract = {
      ...project,
      description: "Example service",
      workspace: { setupCommands: ["npm ci"], defaultBranch: "main", worktreeCopyFiles: ["config/default.json"] },
      agents: { default: "example.custom", allowed: ["example.custom", "codex"], custom: ["example.custom"] },
      verify: { commands: ["npm test"], timeoutSeconds: 120 },
      sandbox: { mode: "workspace-write", network: "loopback", additionalReadPaths: ["vendor"], additionalWritePaths: ["build"] },
      mcp: {
        servers: {
          local: {
            transport: "stdio", command: "example-mcp",
            args: ["--token", "${MCP_TOKEN}", "Authorization: Bearer ${MCP_TOKEN}", " spaced "],
            env: { API_KEY: "${MCP_TOKEN}" },
          },
          http: { transport: "http", url: "http://localhost:3000/mcp", headers: { Authorization: "Bearer ${MCP_TOKEN}" } },
        },
      },
    };
    expect(projectContractSchema.parse(contract)).toEqual(contract);
  });

  it.each([
    { version: 2 },
    { version: "1" },
    { name: " " },
    { agents: { default: "codex", allowed: ["claude"] } },
    { agents: { custom: [{ id: "inline", command: "run" }] } },
    { workspace: { worktreeCopyFiles: ["../secret"] } },
    { workspace: { worktreeCopyFiles: ["C:\\secret"] } },
    { verify: { timeoutSeconds: 0 } },
    { verify: { timeoutSeconds: 5.5 } },
    { sandbox: { mode: "restricted" } },
    { sandbox: { network: "unlimited" } },
    { typo: true },
  ])("rejects invalid fields %j", (input) => {
    expect(projectContractSchema.safeParse({ ...project, ...input }).success).toBe(false);
  });

  it.each([
    "/", "/./", "/etc/..", "C:/", "c:\\", "C:\\work\\..", "\\\\server\\share\\",
    "\\\\.\\C:\\", "\\\\?\\UNC\\server\\share\\",
  ])("rejects filesystem root grant %j", (path) => {
    const result = projectContractSchema.safeParse({
      ...project, sandbox: { additionalReadPaths: [path], additionalWritePaths: [path] },
    });
    expect(result.error?.issues.map((issue) => issue.path)).toEqual([
      ["sandbox", "additionalReadPaths", 0], ["sandbox", "additionalWritePaths", 0],
    ]);
  });

  it.each([
    { transport: "stdio", command: "server", env: { FOO: "literal" } },
    { transport: "stdio", command: "server", env: { TOKEN: "$TOKEN" } },
    { transport: "stdio", command: "server", args: ["--api-key", "private-value"] },
    { transport: "stdio", command: "server", args: ["--token=short"] },
    { transport: "stdio", command: "server", args: ["sk-demoexample12345"] },
    { transport: "http", url: "https://user:literal@localhost/mcp" },
    { transport: "http", url: "https://localhost/mcp?auth=literal" },
    { transport: "http", url: "https://localhost/mcp", headers: { "X-Service": "literal" } },
    { transport: "http", url: "https://localhost/mcp", headers: { Authorization: "Bearer literal" } },
    { transport: "http", url: "https://localhost/mcp", headers: { Authorization: "Bearer ${TOKEN}literal" } },
  ])("rejects credential literals or unsafe MCP settings %j", (server) => {
    expect(projectContractSchema.safeParse({ ...project, mcp: { servers: { server } } }).success).toBe(false);
  });
});
