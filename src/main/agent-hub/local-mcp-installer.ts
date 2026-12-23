import { createHash, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import fs from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { AGENT_HUB_CLIENTS } from "../../shared/settings/agent-hub-channels";
import type {
  AgentHubClientId,
  LocalMcpTargetStatus,
  McpTargetActionRequest,
} from "../../shared/settings/agent-hub-channels";
import {
  applyAgyMcpInstall,
  applyClaudeMcpInstall,
  applyClaudeMcpUninstall,
  applyCodexMcpInstall,
  applyCodexMcpUninstall,
  inspectClaudeMcpConfig,
  inspectCodexMcpConfig,
  type ManagedMcpEntry,
  type McpConfigInspection,
} from "./config-editor";
import { privateMcpConfig } from "./mcp-backup";
import { withFileLock } from "./file-mutex";

interface ManagedAccount {
  id: string;
  provider: AgentHubClientId;
  label: string;
  configDir: string;
}

export interface LocalMcpInstallerOptions {
  expected: ManagedMcpEntry;
  listManagedAccounts?: () => Promise<ManagedAccount[]>;
  knownHostedUrl?: string;
  homeDir?: string;
  pathEnv?: string;
  verifyAfterMs?: number;
}

export type LocalMcpActionResult =
  | { ok: true; changed: boolean }
  | { ok: false; message: string; needsConfirmation?: true; confirmationReason?: "conflict" | "other_profile" };

type Target = Omit<LocalMcpTargetStatus, keyof McpConfigInspection>;
type Snapshot = { bytes: Buffer; hash: string; stat: Stats } | null;

const editors = {
  agy: { inspect: inspectClaudeMcpConfig, install: applyAgyMcpInstall, uninstall: applyClaudeMcpUninstall },
  claude: { inspect: inspectClaudeMcpConfig, install: applyClaudeMcpInstall, uninstall: applyClaudeMcpUninstall },
  codex: { inspect: inspectCodexMcpConfig, install: applyCodexMcpInstall, uninstall: applyCodexMcpUninstall },
};

const maxRetries = 3;

class ConfigFileError extends Error {}

function hasCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === code;
}

async function lstatIfPresent(path: string) {
  try {
    return await fs.lstat(path);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return null;
    throw error;
  }
}

/** Resolve an existing dotfile link, or build a missing path from its nearest real parent. */
async function canonicalPath(path: string): Promise<string> {
  if (await lstatIfPresent(path)) return fs.realpath(path);
  return join(await canonicalPath(dirname(path)), basename(path));
}

function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function snapshot(path: string): Promise<Snapshot> {
  const handle = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch((error: unknown) => {
      if (hasCode(error, "ENOENT")) return null;
      throw error;
    });
  if (!handle) return null;
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new ConfigFileError("配置路径必须指向普通文件。");
    const bytes = await handle.readFile();
    return { bytes, hash: sha256(bytes), stat };
  } finally {
    await handle.close();
  }
}

function decode(config: Snapshot): string | null {
  if (!config) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(config.bytes);
  } catch {
    throw new ConfigFileError("配置文件不是有效的 UTF-8 文本。");
  }
}

async function removeTemp(path: string): Promise<void> {
  await fs.rm(path, { force: true }).catch(() => {});
}

async function writeTemp(target: string, contents: Buffer | string, mode: number): Promise<string> {
  const temp = target + "." + randomUUID() + ".tmp";
  const handle = await fs.open(temp, "wx", 0o600);
  try {
    try {
      await handle.writeFile(contents);
      if (process.platform !== "win32") await handle.chmod(mode);
    } finally {
      await handle.close();
    }
    return temp;
  } catch (error) {
    await removeTemp(temp);
    throw error;
  }
}

async function backupExists(path: string): Promise<boolean> {
  const info = await lstatIfPresent(path);
  if (info && !info.isFile()) throw new ConfigFileError("配置备份路径必须是普通文件，请检查 .moshi-backup。");
  return info !== null;
}

async function saveBackup(target: string, before: Snapshot): Promise<void> {
  const backup = target + ".moshi-backup";
  if (await backupExists(backup) || !before || privateMcpConfig(decode(before))) return;
  const temp = await writeTemp(backup, before.bytes, 0o600);
  try {
    // Publish a complete backup once without replacing any pre-existing file or link.
    await fs.link(temp, backup).catch(async (error: unknown) => {
      if (!hasCode(error, "EEXIST") || !await backupExists(backup)) throw error;
    });
  } finally {
    await removeTemp(temp);
  }
}

async function matches(configPath: string, target: string, before: Snapshot): Promise<boolean> {
  if (await canonicalPath(configPath) !== target) return false;
  const current = await snapshot(target);
  if (current?.hash !== before?.hash || current?.stat.mode !== before?.stat.mode) return false;
  const onDisk = await lstatIfPresent(target);
  if (!current) return !onDisk;
  // An atomic save can replace the name while the read still holds the previous inode open.
  const { stat } = current;
  return onDisk !== null && onDisk.dev === stat.dev && onDisk.ino === stat.ino && onDisk.mode === stat.mode
    && onDisk.size === stat.size && onDisk.mtimeMs === stat.mtimeMs && onDisk.ctimeMs === stat.ctimeMs;
}

async function isDirectory(path: string): Promise<boolean> {
  return fs.stat(path).then((stat) => stat.isDirectory(), () => false);
}

async function hasExecutable(client: AgentHubClientId, searchPath: string): Promise<boolean> {
  if (!searchPath) return false;
  for (const dir of searchPath.split(delimiter)) {
    const candidate = resolve(dir, client);
    try {
      if (!(await fs.stat(candidate)).isFile()) continue;
      await fs.access(candidate, constants.X_OK);
      return true;
    } catch {
      // Keep searching subsequent PATH entries.
    }
  }
  return false;
}

function failureMessage(error: unknown): string {
  if (error instanceof ConfigFileError) return error.message;
  if (hasCode(error, "EACCES") || hasCode(error, "EPERM")) return "配置文件或其目录的权限不足。";
  if (hasCode(error, "ENOENT") || hasCode(error, "ELOOP") || hasCode(error, "ENOTDIR")) {
    return "无法解析配置路径，请检查目录和符号链接。";
  }
  return "无法读写配置文件，请检查文件和所在目录后重试。";
}

export class LocalMcpInstaller {
  constructor(private readonly options: LocalMcpInstallerOptions) {}

  async inspectAll(): Promise<LocalMcpTargetStatus[]> {
    return Promise.all((await this.targets()).map((target) => this.inspect(target)));
  }

  async installTarget(
    targetId: McpTargetActionRequest["targetId"],
    options: Pick<McpTargetActionRequest, "force"> = {},
  ): Promise<LocalMcpActionResult> {
    const target = (await this.targets()).find((entry) => entry.targetId === targetId);
    if (!target) return { ok: false, message: "找不到该 MCP 配置目标。" };
    if (!target.cliInstalled) return { ok: false, message: "未检测到此账号的 CLI 环境。" };
    return this.edit(target, "install", options.force);
  }

  async uninstallTarget(targetId: McpTargetActionRequest["targetId"]): Promise<LocalMcpActionResult> {
    const target = (await this.targets()).find((entry) => entry.targetId === targetId);
    if (!target) return { ok: false, message: "找不到该 MCP 配置目标。" };
    return this.edit(target, "uninstall");
  }

  async installAllDefaults(): Promise<Array<{ targetId: string; result: LocalMcpActionResult }>> {
    const defaults = await this.defaultTargets();
    const statuses = await Promise.all(defaults.map((target) => this.inspect(target)));
    return Promise.all(statuses
      .filter(({ state }) => state === "not_installed" || state === "outdated")
      .map(async (target) => ({ targetId: target.targetId, result: await this.edit(target, "install") })));
  }

  private async defaultTargets(): Promise<Target[]> {
    return Promise.all(AGENT_HUB_CLIENTS.map(client => defaultMcpTarget(client, this.options)));
  }

  private async targets(): Promise<Target[]> {
    const [defaults, accounts] = await Promise.all([
      this.defaultTargets(),
      this.options.listManagedAccounts?.() ?? [],
    ]);
    const seen = new Set(defaults.map((target) => target.targetId));
    const managed: Target[] = [];
    for (const { id, provider, label, configDir } of accounts) {
      const targetId = provider + ":" + id;
      if (seen.has(targetId)) continue;
      seen.add(targetId);
      const configPath = resolve(configDir, provider === "claude" ? ".claude.json" : provider === "agy" ? "mcp_config.json" : "config.toml");
      managed.push({
        targetId,
        client: provider,
        isDefaultAccount: false,
        accountId: id,
        accountLabel: label,
        configPath,
        cliInstalled: defaults.some((target) => target.client === provider && target.cliInstalled) ||
          (provider === "agy" ? await fs.stat(configPath).then(stat => stat.isFile(), () => false) : await isDirectory(configDir)),
      });
    }
    return [...defaults, ...managed];
  }

  private async inspect(target: Target): Promise<LocalMcpTargetStatus> {
    if (!target.cliInstalled) return { ...target, state: "cli_missing" };
    const { expected, knownHostedUrl } = this.options;
    try {
      const path = await canonicalPath(target.configPath);
      return await withFileLock("local\0" + path, async () => {
        if (await canonicalPath(target.configPath) !== path) throw new ConfigFileError("配置路径发生变更，请重试。");
        const raw = decode(await snapshot(path));
        return { ...target, ...editors[target.client].inspect(raw, expected, knownHostedUrl) };
      });
    } catch (error) {
      return { ...target, state: "parse_error", detail: failureMessage(error) };
    }
  }

  private async edit(target: Target, action: "install" | "uninstall", force?: boolean): Promise<LocalMcpActionResult> {
    const { configPath, client } = target;
    const { expected, knownHostedUrl, verifyAfterMs = 150 } = this.options;
    try {
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        const physical = await canonicalPath(configPath);
        const result = await withFileLock("local\0" + physical, async (): Promise<LocalMcpActionResult | null> => {
          if (await canonicalPath(configPath) !== physical) return null;
          const before = await snapshot(physical);
          const raw = decode(before);
          const edit = action === "install"
            ? editors[client].install(raw, expected, { force, knownHostedUrl })
            : editors[client].uninstall(raw, expected, { knownHostedUrl });
          if (!edit.ok) {
            if (edit.reason === "parse_error") return { ok: false, message: edit.detail ?? "无法安全解析 MCP 配置。" };
            const message = edit.reason === "other_profile" ? "此 MCP 条目属于另一个 Moshi profile。" : "已有自定义 moshi MCP 条目。";
            return edit.needsConfirmation
              ? { ok: false, message, needsConfirmation: true, confirmationReason: edit.reason }
              : { ok: false, message };
          }
          if (edit.text === raw || edit.text === null) return { ok: true, changed: false };

          await fs.mkdir(dirname(physical), { recursive: true, mode: 0o700 });
          const temp = await writeTemp(physical, edit.text, before ? before.stat.mode & 0o777 : 0o600);
          try {
            if (!await matches(configPath, physical, before)) return null;
            await saveBackup(physical, before);
            if (!await matches(configPath, physical, before)) return null;
            await fs.rename(temp, physical);
          } finally {
            await removeTemp(temp);
          }

          if (verifyAfterMs > 0) await delay(verifyAfterMs);
          if (await canonicalPath(configPath) !== physical || (await snapshot(physical))?.hash !== sha256(edit.text)) {
            return {
              ok: false,
              message: client === "claude"
                ? "检测到运行中的 Claude Code 回写了配置，请关闭后重试或稍后重试。"
                : "MCP 配置在写入后发生变更，请重试。",
            };
          }
          return { ok: true, changed: true };
        });
        if (result) return result;
      }
      return { ok: false, message: "配置文件持续被其他进程修改，请稍后重试。" };
    } catch (error) {
      return { ok: false, message: failureMessage(error) };
    }
  }
}

export async function defaultMcpTarget(
  client: AgentHubClientId, options: Pick<LocalMcpInstallerOptions, "homeDir" | "pathEnv">,
): Promise<Target> {
  const home = resolve(options.homeDir ?? homedir());
  const searchPath = options.pathEnv ?? process.env.PATH ?? "";
  const dir = join(home, client === "agy" ? ".gemini" : "." + client);
  const configPath = client === "claude" ? join(home, ".claude.json")
    : client === "agy" ? join(dir, "config", "mcp_config.json") : join(dir, "config.toml");
  return {
    targetId: client + ":default", client, isDefaultAccount: true, accountLabel: "系统默认", configPath,
    cliInstalled: (client === "agy"
      ? await isDirectory(join(dir, "antigravity-cli")) || await fs.stat(configPath).then(stat => stat.isFile(), () => false)
      : await isDirectory(dir)) || await hasExecutable(client, searchPath),
  };
}

/** Use the same path lock and CAS checks as the managed shim. Do not back up secret-bearing configs. */
export async function withLocalMcpConfig<T>(
  path: string, edit: (raw: string | null) => Promise<{ result: T; text?: string }>,
): Promise<T> {
  const physical = await canonicalPath(path);
  return withFileLock("local\0" + physical, async () => {
    const before = await snapshot(physical);
    const raw = decode(before);
    const { text, result } = await edit(raw);
    if (text !== undefined && text !== raw) {
      await fs.mkdir(dirname(physical), { recursive: true, mode: 0o700 });
      const temp = await writeTemp(physical, text, 0o600);
      try {
        if (!await matches(path, physical, before)) throw new ConfigFileError("配置文件已变更。");
        await fs.rename(temp, physical);
      } finally {
        await removeTemp(temp);
      }
    }
    return result;
  });
}
