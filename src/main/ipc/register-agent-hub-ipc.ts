import { z } from "zod";
import {
  agentHubChannels,
  type AgentHubActionResult,
  type AgentHubClientId,
  type AgentHubLocalSnapshot,
  type AgentHubStatusRequest,
  type CustomMcpDeleteRequest,
  type CustomMcpSyncRequest,
  type GlobalInstructionsConfig,
  type HostClientInstructionsMap,
  type InstructionPreviewResult,
  type InstructionsSaveRequest,
  type InstructionsSyncScopeRequest,
  type InstructionTargetRequest,
  type McpTargetActionRequest,
  type RemoteHostRequest,
  type RemoteMcpTargetActionRequest,
  type RemotePolicyUpdateRequest,
  type RemoteProvisionApplyRequest,
  type RemoteProvisionApplyResult,
  type RemoteProvisionPlan,
  type RemoteSkillActionRequest,
  type SkillActionRequest,
} from "../../shared/settings/agent-hub-channels";
import { skillHostIds, skillScope, validSkillScope } from "../agent-hub/managed-skill-store";
import { isManagedSkillSlug, isSkillSlug } from "../agent-hub/skill-catalog";
import { skillMarketplaceDeleteSchema, skillMarketplaceSaveSchema } from "../agent-hub/skill-marketplace-store";
import { skillDigest, skillHostId, skillOriginClient, skillOriginPath } from "../agent-hub/skill-receipt";
import { customSyncSchema, parseCustomMcpSave } from "../agent-hub/custom-mcp-store";
import type { AgentHubService } from "../agent-hub/agent-hub-service";

type HubService = Pick<
  AgentHubService,
  | "status"
  | "remoteReconnect"
  | "mcpDiagnose"
  | "customMcpList"
  | "customMcpSave"
  | "customMcpDelete"
  | "customMcpSync"
  | "mcpInstall"
  | "mcpUninstall"
  | "mcpInstallAll"
  | "skillInstall"
  | "skillUninstall"
  | "skillsSyncAll"
  | "skillsScan"
  | "skillAdopt"
  | "skillManagedUpdateConfig"
  | "skillManagedPull"
  | "skillManagedCheckUpdates"
  | "skillManagedDelete"
  | "skillDistribute"
  | "skillMarketplacesList"
  | "skillMarketplaceSave"
  | "skillMarketplaceDelete"
  | "remoteProbe"
  | "remoteEnable"
  | "remoteDisable"
  | "remoteUpdatePolicy"
  | "remoteMcpInstall"
  | "remoteMcpUninstall"
  | "instructionsGet"
  | "instructionsSave"
  | "instructionPreview"
  | "instructionApply"
  | "instructionRemove"
  | "instructionsSyncLocal"
  | "instructionsSyncScope"
  | "remoteSkillInstall"
  | "remoteSkillUninstall"
  | "remoteSkillsSyncAll"
  | "remoteProvisionPlan"
  | "remoteProvisionApply"
>;

const managedSlug = z.string().refine(isManagedSkillSlug);
const skillRequests = {
  skillsScan: z.strictObject({ includeRemotes: z.boolean().optional() }).optional(),
  skillAdopt: z.strictObject({
    hostId: skillHostId, originClient: skillOriginClient, originPath: skillOriginPath, slug: managedSlug.optional(),
    scope: skillScope.optional(), hostIds: skillHostIds.optional(), confirmRemote: z.boolean().optional(),
    expectedDigest: skillDigest.optional(), syncAfterAdopt: z.boolean().optional(),
  }).refine(validSkillScope),
  skillManagedUpdateConfig: z.strictObject({ slug: managedSlug, scope: skillScope, hostIds: skillHostIds.optional() }).refine(validSkillScope),
  skillManagedPull: z.strictObject({
    slug: managedSlug, from: skillHostId, confirmRemote: z.boolean().optional(), expectedDigest: skillDigest.optional(),
  }),
  skillManagedCheckUpdates: z.strictObject({ refreshMarketplaces: z.boolean().optional() }).optional(),
  skillManagedDelete: z.strictObject({ slug: managedSlug, uninstallTargets: z.boolean().optional() }),
  skillDistribute: z.strictObject({
    slug: z.string().refine(isSkillSlug).optional(), hostId: skillHostId.optional(), force: z.boolean().optional(),
  }).optional(),
};

function parseObject(input: unknown, label: string): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error(`Invalid ${label}`);
  }
  return input as Record<string, unknown>;
}

function parseHostId(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 200) {
    throw new Error("Invalid hostId");
  }
  return value.trim();
}

function parseClient(value: unknown): AgentHubClientId {
  if (value !== "claude" && value !== "codex" && value !== "agy") {
    throw new Error("Invalid MCP client");
  }
  return value;
}

function parseStatus(input: unknown): AgentHubStatusRequest | undefined {
  if (input === undefined) return;
  const { refreshRemotes } = parseObject(input, "status request");
  if (refreshRemotes === undefined) return {};
  if (typeof refreshRemotes !== "boolean") throw new Error("Invalid refreshRemotes");
  return { refreshRemotes };
}

function parseServerId(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 200) throw new Error("Invalid server ID");
  return value.trim();
}

function parseCustomDelete(input: unknown): CustomMcpDeleteRequest {
  const { id, uninstallTargets } = parseObject(input, "MCP delete request");
  if (uninstallTargets !== undefined && typeof uninstallTargets !== "boolean") throw new Error("Invalid uninstallTargets");
  return { id: parseServerId(id), uninstallTargets };
}

function parseCustomSync(input: unknown): CustomMcpSyncRequest | undefined {
  if (input === undefined) return;
  return customSyncSchema.parse(input);
}

function parseSlug(value: unknown): string {
  if (typeof value !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(value)) {
    throw new Error("Invalid skill slug");
  }
  return value;
}

function parseClientList(value: unknown, label: string): AgentHubClientId[] {
  if (!Array.isArray(value) || value.length > 10) {
    throw new Error(`Invalid ${label}`);
  }
  return [...new Set(value.map((entry) => parseClient(entry)))];
}

function parseSlugList(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length > 200) {
    throw new Error(`Invalid ${label}`);
  }
  return [...new Set(value.map((entry) => parseSlug(entry)))];
}

function parseMcpTargetRequest(input: unknown): McpTargetActionRequest {
  const record = parseObject(input, "MCP target request");
  if (typeof record.targetId !== "string" || !record.targetId.trim() || record.targetId.length > 200) {
    throw new Error("Invalid MCP targetId");
  }
  if (record.force !== undefined && typeof record.force !== "boolean") {
    throw new Error("Invalid force flag");
  }
  return { targetId: record.targetId.trim(), ...(record.force ? { force: true } : {}) };
}

function parseSkillRequest(input: unknown): SkillActionRequest {
  const record = parseObject(input, "skill request");
  const slug = parseSlug(record.slug);
  if (record.force !== undefined && typeof record.force !== "boolean") {
    throw new Error("Invalid force flag");
  }
  return { slug, ...(record.force ? { force: true } : {}) };
}

function parseRemoteHostRequest(input: unknown): RemoteHostRequest {
  const record = parseObject(input, "remote host request");
  return { hostId: parseHostId(record.hostId) };
}

function parseRemotePolicyRequest(input: unknown): RemotePolicyUpdateRequest {
  const record = parseObject(input, "remote policy request");
  const hostId = parseHostId(record.hostId);
  if (record.allowWrite !== undefined && typeof record.allowWrite !== "boolean") {
    throw new Error("Invalid allowWrite flag");
  }
  if (record.allowCrossHostRaw !== undefined && typeof record.allowCrossHostRaw !== "boolean") {
    throw new Error("Invalid allowCrossHostRaw flag");
  }
  return {
    hostId,
    ...(record.allowWrite !== undefined ? { allowWrite: record.allowWrite } : {}),
    ...(record.allowCrossHostRaw !== undefined ? { allowCrossHostRaw: record.allowCrossHostRaw } : {}),
  };
}

function parseRemoteMcpRequest(input: unknown): RemoteMcpTargetActionRequest {
  const record = parseObject(input, "remote MCP request");
  const hostId = parseHostId(record.hostId);
  const client = parseClient(record.client);
  if (record.force !== undefined && typeof record.force !== "boolean") {
    throw new Error("Invalid force flag");
  }
  return { hostId, client, ...(record.force ? { force: true } : {}) };
}

function parseRemoteSkillRequest(input: unknown): RemoteSkillActionRequest {
  const record = parseObject(input, "remote skill request");
  const hostId = parseHostId(record.hostId);
  const slug = parseSlug(record.slug);
  if (record.force !== undefined && typeof record.force !== "boolean") {
    throw new Error("Invalid force flag");
  }
  if (record.confirmKbEntry !== undefined && typeof record.confirmKbEntry !== "boolean") {
    throw new Error("Invalid confirmKbEntry flag");
  }
  if (record.expectedDigest !== undefined && (typeof record.expectedDigest !== "string" || !/^[0-9a-f]{16,128}$/iu.test(record.expectedDigest))) {
    throw new Error("Invalid expectedDigest");
  }
  return {
    hostId,
    slug,
    ...(record.force ? { force: true } : {}),
    ...(record.confirmKbEntry ? { confirmKbEntry: true } : {}),
    ...(record.expectedDigest ? { expectedDigest: record.expectedDigest } : {}),
  };
}

function parseStringRecord(value: unknown, label: string): Record<string, string> {
  const record = parseObject(value, label);
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (typeof entry !== "string") throw new Error(`Invalid ${label} entry`);
    out[key] = entry;
  }
  return out;
}

function parseHostClientMap(value: unknown): HostClientInstructionsMap {
  const outer = parseObject(value, "byHostClient");
  const out: HostClientInstructionsMap = {};
  for (const [hostKey, rawClients] of Object.entries(outer)) {
    const trimmedHost = hostKey.trim();
    if (!trimmedHost || trimmedHost.length > 160 || /[\u0000-\u001f\u007f]/u.test(trimmedHost)) {
      throw new Error("Invalid byHostClient host key");
    }
    const clientRecord = parseStringRecord(rawClients, "byHostClient entry");
    const parsedClients: Partial<Record<AgentHubClientId, string>> = {};
    for (const [clientKey, text] of Object.entries(clientRecord)) {
      parsedClients[parseClient(clientKey)] = text;
    }
    if (Object.keys(parsedClients).length > 0) {
      out[trimmedHost] = parsedClients;
    }
  }
  return out;
}

function parseInstructionsSaveRequest(input: unknown): InstructionsSaveRequest {
  const record = parseObject(input, "instructions save request");
  if (record.placement !== "top" && record.placement !== "bottom") {
    throw new Error("Invalid placement");
  }
  if (typeof record.common !== "string") {
    throw new Error("Invalid common instructions");
  }
  const byClient: Partial<Record<AgentHubClientId, string>> = {};
  if (record.byClient !== undefined) {
    const clientRecord = parseStringRecord(record.byClient, "byClient");
    for (const [key, value] of Object.entries(clientRecord)) {
      byClient[parseClient(key)] = value;
    }
  }
  const byHost = record.byHost !== undefined ? parseStringRecord(record.byHost, "byHost") : {};
  const byHostClient = record.byHostClient !== undefined ? parseHostClientMap(record.byHostClient) : undefined;
  return {
    placement: record.placement,
    common: record.common,
    byClient,
    byHost,
    ...(byHostClient !== undefined ? { byHostClient } : {}),
  };
}

function parseInstructionsSyncScopeRequest(input: unknown): InstructionsSyncScopeRequest {
  const record = parseObject(input, "instructions sync scope request");
  if (typeof record.scope !== "string" || !record.scope.trim() || record.scope.length > 160) {
    throw new Error("Invalid sync scope");
  }
  return { scope: record.scope.trim() };
}

function parseInstructionTargetRequest(input: unknown): InstructionTargetRequest {
  const record = parseObject(input, "instruction target request");
  const hostId = parseHostId(record.hostId);
  if (typeof record.targetId !== "string" || !record.targetId.trim() || record.targetId.length > 200) {
    throw new Error("Invalid instruction targetId");
  }
  if (record.force !== undefined && typeof record.force !== "boolean") {
    throw new Error("Invalid force flag");
  }
  return {
    hostId,
    targetId: record.targetId.trim(),
    ...(record.force ? { force: true } : {}),
  };
}

function parseRemoteProvisionApplyRequest(input: unknown): RemoteProvisionApplyRequest {
  const record = parseObject(input, "remote provision apply request");
  const hostId = parseHostId(record.hostId);
  if (typeof record.enableSharing !== "boolean") {
    throw new Error("Invalid enableSharing flag");
  }
  if (record.expectedTargetKey !== undefined && (typeof record.expectedTargetKey !== "string" || !record.expectedTargetKey.trim() || record.expectedTargetKey.length > 300)) {
    throw new Error("Invalid expectedTargetKey");
  }
  let expectedSkillDigests: Record<string, string> | undefined;
  if (record.expectedSkillDigests !== undefined) {
    const rawDigests = parseStringRecord(record.expectedSkillDigests, "expectedSkillDigests");
    expectedSkillDigests = {};
    for (const [slug, digest] of Object.entries(rawDigests)) {
      if (!/^[0-9a-f]{16,128}$/iu.test(digest)) throw new Error("Invalid expectedSkillDigests entry");
      expectedSkillDigests[parseSlug(slug)] = digest;
    }
  }
  return {
    hostId,
    ...(record.expectedTargetKey ? { expectedTargetKey: record.expectedTargetKey.trim() } : {}),
    enableSharing: record.enableSharing,
    mcpClients: parseClientList(record.mcpClients, "mcpClients"),
    ...(record.forceMcpClients !== undefined ? { forceMcpClients: parseClientList(record.forceMcpClients, "forceMcpClients") } : {}),
    skillSlugs: parseSlugList(record.skillSlugs, "skillSlugs"),
    ...(record.allowOutOfScopeSkillSlugs !== undefined ? {
      allowOutOfScopeSkillSlugs: parseSlugList(record.allowOutOfScopeSkillSlugs, "allowOutOfScopeSkillSlugs"),
    } : {}),
    ...(record.forceSkillSlugs !== undefined ? { forceSkillSlugs: parseSlugList(record.forceSkillSlugs, "forceSkillSlugs") } : {}),
    ...(record.confirmKbEntrySlugs !== undefined ? { confirmKbEntrySlugs: parseSlugList(record.confirmKbEntrySlugs, "confirmKbEntrySlugs") } : {}),
    ...(expectedSkillDigests ? { expectedSkillDigests } : {}),
    instructionClients: parseClientList(record.instructionClients, "instructionClients"),
    ...(record.forceInstructionClients !== undefined
      ? { forceInstructionClients: parseClientList(record.forceInstructionClients, "forceInstructionClients") }
      : {}),
  };
}

export function agentHubSettingsHandlers(getService: () => HubService | undefined) {
  const requireService = (): HubService => {
    const service = getService();
    if (!service) throw new Error("Agent hub service is not ready");
    return service;
  };

  return {
    [agentHubChannels.status]: (input?: unknown): Promise<AgentHubLocalSnapshot> => requireService().status(parseStatus(input)),
    [agentHubChannels.remoteReconnect]: (input: unknown) => requireService().remoteReconnect(parseRemoteHostRequest(input)),
    [agentHubChannels.mcpDiagnose]: () => requireService().mcpDiagnose(),
    [agentHubChannels.customMcpList]: () => requireService().customMcpList(),
    [agentHubChannels.customMcpSave]: (input: unknown) => requireService().customMcpSave(parseCustomMcpSave(input)),
    [agentHubChannels.customMcpDelete]: (input: unknown) => requireService().customMcpDelete(parseCustomDelete(input)),
    [agentHubChannels.customMcpSync]: (input?: unknown) => requireService().customMcpSync(parseCustomSync(input)),
    [agentHubChannels.mcpInstall]: (input: unknown): Promise<AgentHubActionResult> =>
      requireService().mcpInstall(parseMcpTargetRequest(input)),
    [agentHubChannels.mcpUninstall]: (input: unknown): Promise<AgentHubActionResult> =>
      requireService().mcpUninstall(parseMcpTargetRequest(input)),
    [agentHubChannels.mcpInstallAll]: (): Promise<AgentHubActionResult> => requireService().mcpInstallAll(),
    [agentHubChannels.skillInstall]: (input: unknown): Promise<AgentHubActionResult> =>
      requireService().skillInstall(parseSkillRequest(input)),
    [agentHubChannels.skillUninstall]: (input: unknown): Promise<AgentHubActionResult> =>
      requireService().skillUninstall(parseSkillRequest(input)),
    [agentHubChannels.skillsSyncAll]: (): Promise<AgentHubActionResult> => requireService().skillsSyncAll(),
    [agentHubChannels.skillsScan]: (input?: unknown) =>
      requireService().skillsScan(skillRequests.skillsScan.parse(input)),
    [agentHubChannels.skillAdopt]: (input: unknown) =>
      requireService().skillAdopt(skillRequests.skillAdopt.parse(input)),
    [agentHubChannels.skillManagedUpdateConfig]: (input: unknown) =>
      requireService().skillManagedUpdateConfig(skillRequests.skillManagedUpdateConfig.parse(input)),
    [agentHubChannels.skillManagedPull]: (input: unknown) =>
      requireService().skillManagedPull(skillRequests.skillManagedPull.parse(input)),
    [agentHubChannels.skillManagedCheckUpdates]: (input?: unknown) =>
      requireService().skillManagedCheckUpdates(skillRequests.skillManagedCheckUpdates.parse(input)),
    [agentHubChannels.skillManagedDelete]: (input: unknown) =>
      requireService().skillManagedDelete(skillRequests.skillManagedDelete.parse(input)),
    [agentHubChannels.skillDistribute]: (input?: unknown) =>
      requireService().skillDistribute(skillRequests.skillDistribute.parse(input)),
    [agentHubChannels.skillMarketplacesList]: (input?: unknown) => {
      z.strictObject({}).optional().parse(input);
      return requireService().skillMarketplacesList();
    },
    [agentHubChannels.skillMarketplaceSave]: (input: unknown) =>
      requireService().skillMarketplaceSave(skillMarketplaceSaveSchema.parse(input)),
    [agentHubChannels.skillMarketplaceDelete]: (input: unknown) =>
      requireService().skillMarketplaceDelete(skillMarketplaceDeleteSchema.parse(input)),
    [agentHubChannels.remoteProbe]: (input: unknown): Promise<AgentHubActionResult> =>
      requireService().remoteProbe(parseRemoteHostRequest(input)),
    [agentHubChannels.remoteEnable]: (input: unknown): Promise<AgentHubActionResult> =>
      requireService().remoteEnable(parseRemoteHostRequest(input)),
    [agentHubChannels.remoteDisable]: (input: unknown): Promise<AgentHubActionResult> =>
      requireService().remoteDisable(parseRemoteHostRequest(input)),
    [agentHubChannels.remoteUpdatePolicy]: (input: unknown): Promise<AgentHubActionResult> =>
      requireService().remoteUpdatePolicy(parseRemotePolicyRequest(input)),
    [agentHubChannels.remoteMcpInstall]: (input: unknown): Promise<AgentHubActionResult> =>
      requireService().remoteMcpInstall(parseRemoteMcpRequest(input)),
    [agentHubChannels.remoteMcpUninstall]: (input: unknown): Promise<AgentHubActionResult> =>
      requireService().remoteMcpUninstall(parseRemoteMcpRequest(input)),
    [agentHubChannels.instructionsGet]: (): Promise<GlobalInstructionsConfig> => requireService().instructionsGet(),
    [agentHubChannels.instructionsSave]: (input: unknown): Promise<AgentHubActionResult> =>
      requireService().instructionsSave(parseInstructionsSaveRequest(input)),
    [agentHubChannels.instructionPreview]: (input: unknown): Promise<InstructionPreviewResult> =>
      requireService().instructionPreview(parseInstructionTargetRequest(input)),
    [agentHubChannels.instructionApply]: (input: unknown): Promise<AgentHubActionResult> =>
      requireService().instructionApply(parseInstructionTargetRequest(input)),
    [agentHubChannels.instructionRemove]: (input: unknown): Promise<AgentHubActionResult> =>
      requireService().instructionRemove(parseInstructionTargetRequest(input)),
    [agentHubChannels.instructionsSyncLocal]: (): Promise<AgentHubActionResult> =>
      requireService().instructionsSyncLocal(),
    [agentHubChannels.instructionsSyncScope]: (input: unknown): Promise<AgentHubActionResult> =>
      requireService().instructionsSyncScope(parseInstructionsSyncScopeRequest(input)),
    [agentHubChannels.remoteSkillInstall]: (input: unknown): Promise<AgentHubActionResult> =>
      requireService().remoteSkillInstall(parseRemoteSkillRequest(input)),
    [agentHubChannels.remoteSkillUninstall]: (input: unknown): Promise<AgentHubActionResult> =>
      requireService().remoteSkillUninstall(parseRemoteSkillRequest(input)),
    [agentHubChannels.remoteSkillsSyncAll]: (input: unknown): Promise<AgentHubActionResult> =>
      requireService().remoteSkillsSyncAll(parseRemoteHostRequest(input)),
    [agentHubChannels.remoteProvisionPlan]: (input: unknown): Promise<RemoteProvisionPlan> =>
      requireService().remoteProvisionPlan(parseRemoteHostRequest(input)),
    [agentHubChannels.remoteProvisionApply]: (input: unknown): Promise<RemoteProvisionApplyResult> =>
      requireService().remoteProvisionApply(parseRemoteProvisionApplyRequest(input)),
  };
}
