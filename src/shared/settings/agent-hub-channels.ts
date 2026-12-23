import type { McpPublicStatus } from "./agent-access-channels";

/** Settings IPC channels for Phase 2A Agent Environment & Distribution (local). */
export const agentHubChannels = {
  /** Returns full local snapshot (MCP client install states, local Unix socket, skills, hosted HTTP status). */
  status: "agent-hub:status",
  /** Installs or updates managed stdio MCP config for a specific local client+account target. */
  mcpInstall: "agent-hub:mcp-install",
  /** Removes Moshi's managed MCP entry for a specific local client+account target. */
  mcpUninstall: "agent-hub:mcp-uninstall",
  /** Installs managed stdio MCP across all ready (non-conflict) default local clients in one click. */
  mcpInstallAll: "agent-hub:mcp-install-all",
  /** Installs or updates a single skill (aligned with Orca ~/.agents/skills + Claude symlink). */
  skillInstall: "agent-hub:skill-install",
  /** Removes a managed skill (strictly verified against receipt). */
  skillUninstall: "agent-hub:skill-uninstall",
  /** Installs/updates all eligible non-conflicting skills on this Mac in one click. */
  skillsSyncAll: "agent-hub:skills-sync-all",
  /** Read-only precheck on a remote Linux host (OS/arch/glibc/daemon/CLIs). */
  remoteProbe: "agent-hub:remote-probe",
  /** Enables remote knowledge-base MCP sharing for a remote host (deploying relay-only daemon on tmux hosts if needed). */
  remoteEnable: "agent-hub:remote-enable",
  /** Disables and immediately revokes remote knowledge-base MCP sharing for a remote host. */
  remoteDisable: "agent-hub:remote-disable",
  /** Updates remote host sharing policy (allowWrite / allowCrossHostRaw) and refreshes remote tools cache. */
  remoteUpdatePolicy: "agent-hub:remote-update-policy",
  /** Installs or updates managed stdio MCP config on a remote host for a specific CLI (claude / codex). */
  remoteMcpInstall: "agent-hub:remote-mcp-install",
  /** Removes Moshi's managed MCP entry from a remote host for a specific CLI. */
  remoteMcpUninstall: "agent-hub:remote-mcp-uninstall",
  /** Reads the single-source user-level global instructions configuration. */
  instructionsGet: "agent-hub:instructions-get",
  /** Saves the single-source user-level global instructions configuration (`common`/`byClient`/`byHost`/`placement`). */
  instructionsSave: "agent-hub:instructions-save",
  /** Previews the composed managed fence block and drift comparison for a local or remote instruction target. */
  instructionPreview: "agent-hub:instruction-preview",
  /** Applies or updates Moshi's managed fence block on a local or remote instruction target. */
  instructionApply: "agent-hub:instruction-apply",
  /** Removes Moshi's managed fence block from a local or remote instruction target, leaving user content untouched. */
  instructionRemove: "agent-hub:instruction-remove",
  /** Applies Moshi's managed fence block across all ready (non-conflicting) default local instruction targets. */
  instructionsSyncLocal: "agent-hub:instructions-sync-local",
  /** Applies Moshi's managed fence block across a scope (`global`, `local`, or a specific remote `hostId`). */
  instructionsSyncScope: "agent-hub:instructions-sync-scope",
  /** Installs or updates a single skill on a remote Linux host via verified tar.gz transfer. */
  remoteSkillInstall: "agent-hub:remote-skill-install",
  /** Removes a managed skill from a remote Linux host (verified against remote receipt). */
  remoteSkillUninstall: "agent-hub:remote-skill-uninstall",
  /** Syncs all eligible built-in non-conflicting skills onto a remote Linux host. */
  remoteSkillsSyncAll: "agent-hub:remote-skills-sync-all",
  /** Step 1 & 2 of New-Host 3-Step Provisioning: strictly read-only inspection of relay/MCP/Skills/Instructions. */
  remoteProvisionPlan: "agent-hub:remote-provision-plan",
  /** Step 3 of New-Host 3-Step Provisioning: executes only user-checked items and returns itemized receipts. */
  remoteProvisionApply: "agent-hub:remote-provision-apply",
  /** Reconnects the MCP relay bridge for an already-enabled remote host. */
  remoteReconnect: "agent-hub:remote-reconnect",
  /** Runs live diagnostics for ELO MCP (local socket, exposed tools, and per-remote relay ping/latency). */
  mcpDiagnose: "agent-hub:mcp-diagnose",
  /** Lists managed third-party MCP server definitions and their per-host/per-CLI sync states. */
  customMcpList: "agent-hub:custom-mcp-list",
  /** Creates or updates a managed third-party MCP server (secret env/header values stored in Keychain). */
  customMcpSave: "agent-hub:custom-mcp-save",
  /** Deletes a managed third-party MCP server (optionally removing managed entries from CLI configs). */
  customMcpDelete: "agent-hub:custom-mcp-delete",
  /** Syncs one or all managed third-party MCP servers across target hosts and CLIs. */
  customMcpSync: "agent-hub:custom-mcp-sync",
  /** Scans local Mac and online remote hosts for unmanaged skills across Claude, Codex, Antigravity, and marketplaces. */
  skillsScan: "agent-hub:skills-scan",
  /** Imports a discovered skill (from local, remote host, or plugin marketplace) into ELO's central managed skills hub. */
  skillAdopt: "agent-hub:skill-adopt",
  /** Updates distribution scope / target hosts for a central managed skill. */
  skillManagedUpdateConfig: "agent-hub:skill-managed-update-config",
  /** Pulls latest content of a managed skill back into the central hub from its upstream or a specific host. */
  skillManagedPull: "agent-hub:skill-managed-pull",
  /** Checks upstream marketplaces, lockfiles, and source directories for newer versions of managed skills. */
  skillManagedCheckUpdates: "agent-hub:skill-managed-check-updates",
  /** Deletes a managed skill from ELO's central hub (optionally uninstalling managed copies from hosts). */
  skillManagedDelete: "agent-hub:skill-managed-delete",
  /** Distributes or updates one or all managed/builtin skills across local and target remote hosts. */
  skillDistribute: "agent-hub:skill-distribute",
  /** Lists known & user-added skill marketplaces (Claude known_marketplaces + ELO custom markets). */
  skillMarketplacesList: "agent-hub:skill-marketplaces-list",
  /** Adds, updates, or toggles enablement for a skill marketplace. */
  skillMarketplaceSave: "agent-hub:skill-marketplace-save",
  /** Removes a user-added skill marketplace. */
  skillMarketplaceDelete: "agent-hub:skill-marketplace-delete",
} as const;

export const agentHubInvokeChannels: readonly string[] = Object.values(agentHubChannels);

export const AGENT_HUB_CLIENTS = ["claude", "codex", "agy"] as const;
export type AgentHubClientId = (typeof AGENT_HUB_CLIENTS)[number];

export type McpConfigInstallState =
  | "installed"
  | "outdated"
  | "other_profile"
  | "conflict"
  | "not_installed"
  | "cli_missing"
  | "parse_error";

export interface LocalMcpTargetStatus {
  /** Stable key, e.g. `claude:default`, `codex:default`, `claude:acct-123`. */
  targetId: string;
  client: AgentHubClientId;
  /** True for the OS default `~/.claude.json` / `~/.codex/config.toml`; false for managed provider accounts. */
  isDefaultAccount: boolean;
  accountId?: string;
  accountLabel: string;
  configPath: string;
  cliInstalled: boolean;
  state: McpConfigInstallState;
  /** Profile currently referenced when `state === "other_profile"`. */
  detectedProfile?: string;
  /** Short human-readable summary of an existing entry (never includes secret tokens). */
  existingSummary?: string;
  /** Diagnostic message for `parse_error` or `conflict`. */
  detail?: string;
}

export type SkillSyncState =
  | "installed"
  | "update_available"
  | "modified"
  | "conflict"
  | "not_installed";

export type SkillOriginClient =
  | "claude"
  | "codex"
  | "agy"
  | "agents"
  | "claude-plugin"
  | "codex-plugin"
  | "agy-plugin"
  | "manual";

export interface SkillUpstreamInfo {
  originHostId: "local" | string;
  originHostName: string;
  originClient: SkillOriginClient;
  originPath: string;
  /** Marketplace name when sourced from a CLI plugin marketplace (e.g. "cc-skills-marketplace"). */
  marketplace?: string;
  /** Full plugin identifier when sourced from a plugin (e.g. "finish-mr@cc-skills-marketplace"). */
  pluginId?: string;
  /** Recorded version at last pull/adopt (e.g. "1.4.1"). */
  version?: string;
  /** Recorded git commit SHA when available. */
  gitCommitSha?: string;
  /** Recorded skills.sh / lockfile source identifier when available. */
  lockSource?: string;
  /** True when the upstream source has a newer version or changed content digest. */
  upstreamUpdateAvailable?: boolean;
  /** Latest detected upstream version, if newer. */
  latestUpstreamVersion?: string;
  /** Latest detected upstream content digest, if different. */
  latestUpstreamDigest?: string;
}

export type SkillAssetSource =
  | { kind: "builtin"; pluginKey: string }
  | { kind: "kb-entry"; entryId: string }
  | { kind: "managed"; upstream: SkillUpstreamInfo };

export interface DiscoveredSkillCandidate {
  /** Stable key `${hostId}:${originClient}:${originPath}`. */
  candidateId: string;
  slug: string;
  name: string;
  description: string;
  hostId: "local" | string;
  hostName: string;
  originClient: SkillOriginClient;
  originPath: string;
  marketplace?: string;
  pluginId?: string;
  version?: string;
  gitCommitSha?: string;
  lockSource?: string;
  digest: string;
  previewSnippet?: string;
  /** Relative file paths included in the candidate tree after security filtering. */
  files?: readonly string[];
  /** Relative paths of sensitive/hidden files excluded by default during scan/adoption. */
  excludedSensitiveFiles?: readonly string[];
  /** True when a managed skill with this slug already exists in ELO's central hub. */
  alreadyManaged: boolean;
  /** True when `alreadyManaged` is true and this candidate's digest differs from the central hub copy. */
  differsFromManaged?: boolean;
}

export interface SkillPlacementStatus {
  agent: "canonical" | "claude" | "agy";
  path: string;
  mode: "canonical" | "symlink" | "copy";
  ok: boolean;
  detail?: string;
}

export interface LocalSkillAssetStatus {
  slug: string;
  name: string;
  nameEn: string;
  description: string;
  descriptionEn: string;
  source: SkillAssetSource;
  requiresTools: readonly string[];
  remoteSupported: boolean;
  state: SkillSyncState;
  /** True if this skill uses write tools that are currently disabled in local MCP write setting. */
  needsWritePermission: boolean;
  installedAt?: string;
  placements: readonly SkillPlacementStatus[];
  detail?: string;
  /** Short plaintext preview of SKILL.md body (used for explicit confirmation on `kb-entry` custom skills). */
  previewSnippet?: string;
  /** Recorded proposer metadata for `kb-entry` custom skills (e.g. remote host provenance). */
  proposedBy?: string;
  /** SHA-256 content digest of the skill tree shown to the user for approval binding. */
  digest?: string;
  /** Distribution scope for central-hub managed skills (`global` | `local` | `selected`). */
  scope?: CustomMcpScope;
  /** Selected host IDs when `scope === "selected"`. */
  hostIds?: readonly string[];
  /** Upstream provenance and update status for central-hub managed skills. */
  upstream?: SkillUpstreamInfo;
}

export type InstructionSyncState =
  | "installed"
  | "update_available"
  | "drift"
  | "other_profile"
  | "malformed_fence"
  | "git_repo_blocked"
  | "not_installed"
  | "empty_source";

export type HostClientInstructionsMap = Record<string, Partial<Record<AgentHubClientId, string>>>;

export interface GlobalInstructionsConfig {
  schemaVersion: 1;
  placement: "top" | "bottom";
  common: string;
  byClient: Partial<Record<AgentHubClientId, string>>;
  byHost: Record<string, string>;
  /** Optional per-(host, client) additions appended after common + byClient + byHost. */
  byHostClient?: HostClientInstructionsMap;
}

export interface InstructionTargetStatus {
  /** Stable key, e.g. `local:claude:default`, `local:codex:acct-1`, `remote:<hostId>:claude`. */
  targetId: string;
  hostId: "local" | string;
  client: AgentHubClientId;
  isDefaultAccount: boolean;
  accountId?: string;
  accountLabel: string;
  filePath: string;
  fileExists: boolean;
  state: InstructionSyncState;
  detectedProfile?: string;
  currentRev?: string;
  expectedRev?: string;
  detail?: string;
}

export interface InstructionPreviewResult {
  ok: boolean;
  message?: string;
  target?: InstructionTargetStatus;
  existingManaged?: string;
  composedBody?: string;
  resultingPreview?: string;
}

export type RemoteRelayState =
  | "disabled"
  | "connecting"
  | "connected"
  | "upgrade_required"
  | "unsupported"
  | "error";

export interface RemoteHostSharePolicy {
  /** When true, exposes remote write allowlist (`kb_propose_entry` [body-only], `kb_save_document`). */
  allowWrite: boolean;
  /** When true, allows reading raw sessions/documents collected from other hosts (default false). */
  allowCrossHostRaw: boolean;
}

export interface RemoteMcpProbeSummary {
  checkedAt: string;
  os: string;
  arch: string | null;
  supported: boolean;
  unsupportedReason?: string;
  daemonEngine?: "rust" | "node";
  daemonNeedsUpgrade?: boolean;
  claudeDetected: boolean;
  codexDetected: boolean;
  agyDetected?: boolean;
}

export interface RemoteHostShareStatus {
  hostId: string;
  hostName: string;
  /** Verified SSH connection identity (`address:port:username`). Editing host connection revokes old grant. */
  targetKey: string;
  connected: boolean;
  sessionKeeper: "tmux" | "daemon";
  enabled: boolean;
  /** Non-reusable epoch bumped on every enable/policy change/revocation. */
  grantEpoch: number;
  policy: RemoteHostSharePolicy;
  relayState: RemoteRelayState;
  relayError?: string;
  /** True when another host record pointing to the same `targetKey` already has sharing enabled. */
  duplicateTargetHostName?: string;
  engine?: "rust" | "node";
  probe?: RemoteMcpProbeSummary;
  mcpTargets: readonly LocalMcpTargetStatus[];
  /** Phase 2C inspected remote skills on this host (populated after probe/provision/sync). */
  skills?: readonly LocalSkillAssetStatus[];
  /** Phase 2C inspected remote global instruction files on this host (`CLAUDE.md`, `AGENTS.md`). */
  instructions?: readonly InstructionTargetStatus[];
}

export interface AgentHubLocalSnapshot {
  profile: string;
  /** Whether the local private Unix socket for the stdio shim is listening and healthy. */
  localSocketReady: boolean;
  localSocketPath: string | null;
  localSocketError?: string;
  /** Stable wrapper path written into CLI configs, e.g. `/Users/<me>/.moshi/bin/moshi-mcp-stdio`. */
  shimPath: string;
  /** True on platforms where local managed stdio shim + symlinks are supported (macOS / Linux). */
  supported: boolean;
  unsupportedReason?: string;
  mcpTargets: readonly LocalMcpTargetStatus[];
  skills: readonly LocalSkillAssetStatus[];
  /** Existing local Streamable HTTP MCP status (kept for Bot & advanced manual setup). */
  hostedMcp: McpPublicStatus;
  /** Phase 2B remote Linux hosts eligible for knowledge-base MCP sharing. */
  remoteHosts?: readonly RemoteHostShareStatus[];
  /** Phase 2C single-source user-level global instructions config. */
  instructions?: GlobalInstructionsConfig;
  /** Phase 2C inspected local user-level instruction files (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, `~/.gemini/config/GEMINI.md`, managed accounts). */
  localInstructions?: readonly InstructionTargetStatus[];
  /** Phase B managed third-party MCP server catalog and target sync states. */
  customMcpCatalog?: CustomMcpCatalogSnapshot;
  /** Discovered unmanaged skills across local Mac and online remote hosts (Claude, Codex, Antigravity, marketplaces). */
  discoveredSkills?: readonly DiscoveredSkillCandidate[];
  /** Configured & auto-discovered external skill marketplaces. */
  skillMarketplaces?: readonly SkillMarketplaceRecord[];
}

export interface AgentHubStatusRequest {
  /** When true, also triggers light read-only refresh & auto-reconnect on online remote hosts. */
  refreshRemotes?: boolean;
}

export interface McpToolInfo {
  name: string;
  description?: string;
  writeAction?: boolean;
}

export interface RemoteRelayDiagnostic {
  hostId: string;
  hostName: string;
  enabled: boolean;
  connected: boolean;
  relayState: RemoteRelayState;
  latencyMs?: number;
  error?: string;
  toolCount?: number;
}

export interface McpDiagnosticsResult {
  ok: boolean;
  checkedAt: string;
  localSocketReady: boolean;
  localSocketPath: string | null;
  localSocketError?: string;
  /** True when the local stdio shim binary is installed and executable. */
  shimReady?: boolean;
  /** Error message if the local stdio shim binary check failed. */
  shimError?: string;
  hostedUrl?: string;
  tools: readonly McpToolInfo[];
  /** Error message if live MCP tool discovery failed or timed out. */
  toolsError?: string;
  remotes: readonly RemoteRelayDiagnostic[];
}

export type CustomMcpTransport = "stdio" | "http";
export type CustomMcpToolPolicy = "read_only" | "approve_writes" | "full";
export type CustomMcpScope = "global" | "local" | "selected";

export interface CustomMcpServerRecord {
  id: string;
  /** Server key written into CLI configs (e.g. "context7", "playwright"); reserved "moshi" is rejected. */
  name: string;
  displayName: string;
  description?: string;
  enabled: boolean;
  transport: CustomMcpTransport;
  command?: string;
  args?: readonly string[];
  env?: Record<string, string>;
  /** Env var names whose secret values are stored in Keychain (never persisted in plaintext). */
  secretEnvKeys?: readonly string[];
  url?: string;
  headers?: Record<string, string>;
  /** Header names whose secret values are stored in Keychain (never persisted in plaintext). */
  secretHeaderKeys?: readonly string[];
  scope: CustomMcpScope;
  hostIds?: readonly string[];
  clients: readonly AgentHubClientId[];
  toolPolicy: CustomMcpToolPolicy;
  disabledTools?: readonly string[];
  updatedAt: string;
}

export type CustomMcpTargetState =
  | "installed"
  | "outdated"
  | "conflict"
  | "not_installed"
  | "cli_missing"
  | "disabled"
  | "error";

export interface CustomMcpTargetSyncStatus {
  serverId: string;
  hostId: "local" | string;
  hostName: string;
  client: AgentHubClientId;
  configPath?: string;
  state: CustomMcpTargetState;
  detail?: string;
}

export interface CustomMcpCatalogSnapshot {
  servers: readonly CustomMcpServerRecord[];
  targets: readonly CustomMcpTargetSyncStatus[];
}

export interface CustomMcpSaveRequest {
  id?: string;
  name: string;
  displayName?: string;
  description?: string;
  enabled: boolean;
  transport: CustomMcpTransport;
  command?: string;
  args?: readonly string[];
  env?: Record<string, string>;
  /** New/updated secret env values stored in Keychain; empty string deletes, omitted keeps existing. */
  secretEnvValues?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  /** New/updated secret header values stored in Keychain; empty string deletes, omitted keeps existing. */
  secretHeaderValues?: Record<string, string>;
  scope: CustomMcpScope;
  hostIds?: readonly string[];
  clients: readonly AgentHubClientId[];
  toolPolicy?: CustomMcpToolPolicy;
  disabledTools?: readonly string[];
  /** Required to keep existing Keychain secrets when changing server transport, HTTP origin, or stdio command/args. */
  confirmReuseSecrets?: boolean;
}

export interface CustomMcpDeleteRequest {
  id: string;
  uninstallTargets?: boolean;
}

export interface CustomMcpSyncRequest {
  serverId?: string;
  hostId?: "local" | string;
  /** Required together with `serverId` and `hostId` when `force: true`. */
  client?: AgentHubClientId;
  force?: boolean;
}

export interface CustomMcpActionResult {
  ok: boolean;
  message?: string;
  server?: CustomMcpServerRecord;
  catalog: CustomMcpCatalogSnapshot;
  syncedCount?: number;
  failedCount?: number;
}

export interface SkillsScanRequest {
  /** When true, also scans connected remote Linux hosts over SSH. */
  includeRemotes?: boolean;
}

export interface SkillAdoptRequest {
  hostId: "local" | string;
  originClient: SkillOriginClient;
  originPath: string;
  /** Optional desired slug; defaults to candidate slug. */
  slug?: string;
  scope?: CustomMcpScope;
  hostIds?: readonly string[];
  /** Required when importing a skill from a remote host (prompt-injection safeguard). */
  confirmRemote?: boolean;
  /** Optional pinned digest from discovery preview. */
  expectedDigest?: string;
  /** When true, immediately distributes to target hosts after adopting. */
  syncAfterAdopt?: boolean;
}

export interface SkillManagedUpdateConfigRequest {
  slug: string;
  scope: CustomMcpScope;
  hostIds?: readonly string[];
}

export interface SkillManagedPullRequest {
  slug: string;
  /** `"upstream"` pulls from recorded marketplace/source path; `"local"` or remote `hostId` pulls back that host's modified copy. */
  from: "upstream" | "local" | string;
  /** Required when pulling edits back from a remote host. */
  confirmRemote?: boolean;
}

export interface SkillManagedCheckUpdatesRequest {
  /** When true, also runs `claude plugin marketplace update` locally before checking plugin versions. */
  refreshMarketplaces?: boolean;
}

export interface SkillManagedDeleteRequest {
  slug: string;
  uninstallTargets?: boolean;
}

export interface SkillDistributeRequest {
  /** Specific skill slug to distribute; omitted distributes all eligible skills. */
  slug?: string;
  /** Optional single target host (`"local"` or remote `hostId`); omitted uses the skill's configured scope. */
  hostId?: "local" | string;
  /** Overwrite local/remote manual edits or adopt existing matching unmanaged folders. */
  force?: boolean;
}

export interface SkillDistributeResult extends AgentHubActionResult {
  syncedCount?: number;
  skippedCount?: number;
  failedCount?: number;
}

export type SkillMarketplaceKind = "github" | "directory" | "skills.sh";

export interface SkillMarketplaceRecord {
  id: string;
  name: string;
  kind: SkillMarketplaceKind;
  /** GitHub `owner/repo`, local directory path, or marketplace URL. */
  source: string;
  enabled: boolean;
  /** True when auto-discovered from Claude's `known_marketplaces.json` (can be toggled, not deleted from ELO). */
  discovered?: boolean;
  lastUpdated?: string;
}

export interface SkillMarketplaceSaveRequest {
  id?: string;
  name: string;
  kind: SkillMarketplaceKind;
  source: string;
  enabled: boolean;
}

export interface SkillMarketplaceDeleteRequest {
  id: string;
}

export interface SkillMarketplaceActionResult extends AgentHubActionResult {
  marketplace?: SkillMarketplaceRecord;
  marketplaces: readonly SkillMarketplaceRecord[];
}

export interface RemoteHostRequest {
  hostId: string;
}

export interface RemotePolicyUpdateRequest {
  hostId: string;
  allowWrite?: boolean;
  allowCrossHostRaw?: boolean;
}

export interface RemoteMcpTargetActionRequest {
  hostId: string;
  client: AgentHubClientId;
  force?: boolean;
}

export interface McpTargetActionRequest {
  targetId: string;
  /** Required to overwrite `conflict` or switch from `other_profile`. */
  force?: boolean;
}

export interface SkillActionRequest {
  slug: string;
  /** Required to overwrite a locally `modified` skill directory. */
  force?: boolean;
}

export interface RemoteSkillActionRequest {
  hostId: string;
  slug: string;
  /** Required to overwrite a remotely `modified` skill directory. */
  force?: boolean;
  /** Required when distributing a custom `kb-entry` skill to a remote host (prompt-injection safeguard). */
  confirmKbEntry?: boolean;
  /** Optional pinned digest from preview; fails closed if the local skill changed since preview. */
  expectedDigest?: string;
}

export interface InstructionTargetRequest {
  hostId: "local" | string;
  targetId: string;
  /** Required to overwrite `drift` or rebind `other_profile` managed fence blocks. */
  force?: boolean;
}

export interface InstructionsSaveRequest {
  placement: "top" | "bottom";
  common: string;
  byClient?: Partial<Record<AgentHubClientId, string>>;
  byHost?: Record<string, string>;
  byHostClient?: HostClientInstructionsMap;
}

export interface InstructionsSyncScopeRequest {
  /** `"global"` syncs local defaults + all online remote hosts; `"local"` syncs local defaults; otherwise a remote `hostId`. */
  scope: "global" | "local" | string;
}

export interface RemoteProvisionPlan {
  ok: boolean;
  message?: string;
  hostId: string;
  hostName: string;
  targetKey: string;
  connected: boolean;
  probe?: RemoteMcpProbeSummary;
  sharingEnabled: boolean;
  relayState: RemoteRelayState;
  duplicateTargetHostName?: string;
  mcpTargets: readonly LocalMcpTargetStatus[];
  skills: readonly LocalSkillAssetStatus[];
  instructions: readonly InstructionTargetStatus[];
  hasInstructionsContent: boolean;
}

export interface RemoteProvisionApplyRequest {
  hostId: string;
  /** Pinned SSH targetKey from the preflight plan; fails closed if the host target changed after preview. */
  expectedTargetKey?: string;
  enableSharing: boolean;
  mcpClients: readonly AgentHubClientId[];
  forceMcpClients?: readonly AgentHubClientId[];
  skillSlugs: readonly string[];
  forceSkillSlugs?: readonly string[];
  /** Explicit per-host override required to install a managed skill outside its configured distribution scope. */
  allowOutOfScopeSkillSlugs?: readonly string[];
  confirmKbEntrySlugs?: readonly string[];
  /** Pinned skill digests from preview; fails closed if a skill changed after preview. */
  expectedSkillDigests?: Record<string, string>;
  instructionClients: readonly AgentHubClientId[];
  forceInstructionClients?: readonly AgentHubClientId[];
}

export interface RemoteProvisionReceiptItem {
  category: "relay" | "mcp" | "skill" | "instruction";
  id: string;
  label: string;
  status: "applied" | "skipped" | "failed";
  message?: string;
}

export interface RemoteProvisionApplyResult {
  ok: boolean;
  message?: string;
  items: readonly RemoteProvisionReceiptItem[];
  snapshot: AgentHubLocalSnapshot;
}

export interface AgentHubActionResult {
  ok: boolean;
  message?: string;
  /** True when a conflict/modified/other_profile/drift/kb_entry_skill state requires explicit user confirmation. */
  needsConfirmation?: boolean;
  confirmationReason?: "conflict" | "other_profile" | "modified" | "drift" | "kb_entry_skill";
  /** Optional confirmation details for custom skill previews or instruction drift diffs. */
  previewSnippet?: string;
  existingManaged?: string;
  composedBody?: string;
  snapshot: AgentHubLocalSnapshot;
}
