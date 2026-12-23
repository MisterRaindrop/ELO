import { randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import fs from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { AGENT_HUB_CLIENTS } from "../../shared/settings/agent-hub-channels";
import type {
  GlobalInstructionsConfig,
  InstructionPreviewResult,
  InstructionTargetStatus,
} from "../../shared/settings/agent-hub-channels";
import { withFileLock } from "./file-mutex";
import {
  applyManagedFence,
  gitRepoBlockedMessage,
  inspectInstructionText,
  instructionFileNames,
  instructionRelativePath,
  previewInstructionText,
  removeManagedFence,
  type InstructionMutationResult,
} from "./instruction-editor";
import { composeInstructionBody } from "./instruction-store";
import type { LocalMcpInstallerOptions } from "./local-mcp-installer";

export type { InstructionMutationResult } from "./instruction-editor";

export interface LocalInstructionInstallerOptions {
  profile: string;
  homeDir?: string;
  listManagedAccounts?: LocalMcpInstallerOptions["listManagedAccounts"];
}

type Target = Omit<InstructionTargetStatus, "fileExists" | "state">;
type Snapshot = { bytes: Buffer; stat: Stats } | null;
const readError = "无法安全读取全局指令文件，请检查文件、权限和符号链接。";
const missingTarget = "找不到该全局指令目标。";

function hasCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException).code === code;
}

async function lstatIfPresent(path: string): Promise<Stats | null> {
  try {
    return await fs.lstat(path);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return null;
    throw error;
  }
}

async function physicalPath(path: string, links = 0): Promise<string> {
  try {
    return await fs.realpath(path);
  } catch (error) {
    if (!hasCode(error, "ENOENT") || dirname(path) === path || links >= 40) throw error;
  }

  const parent = dirname(path);
  if ((await lstatIfPresent(path))?.isSymbolicLink()) {
    const link = await fs.readlink(path);
    const destination = isAbsolute(link) ? link : (await physicalPath(parent, links)) + sep + link;
    return physicalPath(destination, links + 1);
  }
  return join(await physicalPath(parent, links), basename(path));
}

async function enclosingRepo(physical: string): Promise<string | null> {
  for (let dir = dirname(physical);; dir = dirname(dir)) {
    if (await lstatIfPresent(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) return null;
  }
}

export async function findEnclosingGitRepo(targetPath: string): Promise<string | null> {
  return enclosingRepo(await physicalPath(resolve(targetPath)));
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
    if (!stat.isFile()) throw new Error(readError);
    return { bytes: await handle.readFile(), stat };
  } finally {
    await handle.close();
  }
}

function decode(before: Snapshot): string | null {
  return before && new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(before.bytes);
}

function sameFile(current: Stats | null, before: Snapshot): boolean {
  if (!before || !current) return !before && !current;
  const { stat } = before;
  return current.dev === stat.dev && current.ino === stat.ino && current.mode === stat.mode
    && current.size === stat.size && current.mtimeMs === stat.mtimeMs && current.ctimeMs === stat.ctimeMs;
}

async function writeTemp(path: string, contents: string | Buffer, mode: number): Promise<string> {
  const temporary = join(dirname(path), `.moshi-instructions.${randomUUID()}.tmp`);
  const handle = await fs.open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(contents);
      if (process.platform !== "win32") await handle.chmod(mode);
    } finally {
      await handle.close();
    }
    return temporary;
  } catch (error) {
    await fs.rm(temporary, { force: true });
    throw error;
  }
}

class InstructionWriteError extends Error {}

async function hasBackup(path: string): Promise<boolean> {
  const backup = await lstatIfPresent(path);
  if (backup && !backup.isFile()) {
    throw new InstructionWriteError("全局指令备份路径必须是普通文件，请检查 .moshi-backup。");
  }
  return backup !== null;
}

async function saveBackup(path: string, before: Snapshot, check: () => Promise<boolean>): Promise<boolean> {
  const backup = path + ".moshi-backup";
  if (await hasBackup(backup) || !before) return true;
  const temporary = await writeTemp(backup, before.bytes, 0o600);
  try {
    if (!await check()) return false;
    await fs.link(temporary, backup).catch(async (error: unknown) => {
      if (!hasCode(error, "EEXIST") || !await hasBackup(backup)) throw error;
    });
    return true;
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

export class LocalInstructionInstaller {
  constructor(private readonly options: LocalInstructionInstallerOptions) {}

  async inspectAll(config: GlobalInstructionsConfig): Promise<InstructionTargetStatus[]> {
    return Promise.all((await this.targets()).map(async (target) => (await this.read(target, config)).status));
  }

  async previewTarget(targetId: string, config: GlobalInstructionsConfig): Promise<InstructionPreviewResult> {
    const target = (await this.targets()).find((entry) => entry.targetId === targetId);
    if (!target) return { ok: false, message: missingTarget };
    const { status, text } = await this.read(target, config);
    return previewInstructionText(status, text, this.editOptions(target, config));
  }

  async applyTarget(
    targetId: string, config: GlobalInstructionsConfig, options: { force?: boolean } = {},
  ): Promise<InstructionMutationResult> {
    const target = (await this.targets()).find((entry) => entry.targetId === targetId);
    return target ? this.edit(target, config, "apply", options.force) : { ok: false, message: missingTarget };
  }

  async removeTarget(
    targetId: string, config: GlobalInstructionsConfig, options: { force?: boolean } = {},
  ): Promise<InstructionMutationResult> {
    const target = (await this.targets()).find((entry) => entry.targetId === targetId);
    return target ? this.edit(target, config, "remove", options.force) : { ok: false, message: missingTarget };
  }

  async syncDefaultTargets(config: GlobalInstructionsConfig): Promise<{
    results: Array<InstructionMutationResult & { targetId: string }>;
  }> {
    const statuses = await Promise.all(this.defaultTargets().map(async (target) => (await this.read(target, config)).status));
    const results = await Promise.all(statuses
      .filter(({ state }) => state === "not_installed" || state === "update_available")
      .map(async (target) => ({ ...await this.edit(target, config, "apply"), targetId: target.targetId })));
    return { results };
  }

  private defaultTargets(): Target[] {
    const home = this.options.homeDir ?? homedir();
    return AGENT_HUB_CLIENTS.map((client) => ({
      targetId: `local:${client}:default`, hostId: "local", client, isDefaultAccount: true,
      accountLabel: "系统默认", filePath: resolve(home, instructionRelativePath(client)),
    }));
  }

  private async targets(): Promise<Target[]> {
    const defaults = this.defaultTargets();
    const seen = new Set(defaults.map((target) => target.targetId));
    const targets = [...defaults];
    for (const { id, provider, label, configDir } of await this.options.listManagedAccounts?.() ?? []) {
      const targetId = `local:${provider}:${id}`;
      if (seen.has(targetId)) continue;
      seen.add(targetId);
      targets.push({
        targetId, hostId: "local", client: provider, isDefaultAccount: false,
        accountId: id, accountLabel: label, filePath: resolve(configDir, instructionFileNames[provider]),
      });
    }
    return targets;
  }

  private editOptions(target: Target, config: GlobalInstructionsConfig) {
    return {
      profile: this.options.profile, placement: config.placement,
      composedBody: composeInstructionBody(config, target.client, "local"),
    };
  }

  private async read(target: Target, config: GlobalInstructionsConfig): Promise<{
    status: InstructionTargetStatus;
    text: string | null;
  }> {
    let fileExists = false;
    try {
      const physical = await physicalPath(target.filePath);
      fileExists = !!await lstatIfPresent(physical);
      const repo = await enclosingRepo(physical);
      if (repo) {
        const status = { ...target, fileExists, state: "git_repo_blocked", detail: gitRepoBlockedMessage(repo) } as const;
        return { status, text: null };
      }
      const text = decode(await snapshot(physical));
      const { existingManaged: _existingManaged, ...inspection } = inspectInstructionText(text, this.editOptions(target, config));
      return { status: { ...target, ...inspection, fileExists: text !== null }, text };
    } catch {
      return { status: { ...target, fileExists, state: "malformed_fence", detail: readError }, text: null };
    }
  }

  private async edit(
    target: Target, config: GlobalInstructionsConfig, action: "apply" | "remove", force?: boolean,
  ): Promise<InstructionMutationResult> {
    try {
      for (let attempt = 0; attempt <= 3; attempt++) {
        const physical = await physicalPath(target.filePath);
        const result = await withFileLock("local\0" + physical, async (): Promise<InstructionMutationResult | null> => {
          const checkDestination = async () => {
            if (await physicalPath(target.filePath) !== physical) return false;
            const repo = await findEnclosingGitRepo(physical);
            if (repo) throw new InstructionWriteError(gitRepoBlockedMessage(repo));
            return true;
          };
          if (!await checkDestination()) return null;
          const before = await snapshot(physical);
          const options = { ...this.editOptions(target, config), force };
          const edit = action === "apply"
            ? applyManagedFence(decode(before), options)
            : removeManagedFence(decode(before), options);
          if (!edit.ok) return edit;
          if (!edit.changed) return { ok: true, changed: false };

          const matches = async () => sameFile(await lstatIfPresent(physical), before) && await checkDestination();
          if (!await matches()) return null;
          if (action === "apply") await fs.mkdir(dirname(physical), { recursive: true, mode: 0o700 });
          if (!await matches()) return null;

          const temporary = await writeTemp(physical, edit.nextText, before ? before.stat.mode & 0o777 : 0o600);
          try {
            if (!await saveBackup(physical, before, matches) || !await matches()) return null;
            await fs.rename(temporary, physical);
          } finally {
            await fs.rm(temporary, { force: true });
          }
          return { ok: true, changed: true };
        });
        if (result) return result;
      }
      return { ok: false, message: "全局指令文件持续被其他进程修改，请稍后重试。" };
    } catch (error) {
      return { ok: false, message: error instanceof InstructionWriteError ? error.message : readError };
    }
  }
}
