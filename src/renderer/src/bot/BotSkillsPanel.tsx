// A Bot's own skills in its settings: each a SKILL.md in its skills folder, which the Agents it drives
// are given when they start. The user adds, edits, renames and deletes them here, or in Finder.
import { botPanelMessage } from "./bot-panel-message";
import { useEffect, useState } from "react";
import { BOT_SKILL_MAX_BYTES, botCoreChannels, type BotSkillsView } from "../../../shared/bot-core-contracts";
import type { BotSkillUpdateConflict } from "../../../shared/bot-skill-updates";
import type { Language } from "../../../shared/contracts";
import type { BotClient } from "./bot-client";
import { botCoreCopy } from "./bot-core-copy";
import { errorMessage, useBotRead } from "./use-bot-core";
import { SettingsIcon } from "../forms/settings-icons";
import { FolderIcon } from "../shell/icons";
import { BookOpenIcon } from "./settings/BotConnectorIcons";
import { useBotSkillUpdates, type SkillUpdateAction } from "./SkillUpdateStatusSegment";

export function BotSkillsPanel({ client, botId, language }: { client: BotClient; botId: string; language?: Language }): React.JSX.Element {
  const separator = language === "en" ? ": " : "：";
  const copy = botCoreCopy(language);
  const { value: view, error, setError, reload } = useBotRead<BotSkillsView>(client, botCoreChannels.skills, botId);
  const { snapshot, resolve } = useBotSkillUpdates(client);
  useEffect(() => {
    if (snapshot?.checkedAt) reload();
  }, [snapshot, reload]);
  const [editingState, setEditing] = useState<{ botId: string; previousName?: string; name: string; text: string; sha256?: string }>();
  const editing = editingState?.botId === botId ? editingState : undefined;
  const [deleting, setDeleting] = useState<string>();
  const [updating, setUpdating] = useState(false);

  const act = (work: () => Promise<unknown>, after?: () => void): void => {
    setError("");
    void work().then(() => { after?.(); reload(); }, (reason: unknown) => setError(errorMessage(reason)));
  };
  const open = (name: string): void => {
    setError("");
    void client.invoke<{ name: string; text: string; sha256?: string }>(botCoreChannels.skillRead, { botId, name })
      .then((skill) => setEditing({ ...skill, botId, previousName: skill.name }), (reason: unknown) => setError(errorMessage(reason)));
  };
  const save = (): void => {
    if (!editing?.name.trim() || !editing.text.trim()) return;
    setError("");
    void client.invoke(botCoreChannels.skillSave, {
      botId, name: editing.name.trim(), text: editing.text,
      ...(editing.previousName ? { previousName: editing.previousName } : {}),
      ...(editing.sha256 ? { expectedSha256: editing.sha256 } : {}),
    }).then(
      () => { setEditing(undefined); reload(); },
      (reason: unknown) => {
        const message = errorMessage(reason);
        setError(message);
        if (message.includes("版本冲突")) {
          void client.invoke("bot-skill-update:scan").catch(() => undefined);
        }
      },
    );
  };
  const resolveUpdate = async (action: SkillUpdateAction, conflict: BotSkillUpdateConflict): Promise<void> => {
    setError("");
    setUpdating(true);
    try { await resolve(action, conflict); }
    catch (reason) { setError(errorMessage(reason)); }
    finally { setUpdating(false); }
  };

  const editor = editing ? (
    <div className="bot-core-skills__editor bot-panel-editor">
      <label>
        {copy.skills.name}
        <input autoFocus value={editing.name} placeholder="deploy-check" maxLength={64} spellCheck={false}
          onChange={(event) => setEditing({ ...editing, name: event.target.value.toLowerCase().replace(/[^a-z0-9-]/gu, "-") })} />
      </label>
      <label>
        {copy.skills.text}
        <textarea value={editing.text} rows={6} maxLength={BOT_SKILL_MAX_BYTES} spellCheck={false}
          onChange={(event) => setEditing({ ...editing, text: event.target.value })}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); save(); }
            if (event.key === "Escape") { event.stopPropagation(); setEditing(undefined); }
          }} />
      </label>
      <div className="bot-panel-editor__foot bot-skills__foot">
        <div className="bot-core__actions">
          <button type="button" className="settings-button settings-button--small settings-button--ghost" onClick={() => setEditing(undefined)}>{copy.skills.cancel}</button>
          <button type="button" className="settings-button settings-button--small settings-button--primary primary" disabled={!editing.name.trim() || !editing.text.trim()} onClick={save}>{copy.skills.save}</button>
        </div>
      </div>
    </div>
  ) : null;

  const conflicts = new Map(snapshot?.conflicts.filter((item) => item.botId === botId).map((item) => [item.skillName, item]));
  const skills: Array<{ name: string; description?: string }> = [...(view?.skills ?? [])];
  for (const name of conflicts.keys()) {
    if (!skills.some((skill) => skill.name === name)) skills.push({ name });
  }
  return (
    <div className="bot-core-skills bot-panel-stack">
      <div className="bot-panel-toolbar">
        <p className="bot-panel-toolbar__hint">{copy.skills.hint}</p>
        <div className="bot-panel-toolbar__actions">
          <button type="button" className="settings-button settings-button--small settings-button--ghost" onClick={() => act(() => client.invoke(botCoreChannels.skillsReveal, { botId }))}>
            <FolderIcon size={14} />{copy.skills.reveal}
          </button>
          <button type="button" className="settings-button settings-button--small" disabled={Boolean(editing)} onClick={() => setEditing({ botId, name: "", text: copy.skills.starter })}>
            <SettingsIcon name="plus" size={13} />{copy.skills.add}
          </button>
        </div>
      </div>

      {view && skills.length === 0 && !editing ? (
        <div className="bot-skills__empty">
          <BookOpenIcon /><span>{copy.skills.empty}</span>
        </div>
      ) : null}

      {editing && !skills.some((skill) => skill.name === editing.previousName) ? editor : null}
      {skills.length ? (
        <ul className="bot-panel-list" aria-label={copy.tabs.skills}>
          {skills.map((skill) => {
            const conflict = conflicts.get(skill.name);
            const row = (
              <>
                <BookOpenIcon />
                <div className="bot-panel-list__copy">
                  <p><code>{skill.name}</code></p>
                  {skill.description ? <small>{skill.description}</small> : null}
                </div>
                <span className="bot-panel-list__actions">
                  {deleting === skill.name ? (
                    <span className="bot-memory__confirm">
                      <small>{copy.skills.confirmDelete(skill.name)}</small>
                      <button type="button" className="settings-button settings-button--small settings-button--danger danger" onClick={() => { setDeleting(undefined); act(() => client.invoke(botCoreChannels.skillDelete, { botId, name: skill.name })); }}>{copy.skills.delete}</button>
                      <button type="button" className="settings-button settings-button--small settings-button--ghost" onClick={() => setDeleting(undefined)}>{copy.skills.cancel}</button>
                    </span>
                  ) : (
                    <>
                      <button type="button" className="settings-button settings-button--small settings-button--ghost" aria-label={`${copy.skills.edit}${separator}${skill.name}`} onClick={() => open(skill.name)}>{copy.skills.edit}</button>
                      <button type="button" className="settings-button settings-button--small settings-button--ghost" aria-label={`${copy.skills.delete}${separator}${skill.name}`} onClick={() => setDeleting(skill.name)}>{copy.skills.delete}</button>
                    </>
                  )}
                </span>
              </>
            );
            const isEditing = skill.name === editing?.previousName;
            if (!isEditing && !conflict) return <li key={skill.name} className="bot-panel-list__row">{row}</li>;
            return (
              <li key={skill.name} className="bot-panel-list__edit">
                {isEditing ? editor : <div className="bot-panel-list__row" style={{ padding: 0 }}>{row}</div>}
                {conflict ? <SkillUpdatePreview conflict={conflict} language={language} busy={updating} resolve={resolveUpdate} /> : null}
              </li>
            );
          })}
        </ul>
      ) : null}

      {error ? <p className="bot-memory__error connector-error" role="alert">{botPanelMessage(error, language)}</p> : null}
    </div>
  );
}

function SkillUpdatePreview({ conflict, language, busy, resolve }: {
  conflict: BotSkillUpdateConflict;
  language?: Language;
  busy: boolean;
  resolve(action: SkillUpdateAction, conflict: BotSkillUpdateConflict): Promise<void>;
}): React.JSX.Element {
  const en = language === "en";
  return (
    <details style={{ marginTop: 8, padding: "6px 8px", background: "var(--mac-orange-soft)", borderRadius: 6 }}>
      <summary style={{ cursor: "pointer" }}>{en ? "Built-in update available" : "有内置更新"}</summary>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(180px, 100%), 1fr))", gap: 8 }}>
        {[
          { label: en ? "My version" : "我的版本", text: conflict.currentText },
          { label: en ? "Built-in version" : "内置版本", text: conflict.bundledText },
        ].map(({ label, text }) => (
          <div key={label} style={{ minWidth: 0 }}>
            <strong>{label}</strong>
            <pre style={{ maxHeight: 210, overflow: "auto", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{text}</pre>
          </div>
        ))}
      </div>
      <div className="bot-core__actions">
        <button type="button" disabled={busy} className="settings-button settings-button--small"
          onClick={() => void resolve("backupAndUpdate", conflict)}>{en ? "Back up and update" : "备份旧版并更新"}</button>
        <button type="button" disabled={busy} className="settings-button settings-button--small settings-button--ghost"
          onClick={() => void resolve("ignoreConflict", conflict)}>{en ? "Keep my version" : "保留我的版本"}</button>
      </div>
    </details>
  );
}
