import { BOT_SOUL_MAX, type BotSoulView } from "../../shared/bot-core-contracts";
import { soulDescription } from "../../shared/bot-soul";
import type { CoreDatabase } from "../core/database";
import { holdsSecret } from "./BotMemory";

interface SoulRow {
  bot_id: string;
  text: string;
  template_id: string | null;
  updated_at: string;
}

/**
 * Each Bot's soul in the Core database: who it is, how it works, what it never does. The user writes
 * it; every reply and every task the Bot drives carries it. The role is kept separately.
 */
export class BotSoulStore {
  constructor(private readonly core: CoreDatabase, private readonly now: () => Date = () => new Date()) {}

  get(botId: string): BotSoulView {
    const row = this.row(botId);
    if (row) return view(botId, row.text, row.template_id ?? undefined, row.updated_at);
    return view(botId, "");
  }

  /** The soul's text for a prompt; empty when the Bot has none. */
  text(botId: string): string {
    return this.get(botId).text.trim();
  }

  /** Saves the user's soul; the result's description is what the Bot's list line should say. */
  save(botId: string, value: unknown): BotSoulView {
    if (typeof value !== "string") throw new Error("灵魂必须是文字");
    const text = value.replace(/\r\n/gu, "\n");
    if (text.length > BOT_SOUL_MAX) throw new Error(`灵魂最多 ${BOT_SOUL_MAX} 个字符`);
    if (holdsSecret(text)) throw new Error("灵魂里不能写密码、token、密钥等秘密");
    const at = this.now().toISOString();
    this.core.db.prepare(`
      INSERT INTO bot_souls (bot_id, text, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(bot_id) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at
    `).run(botId, text, at);
    return this.get(botId);
  }

  /** Records the template a Bot was made from. */
  setTemplate(botId: string, templateId: string | undefined): void {
    const at = this.now().toISOString();
    this.core.transaction(() => {
      if (!this.row(botId)) this.save(botId, this.get(botId).text);
      this.core.db.prepare("UPDATE bot_souls SET template_id = ?, updated_at = ? WHERE bot_id = ?").run(templateId ?? null, at, botId);
    });
  }

  private row(botId: string): SoulRow | undefined {
    return this.core.db.prepare("SELECT * FROM bot_souls WHERE bot_id = ?").get(botId) as unknown as SoulRow | undefined;
  }
}

function view(botId: string, text: string, templateId?: string, updatedAt?: string): BotSoulView {
  const description = soulDescription(text);
  return { botId, text, ...(description ? { description } : {}), ...(templateId ? { templateId } : {}), ...(updatedAt ? { updatedAt } : {}) };
}
