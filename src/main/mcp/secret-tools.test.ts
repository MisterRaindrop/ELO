import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SecretRequestService } from "../secrets/SecretRequestService";
import { MOSHI_MCP_READ_ONLY_TOOLS, MoshiMcpServer, type McpCaller } from "./MoshiMcpServer";
import type { MoshiLookup } from "./MoshiLookup";
import { MOSHI_SECRET_TOOLS } from "./secret-tools";

function createStubLookup(): MoshiLookup {
  return {
    listTasks: vi.fn(async () => ""),
    getTask: vi.fn(async () => ""),
    listConversations: vi.fn(async () => ""),
    readConversation: vi.fn(async () => ""),
    searchMessages: vi.fn(async () => ""),
    listExecutions: vi.fn(async () => ""),
    getExecution: vi.fn(async () => ""),
    listSessions: vi.fn(async () => ""),
    readSession: vi.fn(async () => ""),
    readAgentChat: vi.fn(async () => ""),
    tasksOverview: vi.fn(async () => ""),
    isConversationReadOnly: vi.fn(() => false),
  } as unknown as MoshiLookup;
}

describe("request_secret MCP tool integration", () => {
  const dirs: string[] = [];
  const servers: MoshiMcpServer[] = [];
  const services: SecretRequestService[] = [];

  function makeDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "elo-mcp-secret-"));
    dirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const server of servers.splice(0)) {
      await server.stop();
    }
    for (const svc of services.splice(0)) {
      svc.dispose();
    }
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function createServerWithSecrets() {
    const dataDirectory = makeDir();
    const secretService = new SecretRequestService({ dataDirectory });
    services.push(secretService);
    const onCall = vi.fn();
    const mcp = new MoshiMcpServer({
      lookup: createStubLookup(),
      stateFile: join(dataDirectory, "moshi-mcp.json"),
      keychain: {
        referenceForAgent: (agentId: string) => `keychain://com.moshihub.test/agent:${agentId}`,
        getSecret: async () => null,
        setSecret: async () => undefined,
      },
      onCall,
      secrets: secretService,
    });
    servers.push(mcp);
    return { mcp, secretService, onCall };
  }

  it("never adds request_secret to MOSHI_MCP_READ_ONLY_TOOLS, includes it in hostedToolScopes, and excludes kb-remote", async () => {
    expect(MOSHI_MCP_READ_ONLY_TOOLS.has("request_secret")).toBe(false);

    const { mcp } = createServerWithSecrets();
    expect(mcp.hostedToolScopes().has("request_secret")).toBe(true);

    const localTools = (await mcp.listToolsForCaller({
      label: "Local Agent",
      scopes: new Set(MOSHI_SECRET_TOOLS),
    })) as Array<{ name: string }>;
    expect(localTools.map((t) => t.name)).toEqual(["request_secret"]);

    const remoteTools = (await mcp.listToolsForCaller({
      label: "Remote KB",
      scope: "kb-remote",
      scopes: new Set(MOSHI_SECRET_TOOLS),
    })) as Array<{ name: string }>;
    expect(remoteTools).toEqual([]);
  });

  it("allows canAutoApprove for authorized local grants but denies kb-remote and revoked grants", async () => {
    const { mcp } = createServerWithSecrets();
    await mcp.start();

    const localGrant = mcp.grant({
      label: "Bot Agent",
      scopes: new Set(MOSHI_SECRET_TOOLS),
    })!;
    expect(MoshiMcpServer.canAutoApprove(localGrant, "request_secret", false)).toBe(true);

    localGrant.revoke();
    expect(MoshiMcpServer.canAutoApprove(localGrant, "request_secret", false)).toBe(false);

    const remoteGrant = mcp.grant({
      label: "Remote KB",
      scope: "kb-remote",
      scopes: new Set(MOSHI_SECRET_TOOLS),
    })!;
    expect(MoshiMcpServer.canAutoApprove(remoteGrant, "request_secret", false)).toBe(false);
  });

  it("delivers approved secret via 0600 file and NEVER leaks secret value in MCP output or onCall logs", async () => {
    const { mcp, secretService, onCall } = createServerWithSecrets();
    const caller: McpCaller = {
      label: "Claude Code",
      scopes: new Set(MOSHI_SECRET_TOOLS),
    };

    const secretValue = "ghp_verySecretTokenValue999";
    const rpcPromise = mcp.handleJsonRpc(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "request_secret",
          arguments: {
            name: "GITHUB_TOKEN",
            label: "GitHub Personal Access Token",
            reason: "Publish release tag",
            envVar: "GITHUB_TOKEN",
            ttlSeconds: 120,
          },
        },
      },
      caller,
    );

    await vi.waitFor(() => expect(secretService.list()).toHaveLength(1));
    const [pending] = secretService.list();
    await secretService.submit({ id: pending.id, value: secretValue });

    const response = (await rpcPromise) as {
      result: { isError?: boolean; content: Array<{ type: string; text: string }> };
    };
    expect(response.result.isError).toBeUndefined();
    const rawText = response.result.content[0].text;
    expect(rawText).not.toContain(secretValue);

    const parsed = JSON.parse(rawText) as {
      status: string;
      delivery: string;
      path: string;
      envVar: string;
      expiresAt: string;
      handle: string;
    };
    expect(parsed).toMatchObject({
      status: "granted",
      delivery: "file",
      envVar: "GITHUB_TOKEN",
    });
    expect(readFileSync(parsed.path, "utf8")).toBe(secretValue);

    // Audit callback only received metadata
    expect(onCall).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(onCall.mock.calls)).not.toContain(secretValue);
  });

  it("returns structured error payload when user denies request_secret", async () => {
    const { mcp, secretService } = createServerWithSecrets();
    const caller: McpCaller = {
      label: "Claude Code",
      scopes: new Set(MOSHI_SECRET_TOOLS),
    };

    const rpcPromise = mcp.handleJsonRpc(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "request_secret",
          arguments: { name: "AWS_SECRET" },
        },
      },
      caller,
    );

    await vi.waitFor(() => expect(secretService.list()).toHaveLength(1));
    secretService.cancel({ id: secretService.list()[0].id, reason: "Declined" });

    const response = (await rpcPromise) as {
      result: { isError?: boolean; content: Array<{ type: string; text: string }> };
    };
    expect(response.result.isError).toBe(true);
    expect(JSON.parse(response.result.content[0].text)).toEqual({
      status: "denied",
      reason: "Declined",
    });
  });
});
