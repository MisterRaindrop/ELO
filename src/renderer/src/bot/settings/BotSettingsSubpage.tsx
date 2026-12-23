// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import type { BotRecord } from "../../../../shared/bot-contracts";
import type { Language } from "../../../../shared/contracts";
import { botViewChannels, type BotActivityRead } from "../../../../shared/bot-views";
import { BotProfilePanel } from "../BotProfilePanel";
import type { BotClient } from "../bot-client";
import { LookAroundSettings } from "../panel/BotActivityPanel";
import { useBotRead } from "../panel/use-bot-read";
import { BotComputerPicker } from "../sharing/BotComputerPicker";
import "../sharing/bot-sharing.css";
import "../panel/bot-panel.css";
import { BotAgentSettings } from "./BotAgentSettings";
import { BotIdentitySettings, type BotIdentityMode, type UpdateBot } from "./BotIdentitySettings";
import { botSettingsCopy, type BotSettingsPage } from "./bot-settings-copy";
import { BotAccessSettings } from "./BotAccessSettings";
import { BotMemoryUpkeepSettings } from "./BotMemoryUpkeepSettings";
import { BotRulesAndSoulSettings } from "./BotRulesAndSoulSettings";

function LookAroundPage({ client, botId, language }: { client: BotClient; botId: string; language?: Language }): React.JSX.Element {
  const t = botSettingsCopy(language);
  const read = useBotRead<BotActivityRead>(client, botViewChannels.activity, { botId });
  return read.data ? <LookAroundSettings client={client} botId={botId} view={read.data.lookAround} language={language} onSaved={read.retry} /> : <button type="button" className="settings-button settings-button--small" disabled={read.state === "loading"} onClick={read.retry}>{read.state === "loading" ? (language === "en" ? "Loading…" : "正在读取…") : t.retry}</button>;
}
export function BotSettingsSubpage({
  bot,
  client,
  language,
  page,
  identityMode = "all",
  onUpkeepToggle,
  update,
}: {
  bot: BotRecord;
  client: BotClient;
  language?: Language;
  page: BotSettingsPage;
  identityMode?: BotIdentityMode;
  onUpkeepToggle?(on: boolean): void;
  update: UpdateBot;
}): React.JSX.Element {
  const t = botSettingsCopy(language);
  const profile = (section: "soul" | "memory" | "journal" | "skills") => <BotProfilePanel key={`${bot.id}:${section}`} botId={bot.id} client={client} language={language} section={section} />;
  switch (page) {
    case "identity": return <BotIdentitySettings bot={bot} language={language} mode={identityMode} update={update} />;
    case "computer": return <BotComputerPicker client={client} botId={bot.id} language={language} />;
    case "agent": return <BotAgentSettings bot={bot} client={client} language={language} update={update} />;
    case "permissions": return <div><p>{t.permissionScope}</p><p className="bot-settings__note">{t.permissionHint}</p></div>;
    case "look-around": return <LookAroundPage botId={bot.id} client={client} language={language} />;
    case "memory-upkeep": return <BotMemoryUpkeepSettings botId={bot.id} client={client} language={language} onToggle={onUpkeepToggle} />;
    case "soul": return <BotRulesAndSoulSettings botId={bot.id} client={client} language={language} />;
    case "memory": return profile("memory");
    case "journal": return profile("journal");
    case "skills": return profile("skills");
    case "connectors": case "who-can-ask": return <BotAccessSettings botId={bot.id} client={client} language={language} section={page} />;
    case "tools": return <p>{t.toolsHint}</p>;
    case "notifications": return <p>{t.notificationsHint}</p>;
  }
}
