import { botPanelMessage } from "../bot-panel-message";
import { useId } from "react";
import { BOT_SOUL_MAX } from "../../../../shared/bot-core-contracts";
import type { Language } from "../../../../shared/contracts";
import type { BotClient } from "../bot-client";
import { useBotSoulDraft } from "../BotSoulEditor";
import { botSettingsCopy } from "./bot-settings-copy";

export function BotRulesAndSoulSettings({ botId, client, language }: {
  botId: string;
  client: BotClient;
  language?: Language;
}): React.JSX.Element {
  const t = botSettingsCopy(language);
  const en = language === "en";
  const field = useId();
  const { soul, text, dirty, saving, saved, error, edit, save } = useBotSoulDraft(client, botId);
  const status = saving ? t.saving : dirty ? t.unsaved : saved || soul?.updatedAt ? t.saved : "";
  return (
    <form className="bot-constraints" onSubmit={(event) => { event.preventDefault(); save(); }}>
      <label htmlFor={field}>{en ? "Working instructions" : "工作约束"}</label>
      <p id={`${field}-hint`}>{en ? "These instructions accompany every reply and task." : "每次回复和执行任务时，Bot 都会参考这里的约束。"}</p>
      <textarea id={field} aria-describedby={`${field}-hint`} rows={4} maxLength={BOT_SOUL_MAX}
        placeholder={en ? "For example, cite the evidence behind each conclusion." : "例如，每个结论都要附上依据。"}
        value={text} readOnly={!soul || saving} onChange={(event) => edit(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            save();
          }
        }}
      />
      <footer>
        <small role="status">{status}</small>
        <button className="settings-button settings-button--small settings-button--primary" type="submit" disabled={!dirty || saving}>{t.save}</button>
      </footer>
      {error && <p className="connector-error" role="alert">{botPanelMessage(error, language)}</p>}
    </form>
  );
}
