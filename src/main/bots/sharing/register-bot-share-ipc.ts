// Bot sharing and computers on Core's side: export a Bot to a package file (review first, then the
// system save dialog), import one from a package, from OpenClaw or Hermes, or from an export folder
// (preview first), and pick the computer a Bot works on. Registered through registerBotIpc, so these
// channels share its sender checks. Paths only ever come from the system dialogs or a fresh find,
// never from the window.
import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, sep } from "node:path";
import {
  BOT_PACKAGE_EXTENSION,
  BOT_PACKAGE_MAX_BYTES,
  botComputerChannels,
  botShareChannels,
  type BotExportSaved,
  type BotImportApp,
  type BotImportPreview,
  type BotImportSource,
  type BotSharingStatus,
} from "../../../shared/bot-package";
import type { BotScheduleDraft, BotScheduleRecord } from "../../../shared/bot-contracts";
import type { HostRecord, Language } from "../../../shared/contracts";
import type { BotCore } from "../bot-core";
import type { BotComputers } from "../bot-computers";
import { BotExportCandidates, exportOptions } from "./bot-package-export";
import { BotImportPreviews, readPackageDraft } from "./bot-package-import";
import { botNameFromId, findBotImportSources, readOtherAppBot, type BotImportSourcesEnv } from "./bot-import-sources";
import type { BotShareStore } from "./bot-share-store";

type Handler = (input: unknown) => unknown;

export interface BotSharingDialogs {
  /** The system save dialog with `defaultName`; undefined when cancelled. */
  save(defaultName: string): Promise<string | undefined>;
  /** The system open dialog for one `.moshibot` file. */
  openPackage(): Promise<string | undefined>;
  /** The system open dialog for one folder. */
  openFolder(): Promise<string | undefined>;
}

export interface BotSharingOptions {
  core: BotCore;
  getLanguage?: () => Language;
  shares: BotShareStore;
  schedules?: { list(conversationId?: string): BotScheduleRecord[]; save(draft: BotScheduleDraft): BotScheduleRecord };
  hosts?: () => readonly HostRecord[];
  /** The Agents this Mac can drive, for the import's Agent hint. */
  agents?: () => ReadonlyArray<{ id: string; label: string }>;
  sourcesEnv: () => BotImportSourcesEnv;
  dialogs: BotSharingDialogs;
  computers?: BotComputers;
  now?: () => Date;
}

export interface BotSharing {
  handlers: Record<string, Handler>;
  status(botId: unknown): BotSharingStatus;
}

/** A folder's name for the new Bot: "sage-export" (what an old Bot's export is usually called) is "Sage". */
export function botNameFromExportFolder(path: string): string {
  const id = basename(path).replace(/[-_ ]export$/iu, "");
  return id.replace(/[-_ ]+/gu, "") ? botNameFromId(id) : "导入的 Bot";
}

function tilde(path: string, home: string): string {
  return path === home ? "~" : path.startsWith(`${home}${sep}`) ? `~${path.slice(home.length).split(sep).join("/")}` : path;
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("无效的请求");
  return value as Record<string, unknown>;
}

export function createBotSharing(options: BotSharingOptions): BotSharing {
  const { core, shares } = options;
  const exportDeps = { core, getLanguage: options.getLanguage, schedules: options.schedules, hosts: options.hosts, now: options.now };
  const candidates = new BotExportCandidates(exportDeps);
  const previews = new BotImportPreviews({
    core, shares,
    ...(options.schedules ? { schedules: options.schedules } : {}),
    ...(options.hosts ? { hosts: options.hosts } : {}),
    ...(options.agents ? { agents: options.agents } : {}),
  });
  const sources = (): BotImportSource[] => findBotImportSources(options.sourcesEnv(), shares.allSharedFrom()
    .filter((from) => core.repository.getBot(from.botId))
    .map((from) => ({ botId: from.botId, name: core.repository.getBot(from.botId)!.name, source: from.source, place: from.place })));

  const status = (botId: unknown): BotSharingStatus => {
    const bot = core.requireBot(botId);
    return { botId: bot.id, sharedFrom: shares.sharedFrom(bot.id), exports: shares.exports(bot.id) };
  };

  const handlers: Record<string, Handler> = {
    [botShareChannels.exportOptions]: (input) => exportOptions(exportDeps, record(input).botId),
    [botShareChannels.exportPrepare]: (input) => candidates.prepare(input),
    [botShareChannels.exportSave]: async (input): Promise<BotExportSaved | null> => {
      const candidate = candidates.get(record(input).candidateId);
      if (!candidate) throw new Error("这次导出已经过期，请重新检查一遍");
      if (candidate.review.blocked) throw new Error("里面有看起来像密钥的内容，去掉那一部分后才能保存");
      const chosen = await options.dialogs.save(candidate.review.fileName);
      if (!chosen) return null;
      const path = extname(chosen).toLowerCase() === `.${BOT_PACKAGE_EXTENSION}` ? chosen : `${chosen}.${BOT_PACKAGE_EXTENSION}`;
      // Written beside the target, then moved into place: a failed write never leaves half a file there.
      const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
      try {
        writeFileSync(temporary, candidate.archive, { mode: 0o644 });
        renameSync(temporary, path);
      } catch (error) {
        rmSync(temporary, { force: true });
        throw new Error(`没能保存文件：${error instanceof Error ? error.message : String(error)}`);
      }
      const { bot } = candidate.review;
      shares.recordExport({
        botId: candidate.botId, fileName: basename(path), bytes: candidate.archive.length,
        parts: { skills: bot.skills.length, memory: bot.memory.length, schedules: bot.schedules.length, avatar: Boolean(bot.avatar), hosts: Boolean(bot.hosts?.length) },
      });
      candidates.release(candidate.review.candidateId);
      return { path, fileName: basename(path), bytes: candidate.archive.length };
    },
    [botShareChannels.exportRelease]: (input) => candidates.release(record(input).candidateId),
    [botShareChannels.importPick]: async (): Promise<BotImportPreview | null> => {
      const path = await options.dialogs.openPackage();
      if (!path) return null;
      let bytes: Buffer;
      try {
        const stat = lstatSync(path);
        if (!stat.isFile()) throw new Error("请选择一个 Moshi Bot 文件");
        if (stat.size > BOT_PACKAGE_MAX_BYTES) throw new Error(`文件太大了（最多 ${BOT_PACKAGE_MAX_BYTES / 1024 / 1024} MB）`);
        bytes = readFileSync(path);
      } catch (error) {
        throw new Error(error instanceof Error ? error.message : String(error));
      }
      return previews.preview(readPackageDraft(bytes, basename(path)));
    },
    [botShareChannels.importSources]: () => sources(),
    [botShareChannels.importSourcePreview]: (input) => {
      const value = record(input);
      const app = value.app === "openclaw" || value.app === "hermes" ? value.app as BotImportApp : undefined;
      if (!app || typeof value.path !== "string") throw new Error("无效的请求");
      // Only a Bot a fresh find lists is read: the window names it, the find vouches for its folder.
      const candidate = sources().find((source) => source.app === app)?.bots.find((bot) => bot.absolutePath === value.path);
      if (!candidate) throw new Error("找不到这个 Bot 了，请刷新后再试");
      return previews.preview({ origin: { kind: app, path: candidate.path, agent: candidate.agent }, ...readOtherAppBot(app, candidate.absolutePath, candidate.name) });
    },
    [botShareChannels.importFolderPick]: async (): Promise<BotImportPreview | null> => {
      const folder = await options.dialogs.openFolder();
      if (!folder) return null;
      const home = options.sourcesEnv().home;
      return previews.preview({ origin: { kind: "folder", path: tilde(folder, home) }, ...readOtherAppBot("folder", folder, botNameFromExportFolder(folder)) });
    },
    [botShareChannels.importApply]: (input) => previews.apply(input),
    [botShareChannels.importRelease]: (input) => previews.release(record(input).previewId),
    [botShareChannels.status]: (input) => status(record(input).botId),
  };

  if (options.computers) {
    const computers = options.computers;
    handlers[botComputerChannels.choices] = (input) => {
      const value = record(input);
      return computers.choices(core.requireBot(value.botId).id, value.refresh === true, value.check !== false);
    };
    handlers[botComputerChannels.set] = (input) => {
      const value = record(input);
      const bot = core.requireBot(value.botId);
      computers.set(bot.id, value.hostId);
      // No host is asked again: the picker keeps the rows it checked and takes the new pick.
      return computers.choices(bot.id, false, false);
    };
    handlers[botComputerChannels.list] = () => computers.pins();
  }
  return { handlers, status };
}
