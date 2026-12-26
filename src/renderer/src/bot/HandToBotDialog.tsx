// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// 交给 Bot…: from a terminal session's row or a sidebar folder, pick a Bot and, optionally, say what it
// should do. The sessions are linked to the Bot's chat, an item records what it took on, and the
// chat opens with the Bot telling what it will do.
import { useEffect, useMemo, useRef, useState } from "react";
import { botChannels, type BotWorkspaceSnapshot } from "../../../shared/bot-contracts";
import { HAND_TO_BOT_GOAL_MAX, botViewChannels, type HandToBotResult } from "../../../shared/bot-views";
import type { Language } from "../../../shared/contracts";
import type { TakeoverTarget } from "../../../shared/execution-contracts";
import { useFocusScope } from "../focus-scope";
import { AvatarContent, avatarStyle } from "./avatars";
import { panelCopy } from "./panel/panel-copy";
import "./bot-workspace.css";
import "./panel/bot-panel.css";

type Invoke = <T>(channel: string, payload?: unknown) => Promise<T>;
const bridgeInvoke: Invoke = (channel, payload) => window.moshi.invoke(channel, payload);

/** What is handed over: a session row, or the sessions of a sidebar folder. */
export type HandToBotRequest = {
  /** How the sidebar names it (the session, or the folder). */
  label: string;
  targets: TakeoverTarget[];
  /** Board tasks linked to these sessions. */
  taskIds?: string[];
};

/** Bots past this many get a filter field. */
const FILTER_FROM = 6;

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^Error invoking remote method '[^']+': (Error: )?/u, "");
}

const key = (target: Pick<TakeoverTarget, "hostId" | "sessionId">): string => `${target.hostId}\n${target.sessionId}`;

export function HandToBotDialog({ request, language, invoke = bridgeInvoke, onClose, onHanded }: {
  request: HandToBotRequest;
  language?: Language;
  invoke?: Invoke;
  onClose(): void;
  onHanded(result: HandToBotResult): void;
}): React.JSX.Element {
  const t = panelCopy(language);
  const [workspace, setWorkspace] = useState<BotWorkspaceSnapshot>();
  const [loadError, setLoadError] = useState<string>();
  const [botId, setBotId] = useState("");
  const [goal, setGoal] = useState("");
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const busyRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    void invoke<BotWorkspaceSnapshot>(botChannels.snapshot).then((snapshot) => {
      if (cancelled) return;
      setWorkspace(snapshot);
    }, (reason: unknown) => { if (!cancelled) setLoadError(errorText(reason)); });
    return () => { cancelled = true; };
  }, [invoke]);

  const dialog = useRef<HTMLElement>(null);
  const dismiss = (): void => { if (!busyRef.current) onClose(); };
  useFocusScope(dialog, { kind: "modal", focusKey: busy ? "submitting" : "editing", onEscape: dismiss });

  const bots = workspace?.bots ?? [];
  // A Bot whose chat already links every one of these sessions has them now.
  const hasIt = useMemo(() => {
    const wanted = request.targets.map(key);
    return new Set(bots.filter((bot) => {
      const direct = workspace?.conversations.find((conversation) => conversation.kind === "direct" && conversation.memberIds[0] === bot.id);
      const linked = new Set(direct?.linkedTargets.map(key) ?? []);
      return wanted.length > 0 && wanted.every((entry) => linked.has(entry));
    }).map((bot) => bot.id));
  }, [bots, request.targets, workspace?.conversations]);
  const shown = query.trim()
    ? bots.filter((bot) => `${bot.name} ${bot.responsibility}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))
    : bots;
  const count = request.targets.length;

  const submit = async (): Promise<void> => {
    if (!botId || busyRef.current || count === 0) return;
    busyRef.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const result = await invoke<HandToBotResult>(botViewChannels.handToBot, {
        botId, label: request.label, targets: request.targets,
        ...(goal.trim() ? { goal: goal.trim() } : {}),
        ...(request.taskIds?.length ? { taskIds: request.taskIds } : {}),
      });
      onHanded(result);
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  return (
    <div className="bot-modal-backdrop bot-modal-backdrop--standalone" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) dismiss();
    }}>
      <section
        className="bot-picker-dialog bot-hand"
        role="dialog"
        aria-modal="true"
        aria-label={t.handTitle(request.label)}
        tabIndex={-1}
        ref={dialog}
      >
        <header>
          <div><small>{count === 0 ? t.handNoSessions : t.handSessions(count)}</small><h2>{t.handTitle(request.label)}</h2></div>
        </header>
        <form className="bot-picker-dialog__list" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
          {bots.length > FILTER_FROM ? (
            <label className="bot-hand__filter"><input type="search" value={query} placeholder={t.handFilter} aria-label={t.handFilter} onChange={(event) => setQuery(event.target.value)} /></label>
          ) : null}
          {loadError ? <p className="bot-action-error" role="alert">{loadError}</p> : null}
          {workspace && bots.length === 0 ? <p className="bot-panel-note">{t.handNoBots}</p> : null}
          <div className="bot-hand__bots" role="radiogroup" aria-label={t.handPick}>
            {shown.map((bot) => {
              const has = hasIt.has(bot.id);
              return (
                <label key={bot.id} className={`bot-takeover__option bot-hand__bot${botId === bot.id ? " selected" : ""}${has ? " disabled" : ""}`}>
                  <input type="radio" name="hand-to-bot" value={bot.id} checked={botId === bot.id} disabled={has || busy} onChange={() => setBotId(bot.id)} aria-label={bot.name} />
                  <span className={`bot-avatar bot-avatar--small bot-avatar--${bot.avatarKind ?? "emoji"}`} style={avatarStyle(bot.id, bot.avatarColor)} aria-hidden="true"><AvatarContent appearance={bot} name={bot.name} /></span>
                  <span><strong>{bot.name}</strong><small>{has ? t.handHasIt : bot.responsibility}</small></span>
                </label>
              );
            })}
          </div>
          <label className="bot-assign__field bot-hand__goal">
            <span>{t.handGoal}<small>{t.handOptional}</small></span>
            <input type="text" value={goal} maxLength={HAND_TO_BOT_GOAL_MAX} autoComplete="off" placeholder={t.handGoalPlaceholder} disabled={busy} onChange={(event) => setGoal(event.target.value)} />
          </label>
          {error ? <p className="bot-action-error" role="alert">{error}</p> : null}
          <footer className="bot-takeover__footer">
            <button type="button" onClick={dismiss} disabled={busy}>{t.handCancel}</button>
            <button type="submit" className="primary" disabled={busy || !botId || count === 0}>{busy ? t.handBusy : t.handSubmit}</button>
          </footer>
        </form>
      </section>
    </div>
  );
}
