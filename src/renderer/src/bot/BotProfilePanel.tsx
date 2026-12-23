// A Bot's profile in its settings: its soul (who it is), memory by topic with history and tidy-ups,
// its journal of finished work, its own skills, and its connectors (who can ask it, webhooks, GitHub, GitLab).
import { useCallback, useState } from "react";
import type { Language } from "../../../shared/contracts";
import type { BotClient } from "./bot-client";
import { botCoreCopy } from "./bot-core-copy";
import { BotJournalList } from "./BotJournalList";
import { BotMemoryTopics } from "./BotMemoryTopics";
import { BotSkillsPanel } from "./BotSkillsPanel";
import { BotSoulEditor } from "./BotSoulEditor";
import { BotConnectorsPanel } from "../connectors/BotConnectorsPanel";
import { connectorCopy } from "../connectors/connector-copy";
import "./bot-core.css";

export type BotProfileSection = "soul" | "memory" | "journal" | "skills" | "connectors";
const tabs: readonly BotProfileSection[] = ["soul", "memory", "journal", "skills", "connectors"];

export function BotProfilePanel({ client, botId, language, section, initialTab }: {
  client: BotClient;
  botId: string;
  language?: Language;
  section?: BotProfileSection;
  initialTab?: BotProfileSection;
}): React.JSX.Element {
  const copy = botCoreCopy(language);
  const [selectedTab, setTab] = useState<BotProfileSection>(initialTab ?? "soul");
  const tab = section ?? selectedTab;
  const invoke = useCallback(<T,>(channel: string, payload?: unknown) => client.invoke<T>(channel, payload), [client]);
  const label = (id: BotProfileSection): string => id === "connectors" ? connectorCopy(language).tab : copy.tabs[id];
  return (
    <fieldset className="bot-core">
      <legend>{copy.tabs.label}</legend>
      {section ? null : <div className="bot-segmented" role="tablist" aria-label={copy.tabs.label}>
        {tabs.map((id) => (
          <button key={id} type="button" role="tab" autoFocus={id === initialTab} aria-selected={tab === id} className={tab === id ? "active" : ""} onClick={() => setTab(id)}>{label(id)}</button>
        ))}
      </div>}
      <div role="tabpanel" aria-label={label(tab)}>
        {tab === "soul" ? <BotSoulEditor client={client} botId={botId} language={language} />
          : tab === "memory" ? <BotMemoryTopics client={client} botId={botId} language={language} />
            : tab === "journal" ? <BotJournalList client={client} botId={botId} language={language} />
              : tab === "connectors" ? <BotConnectorsPanel botId={botId} language={language} invoke={invoke} />
                : <BotSkillsPanel client={client} botId={botId} language={language} />}
      </div>
    </fieldset>
  );
}
