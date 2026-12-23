import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { link, lstat, mkdir, open, realpath, rename, rm } from "node:fs/promises";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { redactSecrets } from "../workbench/git-actions/host-command";

type McpSource = "claude" | "codex" | "project";
type JsonObject = Record<string, unknown>;

interface MobileMcpServer {
  id: string;
  name: string;
  source: McpSource;
  transport: string;
  commandOrUrl: string;
  enabled: boolean;
}

interface MobilePreviewPort {
  port: number;
  process: string;
  pid: number;
  url: string;
  label: string;
}

interface MobileWorkspaceOptions {
  hubVersion: string;
  now?: () => number;
  configPaths?: { claude?: string; codex?: string; project?: (projectPath: string) => string };
  run?: (file: string, args: string[]) => Promise<{ stdout: string }>;
}

const execute = promisify(execFile);
const maxConfigSize = 4 * 1024 * 1024;
const systemProcesses = /^(?:airportd|controlcenter|launchd|mdnsresponder|rapportd|sharingd|sshd|systemd)$/iu;

function record(value: unknown): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
}

function request(value: unknown): JsonObject {
  const input = record(value);
  if (!input) throw new Error("Invalid workspace request");
  return input;
}

function projectPathOf(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !isAbsolute(value) || Buffer.byteLength(value) > 4_096 ||
    /[\0\r\n]/u.test(value) || value.split(/[\\/]/u).includes("..")) {
    throw new Error("Invalid project path. Use an absolute path without directory traversal.");
  }
  return value;
}

async function readConfig(path: string): Promise<{ contents: string; info: Stats }> {
  // Configs may contain credentials. Open only regular files and never open a symlink or block on a FIFO.
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > maxConfigSize) throw new Error("Invalid MCP config file.");
    const buffer = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== info.size) throw new Error("MCP config changed while reading.");
    return { contents: buffer.toString("utf8", 0, offset).replace(/^\uFEFF/u, ""), info };
  } finally { await file.close(); }
}

async function updateConfig(path: string, contents: string, previous?: Stats): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const file = await open(temporary, "wx", 0o600);
  try {
    try {
      await file.writeFile(contents);
      if (previous) await file.chmod(previous.mode & 0o777);
      await file.sync();
    } finally { await file.close(); }
    if (!previous) {
      await link(temporary, path);
      return;
    }
    const current = await lstat(path);
    if (current.dev !== previous.dev || current.ino !== previous.ino ||
      current.mtimeMs !== previous.mtimeMs || current.ctimeMs !== previous.ctimeMs) {
      throw new Error("MCP config changed while updating.");
    }
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}

function configObject(contents: string): JsonObject {
  const config = record(JSON.parse(contents));
  if (!config) throw new Error("Invalid MCP configuration");
  return config;
}

function disabledNames(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

async function localClaudeSettings(project: string, create = false): Promise<string> {
  const directory = join(project, ".claude");
  if (create) await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  if (!(await lstat(directory)).isDirectory()) throw new Error("Invalid Claude project settings directory");
  return join(directory, "settings.local.json");
}

function endpointOrigin(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.origin;
  } catch { /* An endpoint template may not be a URL until Claude expands it. */ }
  return "Configured endpoint";
}

function mcpServers(source: McpSource, entries: JsonObject | undefined, disabled: string[] = []): MobileMcpServer[] {
  return Object.entries(entries ?? {}).flatMap(([id, entry]) => {
    const server = record(entry);
    if (!server) return [];
    const url = typeof server.url === "string" ? server.url : "";
    const command = typeof server.command === "string" ? server.command : "";
    const transport = typeof server.type === "string" ? server.type : url ? "http" : "stdio";
    return [{
      id, name: id, source, transport, commandOrUrl: url ? endpointOrigin(url) : redactSecrets(command),
      enabled: source === "codex" ? server.enabled !== false : !disabled.includes(id),
    }];
  });
}

function tomlString(value: string): string | undefined {
  if (value.startsWith("'")) return value.slice(1, -1);
  if (!value.startsWith('"')) return undefined;
  try {
    return JSON.parse(value.replace(/\\\\|\\U([\da-fA-F]{8})/gu, (match, hex?: string) =>
      hex ? JSON.stringify(String.fromCodePoint(Number.parseInt(hex, 16))).slice(1, -1) : match));
  }
  catch { return undefined; }
}

function codexMcpEntries(contents: string): JsonObject {
  const entries: JsonObject = Object.create(null);
  // Only inspect [mcp_servers.<name>] and its scalar display fields. Mask other
  // strings and comments before scanning so their contents cannot look like tables.
  const lines = contents.replace(
    /"""(?:\\[\s\S]|[^"\\]|"(?!""))*"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\r\n])*"|'[^'\r\n]*'|#[^\r\n]*/gu,
    (token) => token.startsWith("#") ? "" : token.includes("\n") ? '""' : token,
  ).split(/\r?\n/u);
  let entry: JsonObject | undefined;
  let continuation = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (continuation === 0 && line.startsWith("[")) {
      const name = /^\[\s*mcp_servers\s*\.\s*("(?:\\.|[^"\\])*"|'[^']*'|[\w-]+)\s*\]$/u.exec(line)?.[1];
      const key = name && (tomlString(name) ?? name);
      entry = key ? Object.create(null) as JsonObject : undefined;
      if (key) entries[key] = entry;
      continue;
    }
    if (continuation === 0 && entry) {
      const field = /^(command|url|enabled)\s*=\s*(true|false|"(?:\\.|[^"\\])*"|'[^']*')$/u.exec(line);
      if (field?.[1] === "enabled") {
        if (field[2] === "true" || field[2] === "false") entry.enabled = field[2] === "true";
      } else if (field) entry[field[1]] = tomlString(field[2]);
    }
    const unquoted = line.replace(/"(?:\\.|[^"\\])*"|'[^']*'/gu, "");
    continuation = Math.max(0, continuation + (unquoted.match(/[\[{]/gu)?.length ?? 0) - (unquoted.match(/[\]}]/gu)?.length ?? 0));
  }
  return entries;
}

function loopback(address: string): string | undefined {
  const host = address.replace(/^\[(.*)\]$/u, "$1").toLowerCase();
  if (host === "*" || host === "0.0.0.0") return "127.0.0.1";
  if (host === "localhost" || (host.startsWith("127.") && isIP(host) === 4)) return host;
  if (host === "::" || host === "::1" || /^0:0:0:0:0:0:0:[01]$/u.test(host)) return "[::1]";
  if (host.startsWith("::ffff:127.") && isIP(host) === 6) return "[" + host + "]";
  return undefined;
}

function parsePorts(stdout: string): MobilePreviewPort[] {
  const ports = new Map<string, MobilePreviewPort>();
  let pid = 0, process = "", protocol = "";
  for (const line of stdout.split(/\r?\n/u)) {
    const value = line.slice(1);
    switch (line[0]) {
      case "p": pid = Number(value); process = ""; protocol = ""; break;
      case "c": process = value; break;
      case "f": protocol = ""; break;
      case "P": protocol = value; break;
      case "n": {
        if (!Number.isSafeInteger(pid) || pid < 1 || !process || systemProcesses.test(process) || protocol !== "TCP") break;
        const match = /^(.*):(\d+)(?: \(LISTEN\))?$/u.exec(value);
        if (!match) break;
        const port = Number(match[2]), host = loopback(match[1]);
        if (!host || port < 1024 || port > 65535) break;
        const key = `${pid}:${port}`, previous = ports.get(key);
        if (!previous || (previous.url.startsWith("http://[") && !host.startsWith("["))) {
          ports.set(key, { port, process, pid, url: `http://${host}:${port}`, label: `${process} · ${port}` });
        }
        break;
      }
    }
  }
  return [...ports.values()].sort((a, b) => a.port - b.port || a.pid - b.pid);
}

export class MobileWorkspaceTools {
  private readonly writes = new Map<string, Promise<unknown>>();
  private readonly claudePath: string;
  private readonly codexPath: string;
  private readonly projectConfig: (projectPath: string) => string;
  private readonly run: NonNullable<MobileWorkspaceOptions["run"]>;

  constructor(private readonly options: MobileWorkspaceOptions) {
    this.claudePath = options.configPaths?.claude ?? join(homedir(), ".claude.json");
    this.codexPath = options.configPaths?.codex ?? join(homedir(), ".codex", "config.toml");
    this.projectConfig = options.configPaths?.project ?? ((path) => join(path, ".mcp.json"));
    this.run = options.run ?? ((file, args) => execute(file, args, { timeout: 10_000, maxBuffer: 1024 * 1024 }));
  }

  async mcpList(value: unknown): Promise<{ servers: MobileMcpServer[] }> {
    const projectPath = projectPathOf(request(value).projectPath);
    const project = projectPath ? await realpath(projectPath).catch(() => undefined) : undefined;
    const sources: Array<[McpSource, Promise<string>]> = [
      ["claude", Promise.resolve(this.claudePath)],
      ["codex", Promise.resolve(this.codexPath)],
    ];
    if (project) sources.push(["project", Promise.resolve(this.projectConfig(project))]);
    const results = await Promise.all(sources.map(async ([source, path]) => {
      try {
        const { contents } = await readConfig(await path);
        if (source === "codex") return mcpServers(source, codexMcpEntries(contents));
        const config = configObject(contents);
        let disabled: string[] = [];
        if (project && source === "claude") {
          disabled = disabledNames(record(record(config.projects)?.[project])?.disabledMcpServers);
        } else if (project) {
          disabled = await localClaudeSettings(project).then(readConfig)
            .then(({ contents: settings }) => disabledNames(configObject(settings).disabledMcpjsonServers), () => []);
        }
        return mcpServers(source, record(config.mcpServers), disabled);
      } catch { return []; }
    }));
    return { servers: results.flat() };
  }

  async mcpToggle(value: unknown): Promise<{ ok: true } | { ok: false; error: string }> {
    const { id, source, projectPath: path, enabled } = request(value);
    const projectPath = projectPathOf(path);
    if (typeof id !== "string" || !id.trim() || Buffer.byteLength(id) > 1_024 || /[\0\r\n]/u.test(id)) throw new Error("Invalid MCP server ID");
    if (source !== "claude" && source !== "codex" && source !== "project") throw new Error("Invalid MCP config source");
    if (typeof enabled !== "boolean") throw new Error("Invalid MCP enabled flag");
    if (source === "codex") return { ok: false, error: "Codex MCP settings are read-only here. Edit the Codex config.toml on the Mac." };
    if (!projectPath) return { ok: false, error: "Select a project to change its MCP settings." };

    let project: string;
    try { project = await realpath(projectPath); }
    catch { return { ok: false, error: "Project directory was not found or cannot be read." }; }
    const sourcePath = source === "claude" ? this.claudePath : this.projectConfig(project);
    const key = source === "claude" ? sourcePath : join(project, ".claude", "settings.local.json");
    const update = (this.writes.get(key) ?? Promise.resolve()).then(async () => {
      try {
        const { contents, info } = await readConfig(sourcePath);
        const config = configObject(contents);
        const entries = record(config.mcpServers);
        if (!entries || !Object.hasOwn(entries, id) || !record(entries[id])) {
          return { ok: false, error: "MCP server was not found in the selected config." } as const;
        }
        if (source === "claude") {
          if (!(info.mode & 0o222)) return { ok: false, error: "The MCP config is read-only." } as const;
          const projects = record(config.projects) ?? {};
          const settings = record(projects[project]) ?? {};
          const disabled = new Set(disabledNames(settings.disabledMcpServers));
          if (enabled) disabled.delete(id); else disabled.add(id);
          settings.disabledMcpServers = [...disabled];
          projects[project] = settings;
          config.projects = projects;
          await updateConfig(sourcePath, JSON.stringify(config, null, 2) + "\n", info);
        } else {
          const existing = await localClaudeSettings(project).then(readConfig).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
            return undefined;
          });
          if (!existing && enabled) return { ok: true } as const;
          if (existing && !(existing.info.mode & 0o222)) return { ok: false, error: "The MCP config is read-only." } as const;
          const settings = existing ? configObject(existing.contents) : {};
          const disabled = new Set(disabledNames(settings.disabledMcpjsonServers));
          if (enabled) disabled.delete(id); else disabled.add(id);
          settings.disabledMcpjsonServers = [...disabled];
          const path = await localClaudeSettings(project, true);
          await updateConfig(path, JSON.stringify(settings, null, 2) + "\n", existing?.info);
        }
        return { ok: true } as const;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const message = code === "ENOENT" ? "MCP config file was not found."
          : "Could not update the MCP config. Check that it is a writable JSON file and try again.";
        return { ok: false, error: message } as const;
      }
    });
    this.writes.set(key, update);
    try { return await update; }
    finally { if (this.writes.get(key) === update) this.writes.delete(key); }
  }

  async previewPorts(value: unknown): Promise<{ ports: MobilePreviewPort[] }> {
    projectPathOf(request(value).projectPath);
    try {
      const { stdout } = await this.run("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-FnP", "-Fc"]);
      return { ports: parsePorts(stdout) };
    } catch (error) {
      const failure = error as { code?: string | number; stdout?: string; stderr?: string };
      if (failure.code === "ENOENT" || (failure.code === 1 && !failure.stdout?.trim() && !failure.stderr?.trim())) {
        return { ports: [] };
      }
      throw new Error("Could not list the Mac's listening preview ports.");
    }
  }

  diagnostics(value: unknown, capabilities: string[] = []) {
    request(value);
    return {
      hubVersion: this.options.hubVersion,
      uptimeSeconds: Math.floor(process.uptime()),
      nodeVersion: process.version,
      platform: process.platform,
      capabilities,
      timestamp: (this.options.now ?? Date.now)(),
    };
  }
}
