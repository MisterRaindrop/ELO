import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import type { HostRecord } from "../../shared/contracts";
import {
  AGENT_HUB_CLIENTS, type AgentHubClientId, type CustomMcpActionResult, type CustomMcpCatalogSnapshot,
  type CustomMcpDeleteRequest, type CustomMcpSaveRequest, type CustomMcpServerRecord, type CustomMcpSyncRequest,
  type CustomMcpTargetSyncStatus,
} from "../../shared/settings/agent-hub-channels";
import type { RemoteCommandRunner } from "../remote";
import { editCustomServer, readCustomServer, type CustomServerEntry } from "./config-editor";
import { CustomMcpStore, CustomMcpValidationError, customSyncSchema, hasCredentials, loadPrivateJson, policyError, savePrivateJson, serverName } from "./custom-mcp-store";
import { withFileLock } from "./file-mutex";
import { defaultMcpTarget, withLocalMcpConfig } from "./local-mcp-installer";
import { forEachHost, withTimeout } from "./remote-checks";
import { type RemoteConfigRead, withRemoteMcpConfig } from "./remote-mcp-installer";
import { hostTargetKey } from "./remote-share-store";

const installedReceipt = z.object({
  serverId: z.uuid(), hostId: z.string(), targetKey: z.string(), client: z.enum(AGENT_HUB_CLIENTS),
  name: serverName, hash: z.string().regex(/^[a-f0-9]{64}$/u), revision: z.string(),
});
// Keep both possible ownership hashes until the config commit is acknowledged.
// No config contents or credentials go into this write-ahead marker.
const receiptSchema = installedReceipt.extend({ pending: z.boolean().optional(), previous: installedReceipt.optional() });
const ledger = z.object({ schemaVersion: z.literal(1), receipts: z.array(receiptSchema) });
type Receipt = z.infer<typeof receiptSchema>;
type Secrets = Awaited<ReturnType<CustomMcpStore["resolveSecrets"]>>;
type Operation = "inspect" | "sync" | "cleanup" | "remove";
interface Target {
  server: CustomMcpServerRecord;
  hostId: string;
  hostName: string;
  remote?: { host: HostRecord; connected: boolean };
  targetKey: string;
  client: AgentHubClientId;
  receipt?: Receipt;
  desired: boolean;
}
interface Outcome {
  status: CustomMcpTargetSyncStatus;
  // undefined leaves the receipt alone. null removes it after a verified removal.
  receipt?: Receipt | null;
}
export interface CustomMcpSyncOptions {
  dataDirectory: string;
  store: CustomMcpStore;
  homeDir?: string;
  pathEnv?: string;
  macLabel?: string;
  remoteRunner?: RemoteCommandRunner;
  listRemoteHosts?: () => readonly { host: HostRecord; connected: boolean }[];
}

function targetId(serverId: string, hostId: string, client: AgentHubClientId): string {
  return JSON.stringify([serverId, hostId, client]);
}

function digest(entry: unknown): string {
  // Hash the parsed subtree so reformatting, comments and unrelated tables do not affect ownership.
  const text = JSON.stringify(entry, (_, value) => {
    if (typeof value === "symbol") return null; // A TOML number or date can never match a managed string.
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
  });
  return createHash("sha256").update(text).digest("hex");
}

function definition(server: CustomMcpServerRecord, client: AgentHubClientId, secrets: Secrets): CustomServerEntry {
  const entry: CustomServerEntry = {};
  if (client === "claude") entry.type = server.transport;
  if (server.transport === "stdio") {
    entry.command = server.command!;
    entry.args = server.args ?? [];
    const env = { ...server.env, ...secrets.env };
    if (Object.keys(env).length) entry.env = env;
  } else {
    entry.url = server.url!;
    const headers = { ...server.headers, ...secrets.headers };
    if (Object.keys(headers).length) entry[client === "codex" ? "http_headers" : "headers"] = headers;
  }
  if (client === "codex" && server.disabledTools?.length) entry.disabled_tools = server.disabledTools;
  if (client === "agy" && server.disabledTools?.length) entry.disabledTools = server.disabledTools;
  return entry;
}

function status(target: Target, state: CustomMcpTargetSyncStatus["state"], detail?: string): CustomMcpTargetSyncStatus {
  const { server, hostId, hostName, client } = target;
  return { serverId: server.id, hostId, hostName, client, state, ...(detail ? { detail } : {}) };
}

export class CustomMcpSync {
  private readonly path: string;
  private readonly cached = new Map<string, CustomMcpTargetSyncStatus>();

  constructor(private readonly options: CustomMcpSyncOptions) {
    this.path = join(options.dataDirectory, "agent-hub-custom-mcp-receipts.json");
  }

  private receipts() {
    const { receipts } = loadPrivateJson(this.path, ledger, { schemaVersion: 1, receipts: [] });
    return new Map(receipts.map(item => [targetId(item.serverId, item.hostId, item.client), item]));
  }

  private persist(receipts: Map<string, Receipt>) {
    savePrivateJson(this.path, { schemaVersion: 1, receipts: [...receipts.values()] });
  }

  private plan(servers: readonly CustomMcpServerRecord[], receipts: Map<string, Receipt>, operation: Operation) {
    const hosts = new Map(this.options.listRemoteHosts?.().map(item => [item.host.id, item]));
    const targets = new Map<string, Target>();
    for (const server of servers) {
      const ids = server.scope === "local" ? ["local"] : server.scope === "global" ? ["local", ...hosts.keys()] : server.hostIds ?? [];
      const add = (hostId: string, client: AgentHubClientId, desired: boolean) => {
        const id = targetId(server.id, hostId, client);
        const remote = hostId === "local" ? undefined : hosts.get(hostId);
        const hostName = hostId === "local" ? this.options.macLabel ?? "本机" : remote?.host.displayName ?? hostId;
        targets.set(id, {
          server, hostId, hostName, remote, client, desired, receipt: receipts.get(id),
          targetKey: remote ? hostTargetKey(remote.host) : hostId,
        });
      };
      for (const hostId of ids) {
        for (const client of server.clients) add(hostId, client, server.enabled && operation !== "remove");
      }
      // Include previously written targets even after a rename, disabling or scope change.
      for (const [key, item] of receipts) {
        if (item.serverId === server.id && !targets.has(key)) add(item.hostId, item.client, false);
      }
    }
    return [...targets.values()];
  }

  private async edit(
    target: Target, raw: string | null, detected: boolean, operation: Operation,
    force: boolean, resolve: () => Promise<Secrets>,
  ): Promise<Outcome & { text?: string }> {
    const { server, client, desired } = target;
    let receipt = target.receipt;
    const toml = client === "codex";
    const inspect = operation === "inspect";
    const conflict = { status: status(target, "conflict", "已有用户配置或托管条目被修改，未覆盖。") };
    if (receipt?.pending && receipt.previous) {
      const prior = readCustomServer(raw, receipt.previous.name, toml);
      if (prior !== undefined && digest(prior) === receipt.previous.hash) receipt = receipt.previous;
    }
    const name = receipt?.name ?? server.name;
    const existing = readCustomServer(raw, name, toml);
    const owned = receipt && receipt.targetKey === target.targetKey && existing !== undefined && digest(existing) === receipt.hash;
    if (receipt && receipt.targetKey !== target.targetKey) {
      return { status: status(target, "conflict", "SSH 主机身份已变化，请核对原目标。") };
    }
    const rename = name !== server.name;
    if (operation === "remove") {
      const names = new Set([server.name, target.receipt?.name, target.receipt?.previous?.name]);
      for (const other of names) {
        if (other && other !== name && readCustomServer(raw, other, toml) !== undefined) return conflict;
      }
    }
    if (!desired || (operation === "cleanup" && rename)) {
      if (existing !== undefined && !owned) return conflict;
      if (inspect) return { status: status(target, owned ? "outdated" : "disabled") };
      const text = owned ? editCustomServer(raw, name, toml, null) : undefined;
      if (text != null && readCustomServer(text, name, toml) !== undefined) throw new Error("Removal failed");
      return { status: status(target, "disabled"), receipt: null, text: text ?? undefined };
    }
    if (!detected) return { status: status(target, "cli_missing", "未检测到该 CLI。") };
    const current = rename ? readCustomServer(raw, server.name, toml) : existing;
    if (rename && existing !== undefined && !owned) return conflict;
    if (current !== undefined && (!owned || rename) && !force) return conflict;
    const installed = receipt && owned && !rename && receipt.revision === server.updatedAt;
    if (installed && receipt?.pending && !inspect) {
      return { status: status(target, "installed"), receipt: installedReceipt.parse(receipt) };
    }
    if (inspect || installed) {
      return { status: status(target, installed ? "installed" : current === undefined && !owned ? "not_installed" : "outdated") };
    }
    const entry = definition(server, client, await resolve());
    const before = rename && owned ? editCustomServer(raw, name, toml, null) : raw;
    const text = editCustomServer(before, server.name, toml, entry);
    const hash = digest(entry);
    if (text === null || digest(readCustomServer(text, server.name, toml)) !== hash) throw new Error("Verification failed");
    return {
      text, status: status(target, "installed"),
      receipt: { serverId: server.id, hostId: target.hostId, targetKey: target.targetKey, client,
        name: server.name, hash, revision: server.updatedAt },
    };
  }

  private cacheKey(target: Target) {
    return JSON.stringify([target.server.id, target.server.updatedAt, target.hostId, target.targetKey, target.client]);
  }

  private async run(
    servers: readonly CustomMcpServerRecord[], operation: Operation, req: CustomMcpSyncRequest = {}, refreshRemotes = true,
    files?: readonly RemoteConfigRead[],
  ): Promise<{ targets: CustomMcpTargetSyncStatus[]; writeFailed: boolean }> {
    let writeFailed = false;
    const receipts = this.receipts();
    const targets = this.plan(servers, receipts, operation).filter(target => {
      if (req.serverId && target.server.id !== req.serverId) return false;
      if (req.hostId && target.hostId !== req.hostId) return false;
      if (req.client && target.client !== req.client) return false;
      if (operation === "sync" && !target.desired && !target.receipt) return false;
      if (operation === "cleanup") {
        return target.receipt && (!target.desired || target.receipt.name !== target.server.name);
      }
      return true;
    });
    const results = new Map<Target, CustomMcpTargetSyncStatus>();
    const secrets = new Map<string, Promise<Secrets>>();
    const groups = new Map<string, Target[]>();
    for (const target of targets) {
      const { hostId, remote, client } = target;
      const problem = policyError(target.server.toolPolicy, target.server.disabledTools, client === "claude")
        ?? (hasCredentials(target.server) ? "Move ordinary credentials to secretEnvValues or secretHeaderValues." : undefined);
      if (problem && target.desired && operation !== "cleanup") {
        results.set(target, status(target, "error", problem));
      } else if (operation !== "remove" && !target.desired && !target.receipt) {
        results.set(target, status(target, "disabled"));
      } else if (hostId !== "local" && !remote?.connected) {
        results.set(target, status(target, "error", "远程主机离线或已移除。"));
      } else if (remote && !refreshRemotes) {
        results.set(target, this.cached.get(this.cacheKey(target)) ?? status(target, "error", "尚未检查远程配置。"));
      } else {
        const key = JSON.stringify([hostId, client]);
        const group = groups.get(key) ?? [];
        group.push(target);
        groups.set(key, group);
      }
    }
    // One read and at most one atomic commit per CLI, even when syncing a large catalog.
    await forEachHost([...groups.values()], async group => {
      const { remote, client } = group[0];
      const keyFor = (index: number) => targetId(group[index].server.id, group[index].hostId, client);
      let rollback: (() => Promise<void>) | undefined;
      const transform = async (raw: string | null, detected: boolean, configPath: string) => {
        let text = raw;
        const result: Outcome[] = [];
        for (const target of group) {
          const resolve = () => {
            const id = target.server.id;
            if (!secrets.has(id)) secrets.set(id, this.options.store.resolveSecrets(id));
            return secrets.get(id)!;
          };
          try {
            const outcome = await this.edit(target, text, detected, operation, req.force === true, resolve);
            if (outcome.text !== undefined) text = outcome.text;
            result.push({ status: { ...outcome.status, configPath }, receipt: outcome.receipt });
          } catch {
            result.push({ status: { ...status(target, "error", "无法安全解析配置或读取凭据。"), configPath } });
          }
        }
        if (remote && operation !== "inspect") {
          const live = this.options.listRemoteHosts?.().find(item => item.host.id === remote.host.id);
          if (!live?.connected || hostTargetKey(live.host) !== group[0].targetKey) throw new Error("Host changed");
        }
        if (text !== raw && text !== null) {
          const written = text;
          const pending = new Map(receipts);
          for (const [index, outcome] of result.entries()) {
            if (!outcome.receipt) continue;
            const previous = group[index].receipt;
            pending.set(keyFor(index), { ...outcome.receipt, pending: true,
              previous: previous && installedReceipt.parse(previous) });
          }
          if (result.some(outcome => outcome.receipt)) {
            this.persist(pending);
            for (const [index, outcome] of result.entries()) {
              if (outcome.receipt) receipts.set(keyFor(index), pending.get(keyFor(index))!);
            }
          }
          rollback = async () => {
            // Reacquire the file lock and compare the exact bytes. Never undo a concurrent user edit.
            const restore = async (current: string | null) => {
              if (current !== written) throw new Error("Config changed");
              return { result: undefined, text: raw ?? "" };
            };
            if (remote) {
              const live = this.options.listRemoteHosts?.().find(item => item.host.id === remote.host.id);
              if (!live?.connected || hostTargetKey(live.host) !== group[0].targetKey) throw new Error("Host changed");
              await withRemoteMcpConfig(remote.host, client, this.options.remoteRunner!, restore);
            } else await withLocalMcpConfig(configPath, restore);
          };
        }
        return { result, text: text === raw ? undefined : text ?? undefined };
      };
      try {
        let outcomes: Outcome[];
        if (remote && files) {
          const file = files.find(item => item.client === client);
          if (file?.text === undefined) throw new Error("Remote file unreadable");
          outcomes = (await transform(file.text, file.detected, file.path)).result;
        } else if (remote) {
          if (!this.options.remoteRunner) throw new Error("SSH unavailable");
          const runner = this.options.remoteRunner;
          const inspect = (signal?: AbortSignal) => withRemoteMcpConfig(remote.host, client, runner, transform, signal);
          outcomes = operation === "inspect" ? await withTimeout(inspect, 8_000) : await inspect();
        } else {
          const local = await defaultMcpTarget(client, this.options);
          outcomes = await withLocalMcpConfig(local.configPath, raw => transform(raw, local.cliInstalled, local.configPath));
        }
        const next = new Map(receipts);
        let changed = false;
        for (const [index, outcome] of outcomes.entries()) {
          const target = group[index];
          results.set(target, outcome.status);
          if (outcome.receipt === undefined) continue;
          const key = targetId(target.server.id, target.hostId, target.client);
          if (outcome.receipt) next.set(key, outcome.receipt);
          else if (!next.delete(key)) continue;
          changed = true;
        }
        if (changed) {
          try {
            this.persist(next);
          } catch (error) {
            if (rollback) {
              await rollback();
              for (const [index, target] of group.entries()) {
                if (target.receipt) receipts.set(keyFor(index), target.receipt);
                else receipts.delete(keyFor(index));
              }
              this.persist(receipts);
            }
            throw error;
          }
          for (const [index] of group.entries()) {
            const key = keyFor(index);
            if (next.has(key)) receipts.set(key, next.get(key)!);
            else receipts.delete(key);
          }
        }
      } catch {
        if (operation !== "inspect") writeFailed = true;
        for (const target of group) results.set(target, status(target, "error", "配置操作失败，请检查连接、文件权限和并发修改。"));
      }
      if (remote) {
        for (const target of group) this.cached.set(this.cacheKey(target), results.get(target)!);
      }
    });
    return { targets: targets.map(target => results.get(target)!), writeFailed };
  }

  /** Reuse the read-only MCP probe during a status refresh instead of starting additional SSH commands. */
  async observeRemote(host: HostRecord, files: readonly RemoteConfigRead[]): Promise<void> {
    const live = this.options.listRemoteHosts?.().find(item => item.host.id === host.id);
    if (live?.connected && hostTargetKey(live.host) === hostTargetKey(host)) {
      await this.run(this.options.store.list(), "inspect", { hostId: host.id }, true, files);
    }
  }

  async inspectCatalog(refreshRemotes = true): Promise<CustomMcpCatalogSnapshot> {
    const servers = this.options.store.list();
    const { targets } = await this.run(servers, "inspect", {}, refreshRemotes);
    return { servers, targets };
  }

  private async action(work: () => Promise<Omit<CustomMcpActionResult, "catalog">>): Promise<CustomMcpActionResult> {
    return withFileLock(this.path, async () => {
      try {
        const result = await work();
        return { ...result, catalog: await this.inspectCatalog(false) };
      } catch (error) {
        const catalog = await this.inspectCatalog(false).catch(() => ({ servers: [], targets: [] }));
        return { ok: false, message: error instanceof CustomMcpValidationError ? error.message : "无法更新第三方 MCP，请检查配置、凭据和文件权限。", catalog };
      }
    });
  }

  save(req: CustomMcpSaveRequest) {
    return this.action(async () => {
      const server = await this.options.store.save(req);
      const { targets: results } = await this.run([server], "cleanup");
      const failedCount = results.filter(item => item.state !== "disabled").length;
      return { ok: failedCount === 0, server, failedCount, ...(failedCount ? { message: "已保存，部分原目标未能清理，请检查后重新同步。" } : {}) };
    });
  }

  delete(req: CustomMcpDeleteRequest) {
    return this.action(async () => {
      const server = this.options.store.list().find(item => item.id === req.id);
      if (!server) return { ok: false, message: "找不到该 MCP 服务。" };
      if (req.uninstallTargets) {
        const { targets: results } = await this.run([server], "remove");
        const failures = results.filter(item => item.state !== "disabled");
        if (failures.length) return { ok: false, failedCount: failures.length,
          message: "无法安全移除，已保留服务和凭据，请检查后重试。" + failures.map(item =>
            item.hostName + "/" + item.client + " " + item.detail).join("；") };
      }
      const receipts = this.receipts();
      const remaining = [...receipts].filter(([, entry]) => entry.serverId === req.id);
      if (req.uninstallTargets && remaining.length) {
        return { ok: false, message: "仍有未清理的目标，请检查同步回执后重试。" };
      }
      await this.options.store.delete(req.id);
      if (remaining.length) {
        for (const [key] of remaining) receipts.delete(key);
        this.persist(receipts);
      }
      return { ok: true };
    });
  }

  syncCatalog(req: CustomMcpSyncRequest = {}) {
    return this.action(async () => {
      const parsed = customSyncSchema.safeParse(req);
      if (!parsed.success) return { ok: false, message: "Invalid MCP selector. Force requires serverId, hostId and client." };
      req = parsed.data;
      const servers = this.options.store.list().filter(item => !req.serverId || req.serverId === item.id);
      if (req.serverId && !servers.length) return { ok: false, message: "找不到该 MCP 服务。" };
      const { targets: results, writeFailed } = await this.run(servers, "sync", req);
      const failedCount = results.filter(item => item.state !== "installed" && item.state !== "disabled").length;
      if (!results.length && req.hostId) {
        // Saving a narrower scope may already have removed the last receipt for this host.
        const known = req.hostId === "local" || this.options.listRemoteHosts?.().some(item => item.host.id === req.hostId);
        if (known && req.serverId && !req.force && !req.client) return { ok: true, syncedCount: 0, failedCount: 0 };
        return { ok: false, message: "该目标不在同步范围内。", syncedCount: 0, failedCount: 0 };
      }
      const syncedCount = results.length - failedCount;
      return { ok: !writeFailed && (!failedCount || syncedCount > 0), syncedCount, failedCount,
        ...(failedCount ? { message: "部分目标未同步，请检查连接、CLI 和条目冲突。" } : {}) };
    });
  }
}
