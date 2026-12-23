// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// After src/renderer/src/components/bots/BotComputerPicker.tsx and bot-create-host-rows.ts: the Bot's
// Computer field. Ready computers first, then the rest with why (can't reach it, its Agent isn't
// installed there, the Agent runs only on this Mac). In Moshi the computers are this Mac and the ssh
// hosts the Bot may use; "跟随工作区" keeps the old behaviour.
import { botPanelMessage } from "../bot-panel-message";
import { useEffect, useId, useRef, useState } from "react";
import { botComputerChannels, type BotComputerChoices, type BotComputerRow } from "../../../../shared/bot-package";
import { coreHostId } from "../../../../shared/execution-contracts";
import type { Language } from "../../../../shared/contracts";
import { activeLanguage } from "../../locale";
import type { BotClient } from "../bot-client";
import { errorMessage } from "../use-bot-core";
import { botComputersChanged } from "./bot-computer-pins";

const FOLLOW = "";

export function BotComputerPicker({ client, botId, language }: { client: Pick<BotClient, "invoke">; botId: string; language?: Language }): React.JSX.Element {
  const groupId = useId();
  const lang = activeLanguage(language);
  const en = lang === "en";
  const [choices, setChoices] = useState<BotComputerChoices>();
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");
  const run = useRef(0);
  const lastPick = useRef(0);

  const ask = (refresh: boolean, check: boolean): Promise<BotComputerChoices> =>
    Promise.resolve().then(() => client.invoke<BotComputerChoices>(botComputerChannels.choices, { botId, refresh, check }));

  /** A quick list first (no host asked), then the hosts checked: a slow or offline host never holds the picker. */
  const load = (refresh: boolean): void => {
    const current = (run.current += 1);
    const pickAtStart = lastPick.current;
    setChecking(true);
    const quick = choices ? Promise.resolve() : ask(false, false).then((value) => { if (current === run.current) setChoices(value); }, () => undefined);
    void quick.then(() => ask(refresh, true)).then(
      (value) => {
        if (current !== run.current) return;
        setChoices((previous) => previous && lastPick.current !== pickAtStart ? { ...value, current: previous.current } : value);
        setError("");
      },
      (reason: unknown) => { if (current === run.current) setError(errorMessage(reason)); },
    ).finally(() => { if (current === run.current) setChecking(false); });
  };

  useEffect(() => {
    load(false);
    return () => { run.current += 1; };
    // Read once per Bot; a re-check is the user's.
  }, [botId]);

  const pick = (hostId: string): void => {
    setBusy(true);
    void Promise.resolve().then(() => client.invoke<BotComputerChoices>(botComputerChannels.set, { botId, hostId: hostId === FOLLOW ? null : hostId })).then(
      (value) => {
        // A host check may still be in flight with the previous pin.
        lastPick.current += 1;
        setChoices((previous) => previous ? { ...previous, current: value.current } : value);
        setError("");
        botComputersChanged();
      },
      (reason: unknown) => setError(errorMessage(reason)),
    ).finally(() => setBusy(false));
  };

  const agentLabel = en && choices
    ? choices.agentLabelEn ?? botPanelMessage(choices.agentLabel, lang, "Auto (Claude Code, Codex)")
    : choices?.agentLabel;
  const selected = choices?.current ?? FOLLOW;
  const ready = choices?.rows.filter((row) => row.group === "ready") ?? [];
  const unavailable = choices?.rows.filter((row) => row.group === "unavailable") ?? [];
  const option = (row: BotComputerRow): React.JSX.Element => {
    const disabled = row.group === "unavailable";
    const hint = en && row.hint ? row.hintEn ?? botPanelMessage(row.hint, lang, disabled ? "This computer is unavailable." : "") : row.hint;
    const detail = [row.detail, hint].filter(Boolean).join(" · ")
      || (row.hostId === coreHostId ? (en ? "Run locally on this Mac" : "在这台 Mac 上运行") : row.hostId);
    const id = `${groupId}-${encodeURIComponent(row.hostId)}`;
    return (
      <label key={row.hostId} className="bot-computer-picker__row" data-unavailable={disabled || undefined}>
        <input type="radio" name={groupId} aria-labelledby={`${id}-label`} aria-describedby={`${id}-detail`} checked={selected === row.hostId} disabled={busy || disabled || !choices} onChange={() => pick(row.hostId)} />
        <span className="bot-computer-picker__copy">
          <strong id={`${id}-label`}>{en ? row.labelEn ?? row.label : row.label}</strong>
          <small id={`${id}-detail`}>{detail}</small>
        </span>
        {disabled ? <span className="bot-computer-picker__tag">{en ? "Unavailable" : "不可用"}</span> : null}
      </label>
    );
  };
  return (
    <fieldset className="bot-computer-picker">
      <legend id={groupId}>{en ? "Computer" : "电脑"}</legend>
      <p className="bot-computer-picker__hint">{en ? "Uses the project on the selected computer, or a temporary workspace if the project is elsewhere." : "Bot 在所选电脑上使用对话的项目。如果项目在别处，就使用临时工作区。"}</p>
      <div className="bot-computer-picker__list" role="radiogroup" aria-labelledby={groupId} aria-busy={busy || checking}>
        {option({ hostId: FOLLOW, label: "跟随工作区", labelEn: "Follow workspace", group: "ready",
          hint: "在对话的工作区所在的电脑上干活（默认）", hintEn: "Use the computer hosting this workspace (default)" })}
        {ready.map(option)}
        {unavailable.length > 0 && <div className="bot-computer-picker__group">{en ? "Unavailable computers" : "暂时不能用"}</div>}
        {unavailable.map(option)}
      </div>
      <div className="bot-computer-picker__footer">
        <small role="status">{!choices ? (en ? "Loading…" : "正在读取…") : checking
          ? (en ? `Checking ${agentLabel} on each computer…` : `正在检查各台电脑上的 ${agentLabel}…`)
          : (en ? `Checked for ${agentLabel}` : `按 ${agentLabel} 检查`)}</small>
        <button type="button" className="settings-button settings-button--small settings-button--ghost" disabled={busy || checking} onClick={() => load(true)}>{en ? "Check again" : "重新检查"}</button>
      </div>
      {error ? <p className="bot-core__error" role="alert">{botPanelMessage(error, lang)}</p> : null}
    </fieldset>
  );
}
