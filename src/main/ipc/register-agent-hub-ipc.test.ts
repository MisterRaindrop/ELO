import { describe, expect, it, vi } from "vitest";
import {
  agentHubChannels,
  type AgentHubLocalSnapshot,
  type GlobalInstructionsConfig,
} from "../../shared/settings/agent-hub-channels";
import { agentHubSettingsHandlers } from "./register-agent-hub-ipc";

const sampleInstructions: GlobalInstructionsConfig = {
  schemaVersion: 1,
  placement: "bottom",
  common: "Prefer concise commits.",
  byClient: {},
  byHost: {},
};

const sampleSnapshot: AgentHubLocalSnapshot = {
  profile: "moshi-hub",
  localSocketReady: true,
  localSocketPath: "/tmp/mcp-local.sock",
  shimPath: "/Users/test/.moshi/bin/moshi-mcp-stdio",
  supported: true,
  mcpTargets: [],
  skills: [],
  hostedMcp: { running: true, url: "http://127.0.0.1:50000/mcp", configured: true, scope: "read-only", mayWrite: false },
  remoteHosts: [],
  instructions: sampleInstructions,
  localInstructions: [],
};

describe("agentHubSettingsHandlers", () => {
  it("validates Phase 2A/2B/2C requests and delegates cleanly to AgentHubService", async () => {
    const catalog = { servers: [], targets: [] };
    const service = {
      remoteReconnect: vi.fn(async () => ({ ok: true, snapshot: sampleSnapshot })),
      mcpDiagnose: vi.fn(async () => ({
        ok: true, checkedAt: new Date().toISOString(), localSocketReady: true, localSocketPath: "/tmp/mcp", tools: [], remotes: [],
      })),
      customMcpList: vi.fn(async () => catalog),
      customMcpSave: vi.fn(async () => ({ ok: true, catalog })),
      customMcpDelete: vi.fn(async () => ({ ok: true, catalog })),
      customMcpSync: vi.fn(async () => ({ ok: true, catalog })),
      status: vi.fn(async () => sampleSnapshot),
      mcpInstall: vi.fn(async () => ({ ok: true, snapshot: sampleSnapshot })),
      mcpUninstall: vi.fn(async () => ({ ok: true, snapshot: sampleSnapshot })),
      mcpInstallAll: vi.fn(async () => ({ ok: true, snapshot: sampleSnapshot })),
      skillInstall: vi.fn(async () => ({ ok: true, snapshot: sampleSnapshot })),
      skillUninstall: vi.fn(async () => ({ ok: true, snapshot: sampleSnapshot })),
      skillsScan: vi.fn(async () => ({ ok: true, snapshot: sampleSnapshot })),
      skillAdopt: vi.fn(async () => ({ ok: true, snapshot: sampleSnapshot })),
      skillManagedUpdateConfig: vi.fn(async () => ({ ok: true, snapshot: sampleSnapshot })),
      skillManagedPull: vi.fn(async () => ({ ok: true, snapshot: sampleSnapshot })),
      skillManagedCheckUpdates: vi.fn(async () => ({ ok: true, snapshot: sampleSnapshot })),
      skillManagedDelete: vi.fn(async () => ({ ok: true, snapshot: sampleSnapshot })),
      skillDistribute: vi.fn(async () => ({ ok: true, snapshot: sampleSnapshot })),
      skillMarketplacesList: vi.fn(async () => []),
      skillMarketplaceSave: vi.fn(async () => ({ ok: true, snapshot: sampleSnapshot, marketplaces: [] })),
      skillMarketplaceDelete: vi.fn(async () => ({ ok: true, snapshot: sampleSnapshot, marketplaces: [] })),
      skillsSyncAll: vi.fn(async () => ({ ok: true, snapshot: sampleSnapshot })),
      remoteProbe: vi.fn(async () => ({ ok: true, snapshot: sampleSnapshot })),
      remoteEnable: vi.fn(async () => ({ ok: true, snapshot: sampleSnapshot })),
      remoteDisable: vi.fn(async () => ({ ok: true, snapshot: sampleSnapshot })),
      remoteUpdatePolicy: vi.fn(async () => ({ ok: true, snapshot: sampleSnapshot })),
      remoteMcpInstall: vi.fn(async () => ({ ok: true, snapshot: sampleSnapshot })),
      remoteMcpUninstall: vi.fn(async () => ({ ok: true, snapshot: sampleSnapshot })),
      instructionsGet: vi.fn(async () => sampleInstructions),
      instructionsSave: vi.fn(async () => ({ ok: true, snapshot: sampleSnapshot })),
      instructionPreview: vi.fn(async () => ({ ok: true, composedBody: "Prefer concise commits." })),
      instructionApply: vi.fn(async () => ({ ok: true, snapshot: sampleSnapshot })),
      instructionRemove: vi.fn(async () => ({ ok: true, snapshot: sampleSnapshot })),
      instructionsSyncLocal: vi.fn(async () => ({ ok: true, snapshot: sampleSnapshot })),
      instructionsSyncScope: vi.fn(async () => ({ ok: true, snapshot: sampleSnapshot })),
      remoteSkillInstall: vi.fn(async () => ({ ok: true, snapshot: sampleSnapshot })),
      remoteSkillUninstall: vi.fn(async () => ({ ok: true, snapshot: sampleSnapshot })),
      remoteSkillsSyncAll: vi.fn(async () => ({ ok: true, snapshot: sampleSnapshot })),
      remoteProvisionPlan: vi.fn(async () => ({
        ok: true,
        hostId: "h1",
        hostName: "GPU",
        targetKey: "10.0.0.1:22:dev",
        connected: true,
        sharingEnabled: false,
        relayState: "disabled" as const,
        mcpTargets: [],
        skills: [],
        instructions: [],
        hasInstructionsContent: true,
      })),
      remoteProvisionApply: vi.fn(async () => ({ ok: true, items: [], snapshot: sampleSnapshot })),
    };
    const handlers = agentHubSettingsHandlers(() => service);

    await expect(handlers[agentHubChannels.status]()).resolves.toEqual(sampleSnapshot);
    expect(Object.keys(handlers).sort()).toEqual(Object.values(agentHubChannels).sort());
    await handlers[agentHubChannels.status]({ refreshRemotes: true });
    expect(service.status).toHaveBeenCalledWith({ refreshRemotes: true });
    expect(() => handlers[agentHubChannels.status]({ refreshRemotes: "no" })).toThrow();
    await handlers[agentHubChannels.remoteReconnect]({ hostId: " h1 " });
    expect(service.remoteReconnect).toHaveBeenCalledWith({ hostId: "h1" });
    await handlers[agentHubChannels.mcpDiagnose]();
    expect(service.mcpDiagnose).toHaveBeenCalledOnce();
    await expect(handlers[agentHubChannels.customMcpList]()).resolves.toEqual(catalog);
    const request = { name: "docs", transport: "stdio", command: "docs", enabled: true, scope: "local", clients: ["agy"] };
    await handlers[agentHubChannels.customMcpSave](request);
    expect(service.customMcpSave).toHaveBeenCalledWith(expect.objectContaining(request));
    expect(() => handlers[agentHubChannels.customMcpSave]({ ...request, name: "MOSHI" })).toThrow();
    await handlers[agentHubChannels.customMcpDelete]({ id: "a", uninstallTargets: true });
    expect(service.customMcpDelete).toHaveBeenCalledWith({ id: "a", uninstallTargets: true });
    const serverId = "12345678-1234-4567-8901-123456789abc";
    const scoped = { serverId, hostId: "local", client: "agy", force: true };
    for (const invalid of [{ id: serverId }, { serverId: "a" }, { serverId: "" }, { client: "gemini" },
      { force: true }, { ...scoped, client: undefined }, { ...scoped, hostId: " " }, { ...scoped, serverId: undefined }]) {
      expect(() => handlers[agentHubChannels.customMcpSync](invalid)).toThrow();
    }
    expect(service.customMcpSync).not.toHaveBeenCalled();
    await handlers[agentHubChannels.customMcpSync](scoped);
    expect(service.customMcpSync).toHaveBeenCalledWith(scoped);
    expect(() => handlers[agentHubChannels.customMcpSync]({ force: 1 })).toThrow();
    expect(() => handlers[agentHubChannels.customMcpDelete]({ id: "a", uninstallTargets: 1 })).toThrow();
    await handlers[agentHubChannels.remoteMcpInstall]({ hostId: "h1", client: "agy" });
    expect(service.remoteMcpInstall).toHaveBeenCalledWith({ hostId: "h1", client: "agy" });
    await handlers[agentHubChannels.mcpInstall]({ targetId: "claude:default", force: true });
    expect(service.mcpInstall).toHaveBeenCalledWith({ targetId: "claude:default", force: true });

    await handlers[agentHubChannels.skillInstall]({ slug: "kb-lookup" });
    expect(service.skillInstall).toHaveBeenCalledWith({ slug: "kb-lookup" });

    const adopt = {
      hostId: "h1", originClient: "claude-plugin", originPath: "/opt/plugin/skills/demo", expectedDigest: "a".repeat(64),
      scope: "selected", hostIds: ["local"], confirmRemote: true, syncAfterAdopt: true,
    };
    const valid = {
      skillsScan: { includeRemotes: true }, skillAdopt: adopt, skillManagedUpdateConfig: { slug: "demo", scope: "local" },
      skillManagedPull: { slug: "demo", from: "h1", confirmRemote: true, expectedDigest: "a".repeat(64) }, skillManagedCheckUpdates: { refreshMarketplaces: true },
      skillManagedDelete: { slug: "demo", uninstallTargets: true }, skillDistribute: { hostId: "h1", slug: "kb-lookup", force: true },
      skillMarketplaceSave: { id: "market", name: "market", kind: "github", source: "vendor/tools", enabled: false },
      skillMarketplaceDelete: { id: "market" },
    };
    for (const method of Object.keys(valid) as Array<keyof typeof valid>) {
      await handlers[agentHubChannels[method]](valid[method]);
      expect(service[method]).toHaveBeenCalledWith(valid[method]);
      expect(() => handlers[agentHubChannels[method]]({ ...valid[method], extra: true })).toThrow();
    }
    for (const invalid of [{ originPath: "/opt/../outside" }, { originPath: "relative" }, { originClient: "unknown" },
      { confirmRemote: 1 }, { expectedDigest: "abcd" }, { hostIds: [] }, { slug: "kb-reserved" }]) {
      expect(() => handlers[agentHubChannels.skillAdopt]({ ...adopt, ...invalid })).toThrow();
    }
    expect(() => handlers[agentHubChannels.skillsScan]({ includeRemotes: "yes" })).toThrow();
    expect(() => handlers[agentHubChannels.skillManagedUpdateConfig]({ slug: "demo", scope: "selected" })).toThrow();
    expect(() => handlers[agentHubChannels.skillManagedPull]({ slug: "demo", from: "" })).toThrow();
    expect(() => handlers[agentHubChannels.skillManagedCheckUpdates]({ refreshMarketplaces: 1 })).toThrow();
    expect(() => handlers[agentHubChannels.skillManagedDelete]({ slug: "../escape" })).toThrow();
    expect(() => handlers[agentHubChannels.skillDistribute]({ force: "true" })).toThrow();
    await expect(handlers[agentHubChannels.skillMarketplacesList]()).resolves.toEqual([]);
    expect(service.skillMarketplacesList).toHaveBeenCalledOnce();
    expect(() => handlers[agentHubChannels.skillMarketplacesList]({ extra: 1 })).toThrow();
    for (const invalid of [{ id: "../escape" }, { name: "" }, { kind: "unknown" }, { source: "file:///repo" }, { enabled: 1 }]) {
      expect(() => handlers[agentHubChannels.skillMarketplaceSave]({ ...valid.skillMarketplaceSave, ...invalid })).toThrow();
    }
    expect(() => handlers[agentHubChannels.skillMarketplaceDelete]({ id: " " })).toThrow();

    await handlers[agentHubChannels.remoteProbe]({ hostId: "h1" });
    expect(service.remoteProbe).toHaveBeenCalledWith({ hostId: "h1" });

    await handlers[agentHubChannels.remoteEnable]({ hostId: "h1" });
    expect(service.remoteEnable).toHaveBeenCalledWith({ hostId: "h1" });

    await handlers[agentHubChannels.remoteUpdatePolicy]({ hostId: "h1", allowWrite: true, allowCrossHostRaw: false });
    expect(service.remoteUpdatePolicy).toHaveBeenCalledWith({ hostId: "h1", allowWrite: true, allowCrossHostRaw: false });

    await handlers[agentHubChannels.remoteMcpInstall]({ hostId: "h1", client: "codex", force: true });
    expect(service.remoteMcpInstall).toHaveBeenCalledWith({ hostId: "h1", client: "codex", force: true });

    await expect(handlers[agentHubChannels.instructionsGet]()).resolves.toEqual(sampleInstructions);
    await handlers[agentHubChannels.instructionsSave]({
      placement: "top",
      common: "Hello",
      byClient: { claude: "Use tools" },
      byHost: { local: "Mac only" },
      byHostClient: { h1: { codex: "Host codex" } },
    });
    expect(service.instructionsSave).toHaveBeenCalledWith({
      placement: "top",
      common: "Hello",
      byClient: { claude: "Use tools" },
      byHost: { local: "Mac only" },
      byHostClient: { h1: { codex: "Host codex" } },
    });

    await handlers[agentHubChannels.instructionsSyncScope]({ scope: "global" });
    expect(service.instructionsSyncScope).toHaveBeenCalledWith({ scope: "global" });

    await handlers[agentHubChannels.instructionApply]({ hostId: "local", targetId: "local:claude:default", force: true });
    expect(service.instructionApply).toHaveBeenCalledWith({ hostId: "local", targetId: "local:claude:default", force: true });

    await handlers[agentHubChannels.remoteSkillInstall]({ hostId: "h1", slug: "kb-lookup", confirmKbEntry: true });
    expect(service.remoteSkillInstall).toHaveBeenCalledWith({ hostId: "h1", slug: "kb-lookup", confirmKbEntry: true });

    await handlers[agentHubChannels.remoteProvisionApply]({
      hostId: "h1",
      enableSharing: true,
      mcpClients: ["claude", "claude"],
      skillSlugs: ["kb-lookup"],
      allowOutOfScopeSkillSlugs: ["local-demo"],
      confirmKbEntrySlugs: ["custom-deploy"],
      instructionClients: ["codex"],
    });
    expect(service.remoteProvisionApply).toHaveBeenCalledWith({
      hostId: "h1",
      enableSharing: true,
      mcpClients: ["claude"],
      skillSlugs: ["kb-lookup"],
      allowOutOfScopeSkillSlugs: ["local-demo"],
      confirmKbEntrySlugs: ["custom-deploy"],
      instructionClients: ["codex"],
    });

    expect(() => handlers[agentHubChannels.mcpInstall]({ targetId: "" })).toThrow(/Invalid MCP targetId/);
    expect(() => handlers[agentHubChannels.skillInstall]({ slug: "../escape" })).toThrow(/Invalid skill slug/);
    expect(() => handlers[agentHubChannels.skillUninstall]({ slug: "kb-lookup", force: "yes" })).toThrow(/Invalid force/);
    expect(() => handlers[agentHubChannels.remoteEnable]({ hostId: "" })).toThrow(/Invalid hostId/);
    expect(() => handlers[agentHubChannels.remoteUpdatePolicy]({ hostId: "h1", allowWrite: "yes" })).toThrow(/Invalid allowWrite/);
    expect(() => handlers[agentHubChannels.remoteMcpInstall]({ hostId: "h1", client: "gemini" })).toThrow(/Invalid MCP client/);
    expect(() => handlers[agentHubChannels.instructionsSave]({ placement: "middle", common: "x" })).toThrow(/Invalid placement/);
    expect(() => handlers[agentHubChannels.instructionsSyncScope]({ scope: "" })).toThrow(/Invalid sync scope/);
    expect(() => handlers[agentHubChannels.instructionApply]({ hostId: "local", targetId: "" })).toThrow(/Invalid instruction targetId/);
    expect(() => handlers[agentHubChannels.remoteSkillInstall]({ hostId: "h1", slug: "kb-lookup", confirmKbEntry: "yes" })).toThrow(/Invalid confirmKbEntry/);
    expect(() => handlers[agentHubChannels.remoteProvisionApply]({ hostId: "h1", enableSharing: "yes", mcpClients: [], skillSlugs: [], instructionClients: [] })).toThrow(/Invalid enableSharing/);
  });

  it("throws when service is not initialized", () => {
    const handlers = agentHubSettingsHandlers(() => undefined);
    expect(() => handlers[agentHubChannels.status]()).toThrow(/not ready/);
  });
});
