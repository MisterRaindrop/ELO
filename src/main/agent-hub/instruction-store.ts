import { chmodSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { writePrivateFile } from "../../daemon/agent/private-files";
import type {
  AgentHubClientId,
  GlobalInstructionsConfig,
  HostClientInstructionsMap,
  InstructionsSaveRequest,
} from "../../shared/settings/agent-hub-channels";
import { containsReservedFenceMarker } from "./instruction-editor";

const maxConfigBytes = 256 * 1024;
const strings = z.record(z.string(), z.string());
const hostClientStrings = z.record(z.string(), strings);
const configSchema = z.object({
  schemaVersion: z.literal(1),
  placement: z.enum(["top", "bottom"]),
  common: z.string(),
  byClient: strings,
  byHost: strings,
  byHostClient: hostClientStrings.optional(),
});
const defaultConfig: GlobalInstructionsConfig = {
  schemaVersion: 1, placement: "bottom", common: "", byClient: {}, byHost: {},
};

function isSafeHostKey(key: string): boolean {
  return Boolean(key && !/[\u0000-\u001f\u007f]/u.test(key) && !Object.hasOwn(Object.prototype, key) && key !== "prototype");
}

function sanitizeConfig(input: unknown): GlobalInstructionsConfig {
  const config = configSchema.parse(input);
  const byClient = Object.fromEntries(Object.entries(config.byClient)
    .map(([key, value]) => [key.trim(), value])
    .filter(([key]) => key === "claude" || key === "codex" || key === "agy"));
  const byHost = Object.fromEntries(Object.entries(config.byHost)
    .map(([key, value]) => [key.trim(), value])
    .filter(([key]) => isSafeHostKey(key)));
  const byHostClient: HostClientInstructionsMap = {};
  if (config.byHostClient) {
    for (const [rawHost, rawClients] of Object.entries(config.byHostClient)) {
      const hostKey = rawHost.trim();
      if (!isSafeHostKey(hostKey)) continue;
      const clients: Partial<Record<AgentHubClientId, string>> = {};
      for (const [rawClient, value] of Object.entries(rawClients)) {
        const clientKey = rawClient.trim();
        if (clientKey === "claude" || clientKey === "codex" || clientKey === "agy") {
          clients[clientKey] = value;
        }
      }
      if (Object.keys(clients).length > 0) byHostClient[hostKey] = clients;
    }
  }
  return {
    schemaVersion: 1,
    placement: config.placement,
    common: config.common,
    byClient,
    byHost,
    ...(Object.keys(byHostClient).length > 0 ? { byHostClient } : {}),
  };
}

export class InstructionStore {
  private readonly directory: string;
  private readonly path: string;
  private config = defaultConfig;

  constructor(dataDirectory: string) {
    this.directory = join(dataDirectory, "agent-hub");
    this.path = join(this.directory, "instructions.json");
    try {
      this.checkDirectory();
      const entry = lstatSync(this.path);
      if (!entry.isFile()) throw new Error("Global instructions configuration must be a regular file.");
      if (entry.size > maxConfigBytes) throw new Error("Global instructions configuration exceeds 256 KiB.");
      this.config = sanitizeConfig(JSON.parse(readFileSync(this.path, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  get(): GlobalInstructionsConfig {
    return structuredClone(this.config);
  }

  save(input: InstructionsSaveRequest): GlobalInstructionsConfig {
    const config = sanitizeConfig({
      ...input,
      schemaVersion: 1,
      byClient: input.byClient === undefined ? {} : input.byClient,
      byHost: input.byHost === undefined ? {} : input.byHost,
      ...(input.byHostClient !== undefined ? { byHostClient: input.byHostClient } : {}),
    });
    const hostClientValues = Object.values(config.byHostClient ?? {}).flatMap((clients) => Object.values(clients));
    const segments = [config.common, ...Object.values(config.byClient), ...Object.values(config.byHost), ...hostClientValues];
    if (segments.some(containsReservedFenceMarker)) {
      throw new Error("Global instructions contain a reserved Moshi managed fence marker.");
    }
    const contents = JSON.stringify(config) + "\n";
    if (Buffer.byteLength(contents) > maxConfigBytes) {
      throw new Error("Global instructions configuration exceeds 256 KiB.");
    }

    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    this.checkDirectory();
    if (process.platform !== "win32") chmodSync(this.directory, 0o700);
    writePrivateFile(this.path, contents);
    this.config = config;
    return this.get();
  }

  private checkDirectory(): void {
    const entry = lstatSync(this.directory);
    if (!entry.isDirectory() || (process.getuid && entry.uid !== process.getuid())) {
      throw new Error("Global instructions must be stored in a directory owned by the current user.");
    }
  }
}

export function composeInstructionBody(
  config: GlobalInstructionsConfig, client: AgentHubClientId, hostId: "local" | string,
): string {
  const hostBody = Object.hasOwn(config.byHost, hostId) ? config.byHost[hostId] : undefined;
  const hostClientMap = config.byHostClient && Object.hasOwn(config.byHostClient, hostId)
    ? config.byHostClient[hostId]
    : undefined;
  const hostClientBody = hostClientMap && Object.hasOwn(hostClientMap, client)
    ? hostClientMap[client]
    : undefined;
  return [config.common, config.byClient[client], hostBody, hostClientBody]
    .map((segment) => segment?.replace(/\r\n?/gu, "\n").trim())
    .filter(Boolean)
    .join("\n\n");
}
