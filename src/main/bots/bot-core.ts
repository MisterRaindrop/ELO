// A Bot's identity and what it keeps, wired together for Core: soul, memory by topic, journal, skills,
// tidy-ups and the new-Bot flow, with what each brain call reads about the Bot.
import { isTerminalAgentId } from "../../shared/agent-catalog";
import { randomUUID } from "node:crypto";
import { resolveLaunchSelection } from "../../shared/agent-launch-selection";
import type { BotRecord, BrainProvider, ReasoningEffort } from "../../shared/bot-contracts";
import type { BotSoulView } from "../../shared/bot-core-contracts";
import type { Language } from "../../shared/contracts";
import type { CoreDatabase } from "../core/database";
import type { DraftingBrain } from "../executions/BotBrain";
import type { BotMemoryStore } from "./BotMemory";
import type { BotRepository } from "./BotRepository";
import { BotJournalStore } from "./bot-journal";
import { BotTidyUpService } from "./bot-memory-tidy-up";
import { BotSkillStore } from "./bot-skills";
import { BotSoulStore } from "./bot-soul-store";
import { BotMemoryUpkeep } from "./bot-memory-upkeep";

/** Journal lines each brain call carries. */
export const BRAIN_JOURNAL_LINES = 5;

export interface BotCore {
  repository: BotRepository;
  memory: BotMemoryStore;
  souls: BotSoulStore;
  journal: BotJournalStore;
  skills: BotSkillStore;
  tidyUp: BotTidyUpService;
  upkeep: BotMemoryUpkeep;
  brain?: DraftingBrain;
  /** The brain a Bot thinks with, from its own chat. */
  thinking(botId: string): { provider?: BrainProvider; model?: string; effort?: ReasoningEffort };
  /** Saves a soul independently of the Bot's one-line role. */
  saveSoul(botId: string, text: unknown): BotSoulView;
  /** Throws for a Bot that is not there. */
  requireBot(botId: unknown): BotRecord;
}

export function createBotCore(deps: {
  core: CoreDatabase;
  repository: BotRepository;
  memory: BotMemoryStore;
  /** Where each Bot's skills folder lives (Moshi's data directory). */
  skillsRoot: string;
  brain?: DraftingBrain;
  now?: () => Date;
  getLanguage?: () => Language;
  /** False while this Bot is busy, paused, or waiting on an exhausted budget. */
  mayRunUpkeep?(botId: string): boolean;
}): BotCore {
  const { core, repository, memory } = deps;
  const souls = new BotSoulStore(core, deps.now);
  const journal = new BotJournalStore(core, deps.now);
  const skills = new BotSkillStore(deps.skillsRoot, deps.now);
  const thinking = (botId: string): { provider?: BrainProvider; model?: string; effort?: ReasoningEffort } => {
    const bot = repository.getBot(botId);
    const direct = repository.snapshot().conversations.find((conversation) => conversation.kind === "direct" && conversation.memberIds.includes(botId));
    const model = direct?.brainModel ?? (bot?.defaultAgent === direct?.brainProvider ? bot?.model : undefined);
    const provider = direct?.brainProvider;
    const selection = provider && isTerminalAgentId(provider)
      ? resolveLaunchSelection(provider, { model, effort: "low" })
      : undefined;
    const effort = selection?.ok ? selection.effort : "low";
    return { ...(provider ? { provider } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
  };
  const tidyUp = new BotTidyUpService({
    core, memory, ...(deps.brain ? { brain: deps.brain } : {}), ...(deps.now ? { now: deps.now } : {}),
    botName: (botId) => repository.getBot(botId)?.name,
    soul: (botId) => souls.text(botId),
    getLanguage: deps.getLanguage,
    thinking,
  });
  const upkeep = new BotMemoryUpkeep({ core, tidyUp, memory, botExists: (botId) => !!repository.getBot(botId),
    mayRun: deps.mayRunUpkeep, now: deps.now ?? (() => new Date()) });
  // Every brain call reads who the Bot is beside its notebook.
  memory.useIdentity((botId) => {
    const soul = souls.text(botId);
    const own = skills.list(botId).map(({ name, description }) => ({ name, description }));
    const lines = journal.recentLines(botId, BRAIN_JOURNAL_LINES);
    return { ...(soul ? { soul } : {}), ...(own.length ? { skills: own } : {}), ...(lines.length ? { journal: lines } : {}) };
  });
  const requireBot = (botId: unknown): BotRecord => {
    const bot = typeof botId === "string" ? repository.getBot(botId) : undefined;
    if (!bot) throw new Error("Bot 不存在");
    return bot;
  };
  return {
    repository, memory, souls, journal, skills, tidyUp, upkeep, ...(deps.brain ? { brain: deps.brain } : {}), thinking, requireBot,
    saveSoul: (botId, text) => {
      const bot = requireBot(botId);
      return souls.save(bot.id, text);
    },
  };
}

/** A seed for picking a new Bot's animal. */
export function animalSeed(): string {
  return randomUUID();
}
