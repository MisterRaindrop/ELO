import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { writePrivateFile } from "../../daemon/agent/private-files";
import {
  AGENT_HUB_CLIENTS, type CustomMcpSaveRequest, type CustomMcpServerRecord,
} from "../../shared/settings/agent-hub-channels";
import type { KeychainService } from "../hosts/keychain-service";
import { withFileLock } from "./file-mutex";

export type CustomMcpKeychain = Pick<KeychainService, "referenceForCustomMcp" | "setSecret" | "getSecret" | "deleteSecret">;

const envKey = z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/u);
const headerKey = z.string().regex(/^[a-zA-Z0-9!#$%&'*+.^_`|~-]+$/u);
const value = z.string().regex(/^[^\0]*$/u);
const headerValue = z.string().regex(/^[^\r\n\0]*$/u);
const env = z.record(envKey, value);
const headers = z.record(headerKey, headerValue);
export const serverName = z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u)
  .refine(name => name.toLowerCase() !== "moshi");
const base = z.object({
  name: serverName, displayName: z.string().trim().optional(), description: z.string().optional(),
  enabled: z.boolean(), transport: z.enum(["stdio", "http"]),
  command: value.optional(), args: z.array(value).optional(), env: env.optional(),
  url: z.string().trim().optional(), headers: headers.optional(),
  scope: z.enum(["global", "local", "selected"]),
  hostIds: z.array(z.string().trim().min(1).max(200)).optional(),
  clients: z.array(z.enum(AGENT_HUB_CLIENTS)).nonempty(),
  toolPolicy: z.enum(["read_only", "approve_writes", "full"]),
  disabledTools: z.array(z.string()).optional(),
});
function validTarget(data: z.infer<typeof base>) {
  if (data.scope === "selected" && !data.hostIds?.length) return false;
  if (data.transport === "stdio") return !!data.command?.trim();
  if (!data.url || !/^https?:\/\//iu.test(data.url)) return false;
  try {
    const url = new URL(data.url);
    return !!url.hostname;
  } catch {
    return false;
  }
}
const request = base.extend({
  toolPolicy: base.shape.toolPolicy.default("full"),
  id: z.uuid().optional(), confirmReuseSecrets: z.boolean().optional(), secretEnvValues: env.optional(), secretHeaderValues: headers.optional(),
}).refine(validTarget);
const record = base.extend({
  // Legacy records without explicit consent must be reviewed before injection.
  toolPolicy: base.shape.toolPolicy.default("read_only"),
  id: z.uuid(), updatedAt: z.iso.datetime(), displayName: z.string(),
  secretEnvKeys: z.array(envKey).optional(), secretHeaderKeys: z.array(headerKey).optional(),
}).strict().refine(validTarget);
const catalog = z.object({ schemaVersion: z.literal(1), servers: z.array(record) });

export function loadPrivateJson<T>(path: string, schema: z.ZodType<T>, initial: T): T {
  try {
    const result = schema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    if (result.success) return result.data;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return initial;
  }
  throw new Error("第三方 MCP 数据文件无法安全读取。");
}

export function savePrivateJson(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writePrivateFile(path, JSON.stringify(data) + "\n");
}

export class CustomMcpValidationError extends Error {}

export const customSyncSchema = z.strictObject({
  serverId: z.uuid().optional(), hostId: z.string().trim().min(1).max(200).optional(),
  client: z.enum(AGENT_HUB_CLIENTS).optional(), force: z.boolean().optional(),
}).refine(req => !req.force || !!(req.serverId && req.hostId && req.client), {
  message: "Force requires serverId, hostId and client.",
});

export function policyError(policy: string, disabled: readonly string[] | undefined, claude: boolean) {
  if (policy !== "full") return "Direct third-party CLI configuration cannot enforce read_only or approve_writes. Select full to continue.";
  if (disabled?.length && claude) return "Claude Code does not support per-server disabledTools. Remove Claude or clear disabledTools.";
}

const sensitiveName = /token|secret|password|passwd|api[_-]?key|auth|cookie|bearer|credential|private[_-]?key|access[_-]?key|session[_-]?id/iu;
const tokenLiteral = /(?:^|[^a-z0-9])(?:Bearer\s+|sk-|ghp_|gho_|github_pat_|xox[bp]-|AIza)/iu;
const credentialFlag = /(?:^|\s)--?[\w-]*(?:token|secret|password|passwd|api[_-]?key|auth(?:orization)?|cookie|bearer|credential|private[_-]?key|access[_-]?key|session[_-]?id|key)(?:[=\s]|$)/iu;

export function hasCredentials(data: Pick<CustomMcpServerRecord, "env" | "headers" | "command" | "args" | "url">): boolean {
  for (const fields of [data.env, data.headers]) {
    if (Object.entries(fields ?? {}).some(([key, value]) => sensitiveName.test(key) || tokenLiteral.test(value))) return true;
  }
  if ([data.command ?? "", ...(data.args ?? [])].some(arg => credentialFlag.test(arg) || tokenLiteral.test(arg))) return true;
  if (!data.url) return false;
  try {
    const url = new URL(data.url);
    return !!(url.username || url.password) || [...url.searchParams].some(([key, value]) =>
      sensitiveName.test(key) || key.toLowerCase() === "key" || tokenLiteral.test(value));
  } catch {
    return true;
  }
}

function destination(server: Pick<CustomMcpServerRecord, "transport" | "command" | "args" | "url">) {
  return server.transport === "http" ? "http:" + new URL(server.url!).origin
    : "stdio:" + server.command + "|" + JSON.stringify(server.args ?? []);
}

export function parseCustomMcpSave(input: unknown) {
  const result = request.safeParse(input);
  if (!result.success) throw new Error("Invalid custom MCP settings (name, transport, clients or scope).");
  const data = result.data;
  const error = policyError(data.toolPolicy, data.disabledTools, data.clients.includes("claude"));
  if (error) throw new CustomMcpValidationError(error);
  if (hasCredentials(data)) {
    throw new CustomMcpValidationError("Credentials are not allowed in ordinary fields. Use secretEnvValues or secretHeaderValues.");
  }
  return data;
}

type Change = { kind: "env" | "header"; key: string; value: string };

export class CustomMcpStore {
  private readonly path: string;

  constructor(dataDirectory: string, private readonly keychain: CustomMcpKeychain) {
    this.path = join(dataDirectory, "agent-hub-custom-mcps.json");
  }

  list(): CustomMcpServerRecord[] {
    return loadPrivateJson(this.path, catalog, { schemaVersion: 1, servers: [] }).servers;
  }

  async save(input: CustomMcpSaveRequest): Promise<CustomMcpServerRecord> {
    const { id, secretEnvValues, secretHeaderValues, confirmReuseSecrets, ...metadata } = parseCustomMcpSave(input);
    return withFileLock(this.path, async () => {
      const servers = this.list();
      const old = servers.find(item => item.id === id);
      if (id && !old) throw new Error("找不到该 MCP 服务。");
      if (servers.some(item => item.id !== id && item.name === metadata.name)) throw new Error("此 MCP 名称已存在。");
      const switched = old && old.transport !== metadata.transport;
      const changes: Change[] = [];
      const changedDestination = old && destination(old) !== destination(metadata);
      function update(kind: Change["kind"], previous: readonly string[] = [], values: Record<string, string> = {}) {
        if (switched && (kind === "env") !== (metadata.transport === "stdio")) {
          for (const key of previous) changes.push({ kind, key, value: "" });
          return [];
        }
        if (changedDestination && !confirmReuseSecrets && previous.some(key => !Object.hasOwn(values, key))) {
          throw new CustomMcpValidationError("Destination changed. Replace or delete existing credentials, or explicitly confirm reuse (confirmReuseSecrets).");
        }
        const keys = new Set(previous);
        for (const [key, value] of Object.entries(values)) {
          if (value) keys.add(key);
          else keys.delete(key);
          changes.push({ kind, key, value });
        }
        return [...keys];
      }
      const secretEnvKeys = update("env", old?.secretEnvKeys, secretEnvValues);
      const secretHeaderKeys = update("header", old?.secretHeaderKeys, secretHeaderValues);
      const headerNames = new Set(secretHeaderKeys.map(key => key.toLowerCase()));
      if (secretEnvKeys.some(key => Object.hasOwn(metadata.env ?? {}, key))
        || headerNames.size !== secretHeaderKeys.length
        || Object.keys(metadata.headers ?? {}).some(key => headerNames.has(key.toLowerCase()))) {
        throw new Error("凭据名称不能与普通配置项重复。");
      }
      const server: CustomMcpServerRecord = {
        ...metadata, id: id ?? randomUUID(), displayName: metadata.displayName || metadata.name,
        clients: [...new Set(metadata.clients)], secretEnvKeys, secretHeaderKeys,
        updatedAt: new Date(Math.max(Date.now(), old ? Date.parse(old.updatedAt) + 1 : 0)).toISOString(),
      };
      if (old) servers[servers.indexOf(old)] = server;
      else servers.push(server);
      await this.commit(server.id, changes, servers);
      return server;
    });
  }

  async delete(id: string): Promise<void> {
    return withFileLock(this.path, async () => {
      const servers = this.list();
      const old = servers.find(server => server.id === id);
      if (!old) throw new Error("找不到该 MCP 服务。");
      const changes: Change[] = [
        ...(old.secretEnvKeys ?? []).map(key => ({ kind: "env" as const, key, value: "" })),
        ...(old.secretHeaderKeys ?? []).map(key => ({ kind: "header" as const, key, value: "" })),
      ];
      await this.commit(id, changes, servers.filter(server => server.id !== id));
    });
  }

  private async commit(id: string, changes: Change[], servers: CustomMcpServerRecord[]): Promise<void> {
    const previous = new Map<string, string | null>();
    try {
      for (const change of changes) {
        const ref = this.keychain.referenceForCustomMcp(id, change.kind, change.key);
        previous.set(ref, await this.keychain.getSecret(ref));
        if (change.value) await this.keychain.setSecret(ref, change.value);
        else await this.keychain.deleteSecret(ref);
      }
      savePrivateJson(this.path, { schemaVersion: 1, servers });
    } catch {
      // Keep the previous catalog usable if a later Keychain operation or the atomic rename failed.
      for (const [ref, before] of previous) {
        if (before === null) await this.keychain.deleteSecret(ref).catch(() => undefined);
        else await this.keychain.setSecret(ref, before).catch(() => undefined);
      }
      throw new Error("无法保存第三方 MCP 配置，请检查钥匙串和文件权限。");
    }
  }

  async resolveSecrets(id: string) {
    const server = this.list().find(item => item.id === id);
    if (!server) throw new Error("找不到该 MCP 服务。");
    const read = async (kind: Change["kind"], keys: readonly string[] = []) => {
      const pairs = await Promise.all(keys.map(async key => {
        const ref = this.keychain.referenceForCustomMcp(id, kind, key);
        const secret = await this.keychain.getSecret(ref);
        if (!secret) throw new Error("无法读取 MCP 凭据。");
        return [key, secret] as const;
      }));
      return Object.fromEntries(pairs) as Record<string, string>;
    };
    return { env: await read("env", server.secretEnvKeys), headers: await read("header", server.secretHeaderKeys) };
  }
}
