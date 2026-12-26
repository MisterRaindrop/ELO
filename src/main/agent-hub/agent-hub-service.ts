import { accessSync, constants, existsSync, lstatSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { delimiter, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { HostRecord, SessionKeeper } from "../../shared/contracts";
import { SYSTEM_ACCOUNT_ID } from "../../shared/provider-accounts";
import { AGENT_HUB_CLIENTS } from "../../shared/settings/agent-hub-channels";
import type {
  AgentHubActionResult,
  AgentHubStatusRequest,
  CustomMcpActionResult,
  CustomMcpCatalogSnapshot,
  CustomMcpDeleteRequest,
  CustomMcpSaveRequest,
  CustomMcpSyncRequest,
  DiscoveredSkillCandidate,
  McpDiagnosticsResult,
  McpToolInfo,
  RemoteRelayDiagnostic,
  AgentHubClientId,
  AgentHubLocalSnapshot,
  GlobalInstructionsConfig,
  InstructionPreviewResult,
  InstructionsSaveRequest,
  InstructionsSyncScopeRequest,
  InstructionTargetRequest,
  InstructionTargetStatus,
  LocalMcpTargetStatus,
  LocalSkillAssetStatus,
  McpTargetActionRequest,
  RemoteHostRequest,
  RemoteHostShareStatus,
  RemoteMcpProbeSummary,
  RemoteMcpTargetActionRequest,
  RemotePolicyUpdateRequest,
  RemoteProvisionApplyRequest,
  RemoteProvisionApplyResult,
  RemoteProvisionPlan,
  RemoteProvisionReceiptItem,
  RemoteSkillActionRequest,
  SkillActionRequest,
  SkillAdoptRequest,
  SkillDistributeRequest,
  SkillDistributeResult,
  SkillManagedCheckUpdatesRequest,
  SkillManagedDeleteRequest,
  SkillManagedPullRequest,
  SkillManagedUpdateConfigRequest,
  SkillMarketplaceActionResult,
  SkillMarketplaceDeleteRequest,
  SkillMarketplaceRecord,
  SkillMarketplaceSaveRequest,
  SkillsScanRequest,
} from "../../shared/settings/agent-hub-channels";
import { KeychainService } from "../hosts/keychain-service";
import type { McpCaller, MoshiMcpServer } from "../mcp/MoshiMcpServer";
import { LocalMcpSocket } from "../mcp/local-mcp-socket";
import type { PluginService } from "../plugins/plugin-service";
import type { ProviderAccountService } from "../provider-accounts/ProviderAccountService";
import type { RemoteCommandRunner } from "../remote";
import { waitWithSignal } from "../wait-with-signal";
import type { RemoteDaemonHosts, RemoteRelayEndpoint } from "../remote-daemon/remote-daemon-hosts";
import { CustomMcpStore, type CustomMcpKeychain } from "./custom-mcp-store";
import { CustomMcpSync } from "./custom-mcp-sync";
import { instructionRelativePath } from "./instruction-editor";
import { composeInstructionBody, InstructionStore } from "./instruction-store";
import { LocalInstructionInstaller } from "./local-instruction-installer";
import { LocalMcpInstaller } from "./local-mcp-installer";
import { LocalSkillInstaller } from "./local-skill-installer";
import { ManagedSkillStore } from "./managed-skill-store";
import { SkillMarketplaceStore } from "./skill-marketplace-store";
import {
  applyRemoteInstruction,
  inspectRemoteInstructions,
  previewRemoteInstruction,
  removeRemoteInstruction,
} from "./remote-instruction-installer";
import { checkRelayTools, forEachHost, withTimeout } from "./remote-checks";
import { RemoteMcpBridge } from "./remote-mcp-bridge";
import {
  ensureRemoteShimInstalled,
  type RemoteConfigRead,
  inspectRemoteHost,
  installRemoteMcp,
  uninstallRemoteMcp,
} from "./remote-mcp-installer";
import { hostTargetKey, RemoteShareStore } from "./remote-share-store";
import {
  inspectRemoteSkills,
  installRemoteSkill,
  uninstallRemoteSkill,
} from "./remote-skill-installer";
import {
  ensureLocalShimInstalled,
  localShimArgs,
  localShimCommandPath,
  sanitizeProfileName,
} from "./shim-installer";
import { buildSkillCatalog, isManagedSkillSlug, skillInScope, type LocalSkillAsset } from "./skill-catalog";
import {
  candidateUpstream, checkManagedSkillUpdates, findUpstream, markDiscoveredSkills, pullRemoteSkillTree,
  readLocalSkillSources, readLocalSkillTree, readRemoteSkillSources, scanLocalSkills,
} from "./skill-discovery";

export interface AgentHubRemoteHostDescriptor {
  host: HostRecord;
  connected: boolean;
  sessionKeeper: SessionKeeper;
}

export interface AgentHubServiceOptions {
  /** Runtime profile name (e.g. `Moshi Hub` or `moshi-hub-dev`); sanitized for filenames/args. */
  profile: string;
  /** Persistent userData directory for storing remote sharing grants. */
  dataDirectory?: string;
  keychain?: CustomMcpKeychain;
  /** Directory for private socket/cache runtime files. */
  runtimeDir: string;
  /** Absolute path to the built `daemon-entry.js` (unpacked from asar in packaged builds). */
  daemonEntryPath: string;
  /** Node / Electron executable used to run `daemon-entry.js mcp-stdio`. */
  nodeExecPath?: string;
  /** Whether `nodeExecPath` is an Electron binary needing `ELECTRON_RUN_AS_NODE=1`. */
  runAsNode?: boolean;
  homeDir?: string;
  macLabel?: string;
  /** Optional path to the knowledge plugin's approved skills repository folder. */
  knowledgeSkillsDir?: string;
  mcpServer: Pick<MoshiMcpServer, "hostedStatus" | "handleJsonRpc" | "listToolsForCaller">
    & Partial<Pick<MoshiMcpServer, "hostedToolScopes">>;
  plugins: Pick<PluginService, "enabledKeys" | "enabledRoot">;
  providerAccounts?: Pick<ProviderAccountService, "getSnapshot" | "resolveEnvironment">;
  /** Phase 2B remote host collaboration dependencies (all optional so local-only tests work cleanly). */
  remoteDaemons?: Pick<RemoteDaemonHosts, "ensureRelay" | "releaseRelay" | "probeReadOnly">;
  remoteRunner?: RemoteCommandRunner;
  listRemoteHosts?: () => readonly AgentHubRemoteHostDescriptor[];
  platform?: NodeJS.Platform;
  verifyAfterMs?: number;
}

function normalizeProfileSlug(raw: string): string {
  const cleaned = raw.trim().replace(/[^A-Za-z0-9._-]+/gu, "-").replace(/^-+|-+$/gu, "");
  return sanitizeProfileName(cleaned || "moshi-hub");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const DEFAULT_INSTRUCTIONS_CONFIG: GlobalInstructionsConfig = {
  schemaVersion: 1,
  placement: "bottom",
  common: "",
  byClient: {},
  byHost: {},
};

function parseRemoteInstructionClient(targetId: string, hostId: string): AgentHubClientId | undefined {
  return AGENT_HUB_CLIENTS.find(client => targetId === client || targetId === `remote:${hostId}:${client}`);
}

// null means an unavailable catalog, distinct from an authoritative empty list.
type RefreshCatalog = readonly LocalSkillAsset[] | null;

function sameCatalog(a?: RefreshCatalog, b?: RefreshCatalog): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  // The digest covers file contents. Compare only metadata for overlapping refreshes.
  return a.every(({ files: _files, ...asset }, i) => {
    const { files: _otherFiles, ...other } = b[i]!;
    return isDeepStrictEqual(asset, other);
  });
}

export class AgentHubService {
  readonly profile: string;
  private readonly homeDir: string;
  private readonly macLabel: string;
  private readonly platform: NodeJS.Platform;
  private readonly socket: LocalMcpSocket;
  private readonly custom: CustomMcpSync;
  private readonly managed: ManagedSkillStore;
  private readonly markets: SkillMarketplaceStore;
  private localDiscovery?: { at: number; marketsKey: string; results: Promise<DiscoveredSkillCandidate[]> };
  private readonly remoteDiscovery = new Map<string, DiscoveredSkillCandidate[]>();
  private readonly discoveryRuns = new Map<string, Promise<DiscoveredSkillCandidate[]>>();
  private readonly remoteStore?: RemoteShareStore;
  private readonly remoteBridge?: RemoteMcpBridge;
  private readonly instructionStore?: InstructionStore;
  private readonly remoteProbes = new Map<string, RemoteMcpProbeSummary>();
  private readonly remoteMcpTargets = new Map<string, readonly LocalMcpTargetStatus[]>();
  private readonly remoteSkills = new Map<string, readonly LocalSkillAssetStatus[]>();
  private readonly remoteInstructions = new Map<string, readonly InstructionTargetStatus[]>();
  private readonly remoteEndpoints = new Map<string, RemoteRelayEndpoint>();
  private readonly remoteConnecting = new Set<string>();
  private readonly reconnecting = new Map<string, { generation: number; task: Promise<string | undefined> }>();
  private readonly retryTimers = new Map<string, NodeJS.Timeout>();
  private readonly reconnectFailures = new Map<string, { until: number; message: string }>();
  private readonly remoteEnabling = new Set<string>();
  private readonly remoteUpgradeRequired = new Set<string>();
  private nextGeneration = 0;
  private readonly remoteGenerations = new Map<string, { id: number; controller: AbortController }>();
  private readonly refreshes = new Map<string, {
    seq: number; config: GlobalInstructionsConfig; catalog?: RefreshCatalog;
    controller: AbortController; task: Promise<void>;
  }>();
  private lastLocalSkills: readonly LocalSkillAssetStatus[] = [];
  private readonly remoteProbeSeq = new Map<string, number>();
  private shimInstallError: string | undefined;
  private shuttingDown = false;

  constructor(private readonly options: AgentHubServiceOptions) {
    this.profile = normalizeProfileSlug(options.profile);
    this.homeDir = options.homeDir ?? homedir();
    this.macLabel = options.macLabel?.trim() || hostname();
    this.platform = options.platform ?? process.platform;
    const dataDirectory = options.dataDirectory ?? options.runtimeDir;
    this.managed = new ManagedSkillStore(dataDirectory);
    this.markets = new SkillMarketplaceStore(dataDirectory, this.homeDir);
    this.custom = new CustomMcpSync({
      dataDirectory, store: new CustomMcpStore(dataDirectory, options.keychain ?? new KeychainService()),
      homeDir: this.homeDir, macLabel: this.macLabel, pathEnv: this.cliSearchPath(),
      remoteRunner: options.remoteRunner, listRemoteHosts: options.listRemoteHosts,
    });
    this.socket = new LocalMcpSocket({
      runtimeDir: options.runtimeDir,
      profile: this.profile,
      macLabel: this.macLabel,
      listTools: () => this.options.mcpServer.listToolsForCaller(this.localCaller()),
      handleJsonRpc: (payload, signal) => this.options.mcpServer.handleJsonRpc(payload, this.localCaller(), signal),
    });
    if (options.dataDirectory) {
      this.remoteStore = new RemoteShareStore(options.dataDirectory);
      this.remoteBridge = new RemoteMcpBridge({
        store: this.remoteStore,
        mcpServer: options.mcpServer,
      });
      this.instructionStore = new InstructionStore(options.dataDirectory);
    }
  }

  get supported(): boolean {
    return this.platform !== "win32";
  }

  get shimPath(): string {
    return localShimCommandPath(this.homeDir);
  }

  async start(): Promise<void> {
    if (this.shuttingDown) return;
    for (const { host, connected } of this.options.listRemoteHosts?.() ?? []) {
      if (connected) this.onHostConnected(host);
    }
    if (!this.supported) return;
    await this.socket.start();
    const socketStatus = this.socket.status();
    if (!socketStatus.ready || !socketStatus.socketPath) return;
    if (!existsSync(this.options.daemonEntryPath)) {
      this.shimInstallError = `找不到垫片入口文件：${this.options.daemonEntryPath}`;
      console.warn("[agent-hub]", this.shimInstallError);
      return;
    }
    try {
      const cachePath = join(this.options.runtimeDir, `mcp-tools-cache.${this.profile}.local.json`);
      ensureLocalShimInstalled({
        homeDir: this.homeDir,
        profile: this.profile,
        socketPath: socketStatus.socketPath,
        cachePath,
        nodeExecPath: this.options.nodeExecPath ?? process.execPath,
        entryPath: this.options.daemonEntryPath,
        runAsNode: this.options.runAsNode ?? Boolean(process.versions.electron),
      });
      this.shimInstallError = undefined;
    } catch (error) {
      this.shimInstallError = errorMessage(error);
      console.warn("[agent-hub] failed to install local MCP shim wrapper:", this.shimInstallError);
    }
  }

  disconnectRemotes(): void {
    this.shuttingDown = true;
    const hostIds = new Set<string>([
      ...this.remoteEndpoints.keys(),
      ...this.retryTimers.keys(),
      ...this.reconnecting.keys(),
      ...this.remoteConnecting,
      ...this.remoteEnabling,
      ...this.remoteGenerations.keys(),
    ]);
    for (const hostId of hostIds) this.bumpRemoteGeneration(hostId);
    this.remoteBridge?.closeAll();
    this.remoteEndpoints.clear();
  }

  async stop(): Promise<void> {
    this.shuttingDown = true;
    this.disconnectRemotes();
    await this.socket.stop();
  }

  async notifyToolsChanged(): Promise<void> {
    if (this.shuttingDown) return;
    if (this.supported) await this.socket.notifyToolsChanged();
    await this.remoteBridge?.refreshTools();
  }

  /** Called when a host's SSH identity (address/port/username) changed: revokes previous share grant and fences old raw history. */
  onHostIdentityChanged(host: HostRecord): void {
    this.bumpRemoteGeneration(host.id);
    this.remoteStore?.recordHostIdentityChange(host);
    this.remoteBridge?.disconnect(host.id, { sendUnregister: false });
    this.options.remoteDaemons?.releaseRelay(host.id);
    this.remoteEndpoints.delete(host.id);
    this.remoteProbes.delete(host.id);
    this.remoteMcpTargets.delete(host.id);
    this.remoteSkills.delete(host.id);
    this.remoteDiscovery.delete(host.id);
    this.discoveryRuns.delete(host.id);
    this.remoteInstructions.delete(host.id);
    this.remoteUpgradeRequired.delete(host.id);
  }

  /** Called when a host disconnects over SSH or its relay closes: aborts in-flight remote calls immediately. */
  onHostDisconnected(hostId: string): void {
    this.bumpRemoteGeneration(hostId);
    this.discoveryRuns.delete(hostId);
    this.remoteBridge?.disconnect(hostId, { sendUnregister: false });
    this.remoteEndpoints.delete(hostId);
  }

  /** Called when a host is deleted permanently. */
  onHostRemoved(hostId: string): void {
    this.bumpRemoteGeneration(hostId);
    this.remoteBridge?.disconnect(hostId, { sendUnregister: false });
    this.options.remoteDaemons?.releaseRelay(hostId);
    this.remoteStore?.remove(hostId);
    this.remoteEndpoints.delete(hostId);
    this.remoteProbes.delete(hostId);
    this.remoteMcpTargets.delete(hostId);
    this.remoteSkills.delete(hostId);
    this.remoteDiscovery.delete(hostId);
    this.discoveryRuns.delete(hostId);
    this.remoteInstructions.delete(hostId);
    this.remoteUpgradeRequired.delete(hostId);
  }

  /** Called when an SSH host comes online: reconnects enabled remote sharing relay automatically. */
  onHostConnected(host: HostRecord): void {
    void this.reconnect(host);
  }

  private reconnect(host: HostRecord, manual = false): Promise<string | undefined> | undefined {
    const { id } = host;
    if (this.shuttingDown || !this.remoteStore?.getActiveGrant(host) || !this.remoteBridge || !this.options.remoteDaemons) return;
    const pending = this.reconnecting.get(id);
    if (pending?.generation === this.remoteGeneration(id)) return pending.task;
    if (pending) {
      // The previous generation may still be releasing the same host's relay.
      const generation = this.remoteGeneration(id);
      const task = pending.task.then(() => {
        if (!this.currentRemoteHost(host, generation)) return "远程主机状态已变更。";
        this.reconnecting.delete(id);
        return this.reconnect(host, manual);
      }).finally(() => {
        if (this.reconnecting.get(id)?.task === task) this.reconnecting.delete(id);
      });
      this.reconnecting.set(id, { generation, task });
      return task;
    }
    if (this.remoteEnabling.has(id) || this.remoteConnecting.has(id)) return;
    if (!manual && (this.remoteBridge.state(id).relayState !== "disabled"
      || this.remoteUpgradeRequired.has(id) || this.remoteProbes.get(id)?.supported === false
      || (this.reconnectFailures.get(id)?.until ?? 0) > Date.now())) return;
    const needsUpgrade = manual && (this.remoteUpgradeRequired.has(id) || this.remoteBridge.state(id).relayState === "upgrade_required");
    this.cancelRetry(id);
    this.reconnectFailures.delete(id);
    if (manual) {
      this.bumpRemoteGeneration(id);
      this.remoteBridge.disconnect(id);
      this.options.remoteDaemons.releaseRelay(id);
      this.remoteEndpoints.delete(id);
    }
    const gen = this.remoteGeneration(id);
    const task = (async () => {
      let state = await this.connectRemoteHost(host, needsUpgrade, gen, manual);
      if (state.relayState === "upgrade_required" && !needsUpgrade && this.currentRemoteHost(host, gen)) {
        // Already-authorized host hit a legacy terminal daemon without mcp.reverse.v1:
        // automatically fall back once to an independent relay daemon without disrupting terminals.
        this.remoteBridge?.disconnect(id, { sendUnregister: false });
        this.options.remoteDaemons?.releaseRelay(id);
        this.remoteEndpoints.delete(id);
        state = await this.connectRemoteHost(host, true, gen, true);
      }
      if (!this.isRemoteGenerationCurrent(id, gen)) return "远程主机状态已变更。";
      if (state.relayState === "connected") {
        this.remoteUpgradeRequired.delete(id);
        return undefined;
      }
      if (state.relayState === "upgrade_required") {
        this.remoteUpgradeRequired.add(id);
      }
      return ("relayError" in state && state.relayError) || "远程中继连接失败。";
    })().catch(error => {
      if (this.isRemoteGenerationCurrent(id, gen)) {
        this.remoteBridge?.disconnect(id);
        this.options.remoteDaemons?.releaseRelay(id);
        this.remoteEndpoints.delete(id);
      }
      return errorMessage(error);
    }).then(message => {
      if (!this.isRemoteGenerationCurrent(id, gen)) return "远程主机状态已变更。";
      if (message) {
        this.reconnectFailures.set(id, { until: Date.now() + 30_000, message });
        if (this.currentRemoteHost(host, gen) && this.remoteBridge?.state(id).relayState === "disabled") {
          const timer = setTimeout(() => {
            this.retryTimers.delete(id);
            if (this.currentRemoteHost(host, gen)) this.onHostConnected(host);
          }, 30_000);
          timer.unref?.();
          this.retryTimers.set(id, timer);
        }
      }
      return message;
    }).finally(() => {
      if (this.reconnecting.get(id)?.task === task) this.reconnecting.delete(id);
    });
    this.reconnecting.set(id, { generation: gen, task });
    return task;
  }

  async remoteReconnect({ hostId }: RemoteHostRequest): Promise<AgentHubActionResult> {
    const descriptor = this.findRemoteHost(hostId);
    const fail = async (message: string) => ({ ok: false, message, snapshot: await this.status() });
    if (!descriptor) return fail("找不到对应的远程主机。");
    if (!descriptor.connected) return fail("远程主机已离线。");
    if (!this.remoteStore?.getActiveGrant(descriptor.host)) return fail("请先为该主机开启知识库共享。");
    const pending = this.reconnect(descriptor.host, true);
    if (!pending) return fail("中继服务未就绪或正在开启共享。");
    const message = await pending;
    if (message) return fail(message);
    await this.refreshHost(descriptor.host);
    const snapshot = await this.status();
    if (snapshot.remoteHosts?.find(item => item.hostId === hostId)?.relayState !== "connected") {
      return { ok: false, message: "中继连接已断开。", snapshot };
    }
    return { ok: true, snapshot };
  }

  async mcpDiagnose(): Promise<McpDiagnosticsResult> {
    const hosted = this.options.mcpServer.hostedStatus();
    const socket = this.socket.status();
    const localSocketReady = this.supported && socket.ready;
    let shimError = this.shimInstallError;
    if (!shimError) {
      try {
        if (!this.supported || !lstatSync(this.shimPath).isFile()) throw new Error();
        accessSync(this.shimPath, constants.X_OK);
      } catch {
        shimError = "本地 MCP 垫片缺失或不可执行。";
      }
    }
    const shimReady = !shimError;
    let toolsError: string | undefined;
    let live: unknown[] = [];
    try {
      const result = await withTimeout(this.options.mcpServer.listToolsForCaller(this.localCaller()), 5_000);
      if (!Array.isArray(result)) throw new Error("Invalid MCP tools response");
      live = result;
    } catch (error) {
      toolsError = "无法读取本地 MCP 工具列表。" + errorMessage(error);
    }
    const tools: McpToolInfo[] = [];
    for (const value of live) {
      const tool = value as { name?: unknown; description?: unknown; annotations?: { readOnlyHint?: boolean } };
      if (typeof tool?.name !== "string") continue;
      tools.push({
        name: tool.name,
        ...(typeof tool.description === "string" ? { description: tool.description } : {}),
        ...(typeof tool.annotations?.readOnlyHint === "boolean" ? { writeAction: !tool.annotations.readOnlyHint } : {}),
      });
    }
    const remotes: RemoteRelayDiagnostic[] = this.buildRemoteHostsSnapshot().map(
      ({ hostId, hostName, enabled, connected, relayState, relayError }) =>
        ({ hostId, hostName, enabled, connected, relayState, error: relayError }),
    );
    await forEachHost(remotes, async remote => {
      if (!remote.connected || !remote.enabled || remote.relayState !== "connected") return;
      const host = this.findRemoteHost(remote.hostId)?.host;
      const path = this.remoteBridge?.state(remote.hostId).proxySocketPath;
      if (!host || !path || !this.options.remoteRunner) {
        remote.error = "中继代理不可用。";
        return;
      }
      try {
        Object.assign(remote, await checkRelayTools(this.options.remoteRunner, host, path, this.profile));
      } catch {
        remote.error = "无法通过远端代理读取工具列表，请检查中继连接和远端 Python 3。";
      }
    });
    return {
      ok: (localSocketReady || hosted.running) && shimReady && !toolsError, checkedAt: new Date().toISOString(),
      localSocketReady, localSocketPath: socket.socketPath, localSocketError: socket.error,
      shimReady, shimError, toolsError,
      hostedUrl: hosted.url ?? undefined, tools, remotes,
    };
  }

  private async inspectHost(host: HostRecord, config: GlobalInstructionsConfig, timeoutMs: number | undefined,
    catalog: RefreshCatalog | undefined, parent: AbortSignal, seq = this.bumpRemoteProbeSeq(host.id)) {
    const { remoteRunner: runner, remoteDaemons } = this.options;
    if (!runner) throw new Error("SSH 通道未就绪。");
    const gen = this.remoteGeneration(host.id);
    const opts = { runner, profile: this.profile, timeoutMs };
    const writeEnabled = this.remoteStore?.getActiveGrant(host)?.policy.allowWrite === true;
    const optional = <T>(work: (signal: AbortSignal) => Promise<T>) =>
      (timeoutMs ? withTimeout(work, timeoutMs, parent) : waitWithSignal(work(parent), parent)).catch(() => undefined);
    const remoteAssets = (catalog === undefined ? await this.listCatalog(parent) : catalog)?.filter(asset => asset.remoteSupported);
    parent.throwIfAborted();
    let files: RemoteConfigRead[] = [];
    const [probe, hostInspection, skillsInspection, instructions] = await Promise.all([
      remoteDaemons && optional(signal => remoteDaemons.probeReadOnly(host, signal)),
      optional(signal => inspectRemoteHost(host, {
        ...opts, signal, knownHostedUrl: this.options.mcpServer.hostedStatus().url ?? undefined,
      }, data => { if (!signal?.aborted) files = data; })),
      remoteAssets && optional(signal => inspectRemoteSkills(host, remoteAssets, { ...opts, signal, writeEnabled })),
      optional(signal => inspectRemoteInstructions(host, config, { ...opts, signal })),
    ]);
    parent.throwIfAborted();
    const mergedProbe = probe && {
      ...probe,
      claudeDetected: hostInspection?.claudeDetected ?? probe.claudeDetected,
      codexDetected: hostInspection?.codexDetected ?? probe.codexDetected,
      agyDetected: hostInspection?.agyDetected ?? probe.agyDetected ?? false,
    };
    if (this.remoteProbeSeq.get(host.id) === seq && this.isRemoteGenerationCurrent(host.id, gen)) {
      if (mergedProbe) this.remoteProbes.set(host.id, mergedProbe);
      if (hostInspection) this.remoteMcpTargets.set(host.id, hostInspection.mcpTargets);
      if (skillsInspection) this.remoteSkills.set(host.id, skillsInspection.skills);
      if (instructions) this.remoteInstructions.set(host.id, instructions);
      await this.custom.observeRemote(host, files).catch(() => undefined);
    }
    if (!mergedProbe) throw new Error("无法检查远程后台进程。");
    return { mergedProbe, hostInspection, skillsInspection, instructions };
  }

  private async refreshHost(host: HostRecord, catalog?: RefreshCatalog): Promise<void> {
    const descriptor = this.findRemoteHost(host.id);
    if (!descriptor?.connected || hostTargetKey(descriptor.host) !== hostTargetKey(host) || this.shuttingDown) return;
    const running = this.refreshes.get(host.id);
    const config = this.currentInstructions();
    // A placement update can invalidate a full inspection without changing the host generation.
    if (running && running.seq === this.remoteProbeSeq.get(host.id) &&
        isDeepStrictEqual(running.config, config) && sameCatalog(running.catalog, catalog)) return running.task;
    running?.controller.abort();
    const seq = this.bumpRemoteProbeSeq(host.id);
    const controller = new AbortController();
    const parent = AbortSignal.any([this.hostLifetime(host.id).controller.signal, controller.signal]);
    const task = withTimeout(signal => this.inspectHost(host, config, 7_500, catalog, signal, seq),
      8_000, parent).then(() => undefined, () => undefined).finally(() => {
      if (this.refreshes.get(host.id)?.task === task) this.refreshes.delete(host.id);
    });
    this.refreshes.set(host.id, { seq, config, catalog, controller, task });
    return task;
  }

  async status(request?: AgentHubStatusRequest): Promise<AgentHubLocalSnapshot> {
    const online = (this.options.listRemoteHosts?.() ?? []).filter(entry => entry.connected);
    let catalog: RefreshCatalog | undefined;
    if (request?.refreshRemotes === true && !this.shuttingDown) {
      catalog = await withTimeout(signal => this.listCatalog(signal), 8_000).catch(error => {
        console.warn("[agent-hub] skill catalog:", errorMessage(error));
        return null;
      });
      await forEachHost(online, async ({ host }) => {
        const descriptor = this.findRemoteHost(host.id);
        if (!descriptor?.connected || this.shuttingDown || hostTargetKey(descriptor.host) !== hostTargetKey(host)) return;
        const relay = this.reconnect(host);
        await Promise.all([
          relay && withTimeout(relay, 8_000, this.hostLifetime(host.id).controller.signal).catch(() => undefined),
          this.refreshHost(host, catalog),
          this.discoverRemote(host, 7_500),
        ]);
      });
    } else {
      for (const { host } of online) this.onHostConnected(host);
    }
    const hostedMcp = this.options.mcpServer.hostedStatus();
    const socketStatus = this.socket.status();
    const instructions = this.currentInstructions();
    const skillMarketplaces = await this.skillMarketplacesList().catch(() => []);
    const [customMcpCatalog, mcpTargets, skills, localInstructions, discovered] = await Promise.all([
      this.custom.inspectCatalog(false).catch(() => undefined),
      this.mcpInstaller(hostedMcp.url ?? undefined).inspectAll(),
      catalog === null ? this.lastLocalSkills : this.inspectSkills(hostedMcp.mayWrite, catalog),
      this.localInstructionInstaller().inspectAll(instructions),
      this.discoverLocal(false, skillMarketplaces),
    ]);
    if (catalog !== null) this.lastLocalSkills = skills;
    const localSocketError = socketStatus.error ?? this.shimInstallError;
    const remoteHosts = this.options.listRemoteHosts ? this.buildRemoteHostsSnapshot(skills) : undefined;
    return {
      profile: this.profile,
      localSocketReady: this.supported && socketStatus.ready && !this.shimInstallError,
      localSocketPath: socketStatus.socketPath,
      ...(localSocketError ? { localSocketError } : {}),
      shimPath: this.shimPath,
      supported: this.supported,
      ...(!this.supported ? { unsupportedReason: "Windows 暂不支持托管 stdio 垫片与符号链接，请使用下方高级 HTTP 接入。" } : {}),
      mcpTargets,
      skills,
      skillMarketplaces,
      discoveredSkills: markDiscoveredSkills([...discovered, ...this.cachedRemoteCandidates()], {
        managedSkills: skills.flatMap(item => item.source.kind === "managed" && item.digest ? [{ slug: item.slug, digest: item.digest }] : []),
        excludedSlugs: new Set(skills.filter(item => item.source.kind !== "managed").map(item => item.slug)),
      }),
      hostedMcp,
      ...(remoteHosts !== undefined ? { remoteHosts } : {}),
      instructions,
      localInstructions,
      customMcpCatalog,
    };
  }

  customMcpList(): Promise<CustomMcpCatalogSnapshot> {
    return this.custom.inspectCatalog();
  }

  customMcpSave(request: CustomMcpSaveRequest): Promise<CustomMcpActionResult> {
    return this.custom.save(request);
  }

  customMcpDelete(request: CustomMcpDeleteRequest): Promise<CustomMcpActionResult> {
    return this.custom.delete(request);
  }

  customMcpSync(request?: CustomMcpSyncRequest): Promise<CustomMcpActionResult> {
    return this.custom.syncCatalog(request);
  }

  async mcpInstall(request: McpTargetActionRequest): Promise<AgentHubActionResult> {
    if (!this.supported) {
      return { ok: false, message: "当前平台暂不支持自动安装托管 stdio MCP。", snapshot: await this.status() };
    }
    if (!this.socket.status().ready) await this.start();
    const hostedUrl = this.options.mcpServer.hostedStatus().url ?? undefined;
    const result = await this.mcpInstaller(hostedUrl).installTarget(request.targetId, { force: request.force });
    const snapshot = await this.status();
    if (!result.ok) {
      return {
        ok: false,
        message: result.message,
        ...(result.needsConfirmation ? { needsConfirmation: true, confirmationReason: result.confirmationReason } : {}),
        snapshot,
      };
    }
    return { ok: true, snapshot };
  }

  async mcpUninstall(request: McpTargetActionRequest): Promise<AgentHubActionResult> {
    const hostedUrl = this.options.mcpServer.hostedStatus().url ?? undefined;
    const result = await this.mcpInstaller(hostedUrl).uninstallTarget(request.targetId);
    const snapshot = await this.status();
    return result.ok ? { ok: true, snapshot } : { ok: false, message: result.message, snapshot };
  }

  async mcpInstallAll(): Promise<AgentHubActionResult> {
    if (!this.supported) {
      return { ok: false, message: "当前平台暂不支持自动安装托管 stdio MCP。", snapshot: await this.status() };
    }
    if (!this.socket.status().ready) await this.start();
    const hostedUrl = this.options.mcpServer.hostedStatus().url ?? undefined;
    const results = await this.mcpInstaller(hostedUrl).installAllDefaults();
    const failed = results.filter((item) => !item.result.ok);
    const snapshot = await this.status();
    if (failed.length > 0) {
      const first = failed[0]!.result;
      return { ok: false, message: first.ok ? undefined : first.message, snapshot };
    }
    return { ok: true, snapshot };
  }

  async skillInstall(request: SkillActionRequest): Promise<AgentHubActionResult> {
    const assets = await this.listCatalog();
    const asset = assets.find((candidate) => candidate.slug === request.slug);
    if (!asset) {
      return { ok: false, message: `找不到 Skill：${request.slug}`, snapshot: await this.status() };
    }
    const result = await this.skillInstaller(this.options.mcpServer.hostedStatus().mayWrite).installSkill(asset, { force: request.force });
    this.localDiscovery = undefined;
    const snapshot = await this.status();
    if (!result.ok) {
      return {
        ok: false,
        message: result.message,
        ...(result.needsConfirmation ? { needsConfirmation: true, confirmationReason: result.confirmationReason } : {}),
        snapshot,
      };
    }
    return { ok: true, snapshot };
  }

  async skillUninstall(request: SkillActionRequest): Promise<AgentHubActionResult> {
    const result = await this.skillInstaller(this.options.mcpServer.hostedStatus().mayWrite).uninstallSkill(request.slug, { force: request.force });
    this.localDiscovery = undefined;
    const snapshot = await this.status();
    if (!result.ok) {
      return {
        ok: false,
        message: result.message,
        ...(result.needsConfirmation ? { needsConfirmation: true, confirmationReason: result.confirmationReason } : {}),
        snapshot,
      };
    }
    return { ok: true, snapshot };
  }

  async skillsSyncAll(): Promise<AgentHubActionResult> {
    const assets = (await this.listCatalog()).filter(asset => asset.source.kind === "builtin" && skillInScope(asset, "local"));
    const results = await this.skillInstaller(this.options.mcpServer.hostedStatus().mayWrite).syncAllEligible(assets);
    const failed = results.filter((item) => !item.ok);
    this.localDiscovery = undefined;
    const snapshot = await this.status();
    if (failed.length > 0) {
      return { ok: false, message: failed[0]!.message, snapshot };
    }
    return { ok: true, snapshot };
  }

  skillMarketplacesList(): Promise<SkillMarketplaceRecord[]> {
    return this.markets.list();
  }

  skillMarketplaceSave(request: SkillMarketplaceSaveRequest): Promise<SkillMarketplaceActionResult> {
    return this.changeMarketplace(() => this.markets.save(request));
  }

  skillMarketplaceDelete(request: SkillMarketplaceDeleteRequest): Promise<SkillMarketplaceActionResult> {
    return this.changeMarketplace(() => this.markets.delete(request));
  }

  private async changeMarketplace(
    change: () => Promise<SkillMarketplaceRecord | void>,
  ): Promise<SkillMarketplaceActionResult> {
    let result;
    try {
      const marketplace = await change();
      this.localDiscovery = undefined;
      result = { ok: true, ...(marketplace && { marketplace }) };
    } catch (error) {
      result = { ok: false, message: errorMessage(error) };
    }
    const snapshot = await this.status();
    return { ...result, snapshot, marketplaces: snapshot.skillMarketplaces ?? [] };
  }

  private async discoverLocal(refresh = false, records?: readonly SkillMarketplaceRecord[]) {
    const marketplaces = records ?? await this.skillMarketplacesList();
    const marketsKey = JSON.stringify(marketplaces);
    if (refresh || !this.localDiscovery || this.localDiscovery.marketsKey !== marketsKey || Date.now() - this.localDiscovery.at >= 30_000) {
      this.localDiscovery = {
        at: Date.now(), marketsKey,
        results: scanLocalSkills({ homeDir: this.homeDir, hostName: this.macLabel, marketplaces }).catch(() => []),
      };
    }
    return this.localDiscovery.results;
  }

  private cachedRemoteCandidates() {
    return (this.options.listRemoteHosts?.() ?? []).flatMap(({ host }) => this.remoteDiscovery.get(host.id) ?? []);
  }

  private currentRemoteHost(host: HostRecord, generation: number) {
    const current = this.findRemoteHost(host.id);
    return !this.shuttingDown && current?.connected && hostTargetKey(current.host) === hostTargetKey(host)
      && this.isRemoteGenerationCurrent(host.id, generation);
  }

  private async discoverRemote(host: HostRecord, timeoutMs?: number) {
    const runner = this.options.remoteRunner;
    if (!runner || this.shuttingDown) return [];
    const pending = this.discoveryRuns.get(host.id);
    if (pending) return pending;
    const gen = this.remoteGeneration(host.id);
    const scan = readRemoteSkillSources(host, { runner, timeoutMs, signal: this.hostLifetime(host.id).controller.signal }).then(results => {
      if (!this.currentRemoteHost(host, gen) || this.discoveryRuns.get(host.id) !== scan) return [];
      this.remoteDiscovery.set(host.id, results);
      return results;
    });
    this.discoveryRuns.set(host.id, scan);
    try {
      return await scan;
    } finally {
      if (this.discoveryRuns.get(host.id) === scan) this.discoveryRuns.delete(host.id);
    }
  }

  private async refreshChangedCandidates(host: HostRecord, slugs: ReadonlySet<string>) {
    if (slugs.size === 0) return;
    const scanning = this.discoveryRuns.delete(host.id);
    const affected = this.remoteDiscovery.get(host.id)?.some(item => slugs.has(item.slug)
      && (item.originClient === "claude" || item.originClient === "agy" || item.originClient === "agents"));
    if (scanning || affected) await this.discoverRemote(host);
  }

  private async readHostTree(hostId: string, path: string) {
    if (hostId === "local") return readLocalSkillTree(path);
    const descriptor = this.findRemoteHost(hostId);
    if (!descriptor?.connected || !this.options.remoteRunner) throw new Error("远程主机未连接。");
    const gen = this.remoteGeneration(hostId);
    const data = await pullRemoteSkillTree(descriptor.host, path, { runner: this.options.remoteRunner });
    if (!this.currentRemoteHost(descriptor.host, gen)) throw new Error("远程主机已变更，请重新扫描。");
    return data;
  }

  private onlineSkillHosts() {
    return (this.options.listRemoteHosts?.() ?? []).filter(item => item.connected).map(item => item.host);
  }

  private async refreshSkillPlacements(host: HostRecord, assets: readonly LocalSkillAsset[]) {
    const runner = this.options.remoteRunner;
    const gen = this.remoteGeneration(host.id);
    if (!runner || !this.currentRemoteHost(host, gen)) return;
    const seq = this.bumpRemoteProbeSeq(host.id);
    const result = await withTimeout(signal => inspectRemoteSkills(host, assets.filter(asset => asset.remoteSupported), {
      runner, profile: this.profile, timeoutMs: 12_000, signal,
      writeEnabled: this.remoteStore?.getActiveGrant(host)?.policy.allowWrite === true,
    }), 12_000, this.hostLifetime(host.id).controller.signal).catch(() => undefined);
    if (result && this.remoteProbeSeq.get(host.id) === seq && this.currentRemoteHost(host, gen)) {
      this.remoteSkills.set(host.id, result.skills);
    }
  }

  private async refreshManagedPlacements() {
    const assets = await this.listCatalog();
    await forEachHost(this.onlineSkillHosts(), host => this.refreshSkillPlacements(host, assets));
  }

  private async skillFailure(error: unknown): Promise<AgentHubActionResult> {
    return { ok: false, message: errorMessage(error), snapshot: await this.status() };
  }

  async skillsScan(request: SkillsScanRequest = {}): Promise<AgentHubActionResult> {
    await Promise.all([
      this.discoverLocal(true),
      request.includeRemotes && forEachHost(this.onlineSkillHosts(), async host => { await this.discoverRemote(host); }),
    ]);
    return { ok: true, snapshot: await this.status() };
  }

  async skillAdopt(request: SkillAdoptRequest): Promise<AgentHubActionResult> {
    const { hostId, originPath, originClient, expectedDigest } = request;
    if (hostId !== "local" && !request.confirmRemote) {
      return { ok: false, needsConfirmation: true, message: "请确认远程 Skill 的来源和内容。", snapshot: await this.status() };
    }
    try {
      const remote = hostId === "local" ? undefined : this.findRemoteHost(hostId);
      if (hostId !== "local" && !remote?.connected) throw new Error("远程主机未连接。");
      const candidates = remote
        ? markDiscoveredSkills(this.remoteDiscovery.get(hostId) ?? await this.discoverRemote(remote.host), {})
        : await this.discoverLocal();
      const item = candidates.find(candidate => candidate.originPath === originPath && candidate.originClient === originClient);
      if (!item) throw new Error("找不到该 Skill 来源，请重新扫描。");
      const slug = request.slug ?? item.slug;
      const catalog = await this.listCatalog();
      if (!isManagedSkillSlug(slug) || catalog.some(asset => asset.source.kind !== "managed" &&
          (asset.slug === slug || asset.slug === item.slug))) throw new Error("此 Skill 名称已被保留。");
      if (this.managed.get(slug)) throw new Error("中心库已存在该名称的 Skill。");
      const { files, digest } = await this.readHostTree(hostId, originPath);
      if (digest !== (expectedDigest ?? item.digest)) throw new Error("Skill 内容在预览后已变化，请重新扫描。");
      await this.managed.adoptFromTree(slug, files, {
        scope: request.scope, hostIds: request.hostIds, upstream: candidateUpstream(item),
      });
      if (request.syncAfterAdopt) return this.skillDistribute({ slug });
      await this.refreshManagedPlacements();
      return { ok: true, snapshot: await this.status() };
    } catch (error) { return this.skillFailure(error); }
  }

  async skillManagedUpdateConfig(request: SkillManagedUpdateConfigRequest): Promise<AgentHubActionResult> {
    try {
      await this.managed.updateConfig(request.slug, request);
      return { ok: true, snapshot: await this.status() };
    } catch (error) { return this.skillFailure(error); }
  }

  async skillManagedPull(request: SkillManagedPullRequest & { expectedDigest?: string }): Promise<AgentHubActionResult> {
    try {
      const { slug, from } = request;
      const record = this.managed.get(slug);
      if (!record) throw new Error("找不到中心库 Skill。");
      const hostId = from === "upstream" ? record.upstream.originHostId : from;
      if (hostId !== "local" && !request.confirmRemote) {
        return { ok: false, needsConfirmation: true, message: "请确认从远程主机拉取 Skill。", snapshot: await this.status() };
      }
      let path = hostId === "local" ? join(this.homeDir, ".agents", "skills", slug) : `~/.agents/skills/${slug}`;
      let upstream;
      let expectedDigest: string | undefined;
      if (from === "upstream") {
        const remote = hostId === "local" ? undefined : this.findRemoteHost(hostId);
        if (hostId !== "local" && !remote?.connected) throw new Error("远程主机未连接。");
        const candidates = remote ? await this.discoverRemote(remote.host) : await readLocalSkillSources({
          homeDir: this.homeDir, hostName: this.macLabel, marketplaces: await this.skillMarketplacesList(),
        });
        const item = findUpstream(record, candidates);
        if (!item) throw new Error("无法验证原 Skill 来源，请重新扫描。");
        upstream = candidateUpstream(item);
        path = item.originPath;
        expectedDigest = item.digest;
        if (record.upstream.latestUpstreamDigest && expectedDigest !== record.upstream.latestUpstreamDigest) {
          throw new Error("上游内容在检查后已变化，请重新检查更新。");
        }
      }
      const { files, digest } = await this.readHostTree(hostId, path);
      if ((expectedDigest && digest !== expectedDigest) || (request.expectedDigest && digest !== request.expectedDigest)) {
        throw new Error("Skill 内容在扫描后已变化，请重新检查更新。");
      }
      await this.managed.updateTree(slug, files, upstream, record.updatedAt);
      if (hostId === "local") this.localDiscovery = undefined;
      await this.refreshManagedPlacements();
      return { ok: true, snapshot: await this.status() };
    } catch (error) { return this.skillFailure(error); }
  }

  async skillManagedCheckUpdates(request: SkillManagedCheckUpdatesRequest = {}): Promise<AgentHubActionResult> {
    try {
      const marketplaces = await this.skillMarketplacesList();
      const upstreamHosts = new Set(this.managed.list().map(item => item.upstream.originHostId));
      const remoteCandidates: DiscoveredSkillCandidate[] = [];
      await forEachHost(this.onlineSkillHosts().filter(host => upstreamHosts.has(host.id)), async host => {
        remoteCandidates.push(...await this.discoverRemote(host));
      });
      const local = await checkManagedSkillUpdates(this.managed, {
        ...request, marketplaces, homeDir: this.homeDir, hostName: this.macLabel, pathEnv: this.cliSearchPath(),
        remoteCandidates,
      });
      this.localDiscovery = { at: Date.now(), marketsKey: JSON.stringify(marketplaces), results: Promise.resolve(local) };
      return { ok: true, snapshot: await this.status() };
    } catch (error) { return this.skillFailure(error); }
  }

  async skillManagedDelete({ slug, uninstallTargets }: SkillManagedDeleteRequest): Promise<AgentHubActionResult> {
    try {
      if (!this.managed.get(slug)) throw new Error("找不到中心库 Skill。");
      if (uninstallTargets) {
        const failures: string[] = [];
        const local = await this.skillInstaller(false).uninstallSkill(slug, { managedOnly: true });
        if (!local.ok) failures.push(local.message ?? "本机卸载失败。");
        this.localDiscovery = undefined;
        await forEachHost(this.onlineSkillHosts(), async host => {
          const runner = this.options.remoteRunner;
          if (!runner) { failures.push(`${host.displayName} SSH 未连接。`); return; }
          const gen = this.remoteGeneration(host.id);
          const result = await uninstallRemoteSkill(host, slug, { runner, profile: this.profile, managedOnly: true });
          if (!result.ok) failures.push(result.message ?? `${host.displayName} 卸载失败。`);
          else if (this.currentRemoteHost(host, gen)) await this.refreshChangedCandidates(host, new Set([slug]));
        });
        if (failures.length) {
          await this.refreshManagedPlacements();
          throw new Error(failures.join("\n"));
        }
      }
      await this.managed.delete(slug);
      for (const [id, statuses] of this.remoteSkills) {
        this.remoteSkills.set(id, statuses.filter(item => item.slug !== slug || item.source.kind !== "managed"));
      }
      return { ok: true, snapshot: await this.status() };
    } catch (error) { return this.skillFailure(error); }
  }

  async skillDistribute(request: SkillDistributeRequest = {}): Promise<SkillDistributeResult> {
    const catalog = await this.listCatalog();
    const assets = catalog.filter(asset => asset.source.kind !== "kb-entry" && (!request.slug || asset.slug === request.slug));
    const targets: Array<HostRecord | undefined> = [undefined, ...this.onlineSkillHosts()]
      .filter(host => !request.hostId || (host?.id ?? "local") === request.hostId);
    let syncedCount = 0, skippedCount = 0, failedCount = 0;
    let message: string | undefined;
    let needsConfirmation = false;
    const fail = (reason: string, count = 1) => { failedCount += count; message ??= reason; };
    if (request.slug && !assets.length) fail("找不到可分发的 Skill。");
    else if (!targets.length) fail("找不到已连接的目标主机。");
    const installer = this.skillInstaller(this.options.mcpServer.hostedStatus().mayWrite);
    await forEachHost(targets, async host => {
      const hostId = host?.id ?? "local";
      const selected = assets.filter(asset => (request.hostId || skillInScope(asset, hostId)) && (!host || asset.remoteSupported));
      skippedCount += assets.length - selected.length;
      if (!selected.length) return;
      const generation = this.remoteGeneration(hostId);
      const runner = this.options.remoteRunner;
      const remote = host && runner && {
        runner, profile: this.profile, writeEnabled: this.remoteStore?.getActiveGrant(host)?.policy.allowWrite === true,
      };
      if (host && !remote) { fail("SSH 通道未就绪。", selected.length); return; }
      let states: LocalSkillAssetStatus[];
      try {
        states = host && remote ? (await inspectRemoteSkills(host, selected, remote)).skills : await installer.inspectSkills(selected);
      } catch (error) { fail(errorMessage(error), selected.length); return; }
      const changed = new Set<string>();
      for (const [index, asset] of selected.entries()) {
        const status = states[index];
        if ((status.state === "installed" && !request.force) || status.needsWritePermission) { skippedCount++; continue; }
        if (status.state === "conflict" || (status.state === "modified" && !request.force)) {
          if (request.slug && request.hostId) {
            needsConfirmation = status.state === "modified";
            fail(status.detail ?? "目标 Skill 存在冲突。");
          } else skippedCount++;
          continue;
        }
        if (host && !this.currentRemoteHost(host, generation)) { fail("主机已断开或发生变更。"); continue; }
        const result = host && remote
          ? await installRemoteSkill(host, asset, { ...remote, force: request.force })
          : await installer.installSkill(asset, { force: request.force });
        if (result.ok) {
          changed.add(asset.slug);
          syncedCount++;
        } else fail(result.message ?? `无法分发 Skill ${asset.slug}`);
      }
      if (host && this.currentRemoteHost(host, generation)) {
        await Promise.all([this.refreshSkillPlacements(host, catalog), this.refreshChangedCandidates(host, changed)]);
      }
      if (!host && changed.size) this.localDiscovery = undefined;
    });
    return {
      ok: !failedCount, syncedCount, skippedCount, failedCount, message,
      ...(needsConfirmation ? { needsConfirmation, confirmationReason: "modified" as const } : {}),
      snapshot: await this.status(),
    };
  }

  // ---- Phase 2B Remote Linux Knowledge Sharing ----

  async remoteProbe(request: RemoteHostRequest): Promise<AgentHubActionResult> {
    const descriptor = this.findRemoteHost(request.hostId);
    if (!descriptor) {
      return { ok: false, message: "找不到对应的远程主机。", snapshot: await this.status() };
    }
    if (!this.options.remoteDaemons || !this.options.remoteRunner) {
      return { ok: false, message: "远程知识库中继服务未就绪。", snapshot: await this.status() };
    }
    const plan = await this.remoteProvisionPlan(request);
    return { ok: plan.ok, message: plan.message, snapshot: await this.status() };
  }

  async remoteEnable(request: RemoteHostRequest): Promise<AgentHubActionResult> {
    const descriptor = this.findRemoteHost(request.hostId);
    if (!descriptor) {
      return { ok: false, message: "找不到对应的远程主机。", snapshot: await this.status() };
    }
    if (!this.remoteStore || !this.remoteBridge || !this.options.remoteDaemons || !this.options.remoteRunner) {
      return { ok: false, message: "远程知识库中继服务未就绪。", snapshot: await this.status() };
    }
    if (this.remoteConnecting.has(descriptor.host.id) || this.remoteEnabling.has(descriptor.host.id)) {
      return { ok: false, message: "正在连接该远程主机，请稍候。", snapshot: await this.status() };
    }
    const upgrade = this.remoteUpgradeRequired.has(descriptor.host.id)
      || this.remoteBridge.state(descriptor.host.id).relayState === "upgrade_required";
    const enabled = this.remoteStore.enable(descriptor.host);
    if (!enabled.ok) {
      const conflictHost = this.findRemoteHost(enabled.conflictHostId)?.host.displayName ?? enabled.conflictHostId;
      return {
        ok: false,
        message: `另一条指向同一 SSH 账号的主机「${conflictHost}」已开启共享，请先停用那一条。`,
        snapshot: await this.status(),
      };
    }
    const gen = this.remoteGeneration(descriptor.host.id);
    this.remoteEnabling.add(descriptor.host.id);
    try {
      const probe = await this.options.remoteDaemons.probeReadOnly(descriptor.host);
      if (!this.isRemoteGenerationCurrent(descriptor.host.id, gen) || !this.remoteStore.getActiveGrant(descriptor.host)) {
        return { ok: false, message: "远程主机状态已变更，操作已取消。", snapshot: await this.status() };
      }
      this.bumpRemoteProbeSeq(descriptor.host.id);
      this.remoteProbes.set(descriptor.host.id, { ...probe, agyDetected: probe.agyDetected ?? false });
      if (!probe.supported) {
        this.remoteStore.disable(descriptor.host.id);
        return {
          ok: false,
          message: probe.unsupportedReason ?? "这台主机暂不支持远程知识库中继。",
          snapshot: await this.status(),
        };
      }
      this.reconnectFailures.delete(descriptor.host.id);
      const bridgeState = await this.connectRemoteHost(descriptor.host, upgrade, gen);
      if (!this.isRemoteGenerationCurrent(descriptor.host.id, gen)) {
        return { ok: false, message: "远程主机状态已变更，操作已取消。", snapshot: await this.status() };
      }
      const inspection = await inspectRemoteHost(descriptor.host, {
        runner: this.options.remoteRunner,
        profile: this.profile,
        knownHostedUrl: this.options.mcpServer.hostedStatus().url ?? undefined,
      }).catch(() => undefined);
      if (inspection && this.isRemoteGenerationCurrent(descriptor.host.id, gen)) {
        this.bumpRemoteProbeSeq(descriptor.host.id);
        this.remoteMcpTargets.set(descriptor.host.id, inspection.mcpTargets);
        const latestProbe = this.remoteProbes.get(descriptor.host.id);
        if (latestProbe) {
          this.remoteProbes.set(descriptor.host.id, {
            ...latestProbe,
            claudeDetected: inspection.claudeDetected,
            codexDetected: inspection.codexDetected,
            agyDetected: inspection.agyDetected,
          });
        }
      }
      if (bridgeState.relayState === "upgrade_required") {
        this.remoteUpgradeRequired.add(descriptor.host.id);
        this.remoteStore.disable(descriptor.host.id);
        this.options.remoteDaemons.releaseRelay(descriptor.host.id);
        this.remoteEndpoints.delete(descriptor.host.id);
        return { ok: false, message: "远程后台进程版本较旧，需要升级后台进程以支持反向 MCP。", snapshot: await this.status() };
      }
      this.remoteUpgradeRequired.delete(descriptor.host.id);
      if (bridgeState.relayState === "error") {
        return { ok: false, message: bridgeState.relayError ?? "远程知识库通道连接失败。", snapshot: await this.status() };
      }
      return { ok: true, snapshot: await this.status() };
    } catch (error) {
      if (this.isRemoteGenerationCurrent(descriptor.host.id, gen)) {
        this.remoteStore.disable(descriptor.host.id);
        this.options.remoteDaemons.releaseRelay(descriptor.host.id);
        this.remoteEndpoints.delete(descriptor.host.id);
      }
      return { ok: false, message: `开启远程知识库共享失败：${errorMessage(error)}`, snapshot: await this.status() };
    } finally {
      this.remoteEnabling.delete(descriptor.host.id);
    }
  }

  async remoteDisable(request: RemoteHostRequest): Promise<AgentHubActionResult> {
    this.bumpRemoteGeneration(request.hostId);
    this.remoteUpgradeRequired.delete(request.hostId);
    this.remoteStore?.disable(request.hostId);
    this.remoteBridge?.disconnect(request.hostId, { sendUnregister: true });
    this.options.remoteDaemons?.releaseRelay(request.hostId);
    this.remoteEndpoints.delete(request.hostId);
    return { ok: true, snapshot: await this.status() };
  }

  async remoteUpdatePolicy(request: RemotePolicyUpdateRequest): Promise<AgentHubActionResult> {
    if (!this.remoteStore) {
      return { ok: false, message: "远程知识库中继服务未就绪。", snapshot: await this.status() };
    }
    const updated = this.remoteStore.updatePolicy(request.hostId, {
      ...(request.allowWrite !== undefined ? { allowWrite: request.allowWrite } : {}),
      ...(request.allowCrossHostRaw !== undefined ? { allowCrossHostRaw: request.allowCrossHostRaw } : {}),
    });
    if (!updated) {
      return { ok: false, message: "请先为该主机开启知识库共享。", snapshot: await this.status() };
    }
    if (request.allowWrite !== undefined) {
      const gen = this.remoteGeneration(request.hostId);
      if (this.remoteSkills.has(request.hostId)) {
        const assets = await this.listCatalog();
        const descriptor = this.findRemoteHost(request.hostId);
        const latestSkills = this.remoteSkills.get(request.hostId);
        const currentGrant = descriptor ? this.remoteStore.getActiveGrant(descriptor.host) : undefined;
        if (latestSkills && currentGrant && this.isRemoteGenerationCurrent(request.hostId, gen)) {
          const writeSlugSet = new Set(assets.filter((asset) => asset.requiresWrite).map((asset) => asset.slug));
          this.bumpRemoteProbeSeq(request.hostId);
          this.remoteSkills.set(
            request.hostId,
            latestSkills.map((skill) => ({
              ...skill,
              needsWritePermission: writeSlugSet.has(skill.slug) && !currentGrant.policy.allowWrite,
            })),
          );
        }
      }
    }
    return { ok: true, snapshot: await this.status() };
  }

  async remoteMcpInstall(request: RemoteMcpTargetActionRequest): Promise<AgentHubActionResult> {
    const descriptor = this.findRemoteHost(request.hostId);
    if (!descriptor || !this.options.remoteRunner) {
      return { ok: false, message: "找不到对应的远程主机或 SSH 通道未就绪。", snapshot: await this.status() };
    }
    if (!this.remoteStore?.getActiveGrant(descriptor.host)) {
      return { ok: false, message: "请先为该主机开启知识库共享，再写入远端 CLI 配置。", snapshot: await this.status() };
    }
    const gen = this.remoteGeneration(descriptor.host.id);
    try {
      let endpoint = this.remoteEndpoints.get(descriptor.host.id);
      const hasShimMeta = (ep?: RemoteRelayEndpoint): boolean =>
        Boolean(ep?.execPath && (ep.engine === "rust" || ep.entryPath));
      if (!hasShimMeta(endpoint) && this.options.remoteDaemons) {
        endpoint = await this.options.remoteDaemons.ensureRelay(descriptor.host, endpoint ? { refresh: true } : undefined);
        if (!this.isRemoteGenerationCurrent(descriptor.host.id, gen) || !this.remoteStore.getActiveGrant(descriptor.host)) {
          this.options.remoteDaemons.releaseRelay(descriptor.host.id);
          return { ok: false, message: "远程主机状态已变更，操作已取消。", snapshot: await this.status() };
        }
        this.remoteEndpoints.set(descriptor.host.id, endpoint);
      }
      if (!endpoint || !hasShimMeta(endpoint)) {
        return { ok: false, message: "远程知识库中继尚未就绪，请先开启共享并等待通道连通。", snapshot: await this.status() };
      }
      await this.ensureRemoteShim(descriptor.host, endpoint);
      if (!this.isRemoteGenerationCurrent(descriptor.host.id, gen) || !this.remoteStore.getActiveGrant(descriptor.host)) {
        return { ok: false, message: "远程主机状态已变更，操作已取消。", snapshot: await this.status() };
      }
      const result = await installRemoteMcp(descriptor.host, request.client, {
        runner: this.options.remoteRunner,
        profile: this.profile,
        knownHostedUrl: this.options.mcpServer.hostedStatus().url ?? undefined,
        force: request.force,
      });
      const inspection = await inspectRemoteHost(descriptor.host, {
        runner: this.options.remoteRunner,
        profile: this.profile,
        knownHostedUrl: this.options.mcpServer.hostedStatus().url ?? undefined,
      }).catch(() => undefined);
      if (inspection && this.isRemoteGenerationCurrent(descriptor.host.id, gen)) {
        this.bumpRemoteProbeSeq(descriptor.host.id);
        this.remoteMcpTargets.set(descriptor.host.id, inspection.mcpTargets);
      }
      const snapshot = await this.status();
      if (!result.ok) {
        return {
          ok: false,
          message: result.message,
          ...(result.needsConfirmation ? { needsConfirmation: true, confirmationReason: result.confirmationReason } : {}),
          snapshot,
        };
      }
      return { ok: true, snapshot };
    } catch (error) {
      return { ok: false, message: `写入远端 MCP 配置失败：${errorMessage(error)}`, snapshot: await this.status() };
    }
  }

  async remoteMcpUninstall(request: RemoteMcpTargetActionRequest): Promise<AgentHubActionResult> {
    const descriptor = this.findRemoteHost(request.hostId);
    if (!descriptor || !this.options.remoteRunner) {
      return { ok: false, message: "找不到对应的远程主机或 SSH 通道未就绪。", snapshot: await this.status() };
    }
    const gen = this.remoteGeneration(descriptor.host.id);
    try {
      const result = await uninstallRemoteMcp(descriptor.host, request.client, {
        runner: this.options.remoteRunner,
        profile: this.profile,
        knownHostedUrl: this.options.mcpServer.hostedStatus().url ?? undefined,
      });
      const inspection = await inspectRemoteHost(descriptor.host, {
        runner: this.options.remoteRunner,
        profile: this.profile,
        knownHostedUrl: this.options.mcpServer.hostedStatus().url ?? undefined,
      }).catch(() => undefined);
      if (inspection && this.isRemoteGenerationCurrent(descriptor.host.id, gen)) {
        this.bumpRemoteProbeSeq(descriptor.host.id);
        this.remoteMcpTargets.set(descriptor.host.id, inspection.mcpTargets);
      }
      const snapshot = await this.status();
      return result.ok ? { ok: true, snapshot } : { ok: false, message: result.message, snapshot };
    } catch (error) {
      return { ok: false, message: `撤回远端 MCP 配置失败：${errorMessage(error)}`, snapshot: await this.status() };
    }
  }

  // ---- Phase 2C Global Instructions, Remote Skills & New-Host 3-Step Provisioning ----

  async instructionsGet(): Promise<GlobalInstructionsConfig> {
    return this.currentInstructions();
  }

  async instructionsSave(request: InstructionsSaveRequest): Promise<AgentHubActionResult> {
    if (!this.instructionStore) {
      return { ok: false, message: "全局指令存储尚未初始化。", snapshot: await this.status() };
    }
    try {
      const saved = this.instructionStore.save(request);
      await this.refreshInspectedRemoteInstructions(saved);
      return { ok: true, snapshot: await this.status() };
    } catch (error) {
      return { ok: false, message: `保存全局指令失败：${errorMessage(error)}`, snapshot: await this.status() };
    }
  }

  async instructionPreview(request: InstructionTargetRequest): Promise<InstructionPreviewResult> {
    const config = this.currentInstructions();
    if (request.hostId === "local") {
      return this.localInstructionInstaller().previewTarget(request.targetId, config);
    }
    const descriptor = this.findRemoteHost(request.hostId);
    if (!descriptor || !this.options.remoteRunner) {
      return { ok: false, message: "找不到对应的远程主机或 SSH 通道未就绪。" };
    }
    const client = parseRemoteInstructionClient(request.targetId, descriptor.host.id);
    if (!client) {
      return { ok: false, message: "找不到该远端全局指令目标。" };
    }
    return previewRemoteInstruction(descriptor.host, client, config, {
      runner: this.options.remoteRunner,
      profile: this.profile,
    });
  }

  async instructionApply(request: InstructionTargetRequest): Promise<AgentHubActionResult> {
    const config = this.currentInstructions();
    if (request.hostId === "local") {
      const result = await this.localInstructionInstaller().applyTarget(request.targetId, config, { force: request.force });
      const snapshot = await this.status();
      if (!result.ok) return this.instructionFailure(result, snapshot);
      return { ok: true, snapshot };
    }
    const descriptor = this.findRemoteHost(request.hostId);
    if (!descriptor || !this.options.remoteRunner) {
      return { ok: false, message: "找不到对应的远程主机或 SSH 通道未就绪。", snapshot: await this.status() };
    }
    const client = parseRemoteInstructionClient(request.targetId, descriptor.host.id);
    if (!client) {
      return { ok: false, message: "找不到该远端全局指令目标。", snapshot: await this.status() };
    }
    const gen = this.remoteGeneration(descriptor.host.id);
    const result = await applyRemoteInstruction(descriptor.host, client, config, {
      runner: this.options.remoteRunner,
      profile: this.profile,
      force: request.force,
    });
    const inspected = await inspectRemoteInstructions(descriptor.host, config, {
      runner: this.options.remoteRunner,
      profile: this.profile,
    }).catch(() => undefined);
    if (inspected && this.isRemoteGenerationCurrent(descriptor.host.id, gen)) {
      this.bumpRemoteProbeSeq(descriptor.host.id);
      this.remoteInstructions.set(descriptor.host.id, inspected);
    }
    const snapshot = await this.status();
    if (!result.ok) return this.instructionFailure(result, snapshot);
    return { ok: true, snapshot };
  }

  async instructionRemove(request: InstructionTargetRequest): Promise<AgentHubActionResult> {
    const config = this.currentInstructions();
    if (request.hostId === "local") {
      const result = await this.localInstructionInstaller().removeTarget(request.targetId, config, { force: request.force });
      const snapshot = await this.status();
      if (!result.ok) return this.instructionFailure(result, snapshot);
      return { ok: true, snapshot };
    }
    const descriptor = this.findRemoteHost(request.hostId);
    if (!descriptor || !this.options.remoteRunner) {
      return { ok: false, message: "找不到对应的远程主机或 SSH 通道未就绪。", snapshot: await this.status() };
    }
    const client = parseRemoteInstructionClient(request.targetId, descriptor.host.id);
    if (!client) {
      return { ok: false, message: "找不到该远端全局指令目标。", snapshot: await this.status() };
    }
    const gen = this.remoteGeneration(descriptor.host.id);
    const result = await removeRemoteInstruction(descriptor.host, client, config, {
      runner: this.options.remoteRunner,
      profile: this.profile,
      force: request.force,
    });
    const inspected = await inspectRemoteInstructions(descriptor.host, config, {
      runner: this.options.remoteRunner,
      profile: this.profile,
    }).catch(() => undefined);
    if (inspected && this.isRemoteGenerationCurrent(descriptor.host.id, gen)) {
      this.bumpRemoteProbeSeq(descriptor.host.id);
      this.remoteInstructions.set(descriptor.host.id, inspected);
    }
    const snapshot = await this.status();
    if (!result.ok) return this.instructionFailure(result, snapshot);
    return { ok: true, snapshot };
  }

  async instructionsSyncLocal(): Promise<AgentHubActionResult> {
    const config = this.currentInstructions();
    const { results } = await this.localInstructionInstaller().syncDefaultTargets(config);
    const failed = results.filter((item) => !item.ok);
    const snapshot = await this.status();
    if (failed.length > 0) {
      return { ok: false, message: failed[0]!.message, snapshot };
    }
    return { ok: true, snapshot };
  }

  async instructionsSyncScope(request: InstructionsSyncScopeRequest): Promise<AgentHubActionResult> {
    const config = this.currentInstructions();
    if (request.scope === "local") {
      return this.instructionsSyncLocal();
    }
    if (request.scope === "global") {
      const errors: string[] = [];
      let appliedCount = 0;
      let offlineHosts = 0;
      const { results: localResults } = await this.localInstructionInstaller().syncDefaultTargets(config);
      for (const item of localResults) {
        if (item.ok) appliedCount += 1;
        else if (item.message) errors.push(item.message);
      }
      const remoteHosts = this.options.listRemoteHosts?.() ?? [];
      await Promise.all(remoteHosts.map(async (descriptor) => {
        if (!descriptor.connected) {
          offlineHosts += 1;
          return;
        }
        const hostSync = await this.syncRemoteHostInstructions(descriptor, config);
        appliedCount += hostSync.applied;
        errors.push(...hostSync.errors);
      }));
      const snapshot = await this.status();
      if (errors.length > 0) {
        return { ok: false, message: errors[0], snapshot };
      }
      const note = offlineHosts > 0
        ? `已同步本机及在线远程主机（共更新 ${appliedCount} 项，${offlineHosts} 台离线主机已跳过）。`
        : undefined;
      return { ok: true, ...(note ? { message: note } : {}), snapshot };
    }
    const descriptor = this.findRemoteHost(request.scope);
    if (!descriptor || !this.options.remoteRunner) {
      return { ok: false, message: "找不到对应的远程主机或 SSH 通道未就绪。", snapshot: await this.status() };
    }
    if (!descriptor.connected) {
      return { ok: false, message: `主机「${descriptor.host.displayName}」当前离线，连接 SSH 后才能同步。`, snapshot: await this.status() };
    }
    const hostSync = await this.syncRemoteHostInstructions(descriptor, config);
    const snapshot = await this.status();
    if (hostSync.errors.length > 0) {
      return { ok: false, message: hostSync.errors[0], snapshot };
    }
    return { ok: true, snapshot };
  }

  private async refreshInspectedRemoteInstructions(config: GlobalInstructionsConfig): Promise<void> {
    const descriptors = this.options.listRemoteHosts?.() ?? [];
    await Promise.all(descriptors.map(async (descriptor) => {
      const cached = this.remoteInstructions.get(descriptor.host.id);
      if (!cached) return;
      if (descriptor.connected && this.options.remoteRunner) {
        const gen = this.remoteGeneration(descriptor.host.id);
        const inspected = await inspectRemoteInstructions(descriptor.host, config, {
          runner: this.options.remoteRunner,
          profile: this.profile,
        }).catch(() => undefined);
        if (inspected && this.isRemoteGenerationCurrent(descriptor.host.id, gen)) {
          this.bumpRemoteProbeSeq(descriptor.host.id);
          this.remoteInstructions.set(descriptor.host.id, inspected);
        }
        return;
      }
      // Keep offline cached targets coherent when instructions transition between empty and non-empty.
      this.remoteInstructions.set(
        descriptor.host.id,
        cached.map((target) => {
          const hasBody = composeInstructionBody(config, target.client, descriptor.host.id).length > 0;
          if (!hasBody && (target.state === "not_installed" || target.state === "installed" || target.state === "update_available")) {
            return { ...target, state: "empty_source" };
          }
          if (hasBody && target.state === "empty_source") {
            return { ...target, state: target.currentRev ? "update_available" : "not_installed" };
          }
          return target;
        }),
      );
    }));
  }

  private async syncRemoteHostInstructions(
    descriptor: AgentHubRemoteHostDescriptor,
    config: GlobalInstructionsConfig,
  ): Promise<{ applied: number; errors: string[] }> {
    if (!this.options.remoteRunner) {
      return { applied: 0, errors: [`${descriptor.host.displayName}: SSH 通道未就绪`] };
    }
    const gen = this.remoteGeneration(descriptor.host.id);
    const errors: string[] = [];
    let applied = 0;
    try {
      const inspected = await inspectRemoteInstructions(descriptor.host, config, {
        runner: this.options.remoteRunner,
        profile: this.profile,
      });
      if (!this.isRemoteGenerationCurrent(descriptor.host.id, gen)) {
        return { applied: 0, errors: [] };
      }
      this.bumpRemoteProbeSeq(descriptor.host.id);
      this.remoteInstructions.set(descriptor.host.id, inspected);
      for (const target of inspected) {
        if (!this.isRemoteGenerationCurrent(descriptor.host.id, gen)) break;
        if (target.state !== "not_installed" && target.state !== "update_available") continue;
        const result = await applyRemoteInstruction(descriptor.host, target.client, config, {
          runner: this.options.remoteRunner,
          profile: this.profile,
        });
        if (result.ok) applied += 1;
        else if (!result.needsConfirmation && result.message) errors.push(`${descriptor.host.displayName}: ${result.message}`);
      }
      const refreshed = await inspectRemoteInstructions(descriptor.host, config, {
        runner: this.options.remoteRunner,
        profile: this.profile,
      }).catch(() => undefined);
      if (refreshed && this.isRemoteGenerationCurrent(descriptor.host.id, gen)) {
        this.bumpRemoteProbeSeq(descriptor.host.id);
        this.remoteInstructions.set(descriptor.host.id, refreshed);
      }
    } catch (error) {
      errors.push(`${descriptor.host.displayName}: ${errorMessage(error)}`);
    }
    return { applied, errors };
  }

  async remoteSkillInstall(request: RemoteSkillActionRequest, requireScope = false): Promise<AgentHubActionResult> {
    const descriptor = this.findRemoteHost(request.hostId);
    if (!descriptor || !this.options.remoteRunner) {
      return { ok: false, message: "找不到对应的远程主机或 SSH 通道未就绪。", snapshot: await this.status() };
    }
    const assets = await this.listCatalog();
    const asset = assets.find((candidate) => candidate.slug === request.slug);
    if (!asset) {
      return { ok: false, message: `找不到 Skill：${request.slug}`, snapshot: await this.status() };
    }
    if (requireScope && !skillInScope(asset, request.hostId)) {
      return { ok: false, message: "此 Skill 不在该主机的分发范围内，请单独授权。", snapshot: await this.status() };
    }
    if (request.expectedDigest && asset.digest !== request.expectedDigest) {
      return { ok: false, message: `Skill「${request.slug}」内容在预览后已变化，请重新预览后再分发。`, snapshot: await this.status() };
    }
    const gen = this.remoteGeneration(descriptor.host.id);
    const writeEnabled = this.remoteStore?.getActiveGrant(descriptor.host)?.policy.allowWrite === true;
    const result = await installRemoteSkill(descriptor.host, asset, {
      runner: this.options.remoteRunner,
      profile: this.profile,
      writeEnabled,
      force: request.force,
      confirmKbEntry: request.confirmKbEntry,
    });
    if (result.ok && this.currentRemoteHost(descriptor.host, gen)) {
      await Promise.all([
        this.refreshSkillPlacements(descriptor.host, assets),
        this.refreshChangedCandidates(descriptor.host, new Set([asset.slug])),
      ]);
    }
    const snapshot = await this.status();
    if (!result.ok) {
      return {
        ok: false,
        message: result.message,
        ...(result.needsConfirmation ? { needsConfirmation: true, confirmationReason: result.confirmationReason } : {}),
        ...(result.previewSnippet !== undefined ? { previewSnippet: result.previewSnippet } : {}),
        snapshot,
      };
    }
    return { ok: true, snapshot };
  }

  async remoteSkillUninstall(request: RemoteSkillActionRequest): Promise<AgentHubActionResult> {
    const descriptor = this.findRemoteHost(request.hostId);
    if (!descriptor || !this.options.remoteRunner) {
      return { ok: false, message: "找不到对应的远程主机或 SSH 通道未就绪。", snapshot: await this.status() };
    }
    const gen = this.remoteGeneration(descriptor.host.id);
    const writeEnabled = this.remoteStore?.getActiveGrant(descriptor.host)?.policy.allowWrite === true;
    const result = await uninstallRemoteSkill(descriptor.host, request.slug, {
      runner: this.options.remoteRunner,
      profile: this.profile,
      writeEnabled,
      force: request.force,
    });
    const assets = await this.listCatalog();
    if (this.currentRemoteHost(descriptor.host, gen)) {
      await Promise.all([
        this.refreshSkillPlacements(descriptor.host, assets),
        result.ok && this.refreshChangedCandidates(descriptor.host, new Set([request.slug])),
      ]);
    }
    const snapshot = await this.status();
    if (!result.ok) {
      return {
        ok: false,
        message: result.message,
        ...(result.needsConfirmation ? { needsConfirmation: true, confirmationReason: result.confirmationReason } : {}),
        snapshot,
      };
    }
    return { ok: true, snapshot };
  }

  async remoteSkillsSyncAll(request: RemoteHostRequest): Promise<AgentHubActionResult> {
    const descriptor = this.findRemoteHost(request.hostId);
    if (!descriptor || !this.options.remoteRunner) {
      return { ok: false, message: "找不到对应的远程主机或 SSH 通道未就绪。", snapshot: await this.status() };
    }
    const gen = this.remoteGeneration(descriptor.host.id);
    const writeEnabled = this.remoteStore?.getActiveGrant(descriptor.host)?.policy.allowWrite === true;
    try {
      const assets = (await this.listCatalog()).filter((asset) => asset.remoteSupported);
      const initial = await inspectRemoteSkills(descriptor.host, assets.filter(asset => asset.source.kind === "builtin"), {
        runner: this.options.remoteRunner,
        profile: this.profile,
        writeEnabled,
      });
      const changed = new Set<string>();
      const errors: string[] = [];
      for (const status of initial.skills) {
        if (!this.isRemoteGenerationCurrent(descriptor.host.id, gen)) break;
        if (status.needsWritePermission || !skillInScope(status, request.hostId)) continue;
        if (status.state !== "not_installed" && status.state !== "update_available") continue;
        const asset = assets.find((candidate) => candidate.slug === status.slug);
        if (!asset) continue;
        const res = await installRemoteSkill(descriptor.host, asset, {
          runner: this.options.remoteRunner,
          profile: this.profile,
          writeEnabled,
        });
        if (res.ok) changed.add(asset.slug);
        else if (res.message) errors.push(`${status.slug}: ${res.message}`);
      }
      if (this.currentRemoteHost(descriptor.host, gen)) {
        await Promise.all([
          this.refreshSkillPlacements(descriptor.host, assets),
          this.refreshChangedCandidates(descriptor.host, changed),
        ]);
      }
      const snapshot = await this.status();
      if (errors.length > 0) {
        return { ok: false, message: errors[0], snapshot };
      }
      return { ok: true, snapshot };
    } catch (error) {
      return { ok: false, message: `同步远端 Skills 失败：${errorMessage(error)}`, snapshot: await this.status() };
    }
  }

  async remoteProvisionPlan(request: RemoteHostRequest): Promise<RemoteProvisionPlan> {
    const descriptor = this.findRemoteHost(request.hostId);
    if (!descriptor) {
      return {
        ok: false,
        message: "找不到对应的远程主机。",
        hostId: request.hostId,
        hostName: request.hostId,
        targetKey: "",
        connected: false,
        sharingEnabled: false,
        relayState: "disabled",
        mcpTargets: [],
        skills: [],
        instructions: [],
        hasInstructionsContent: false,
      };
    }
    const targetKey = hostTargetKey(descriptor.host);
    // Pin the host before any filesystem wait. Never create a new lifetime for an
    // old descriptor after its ID has been removed or assigned to another target.
    const parent = this.hostLifetime(request.hostId).controller.signal;
    const changed = (): RemoteProvisionPlan => ({
      ok: false, message: "远程主机状态已变更，请重新预检。",
      hostId: descriptor.host.id, hostName: descriptor.host.displayName, targetKey, connected: false,
      sharingEnabled: false, relayState: "disabled", mcpTargets: [], skills: [], instructions: [], hasInstructionsContent: false,
    });
    const catalog = await withTimeout(signal => this.listCatalog(signal), 8_000, parent).catch(() => undefined);
    const live = this.findRemoteHost(request.hostId);
    if (parent.aborted || this.shuttingDown || !live || hostTargetKey(live.host) !== targetKey) return changed();
    const inScope = new Set((catalog ?? this.lastLocalSkills).filter(asset =>
      asset.remoteSupported && skillInScope(asset, request.hostId)).map(asset => asset.slug));
    const scoped = (skills: readonly LocalSkillAssetStatus[] = []) => skills.filter(item => inScope.has(item.slug));
    const record = this.remoteStore?.getForHost(descriptor.host);
    const sharingEnabled = record?.enabled === true;
    const config = this.currentInstructions();
    const hasInstructionsContent = AGENT_HUB_CLIENTS.some(
      (client) => composeInstructionBody(config, client, descriptor.host.id).length > 0,
    );
    const duplicateHost = this.options
      .listRemoteHosts?.()
      .find((entry) => entry.host.id !== descriptor.host.id && this.remoteStore?.getActiveGrant(entry.host)?.targetKey === targetKey);

    if (!catalog || !this.options.remoteDaemons || !this.options.remoteRunner) {
      return {
        ok: false,
        message: !catalog ? "无法读取 Skill 目录，请重新预检。" : "远程知识库中继服务未就绪。",
        hostId: descriptor.host.id,
        hostName: descriptor.host.displayName,
        targetKey,
        connected: descriptor.connected,
        sharingEnabled,
        relayState: this.remoteBridge?.state(descriptor.host.id).relayState ?? "disabled",
        ...(duplicateHost ? { duplicateTargetHostName: duplicateHost.host.displayName } : {}),
        mcpTargets: this.remoteMcpTargets.get(descriptor.host.id) ?? [],
        skills: scoped(this.remoteSkills.get(descriptor.host.id)),
        instructions: this.remoteInstructions.get(descriptor.host.id) ?? [],
        hasInstructionsContent,
      };
    }

    try {
      // Keep the normal command deadlines for interactive preflight.
      const { mergedProbe, hostInspection, skillsInspection, instructions } = await waitWithSignal(
        this.inspectHost(descriptor.host, config, undefined, catalog, parent), parent);
      parent.throwIfAborted();
      const latestSharingEnabled = this.remoteStore?.getForHost(descriptor.host)?.enabled === true;
      const bridgeState = this.remoteBridge?.state(descriptor.host.id);
      let relayState = bridgeState?.relayState ?? "disabled";
      if (!mergedProbe.supported) relayState = "unsupported";
      else if (this.remoteUpgradeRequired.has(descriptor.host.id)) relayState = "upgrade_required";
      else if (!latestSharingEnabled && relayState !== "unsupported" && relayState !== "upgrade_required") relayState = "disabled";

      return {
        ok: true,
        hostId: descriptor.host.id,
        hostName: descriptor.host.displayName,
        targetKey,
        connected: descriptor.connected,
        probe: mergedProbe,
        sharingEnabled: latestSharingEnabled,
        relayState,
        ...(duplicateHost ? { duplicateTargetHostName: duplicateHost.host.displayName } : {}),
        mcpTargets: hostInspection?.mcpTargets ?? this.remoteMcpTargets.get(descriptor.host.id) ?? [],
        skills: scoped(skillsInspection?.skills ?? this.remoteSkills.get(descriptor.host.id)),
        instructions: instructions ?? this.remoteInstructions.get(descriptor.host.id) ?? [],
        hasInstructionsContent,
      };
    } catch (error) {
      if (parent.aborted) return changed();
      return {
        ok: false,
        message: `只读预检失败：${errorMessage(error)}`,
        hostId: descriptor.host.id,
        hostName: descriptor.host.displayName,
        targetKey,
        connected: descriptor.connected,
        sharingEnabled,
        relayState: this.remoteBridge?.state(descriptor.host.id).relayState ?? "disabled",
        ...(duplicateHost ? { duplicateTargetHostName: duplicateHost.host.displayName } : {}),
        mcpTargets: this.remoteMcpTargets.get(descriptor.host.id) ?? [],
        skills: scoped(this.remoteSkills.get(descriptor.host.id)),
        instructions: this.remoteInstructions.get(descriptor.host.id) ?? [],
        hasInstructionsContent,
      };
    }
  }

  async remoteProvisionApply(request: RemoteProvisionApplyRequest): Promise<RemoteProvisionApplyResult> {
    if (this.shuttingDown) {
      return { ok: false, message: "应用正在关闭，已取消远程装配。", items: [], snapshot: await this.status() };
    }
    const descriptor = this.findRemoteHost(request.hostId);
    if (!descriptor) {
      return { ok: false, message: "找不到对应的远程主机。", items: [], snapshot: await this.status() };
    }
    const pinnedTargetKey = request.expectedTargetKey ?? hostTargetKey(descriptor.host);
    const ensurePinnedTarget = (): boolean => {
      if (this.shuttingDown) return false;
      const live = this.findRemoteHost(request.hostId);
      return Boolean(live && hostTargetKey(live.host) === pinnedTargetKey);
    };
    if (!ensurePinnedTarget()) {
      return { ok: false, message: "远程主机地址或账号在预检后已变更，请重新预检后再应用。", items: [], snapshot: await this.status() };
    }
    const items: RemoteProvisionReceiptItem[] = [];
    let relayReady = Boolean(this.remoteStore?.getActiveGrant(descriptor.host));
    const targetChangedMessage = "远程主机目标在装配过程中发生变更，已中止剩余步骤。";

    // 1. Relay / knowledge sharing
    if (request.enableSharing) {
      if (!ensurePinnedTarget()) {
        items.push({ category: "relay", id: "relay", label: "知识库反向中继", status: "failed", message: targetChangedMessage });
        return { ok: false, message: targetChangedMessage, items, snapshot: await this.status() };
      }
      if (relayReady && this.remoteBridge?.state(descriptor.host.id).relayState === "connected") {
        items.push({ category: "relay", id: "relay", label: "知识库反向中继", status: "skipped", message: "已连通，无需重复开启" });
      } else {
        const res = relayReady
          ? await this.remoteReconnect({ hostId: descriptor.host.id })
          : await this.remoteEnable({ hostId: descriptor.host.id });
        if (res.ok) {
          relayReady = true;
          items.push({ category: "relay", id: "relay", label: "知识库反向中继", status: "applied" });
        } else {
          relayReady = Boolean(this.remoteStore?.getActiveGrant(descriptor.host));
          items.push({ category: "relay", id: "relay", label: "知识库反向中继", status: "failed", message: res.message });
        }
      }
    }

    // 2. Remote CLI MCP configs
    const forceMcp = new Set(request.forceMcpClients ?? []);
    for (const client of request.mcpClients) {
      const label = { claude: "Claude Code MCP", codex: "Codex MCP", agy: "Antigravity MCP" }[client];
      if (!ensurePinnedTarget()) {
        items.push({ category: "mcp", id: client, label, status: "failed", message: targetChangedMessage });
        return { ok: false, message: targetChangedMessage, items, snapshot: await this.status() };
      }
      if (!relayReady) {
        items.push({ category: "mcp", id: client, label, status: "skipped", message: "未开启知识库共享，跳过远端 CLI 接入" });
        continue;
      }
      const res = await this.remoteMcpInstall({ hostId: descriptor.host.id, client, force: forceMcp.has(client) });
      items.push({
        category: "mcp",
        id: client,
        label,
        status: res.ok ? "applied" : "failed",
        ...(res.ok ? {} : { message: res.message }),
      });
    }

    // 3. Remote Skills
    const forceSkills = new Set(request.forceSkillSlugs ?? []);
    const confirmKb = new Set(request.confirmKbEntrySlugs ?? []);
    for (const slug of request.skillSlugs) {
      if (!ensurePinnedTarget()) {
        items.push({ category: "skill", id: slug, label: slug, status: "failed", message: targetChangedMessage });
        return { ok: false, message: targetChangedMessage, items, snapshot: await this.status() };
      }
      const expectedDigest = request.expectedSkillDigests?.[slug];
      const res = await this.remoteSkillInstall({
        hostId: descriptor.host.id,
        slug,
        force: forceSkills.has(slug),
        confirmKbEntry: confirmKb.has(slug),
        ...(expectedDigest ? { expectedDigest } : {}),
      }, !request.allowOutOfScopeSkillSlugs?.includes(slug));
      items.push({
        category: "skill",
        id: slug,
        label: slug,
        status: res.ok ? "applied" : "failed",
        ...(res.ok ? {} : { message: res.message }),
      });
    }

    // 4. Remote Global Instructions
    const forceInstructions = new Set(request.forceInstructionClients ?? []);
    for (const client of request.instructionClients) {
      const label = "~/" + instructionRelativePath(client);
      if (!ensurePinnedTarget()) {
        items.push({ category: "instruction", id: client, label, status: "failed", message: targetChangedMessage });
        return { ok: false, message: targetChangedMessage, items, snapshot: await this.status() };
      }
      const res = await this.instructionApply({
        hostId: descriptor.host.id,
        targetId: `remote:${descriptor.host.id}:${client}`,
        force: forceInstructions.has(client),
      });
      items.push({
        category: "instruction",
        id: client,
        label,
        status: res.ok ? "applied" : "failed",
        ...(res.ok ? {} : { message: res.message }),
      });
    }

    const failedCount = items.filter((item) => item.status === "failed").length;
    return {
      ok: failedCount === 0,
      ...(failedCount > 0 ? { message: `已完成装配，但有 ${failedCount} 项失败。` } : {}),
      items,
      snapshot: await this.status(),
    };
  }

  private async connectRemoteHost(host: HostRecord, upgrade: boolean, expectedGen?: number, refresh = false) {
    if (this.shuttingDown) {
      return { relayState: "disabled" as const };
    }
    if (!this.options.remoteDaemons || !this.remoteBridge) {
      return { relayState: "error" as const, relayError: "远程中继服务未就绪" };
    }
    if (this.remoteConnecting.has(host.id)) {
      return { relayState: "connecting" as const };
    }
    const gen = expectedGen ?? this.remoteGeneration(host.id);
    this.remoteConnecting.add(host.id);
    try {
      const endpoint = await this.options.remoteDaemons.ensureRelay(host, { upgrade, ...(refresh ? { refresh: true } : {}) });
      if (this.shuttingDown || !this.isRemoteGenerationCurrent(host.id, gen) || !this.remoteStore?.getActiveGrant(host)) {
        this.options.remoteDaemons.releaseRelay(host.id);
        return { relayState: "disabled" as const };
      }
      this.remoteEndpoints.set(host.id, endpoint);
      const state = await this.remoteBridge.connect(host, endpoint, {
        macLabel: this.macLabel,
        profile: this.profile,
        reconnectEndpoint: async () => {
          if (!this.isRemoteGenerationCurrent(host.id, gen) || !this.remoteStore?.getActiveGrant(host)) {
            throw new Error("远程主机已断开或已停用共享");
          }
          const refreshed = await this.options.remoteDaemons!.ensureRelay(host, { refresh: true });
          if (!this.isRemoteGenerationCurrent(host.id, gen) || !this.remoteStore?.getActiveGrant(host)) {
            this.options.remoteDaemons!.releaseRelay(host.id);
            throw new Error("远程主机已断开或已停用共享");
          }
          await this.ensureRemoteShim(host, refreshed);
          if (!this.isRemoteGenerationCurrent(host.id, gen) || !this.remoteStore?.getActiveGrant(host)) {
            this.options.remoteDaemons!.releaseRelay(host.id);
            throw new Error("远程主机已断开或已停用共享");
          }
          this.remoteEndpoints.set(host.id, refreshed);
          return refreshed;
        },
      });
      if (state.relayState === "connected") {
        if (!this.isRemoteGenerationCurrent(host.id, gen) || !this.remoteStore?.getActiveGrant(host)) {
          this.remoteBridge.disconnect(host.id, { sendUnregister: false });
          this.options.remoteDaemons.releaseRelay(host.id);
          this.remoteEndpoints.delete(host.id);
          return { relayState: "disabled" as const };
        }
        await this.ensureRemoteShim(host, endpoint);
      }
      return state;
    } finally {
      this.remoteConnecting.delete(host.id);
    }
  }

  private hostLifetime(hostId: string) {
    let lifetime = this.remoteGenerations.get(hostId);
    if (!lifetime) {
      lifetime = { id: ++this.nextGeneration, controller: new AbortController() };
      this.remoteGenerations.set(hostId, lifetime);
    }
    return lifetime;
  }

  private remoteGeneration(hostId: string): number {
    return this.hostLifetime(hostId).id;
  }

  private cancelRetry(hostId: string): void {
    clearTimeout(this.retryTimers.get(hostId));
    this.retryTimers.delete(hostId);
  }

  private bumpRemoteGeneration(hostId: string): void {
    this.cancelRetry(hostId);
    this.reconnectFailures.delete(hostId);
    // IDs never repeat, even when the same host is removed and re-added.
    const previous = this.remoteGenerations.get(hostId);
    this.remoteGenerations.delete(hostId);
    this.remoteProbeSeq.delete(hostId);
    this.refreshes.delete(hostId);
    this.discoveryRuns.delete(hostId);
    previous?.controller.abort();
  }

  private bumpRemoteProbeSeq(hostId: string): number {
    const next = (this.remoteProbeSeq.get(hostId) ?? 0) + 1;
    this.remoteProbeSeq.set(hostId, next);
    return next;
  }

  private isRemoteGenerationCurrent(hostId: string, gen: number): boolean {
    return this.remoteGenerations.get(hostId)?.id === gen;
  }

  private async ensureRemoteShim(host: HostRecord, endpoint: RemoteRelayEndpoint): Promise<void> {
    if (!this.options.remoteRunner || !endpoint.execPath) return;
    if (endpoint.engine === "node") {
      if (!endpoint.entryPath) return;
      await ensureRemoteShimInstalled(host, {
        runner: this.options.remoteRunner,
        profile: this.profile,
        engine: "node",
        execPath: endpoint.execPath,
        entryPath: endpoint.entryPath,
        runtimeDir: endpoint.runtimeDir,
        remoteHome: endpoint.remoteHome,
      });
      return;
    }
    await ensureRemoteShimInstalled(host, {
      runner: this.options.remoteRunner,
      profile: this.profile,
      engine: "rust",
      execPath: endpoint.execPath,
      runtimeDir: endpoint.runtimeDir,
      remoteHome: endpoint.remoteHome,
    });
  }

  private findRemoteHost(hostId: string): AgentHubRemoteHostDescriptor | undefined {
    return this.options.listRemoteHosts?.().find((entry) => entry.host.id === hostId);
  }

  private buildRemoteHostsSnapshot(catalog: readonly LocalSkillAssetStatus[] = []): RemoteHostShareStatus[] {
    const managed = new Map(catalog.filter(asset => asset.source.kind === "managed").map(asset => [asset.slug, asset]));
    const descriptors = this.options.listRemoteHosts?.() ?? [];
    const enabledByTarget = new Map<string, { hostId: string; hostName: string }>();
    for (const descriptor of descriptors) {
      const grant = this.remoteStore?.getActiveGrant(descriptor.host);
      if (grant) {
        enabledByTarget.set(grant.targetKey, { hostId: descriptor.host.id, hostName: descriptor.host.displayName });
      }
    }
    return descriptors.map((descriptor): RemoteHostShareStatus => {
      const { host, connected, sessionKeeper } = descriptor;
      const targetKey = hostTargetKey(host);
      const record = this.remoteStore?.getForHost(host);
      const enabled = record?.enabled === true;
      const bridgeState = this.remoteBridge?.state(host.id);
      const probe = this.remoteProbes.get(host.id);
      const duplicate = enabledByTarget.get(targetKey);
      const duplicateTargetHostName = duplicate && duplicate.hostId !== host.id ? duplicate.hostName : undefined;
      let relayState = bridgeState?.relayState ?? "disabled";
      const failure = this.reconnectFailures.get(host.id);
      if (this.remoteConnecting.has(host.id)) relayState = "connecting";
      else if (enabled && failure && relayState === "disabled") relayState = "error";
      else if (probe && !probe.supported) relayState = "unsupported";
      else if (this.remoteUpgradeRequired.has(host.id)) relayState = "upgrade_required";
      else if (!enabled && relayState !== "unsupported" && relayState !== "upgrade_required") relayState = "disabled";
      return {
        hostId: host.id,
        hostName: host.displayName,
        targetKey,
        connected,
        sessionKeeper,
        enabled,
        grantEpoch: record?.grantEpoch ?? 0,
        policy: record?.policy ?? { allowWrite: false, allowCrossHostRaw: false },
        relayState,
        ...(relayState === "error" || bridgeState?.relayError ? { relayError: bridgeState?.relayError ?? failure?.message } : {}),
        ...(duplicateTargetHostName ? { duplicateTargetHostName } : {}),
        ...(bridgeState?.engine ?? probe?.daemonEngine ? { engine: bridgeState?.engine ?? probe?.daemonEngine } : {}),
        ...(probe ? { probe } : {}),
        mcpTargets: this.remoteMcpTargets.get(host.id) ?? [],
        ...(this.remoteSkills.has(host.id) ? { skills: this.remoteSkills.get(host.id)?.map(status => {
          const item = managed.get(status.slug);
          if (!item || status.source.kind !== "managed") return status;
          return { ...status, scope: item.scope, hostIds: item.hostIds, source: item.source, upstream: item.upstream };
        }) } : {}),
        ...(this.remoteInstructions.has(host.id) ? { instructions: this.remoteInstructions.get(host.id) } : {}),
      };
    });
  }

  private instructionFailure(
    result:
      | { ok: false; message: string; needsConfirmation?: undefined }
      | {
          ok: false;
          message: string;
          needsConfirmation: true;
          confirmationReason: "drift" | "other_profile";
          existingManaged?: string;
          composedBody?: string;
        },
    snapshot: AgentHubLocalSnapshot,
  ): AgentHubActionResult {
    if (result.needsConfirmation) {
      return {
        ok: false,
        message: result.message,
        needsConfirmation: true,
        confirmationReason: result.confirmationReason,
        ...(result.existingManaged !== undefined ? { existingManaged: result.existingManaged } : {}),
        ...(result.composedBody !== undefined ? { composedBody: result.composedBody } : {}),
        snapshot,
      };
    }
    return { ok: false, message: result.message, snapshot };
  }

  private currentInstructions(): GlobalInstructionsConfig {
    return this.instructionStore?.get() ?? { ...DEFAULT_INSTRUCTIONS_CONFIG, byClient: {}, byHost: {} };
  }

  private localInstructionInstaller(): LocalInstructionInstaller {
    return new LocalInstructionInstaller({
      profile: this.profile,
      homeDir: this.homeDir,
      listManagedAccounts: () => this.listManagedAccounts(),
    });
  }

  private localCaller(): McpCaller {
    const hosted = this.options.mcpServer.hostedStatus();
    const scopes = this.options.mcpServer.hostedToolScopes?.();
    return {
      label: "本机托管 Agent (stdio)",
      scope: "local-full",
      ...(scopes ? { scopes } : {}),
      mayWrite: hosted.mayWrite,
      ...(this.macLabel ? { macLabel: this.macLabel } : {}),
    };
  }

  private cliSearchPath(): string {
    const extraDirs = [
      join(this.homeDir, ".local", "bin"),
      join(this.homeDir, ".npm-global", "bin"),
      join(this.homeDir, ".volta", "bin"),
      join(this.homeDir, ".asdf", "shims"),
      join(this.homeDir, ".bun", "bin"),
      "/opt/homebrew/bin",
      "/usr/local/bin",
    ];
    const currentPath = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
    return [...new Set([...currentPath, ...extraDirs])].join(delimiter);
  }

  private mcpInstaller(knownHostedUrl?: string): LocalMcpInstaller {
    return new LocalMcpInstaller({
      expected: {
        command: this.shimPath,
        args: localShimArgs(this.profile),
        profile: this.profile,
      },
      knownHostedUrl,
      homeDir: this.homeDir,
      pathEnv: this.cliSearchPath(),
      verifyAfterMs: this.options.verifyAfterMs,
      listManagedAccounts: () => this.listManagedAccounts(),
    });
  }

  private skillInstaller(writeEnabled: boolean): LocalSkillInstaller {
    return new LocalSkillInstaller({
      homeDir: this.homeDir, pathEnv: this.cliSearchPath(),
      profile: this.profile,
      writeEnabled,
    });
  }

  private async listCatalog(signal?: AbortSignal) {
    return buildSkillCatalog({
      signal,
      managedSkills: await this.managed.loadAssets(signal).catch(error => {
        signal?.throwIfAborted();
        console.warn("[agent-hub] managed skills:", errorMessage(error));
        return [];
      }),
      plugins: this.options.plugins,
      knowledgeSkillsDir: this.options.knowledgeSkillsDir,
      onWarning: (message) => console.warn("[agent-hub] skill catalog:", message),
    });
  }

  private async inspectSkills(writeEnabled: boolean, catalog?: readonly LocalSkillAsset[]) {
    const assets = catalog ?? await this.listCatalog();
    return this.skillInstaller(writeEnabled).inspectSkills(assets);
  }

  private async listManagedAccounts(): Promise<Array<{ id: string; provider: "claude" | "codex"; label: string; configDir: string }>> {
    const service = this.options.providerAccounts;
    if (!service) return [];
    const snapshot = await service.getSnapshot().catch(() => undefined);
    if (!snapshot) return [];
    const result: Array<{ id: string; provider: "claude" | "codex"; label: string; configDir: string }> = [];
    for (const provider of ["claude", "codex"] as const) {
      const envKey = provider === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME";
      const accounts = snapshot.providers[provider]?.accounts ?? [];
      for (const account of accounts) {
        if (account.id === SYSTEM_ACCOUNT_ID) continue;
        const env = await service.resolveEnvironment(provider, account.id).catch(() => undefined);
        const configDir = env?.[envKey]?.trim();
        if (!configDir) continue;
        result.push({ id: account.id, provider, label: account.label, configDir });
      }
    }
    return result;
  }
}
