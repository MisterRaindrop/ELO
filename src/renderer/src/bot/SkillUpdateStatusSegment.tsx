import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  botSkillUpdateChannels, type BotSkillUpdateConflict, type BotSkillUpdateSnapshot,
} from "../../../shared/bot-skill-updates";
import type { Language } from "../../../shared/contracts";
import type { BotClient } from "./bot-client";
import { errorMessage } from "./use-bot-core";
import "../shell/usage-quota.css";

type SkillUpdateClient = Pick<BotClient, "invoke">;
type Subscribe = (listener: (snapshot: BotSkillUpdateSnapshot) => void) => () => void;
export type SkillUpdateAction = "backupAndUpdate" | "ignoreConflict";

const desktopClient: SkillUpdateClient = { invoke: (channel, payload) => window.moshi.invoke(channel, payload) };
const subscribeOnDesktop: Subscribe = (listener) => {
  const bridge = window.moshi as (typeof window.moshi & { onBotSkillUpdateChanged?: Subscribe }) | undefined;
  return bridge?.onBotSkillUpdateChanged?.(listener) ?? (() => undefined);
};

export function useBotSkillUpdates(client = desktopClient, subscribe = subscribeOnDesktop) {
  const [snapshot, setSnapshot] = useState<BotSkillUpdateSnapshot>();
  const latestPush = useRef(0);
  useEffect(() => {
    let active = true;
    const initial = latestPush.current;
    const off = subscribe((next) => {
      if (!active) return;
      latestPush.current += 1;
      setSnapshot(next);
    });
    void (async () => {
      try {
        const next = await client.invoke<BotSkillUpdateSnapshot>(botSkillUpdateChannels.getState);
        if (active && latestPush.current === initial) setSnapshot(next);
      } catch { /* Skill updates are optional in windows without the desktop bridge. */ }
    })();
    return () => { active = false; off(); };
  }, [client, subscribe]);

  const resolve = async (action: SkillUpdateAction, conflict: BotSkillUpdateConflict): Promise<void> => {
    const { botId, skillName, currentSha256, bundledSha256 } = conflict;
    const input = action === "backupAndUpdate"
      ? { botId, skillName, expectedCurrentSha256: currentSha256 }
      : { botId, skillName, bundledSha256 };
    const initial = latestPush.current;
    const next = await client.invoke<BotSkillUpdateSnapshot>(botSkillUpdateChannels[action], input);
    if (latestPush.current === initial) setSnapshot(next);
  };
  return { snapshot, resolve };
}

export function SkillUpdateStatusSegment({ language, client, subscribe }: {
  language?: Language;
  client?: SkillUpdateClient;
  subscribe?: Subscribe;
}): React.JSX.Element | null {
  const { snapshot, resolve } = useBotSkillUpdates(client, subscribe);
  if (!snapshot?.conflicts.length) return null;
  return <SkillUpdatePopover conflicts={snapshot.conflicts} resolve={resolve} language={language} />;
}

function SkillUpdatePopover({ conflicts, resolve, language }: {
  conflicts: BotSkillUpdateConflict[];
  resolve(action: SkillUpdateAction, conflict: BotSkillUpdateConflict): Promise<void>;
  language?: Language;
}): React.JSX.Element {
  const en = language === "en";
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = useState<number>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const open = anchor !== undefined;
  useEffect(() => {
    if (!open) return;
    dialog.current?.focus();
    const outside = (event: PointerEvent): void => {
      if (event.target instanceof Node && !dialog.current?.contains(event.target) && !trigger.current?.contains(event.target)) {
        setAnchor(undefined);
      }
    };
    const escape = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      setAnchor(undefined);
      trigger.current?.focus();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);

  const act = async (action: SkillUpdateAction, conflict: BotSkillUpdateConflict): Promise<void> => {
    setError("");
    setBusy(true);
    try { await resolve(action, conflict); }
    catch (reason) { setError(errorMessage(reason)); }
    finally { setBusy(false); }
  };

  return (
    <>
      <button ref={trigger} type="button" className="status-bar__item status-bar__item--warn"
        aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined}
        onClick={(event) => {
          setError("");
          setAnchor(open ? undefined : event.currentTarget.getBoundingClientRect().left);
        }}>
        {en ? `${conflicts.length} skill update${conflicts.length === 1 ? "" : "s"}` : `${conflicts.length} 个 Skill 有更新`}
      </button>
      {open ? createPortal(
        <div className="usage-quota-popover" style={{ left: `clamp(8px, ${anchor}px, max(8px, calc(100vw - 408px)))` }}>
          <div id={id} ref={dialog} role="dialog" tabIndex={-1} aria-labelledby={`${id}-title`}
            className="usage-quota-card usage-quota-card--main" style={{ padding: 12, overflow: "auto" }}>
            <h2 id={`${id}-title`} className="usage-quota__title">{en ? "Built-in skill updates" : "内置 Skill 更新"}</h2>
            <ul className="bot-panel-list" style={{ marginTop: 8 }}>
              {conflicts.map((conflict) => (
                <li key={JSON.stringify([conflict.botId, conflict.skillName])} className="bot-panel-list__row">
                  <div className="bot-panel-list__copy">
                    <p>{conflict.botName ?? conflict.botId}</p>
                    <small>{conflict.skillName}</small>
                  </div>
                  <button type="button" disabled={busy} className="settings-button settings-button--small"
                    onClick={() => void act("backupAndUpdate", conflict)}>{en ? "Back up and update" : "备份并更新"}</button>
                  <button type="button" disabled={busy} className="settings-button settings-button--small settings-button--ghost"
                    onClick={() => void act("ignoreConflict", conflict)}>{en ? "Ignore" : "忽略"}</button>
                </li>
              ))}
            </ul>
            {error ? <p role="alert" className="connector-error">{error}</p> : null}
          </div>
        </div>,
        document.body,
      ) : null}
    </>
  );
}
