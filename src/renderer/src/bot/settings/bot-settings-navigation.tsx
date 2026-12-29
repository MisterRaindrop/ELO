// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import type { ReactNode } from "react";
import type { BotRecord } from "../../../../shared/bot-contracts";
import type { Language } from "../../../../shared/contracts";
import { activeLanguage } from "../../locale";
import { AvatarContent, avatarStyle } from "../avatars";
import type { BotClient } from "../bot-client";
import { lazyPage } from "../../app/PageBoundary";
import "./bot-settings-navigation.css";

const BotSettingsRoot = lazyPage(() => import("./BotSettingsRoot").then((m) => ({ default: m.BotSettingsRoot })));

export interface BotSettingsEntry {
  id: string;
  label: string;
  group: "bots";
  avatar: ReactNode;
  keywords: readonly string[];
  render(): ReactNode;
}
export const botSettingsPageId = (botId: string): string => `bot:${encodeURIComponent(botId)}`;
/** The integration shell owns the snapshot and passes its current Bot list on each render. */
export function buildBotSettingsEntries({ bots, client, language, onDeleted }: { bots: readonly BotRecord[]; client?: BotClient; language?: Language; onDeleted?(botId: string): void }): BotSettingsEntry[] {
  const lang = activeLanguage(language);
  return bots.map((bot) => ({
    id: botSettingsPageId(bot.id), label: bot.name, group: "bots",
    avatar: <span className="bot-settings-entry-avatar" style={avatarStyle(bot.id, bot.avatarColor)} aria-hidden="true"><AvatarContent appearance={bot} name={bot.name} /></span>,
    keywords: [
      "identity", "agent", "permissions", "schedule", "soul", "constraints", "instructions", "memory", "connectors", "who can ask", "skills", "notifications",
      "身份", "Agent", "智能体", "权限", "计划", "灵魂", "约束", "工作约束", "记忆", "连接器", "谁可以提问", "谁能问", "技能", "通知",
    ],
    render: () => <BotSettingsRoot key={bot.id} bot={bot} client={client} language={lang} onDeleted={() => onDeleted?.(bot.id)} />,
  }));
}
