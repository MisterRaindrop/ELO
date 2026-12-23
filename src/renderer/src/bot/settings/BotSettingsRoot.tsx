// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// Individual Bot settings root (Orca layout + inline expandable panels):
// - Top Hero Card with direct inline picture picker (animal grid + upload) & inline name/bio edit.
// - Grouped inset rows with 15px monochrome icons, inset hairlines aligned to text, live values,
//   inline switches on Look around & Memory upkeep, and inline dropdown expansion on click.
// - Standalone red "Delete Bot…" button at the bottom.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { connectorChannels, type BotConnectorsView } from "../../../../shared/bot-connectors";
import { chatConnectorChannels, type BotChatConnectorsView } from "../../../../shared/chat-connectors";
import type { BotDraftInput, BotRecord } from "../../../../shared/bot-contracts";
import {
  botCoreChannels,
  type BotJournalEntry,
  type BotMemoryTopicsView,
  type BotMemoryUpkeepView,
  type BotSkillsView,
} from "../../../../shared/bot-core-contracts";
import { botComputerChannels, type BotComputerChoices } from "../../../../shared/bot-package";
import { botViewChannels, type BotActivityRead } from "../../../../shared/bot-views";
import type { Language } from "../../../../shared/contracts";
import { agentBackendLabel } from "../../../../shared/execution-contracts";
import { AvatarContent, avatarStyle } from "../avatars";
import { ipcBotClient, type BotClient } from "../bot-client";
import {
  BellIcon,
  BookOpenIcon,
  BotGlyphIcon,
  BrainIcon,
  EyeIcon,
  JournalIcon,
  LaptopIcon,
  MoonIcon,
  PencilIcon,
  PlugIcon,
  ShieldIcon,
  SlidersIcon,
  TrashIcon,
  UsersIcon,
  WrenchIcon,
} from "./BotConnectorIcons";
import { BotPictureGrid } from "./BotIdentitySettings";
import { BotSettingsGroup, BotSettingsRow } from "./BotSettingsRows";
import { BotSettingsSubpage } from "./BotSettingsSubpage";
import { botSettingsCopy, type BotSettingsPage } from "./bot-settings-copy";
import "../bot-workspace.css";
import "./bot-settings.css";

type BotSettingRowKey = Exclude<BotSettingsPage, "identity">;

interface BotLiveMeta {
  computerLabel?: string;
  lookAroundOn?: boolean;
  lookAroundEvery?: "every-4h" | "every-2h" | "twice-daily" | "mornings";
  upkeepOn?: boolean;
  memoryCount?: number;
  journalCount?: number;
  skillsCount?: number;
  connectorsCount?: number;
  whoCanAskSummary?: string;
}

export interface BotSettingsProps { bot: BotRecord; client?: BotClient; language?: Language; onDeleted?(): void }
/** Owns inline expandable section state; the settings shell only needs one entry per Bot. */
export function BotSettingsRoot(props: BotSettingsProps): React.JSX.Element {
  return <BotSettingsView key={props.bot.id} {...props} />;
}

function summarizeWhoCanAsk(view: BotConnectorsView, t: ReturnType<typeof botSettingsCopy>): string {
  const policies = [view.policy.github, view.policy.gitlab, view.policy.slack, view.policy.discord, view.policy.linear];
  if (policies.includes("anyone")) return t.anyone;
  const people = view.policy.people.length;
  if (people > 0) return t.youAndList(people);
  return t.onlyYou;
}

function countBotConnectors(botView: BotConnectorsView | undefined, chatView: BotChatConnectorsView | undefined, botId: string): number {
  let count = 0;
  if (botView) {
    count += botView.hooks.filter((hook) => hook.enabled).length;
    if (botView.settings.github.replies || botView.settings.github.account || botView.settings.github.orgs.length > 0) count += 1;
    if (botView.settings.gitlab.replies) count += 1;
  }
  if (chatView) {
    count += chatView.slack.filter((app) => app.botId === botId).length;
    count += chatView.discord.filter((bot) => bot.botId === botId).length;
    if (chatView.linearSettings.accountId) count += 1;
  }
  return count;
}

function BotSettingsView({ bot: initialBot, client: providedClient, language, onDeleted }: BotSettingsProps): React.JSX.Element {
  const t = botSettingsCopy(language);
  const client = useMemo(() => providedClient ?? ipcBotClient(), [providedClient]);
  const [bot, setBot] = useState<BotRecord | undefined>(initialBot);
  const [openRow, setOpenRow] = useState<BotSettingRowKey>();
  const [heroEditor, setHeroEditor] = useState<"picture" | "name" | null>(null);
  const [nameDraft, setNameDraft] = useState("");
  const [bioDraft, setBioDraft] = useState("");
  const [meta, setMeta] = useState<BotLiveMeta>({});
  const [togglingLook, setTogglingLook] = useState(false);
  const [togglingUpkeep, setTogglingUpkeep] = useState(false);
  const [inlineSyncSeq, setInlineSyncSeq] = useState(0);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let live = true;
    let generation = 0;
    const read = (): void => {
      const current = ++generation;
      void client.snapshot().then((snapshot) => {
        if (live && current === generation) setBot(snapshot.bots.find((entry) => entry.id === initialBot.id));
      }, (reason: unknown) => { if (live) setError(String(reason)); });
    };
    read();
    const off = client.onChanged(read);
    return () => { live = false; off(); };
  }, [client, initialBot.id]);

  const loadMeta = useCallback(async (botId: string): Promise<void> => {
    const safe = async <T,>(channel: string, payload?: unknown): Promise<T | undefined> => {
      try {
        return await client.invoke<T>(channel, payload);
      } catch {
        return undefined;
      }
    };
    const [activity, upkeep, memory, journal, skills, computer, botConn, chatConn] = await Promise.all([
      safe<BotActivityRead>(botViewChannels.activity, { botId }),
      safe<BotMemoryUpkeepView>(botCoreChannels.upkeepGet, { botId }),
      safe<BotMemoryTopicsView>(botCoreChannels.memoryTopics, { botId }),
      safe<BotJournalEntry[]>(botCoreChannels.journal, { botId, limit: 50 }),
      safe<BotSkillsView>(botCoreChannels.skills, { botId }),
      safe<BotComputerChoices>(botComputerChannels.choices, { botId, check: false }),
      safe<BotConnectorsView>(connectorChannels.bot, { botId }),
      safe<BotChatConnectorsView>(chatConnectorChannels.bot, { botId }),
    ]);

    const currentHost = computer?.current
      ? computer.rows.find((row) => row.hostId === computer.current)
      : undefined;
    const computerLabel = currentHost
      ? (language === "en" ? currentHost.labelEn ?? currentHost.label : currentHost.label)
      : undefined;

    setMeta({
      ...(computerLabel ? { computerLabel } : {}),
      ...(activity?.lookAround?.setting ? {
        lookAroundOn: activity.lookAround.setting.on,
        lookAroundEvery: activity.lookAround.setting.every,
      } : {}),
      ...(upkeep && typeof upkeep.on === "boolean" ? { upkeepOn: upkeep.on } : {}),
      ...(memory && Array.isArray(memory.entries) ? { memoryCount: memory.entries.length } : {}),
      ...(Array.isArray(journal) ? { journalCount: journal.length } : {}),
      ...(skills && Array.isArray(skills.skills) ? { skillsCount: skills.skills.length } : {}),
      ...((botConn || chatConn) ? { connectorsCount: countBotConnectors(botConn, chatConn, botId) } : {}),
      ...(botConn?.policy ? { whoCanAskSummary: summarizeWhoCanAsk(botConn, t) } : {}),
    });
  }, [client, language, t]);

  useEffect(() => {
    if (!bot?.id) return;
    let active = true;
    void loadMeta(bot.id).catch(() => undefined);
    const off = client.onChanged(() => { if (active) void loadMeta(bot.id).catch(() => undefined); });
    return () => { active = false; off(); };
  }, [bot?.id, client, loadMeta]);

  const toggle = (key: BotSettingRowKey): void => {
    setNotice("");
    setError("");
    setHeroEditor(null);
    setOpenRow((current) => {
      const next = current === key ? undefined : key;
      if (current && !next && bot) void loadMeta(bot.id);
      return next;
    });
  };

  const update = async (patch: Partial<BotDraftInput>): Promise<boolean> => {
    if (!bot || inFlight.current) return false;
    inFlight.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    const { id, createdAt: _created, updatedAt: _updated, ...draft } = bot;
    try {
      setBot(await client.updateBot(id, { ...draft, ...patch }));
      setNotice(t.saved);
      return true;
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); return false; }
    finally { inFlight.current = false; setBusy(false); }
  };

  const toggleLookAround = async (nextOn: boolean): Promise<void> => {
    if (!bot || togglingLook) return;
    setTogglingLook(true);
    setError("");
    setMeta((current) => ({ ...current, lookAroundOn: nextOn }));
    try {
      const saved = await client.invoke<BotActivityRead["lookAround"]>(botViewChannels.lookAroundSave, {
        botId: bot.id,
        patch: { on: nextOn },
      });
      if (saved?.setting) {
        setMeta((current) => ({ ...current, lookAroundOn: saved.setting.on, lookAroundEvery: saved.setting.every }));
      }
      setInlineSyncSeq((seq) => seq + 1);
    } catch (reason) {
      setMeta((current) => ({ ...current, lookAroundOn: !nextOn }));
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setTogglingLook(false);
    }
  };

  const toggleUpkeep = async (nextOn: boolean): Promise<void> => {
    if (!bot || togglingUpkeep) return;
    setTogglingUpkeep(true);
    setError("");
    setMeta((current) => ({ ...current, upkeepOn: nextOn }));
    try {
      await client.invoke(botCoreChannels.upkeepSave, { botId: bot.id, on: nextOn });
      setInlineSyncSeq((seq) => seq + 1);
      void loadMeta(bot.id);
    } catch (reason) {
      setMeta((current) => ({ ...current, upkeepOn: !nextOn }));
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setTogglingUpkeep(false);
    }
  };

  const remove = async (): Promise<void> => {
    if (!bot || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    try { await client.deleteBot(bot.id); setBot(undefined); onDeleted?.(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { inFlight.current = false; setBusy(false); }
  };

  if (!bot) return <p role="status">{t.gone}</p>;

  const startNameEdit = (): void => {
    setNameDraft(bot.name);
    setBioDraft(bot.responsibility);
    setHeroEditor((current) => current === "name" ? null : "name");
  };

  const saveHeroName = async (): Promise<void> => {
    const trimmed = nameDraft.trim();
    if (!trimmed) return;
    const ok = await update({ name: trimmed, responsibility: bioDraft.trim() });
    if (ok) setHeroEditor(null);
  };

  const agentSummary = [
    bot.defaultAgent ? agentBackendLabel(bot.defaultAgent) : null,
    bot.model,
  ].filter(Boolean).join(" · ") || t.followChat;

  const computerSummary = meta.computerLabel ?? bot.runHostId ?? t.followWorkspace;
  const lookSummary = meta.lookAroundOn
    ? t.lookEveryShort[meta.lookAroundEvery ?? "every-4h"]
    : meta.lookAroundOn === false
      ? t.off
      : undefined;
  const upkeepSummary = meta.upkeepOn ? t.weekly : meta.upkeepOn === false ? t.off : undefined;
  const row = (
    icon: React.ReactNode,
    title: string,
    key: BotSettingRowKey,
    value?: string,
    end?: React.ReactNode,
  ) => {
    const expanded = openRow === key;
    return (
      <BotSettingsRow
        icon={icon}
        title={title}
        page={key}
        value={value}
        end={end}
        expanded={expanded}
        onOpen={() => toggle(key)}
      >
        <BotSettingsSubpage
          key={key === "look-around" || key === "memory-upkeep" ? `${key}:${inlineSyncSeq}` : key}
          bot={bot}
          client={client}
          language={language}
          page={key}
          onUpkeepToggle={(on) => setMeta((current) => ({ ...current, upkeepOn: on }))}
          update={update}
        />
      </BotSettingsRow>
    );
  };

  return (
    <div
      className="bot-settings"
      ref={root}
      onKeyDown={(event) => {
        if (
          event.key === "Escape" &&
          !event.defaultPrevented &&
          !event.nativeEvent.isComposing &&
          !event.currentTarget.querySelector('[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]')
        ) {
          if (heroEditor) {
            event.preventDefault();
            event.stopPropagation();
            setHeroEditor(null);
            return;
          }
          if (openRow) {
            event.preventDefault();
            event.stopPropagation();
            const closed = openRow;
            setOpenRow(undefined);
            void loadMeta(bot.id);
            root.current?.querySelector<HTMLButtonElement>(`[data-settings-page="${closed}"]`)?.focus();
          }
        }
      }}
    >
      {/* Top Hero Card (Orca style): direct avatar picker + inline name/bio edit */}
      <div className="bot-settings__hero">
        <div className="bot-settings__hero-main">
          <button
            type="button"
            className="bot-settings__avatar-btn"
            aria-label={t.editPicture}
            aria-expanded={heroEditor === "picture"}
            onClick={() => setHeroEditor((current) => current === "picture" ? null : "picture")}
          >
            <span className="bot-settings__avatar" style={avatarStyle(bot.id, bot.avatarColor)} aria-hidden="true">
              <AvatarContent appearance={bot} name={bot.name} />
            </span>
            <span className="bot-settings__avatar-veil" aria-hidden="true">
              <PencilIcon />
            </span>
          </button>

          <div className="bot-settings__hero-copy">
            <button
              type="button"
              className="bot-settings__name-btn"
              aria-label={`${t.rename} ${bot.name}`}
              aria-expanded={heroEditor === "name"}
              onClick={startNameEdit}
            >
              <h2>{bot.name}</h2>
              <PencilIcon className="bot-settings__edit-glyph" />
            </button>
            <button
              type="button"
              className="bot-settings__bio-btn"
              aria-label={t.editBio}
              onClick={startNameEdit}
            >
              <small>{bot.responsibility || t.bioPlaceholder}</small>
            </button>
          </div>
        </div>

        {heroEditor === "picture" ? (
          <div className="bot-settings__hero-panel">
            <BotPictureGrid bot={bot} language={language} update={update} onDone={() => setHeroEditor(null)} />
          </div>
        ) : null}

        {heroEditor === "name" ? (
          <form
            className="bot-settings__hero-panel bot-settings__form"
            onSubmit={(event) => {
              event.preventDefault();
              void saveHeroName();
            }}
          >
            <label>
              {t.botName}
              <input
                value={nameDraft}
                required
                autoFocus
                onChange={(event) => setNameDraft(event.target.value)}
              />
            </label>
            <label>
              {t.responsibility}
              <textarea
                rows={2}
                value={bioDraft}
                placeholder={t.bioPlaceholder}
                onChange={(event) => setBioDraft(event.target.value)}
              />
            </label>
            <div className="bot-settings__hero-actions">
              <button type="button" className="settings-button settings-button--small settings-button--ghost" onClick={() => setHeroEditor(null)}>
                {t.cancel}
              </button>
              <button type="submit" className="settings-button settings-button--small settings-button--primary" disabled={busy || !nameDraft.trim()}>
                {busy ? t.saving : t.save}
              </button>
            </div>
          </form>
        ) : null}
      </div>

      {/* Group 1: 智能体 / Agent */}
      <BotSettingsGroup title={t.agent} note={t.pauseHint}>
        {row(<BotGlyphIcon />, t.agent, "agent", agentSummary)}
        {row(<ShieldIcon />, t.permission, "permissions", t.permissionSameAsChat)}
        {row(<LaptopIcon />, t.computer, "computer", computerSummary)}
      </BotSettingsGroup>

      {/* Group 2: 计划 / Schedule (with real inline switches!) */}
      <BotSettingsGroup title={t.schedule}>
        {row(
          <EyeIcon />,
          t.lookAround,
          "look-around",
          lookSummary,
          <input
            type="checkbox"
            role="switch"
            className="bot-settings__switch"
            aria-label={t.lookAround}
            checked={Boolean(meta.lookAroundOn)}
            disabled={togglingLook}
            onChange={(event) => void toggleLookAround(event.target.checked)}
          />,
        )}
        {row(
          <MoonIcon />,
          t.upkeep,
          "memory-upkeep",
          upkeepSummary,
          <input
            type="checkbox"
            role="switch"
            className="bot-settings__switch"
            aria-label={t.upkeep}
            checked={Boolean(meta.upkeepOn)}
            disabled={togglingUpkeep}
            onChange={(event) => void toggleUpkeep(event.target.checked)}
          />,
        )}
      </BotSettingsGroup>

      {/* Group 3: 约束与记忆 / Constraints & memory */}
      <BotSettingsGroup title={t.soulAndMemory}>
        {row(<SlidersIcon />, t.soul, "soul")}
        {row(<BrainIcon />, t.memory, "memory", meta.memoryCount !== undefined ? t.memoryCount(meta.memoryCount) : undefined)}
        {row(<JournalIcon />, t.journal, "journal", meta.journalCount !== undefined ? t.journalCount(meta.journalCount) : undefined)}
      </BotSettingsGroup>

      {/* Group 4: 访问权限 / Access */}
      <BotSettingsGroup title={t.access}>
        {row(<PlugIcon />, t.connectors, "connectors", meta.connectorsCount !== undefined ? t.countText(meta.connectorsCount) : undefined)}
        {row(<UsersIcon />, t.whoCanAsk, "who-can-ask", meta.whoCanAskSummary)}
        {row(<WrenchIcon />, t.tools, "tools")}
        {row(<BookOpenIcon />, t.skills, "skills", meta.skillsCount !== undefined ? t.countText(meta.skillsCount) : undefined)}
      </BotSettingsGroup>

      {/* Group 5: 通知 / Notifications */}
      <BotSettingsGroup title={t.notifications}>
        {row(<BellIcon />, t.notices, "notifications", t.followsApp)}
      </BotSettingsGroup>

      {/* Standalone red delete button (Orca style — no redundant "Other" box) */}
      <div className="bot-settings__delete-bar">
        <button
          type="button"
          className="bot-settings__delete-btn"
          disabled={busy}
          onClick={() => setConfirming((current) => !current)}
        >
          <TrashIcon />
          <span>{t.deleteBot}</span>
        </button>
      </div>

      {confirming ? (
        <section role="alertdialog" aria-label={t.deleteTitle} className="bot-settings__confirm">
          <p>{t.deleteHint(bot.name)}</p>
          <div className="bot-settings__confirm-actions">
            <button type="button" className="settings-button settings-button--small" disabled={busy} onClick={() => setConfirming(false)}>{t.cancel}</button>
            <button type="button" className="settings-button settings-button--small settings-button--danger" disabled={busy} onClick={() => void remove()}>{t.remove}</button>
          </div>
        </section>
      ) : null}

      <p className="bot-settings__note">{t.globalHint}</p>
      {error ? <p className="connector-error" role="alert">{error}</p> : null}
      {notice ? <p className="bot-settings__note" role="status">{notice}</p> : null}
    </div>
  );
}
