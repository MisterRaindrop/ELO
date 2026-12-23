// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// Clean Orca-style Memory upkeep panel: horizontal toggle switch row, bordered 2-row status card
// (Last scheduled run / Next run), and compact tidy-up action bar (without duplicating the full
// Memory list).
import { useRef, useState } from "react";
import {
  BOT_MEMORY_ARCHIVE_TOPIC,
  botCoreChannels,
  type BotMemoryTopicsView,
  type BotMemoryUpkeepView,
} from "../../../../shared/bot-core-contracts";
import type { Language } from "../../../../shared/contracts";
import type { BotClient } from "../bot-client";
import { BotTidyUp } from "../BotMemoryTopics";
import { useBotRead } from "../use-bot-core";
import { botSettingsCopy } from "./bot-settings-copy";

const zh = {
  weekly: "每周整理记忆",
  hint: "每周在本机凌晨 3 点后起草整理，由你确认后才应用；ELO 需要在运行。",
  running: "正在起草整理…",
  last: "上次定期运行",
  next: "下次运行",
  never: "还没有",
  off: "已关闭",
  results: {
    drafted: "草稿待确认",
    empty: "暂时不需要整理",
    failed: "起草失败，下周再试；也可以手动整理。",
    interrupted: "上次运行没有完成",
  },
};
const en: typeof zh = {
  weekly: "Weekly memory upkeep",
  hint: "Drafts once a week after 3 AM local time while ELO is running. You review before applying.",
  running: "Drafting upkeep…",
  last: "Last scheduled run",
  next: "Next run",
  never: "Never",
  off: "Off",
  results: {
    drafted: "Draft ready for review",
    empty: "No upkeep needed",
    failed: "Draft failed. Tries next week; you can also tidy manually.",
    interrupted: "Last run did not finish",
  },
};

export function BotMemoryUpkeepSettings({
  client,
  botId,
  language,
  onToggle,
}: {
  client: BotClient;
  botId: string;
  language?: Language;
  onToggle?(on: boolean): void;
}): React.JSX.Element {
  const copy = language === "en" ? en : zh;
  const t = botSettingsCopy(language);
  const { value, error, setError, reload } = useBotRead<BotMemoryUpkeepView>(client, botCoreChannels.upkeepGet, botId);
  const { value: memoryView, reload: reloadMemory } = useBotRead<BotMemoryTopicsView>(client, botCoreChannels.memoryTopics, botId);
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);

  const change = (on: boolean): void => {
    if (inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    setError("");
    void client
      .invoke(botCoreChannels.upkeepSave, { botId, on })
      .then(() => {
        onToggle?.(on);
        reload();
      }, () => setError(t.retry))
      .finally(() => {
        inFlight.current = false;
        setSaving(false);
      });
  };

  const liveCount = (memoryView?.entries ?? []).filter((entry) => entry.topic !== BOT_MEMORY_ARCHIVE_TOPIC).length;
  const time = (at: number): string => new Date(at).toLocaleString(language === "en" ? "en-US" : "zh-CN");

  return (
    <div className="bot-upkeep">
      <div className="bot-upkeep__toggle-row">
        <div className="bot-upkeep__toggle-copy">
          <strong>{copy.weekly}</strong>
          <small>{copy.hint}</small>
        </div>
        <input
          type="checkbox"
          role="switch"
          className="bot-settings__switch"
          aria-label={copy.weekly}
          checked={value?.on ?? false}
          disabled={!value || saving}
          onChange={(event) => change(event.target.checked)}
        />
      </div>

      <dl className="bot-upkeep__stats">
        <div className="bot-upkeep__stat-row">
          <dt>{copy.last}</dt>
          <dd>{value?.lastAt !== undefined ? time(value.lastAt) : copy.never}</dd>
        </div>
        <div className="bot-upkeep__stat-row">
          <dt>{copy.next}</dt>
          <dd>{value?.nextAt !== undefined ? time(value.nextAt) : copy.off}</dd>
        </div>
      </dl>

      {value?.running ? (
        <p className="bot-settings__note" role="status">{copy.running}</p>
      ) : value?.result ? (
        <p className="bot-settings__note" role="status">{copy.results[value.result]}</p>
      ) : null}

      {error ? (
        <p className="connector-error" role="alert">
          {error}{" "}
          <button type="button" className="settings-button settings-button--small" onClick={reload}>
            {t.retry}
          </button>
        </p>
      ) : null}

      <BotTidyUp
        client={client}
        botId={botId}
        language={language}
        lineCount={liveCount}
        onApplied={() => {
          reload();
          reloadMemory();
        }}
      />
    </div>
  );
}
