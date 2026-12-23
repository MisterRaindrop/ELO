// A Bot's soul in its settings: the user's own document of who the Bot is, separate from its memory.
import { useEffect, useState } from "react";
import { BOT_SOUL_MAX, botCoreChannels, type BotSoulView } from "../../../shared/bot-core-contracts";
import { botTemplate, templateText } from "../../../shared/bot-templates";
import type { Language } from "../../../shared/contracts";
import type { BotClient } from "./bot-client";
import { botCoreCopy } from "./bot-core-copy";
import { errorMessage, useBotRead } from "./use-bot-core";

export function useBotSoulDraft(client: BotClient, botId: string) {
  const { value: soul, error, setError, reload } = useBotRead<BotSoulView>(client, botCoreChannels.soulGet, botId);
  // The draft belongs to the Bot it was typed for; a new read only replaces an unedited draft.
  const [draft, setDraft] = useState<{ botId: string; text: string; base: string }>();
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    if (!soul) return;
    setDraft((current) => current?.botId === botId && current.text !== current.base ? current : { botId, text: soul.text, base: soul.text });
  }, [botId, soul]);
  const text = draft?.botId === botId ? draft.text : soul?.text ?? "";
  const dirty = draft?.botId === botId && draft.text !== draft.base;

  const save = (): void => {
    if (!dirty || saving) return;
    setSaving(true);
    setError("");
    void client.invoke<BotSoulView>(botCoreChannels.soulSave, { botId, text }).then((next) => {
      setDraft({ botId, text: next.text, base: next.text });
      setSaved(true);
      reload();
    }, (reason: unknown) => setError(errorMessage(reason))).finally(() => setSaving(false));
  };

  const edit = (value: string): void => {
    setError("");
    setSaved(false);
    setDraft({ botId, text: value, base: draft?.botId === botId ? draft.base : soul?.text ?? "" });
  };
  const revert = (): void => edit(draft?.base ?? "");
  return { soul, text, dirty, saving, saved, error, edit, save, revert };
}

export function BotSoulEditor({ client, botId, language }: { client: BotClient; botId: string; language?: Language }): React.JSX.Element {
  const copy = botCoreCopy(language);
  const { soul, text, dirty, saving, saved, error, edit, save, revert } = useBotSoulDraft(client, botId);
  const template = botTemplate(soul?.templateId);
  return (
    <div className="bot-core-soul">
      <small className="bot-core__hint">{copy.soul.hint}</small>
      {template ? <small className="bot-core__meta">{copy.soul.fromTemplate(templateText(template.name, language))}</small> : null}
      <textarea aria-label={copy.soul.label} value={text} maxLength={BOT_SOUL_MAX} rows={12} placeholder={copy.soul.placeholder} spellCheck={false}
        readOnly={saving || !soul} onChange={(event) => edit(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); save(); }
        }} />
      <div className="bot-core__row">
        <small className="bot-core__meta">{saved ? copy.soul.saved : ""}</small>
        <span className="bot-core__actions">
          {dirty ? <button type="button" className="settings-button settings-button--small settings-button--ghost" disabled={saving} onClick={revert}>{copy.soul.revert}</button> : null}
          <button type="button" className="settings-button settings-button--small settings-button--primary primary" disabled={!dirty || saving} onClick={save}>{copy.soul.save}</button>
        </span>
      </div>
      {error ? <p className="bot-core__error" role="alert">{error}</p> : null}
    </div>
  );
}
