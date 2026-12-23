// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// The room's members dialog: its name, which Bots are in it (two or more, in pick order), and who
// leads it at what level. Saving changes only what changed; removing the lead hands the room back
// to the user, as removing Orca's default replier changes who answers.
import { useState } from "react";
import type { BotConversationRecord, BotRecord, LeadLevel } from "../../../../shared/bot-contracts";
import type { Language } from "../../../../shared/contracts";
import { activeLanguage } from "../../locale";
import { leadLevelCopy } from "../ExecutionViews";

export interface GroupMembersSave {
  name: string;
  memberIds: string[];
  leadBotId: string | undefined;
  leadLevel: LeadLevel;
}

export function GroupMembersDialog({ conversation, bots, machines, busy = false, error, language, onCancel, onSave }: {
  conversation: BotConversationRecord;
  bots: readonly BotRecord[];
  /** The computer each Bot that has one works on, by Bot id (bot/sharing). */
  machines?: ReadonlyMap<string, { label: string }>;
  busy?: boolean;
  error?: string;
  language?: Language;
  onCancel(): void;
  onSave(value: GroupMembersSave): void;
}): React.JSX.Element {
  const lang = activeLanguage(language);
  const en = lang === "en";
  const levels = leadLevelCopy(lang);
  const [name, setName] = useState(conversation.name);
  const [picked, setPicked] = useState<string[]>(conversation.memberIds);
  const [lead, setLead] = useState(conversation.leadBotId ?? "");
  const [level, setLevel] = useState<LeadLevel>(conversation.leadBotId ? conversation.leadLevel : "auto");
  const members = picked.map((id) => bots.find((bot) => bot.id === id)).filter((bot): bot is BotRecord => Boolean(bot));
  const keptLead = picked.includes(lead) ? lead : "";
  const removedLead = Boolean(conversation.leadBotId) && !picked.includes(conversation.leadBotId!);
  const missing = picked.length < 2
    ? (en ? "Select at least two Bots" : "至少选两个 Bot")
    : !name.trim() ? (en ? "Enter a group name" : "给群聊起个名字") : undefined;
  const unchanged = name.trim() === conversation.name && picked.join() === conversation.memberIds.join()
    && (keptLead || undefined) === conversation.leadBotId && (!keptLead || level === conversation.leadLevel);
  const toggle = (botId: string): void => setPicked((current) => current.includes(botId) ? current.filter((id) => id !== botId) : [...current, botId]);
  return (
    <div className="bot-modal-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget && !busy) onCancel();
    }}>
      <section className="bot-small-dialog bot-core-settings bot-group-members" role="dialog" aria-modal="true" aria-label={en ? "Manage members" : "管理成员"}>
        <header><div><small>{en ? "Group chat" : "群聊"}</small><h2>{en ? "Manage members" : "管理成员"}</h2><p>{en ? "Bots in the group share one conversation. Messages without @ go to the lead." : "群里的 Bot 共用一个对话。没有 @ 的消息交给主管。"}</p></div><button type="button" aria-label={en ? "Close" : "关闭"} onClick={onCancel} disabled={busy}>×</button></header>
        <div className="bot-core-settings__section">
          <label className="bot-lead-dialog__field">
            <span>{en ? "Name" : "名称"}</span>
            <input value={name} maxLength={80} aria-label={en ? "Group name" : "群聊名称"} onChange={(event) => setName(event.target.value)} />
          </label>
        </div>
        <div className="bot-core-settings__section">
          <div className="bot-core-settings__section-title"><strong>{en ? "Members" : "成员"}</strong><small>{picked.length ? (en ? `${picked.length} selected` : `已选 ${picked.length} 个`) : ""}</small></div>
          <div className="bot-group-members__list" role="group" aria-label={en ? "Members" : "成员"}>
            {bots.map((bot) => (
              <label key={bot.id} className={`bot-group-members__row${picked.includes(bot.id) ? " selected" : ""}`}>
                <input type="checkbox" checked={picked.includes(bot.id)} disabled={busy} onChange={() => toggle(bot.id)} />
                <span><strong>{bot.name}</strong><small>{bot.responsibility}{machines?.get(bot.id) ? (en ? ` · Works on ${machines.get(bot.id)!.label}` : ` · 在${machines.get(bot.id)!.label}上干活`) : ""}</small></span>
              </label>
            ))}
          </div>
        </div>
        <div className="bot-core-settings__section">
          <label className="bot-lead-dialog__field">
            <span>{en ? "Lead" : "主管"}</span>
            <select value={keptLead} aria-label={en ? "Lead" : "主管"} disabled={busy} onChange={(event) => {
              setLead(event.target.value);
              // A newly chosen lead Bot starts at Auto (B-18); the current lead keeps its level.
              setLevel(event.target.value && event.target.value === conversation.leadBotId ? conversation.leadLevel : "auto");
            }}>
              <option value="">{en ? "Me (default)" : "我（默认）"}</option>
              {members.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
            </select>
          </label>
          {removedLead ? <p className="bot-group-members__note">{en ? `Removing ${bots.find((bot) => bot.id === conversation.leadBotId)?.name ?? "the lead"} returns the lead role to you.` : `移出 ${bots.find((bot) => bot.id === conversation.leadBotId)?.name ?? "主管"} 后，主管回到你自己。`}</p> : null}
        </div>
        {keptLead ? (
          <div className="bot-core-settings__section">
            <div className="bot-core-settings__section-title"><strong>{en ? "Permission level" : "权限级别"}</strong><small>{en ? "Push, merge, publish, and similar actions always require your approval" : "push、merge、发布等操作始终由你决定"}</small></div>
            <div className="bot-lead-levels" role="radiogroup" aria-label={en ? "Permission level" : "权限级别"}>
              {(Object.keys(levels) as LeadLevel[]).map((value) => (
                <label key={value} className={`bot-lead-level${level === value ? " selected" : ""}`}>
                  <input type="radio" name="group-lead-level" checked={level === value} disabled={busy} onChange={() => setLevel(value)} />
                  <span><strong>{levels[value].label}</strong><small>{levels[value].detail}</small></span>
                </label>
              ))}
            </div>
          </div>
        ) : null}
        {error ? <p className="bot-action-error" role="alert">{error}</p> : null}
        <footer>
          {missing ? <span className="bot-group-members__missing">{missing}</span> : null}
          <button type="button" onClick={onCancel} disabled={busy}>{en ? "Cancel" : "取消"}</button>
          <button type="button" className="primary" disabled={busy || Boolean(missing) || unchanged}
            onClick={() => onSave({ name: name.trim(), memberIds: picked, leadBotId: keptLead || undefined, leadLevel: level })}>{busy ? (en ? "Saving…" : "正在保存…") : (en ? "Save" : "保存")}</button>
        </footer>
      </section>
    </div>
  );
}
