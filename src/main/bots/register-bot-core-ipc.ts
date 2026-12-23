// The Bot identity channels (soul, memory topics and history, journal, skills, tidy-ups, templates and
// the new-Bot flow), registered through registerBotIpc so they share its sender checks.
import { mkdirSync } from "node:fs";
import type { BrainProvider, LeadLevel } from "../../shared/bot-contracts";
import { isBrainProvider } from "../../shared/bot-contracts";
import { botCoreChannels } from "../../shared/bot-core-contracts";
import { BOT_TEMPLATES } from "../../shared/bot-templates";
import type { Language } from "../../shared/contracts";
import type { BotScheduleStore } from "../schedules/BotScheduleStore";
import { animalSeed, type BotCore } from "./bot-core";
import { createBotWithIdentity, suggestIdentity } from "./bot-new";

type Handler = (input: unknown) => unknown;

export function botCoreHandlers(core: BotCore, options: {
  reveal?(path: string): unknown;
  language?(): Language;
  defaultBrainProvider?(): Promise<BrainProvider | undefined> | BrainProvider | undefined;
  defaultApprovalLevel?(): Promise<LeadLevel | undefined> | LeadLevel | undefined;
  schedules?: Pick<BotScheduleStore, "list" | "save">;
  onSkillChanged?(botId: string): void;
} = {}): Record<string, Handler> {
  const botOf = (input: unknown): string => core.requireBot(record(input).botId).id;
  return {
    [botCoreChannels.soulGet]: (input) => core.souls.get(botOf(input)),
    [botCoreChannels.soulSave]: (input) => core.saveSoul(botOf(input), record(input).text),
    [botCoreChannels.memoryTopics]: (input) => core.memory.topics(botOf(input), options.language?.()),
    [botCoreChannels.memorySave]: (input) => {
      const value = record(input);
      return core.memory.save(botOf(input), { ...(value.id === undefined ? {} : { id: entryId(value.id) }), text: value.text, ...(value.topic === undefined ? {} : { topic: value.topic }) });
    },
    [botCoreChannels.memoryMove]: (input) => core.memory.move(botOf(input), entryId(record(input).id), record(input).topic),
    [botCoreChannels.memoryHistory]: (input) => core.memory.history(botOf(input), limitOf(record(input).limit, 100)),
    [botCoreChannels.memoryHistoryUndo]: (input) => core.memory.undoHistory(botOf(input), entryId(record(input).id)),
    [botCoreChannels.journal]: (input) => {
      const value = record(input);
      return core.journal.list(botOf(input), { limit: limitOf(value.limit, 50), ...(typeof value.before === "string" ? { before: value.before } : {}) });
    },
    [botCoreChannels.skills]: (input) => core.skills.view(botOf(input)),
    [botCoreChannels.skillRead]: (input) => core.skills.read(botOf(input), record(input).name),
    [botCoreChannels.skillSave]: (input) => {
      const value = record(input);
      const botId = botOf(input);
      const saved = core.skills.save(botId, {
        name: value.name,
        text: value.text,
        ...(value.previousName === undefined ? {} : { previousName: value.previousName }),
        ...(typeof value.expectedSha256 === "string" ? { expectedSha256: value.expectedSha256 } : {}),
      });
      options.onSkillChanged?.(botId);
      return saved;
    },
    [botCoreChannels.skillDelete]: (input) => {
      const botId = botOf(input);
      const result = core.skills.delete(botId, record(input).name);
      options.onSkillChanged?.(botId);
      return result;
    },
    [botCoreChannels.skillsReveal]: (input) => {
      const folder = core.skills.folder(botOf(input));
      mkdirSync(folder, { recursive: true });
      return options.reveal?.(folder);
    },
    [botCoreChannels.tidyUpGet]: (input) => core.tidyUp.current(botOf(input)) ?? null,
    [botCoreChannels.tidyUpDraft]: (input) => core.tidyUp.draft(botOf(input), options.language?.()),
    [botCoreChannels.tidyUpApply]: (input) => {
      const value = record(input);
      const keep = Array.isArray(value.ops) ? value.ops.filter((index): index is number => Number.isInteger(index) && index >= 0 && index < 100) : undefined;
      return core.tidyUp.apply(botOf(input), entryId(value.id), keep);
    },
    [botCoreChannels.tidyUpDiscard]: (input) => core.tidyUp.discard(botOf(input), entryId(record(input).id)),
    [botCoreChannels.upkeepGet]: (input) => core.upkeep.view(botOf(input)),
    [botCoreChannels.upkeepSave]: (input) => core.upkeep.save(botOf(input), record(input).on),
    [botCoreChannels.templates]: () => BOT_TEMPLATES,
    [botCoreChannels.suggestIdentity]: (input) => {
      const value = record(input);
      return suggestIdentity({
        ...(core.brain ? { brain: core.brain } : {}),
        bots: () => core.repository.snapshot().bots,
        // A Bot not made yet thinks with the brain the newest chat uses.
        thinking: () => {
          const latest = core.repository.snapshot().conversations[0];
          return { ...(latest ? { provider: latest.brainProvider } : {}), ...(latest?.brainModel ? { model: latest.brainModel } : {}), effort: "low" as const };
        },
      }, { purpose: value.purpose, templateId: value.templateId, ...(options.language ? { language: options.language() } : {}) });
    },
    [botCoreChannels.createBot]: (input) => {
      const finish = (resolvedProvider: BrainProvider | undefined, resolvedApproval: LeadLevel | undefined) => {
        const defaultBrainProvider = isBrainProvider(resolvedProvider) ? resolvedProvider : undefined;
        return createBotWithIdentity({
          repository: core.repository, souls: core.souls, skills: core.skills, seed: animalSeed, language: options.language?.(),
          ...(defaultBrainProvider ? { defaultBrainProvider } : {}),
          ...(resolvedApproval ? { defaultApprovalLevel: resolvedApproval } : {}),
          schedules: options.schedules,
        }, input);
      };
      const resolvedProvider = options.defaultBrainProvider?.();
      const resolvedApproval = options.defaultApprovalLevel?.();
      const isPromise = (value: unknown): value is PromiseLike<unknown> => Boolean(value && typeof (value as PromiseLike<unknown>).then === "function");
      if (isPromise(resolvedProvider) || isPromise(resolvedApproval)) {
        return Promise.all([resolvedProvider, resolvedApproval]).then(([provider, approval]) =>
          finish(provider as BrainProvider | undefined, approval as LeadLevel | undefined),
        );
      }
      return finish(resolvedProvider as BrainProvider | undefined, resolvedApproval as LeadLevel | undefined);
    },
  };
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("无效的请求");
  return value as Record<string, unknown>;
}

function entryId(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 100) throw new Error("无效的编号");
  return value;
}

function limitOf(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : fallback;
}
