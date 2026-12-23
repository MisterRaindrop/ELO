// The paired phone reads a Bot's sharing (where it came from, the files it was exported to) and its
// computer, and may change the computer. Exporting and importing stay on the Mac: they need its file
// dialogs and a review on its screen. Nothing here carries a package's content, a host's login or a key.
import type { BotComputerChoices, BotSharingStatus } from "../../shared/bot-package";
import type { BotComputers } from "../bots/bot-computers";
import type { BotCore } from "../bots/bot-core";
import type { BotSharing } from "../bots/sharing/register-bot-share-ipc";

export interface MobileBotComputer extends BotComputerChoices {
  /** The pinned computer's name, or null while the Bot works where its conversation's workspace is. */
  label: string | null;
}

export class MobileBotSharing {
  constructor(
    private readonly sharing: Pick<BotSharing, "status">,
    private readonly computers: Pick<BotComputers, "choices" | "set" | "label">,
    private readonly core: Pick<BotCore, "requireBot">,
  ) {}

  /** `{ botId }`: where the Bot was imported from, and its recent exports. */
  status(value: unknown): BotSharingStatus {
    return this.sharing.status(record(value).botId);
  }

  /** `{ botId, refresh? }`: its computer and the computers it could use, ready ones first. */
  async computer(value: unknown): Promise<MobileBotComputer> {
    const input = record(value);
    const bot = this.core.requireBot(input.botId);
    const choices = await this.computers.choices(bot.id, input.refresh === true);
    return { ...choices, label: choices.current ? this.computers.label(choices.current) : null };
  }

  /** `{ botId, hostId }`: picks its computer (`null` follows the workspace again), checked as on the Mac. */
  async setComputer(value: unknown): Promise<MobileBotComputer> {
    const input = record(value);
    const bot = this.core.requireBot(input.botId);
    if (!("hostId" in input)) throw new Error("请选择一台电脑");
    this.computers.set(bot.id, input.hostId);
    return this.computer({ botId: bot.id });
  }
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("无效的请求");
  return value as Record<string, unknown>;
}
