// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// Visual animal picture grid + custom image upload + identity fields for a Bot.
import { useRef, useState } from "react";
import { botAnimals } from "../../../../shared/bot-animals";
import type { BotDraftInput, BotRecord } from "../../../../shared/bot-contracts";
import type { Language } from "../../../../shared/contracts";
import { animalPicture } from "../animal-avatars";
import { avatarFromFile } from "../avatars";
import { UploadIcon } from "./BotConnectorIcons";
import { botSettingsCopy } from "./bot-settings-copy";

export type UpdateBot = (patch: Partial<BotDraftInput>) => Promise<boolean>;
export type BotIdentityMode = "all" | "picture" | "name";

export function BotPictureGrid({
  bot,
  language,
  update,
  onDone,
}: {
  bot: BotRecord;
  language?: Language;
  update: UpdateBot;
  onDone?(): void;
}): React.JSX.Element {
  const t = botSettingsCopy(language);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const pickAnimal = (animalId: string): void => {
    if (busy) return;
    setBusy(true);
    setError("");
    void update({ avatarKind: "animal", avatar: animalId }).then((ok) => {
      if (ok) onDone?.();
    }).finally(() => setBusy(false));
  };

  return (
    <div className="bot-picture-picker">
      <div className="bot-picture-picker__grid" role="radiogroup" aria-label={t.animal}>
        {botAnimals.map((animal) => {
          const selected = bot.avatarKind === "animal" && bot.avatar === animal.id;
          const src = animalPicture(animal.id);
          const label = language === "en" ? animal.id : animal.label;
          return (
            <button
              key={animal.id}
              type="button"
              role="radio"
              aria-checked={selected}
              aria-label={label}
              title={label}
              disabled={busy}
              className={`bot-picture-picker__cell${selected ? " is-selected" : ""}`}
              onClick={() => pickAnimal(animal.id)}
            >
              {src ? <img src={src} alt="" draggable={false} /> : <span>{animal.emoji}</span>}
            </button>
          );
        })}
      </div>
      <div className="bot-picture-picker__footer">
        <input
          ref={fileInputRef}
          type="file"
          accept="image/png,image/jpeg,image/gif,image/webp"
          className="bot-picture-picker__file"
          aria-label={t.image}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (!file) return;
            setBusy(true);
            setError("");
            void avatarFromFile(file)
              .then((avatar) => update({ avatarKind: "image", avatar }), () => { setError(t.imageFailed); return false; })
              .then((ok) => { if (ok) onDone?.(); })
              .finally(() => setBusy(false));
          }}
        />
        <button
          type="button"
          className="settings-button settings-button--small"
          disabled={busy}
          onClick={() => fileInputRef.current?.click()}
        >
          <UploadIcon />
          {t.image}
        </button>
      </div>
      {error ? <p className="connector-error" role="alert">{error}</p> : null}
    </div>
  );
}

export function BotIdentitySettings({
  bot,
  language,
  update,
  mode = "all",
}: {
  bot: BotRecord;
  language?: Language;
  update: UpdateBot;
  mode?: BotIdentityMode;
}): React.JSX.Element {
  const t = botSettingsCopy(language);
  const [draft, setDraft] = useState({ name: bot.name, responsibility: bot.responsibility });
  const [busy, setBusy] = useState(false);

  if (mode === "picture") {
    return <BotPictureGrid bot={bot} language={language} update={update} />;
  }

  return (
    <form
      className="bot-settings__form"
      onSubmit={(event) => {
        event.preventDefault();
        if (busy || !draft.name.trim()) return;
        setBusy(true);
        void update({ name: draft.name.trim(), responsibility: draft.responsibility }).finally(() => setBusy(false));
      }}
    >
      <label>{t.botName}<input value={draft.name} required onChange={(event) => setDraft({ ...draft, name: event.target.value })} /></label>
      <label>{t.responsibility}<textarea value={draft.responsibility} onChange={(event) => setDraft({ ...draft, responsibility: event.target.value })} /></label>
      {mode === "all" ? <BotPictureGrid bot={bot} language={language} update={update} /> : null}
      <button type="submit" className="settings-button" disabled={busy || !draft.name.trim()}>{busy ? t.saving : t.save}</button>
    </form>
  );
}
