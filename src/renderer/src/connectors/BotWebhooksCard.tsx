// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// A Bot's webhooks (Orca's BotWebhooksCard, WebhookHookRow, WebhookRecentCalls, WebhookSecretDialog and
// WebhookRotateDialog): each hook's URL with Copy, its secret copied in main after New and New secret,
// pause, delete, its filters, a test call, and recent calls that say why one was ignored.
import { botPanelMessage } from "../bot/bot-panel-message";
import { useEffect, useState } from "react";
import {
  connectorChannels,
  WEBHOOK_KINDS,
  type WebhookKind,
  type BotWebhookCall,
  type BotWebhookCreated,
  type BotWebhookView,
} from "../../../shared/bot-connectors";
import type { Language } from "../../../shared/contracts";
import { WEBHOOK_WHERE_OPS, type WebhookFilters, type WebhookWhere, type WebhookWhereOp } from "../../../shared/webhook-matcher";
import { WebhookIcon } from "../bot/settings/BotConnectorIcons";
import { confirmAction } from "../components/ConfirmSheet";
import { BotConnectorChannel } from "./BotConnectorChannel";
import { connectorCopy, errorText, timeText, type ConnectorInvoke } from "./connector-copy";

function copyText(text: string): void {
  void navigator.clipboard?.writeText(text).catch(() => undefined);
}

function SecretDialog({ shown, language, invoke, onClose }: { shown: BotWebhookCreated; language?: Language; invoke: ConnectorInvoke; onClose(): void }): React.JSX.Element {
  const t = connectorCopy(language);
  const [copied, setCopied] = useState<string | null>(null);
  const provider = shown.hook.kind !== "generic";
  const [error, setError] = useState<string>();
  useEffect(() => () => { void invoke(connectorChannels.webhookRelease, { hookId: shown.hook.id }).catch(() => undefined); }, [invoke, shown.hook.id]);
  const copy = (kind: "secret" | "curl"): void => {
    setError(undefined);
    void invoke(connectorChannels.webhookCopy, { hookId: shown.hook.id, kind }).then(() => setCopied(kind), (reason: unknown) => setError(errorText(reason)));
  };
  return (
    <div className="connector-modal-backdrop" role="presentation">
      <section className="connector-dialog" role="dialog" aria-modal="true" aria-label={t.secret.title} onKeyDown={(event) => { if (event.key === "Escape") event.stopPropagation(); }}>
        <h2>{t.secret.title} · {shown.hook.name}</h2>
        <p className="settings-hint">{provider ? t.secret[shown.hook.kind === "github" ? "githubHint" : "gitlabHint"] : t.secret.hint}</p>
        {shown.hook.url ? <div className="connector-secret-field"><span>{provider ? t.secret.payloadUrl : t.secret.url}</span><code>{shown.hook.url}</code></div> : <p className="settings-hint">{t.hooks.serverOff}</p>}
        <div className="connector-secret-field">
          <span>{t.secret.secret}</span><code aria-label={t.secret.secret}>••••••••</code>
          <button type="button" className="settings-button settings-button--small" onClick={() => copy("secret")}>{copied === "secret" ? t.copied : provider ? t.hooks.copySecret : t.copy}</button>
        </div>
        {shown.hook.url && !provider ? <button type="button" className="settings-button settings-button--small" onClick={() => copy("curl")}>{copied === "curl" ? t.copied : t.secret.curl}</button> : null}
        {error ? <p className="connector-error" role="alert">{botPanelMessage(error, language)}</p> : null}
        <footer><button type="button" className="settings-button" autoFocus onClick={onClose}>{t.secret.done}</button></footer>
      </section>
    </div>
  );
}

type Draft = { where: Array<{ path: string; op: WebhookWhereOp; value: string }>; textContains: string; pick: string; subjectFrom: string };

function draftOf(filters: WebhookFilters): Draft {
  return {
    where: (filters.where ?? []).map((clause) => ({ path: clause.path, op: clause.op, value: (clause.values ?? []).join(", ") })),
    textContains: filters.textContains ?? "",
    pick: (filters.pick ?? []).join(", "),
    subjectFrom: filters.subjectFrom ?? "",
  };
}

function filtersOf(draft: Draft, keep: WebhookFilters): WebhookFilters {
  const where: WebhookWhere[] = draft.where.filter((clause) => clause.path.trim()).map((clause) => {
    const values = clause.op === "in" ? clause.value.split(",").map((value) => value.trim()).filter(Boolean) : clause.value.trim() ? [clause.value.trim()] : [];
    return { path: clause.path.trim(), op: clause.op, ...(clause.op === "exists" || clause.op === "!exists" ? {} : { values }) };
  });
  const pick = draft.pick.split(",").map((path) => path.trim()).filter(Boolean);
  return {
    ...(where.length ? { where } : {}),
    ...(draft.textContains.trim() ? { textContains: draft.textContains.trim() } : {}),
    ...(pick.length ? { pick } : {}),
    ...(draft.subjectFrom.trim() ? { subjectFrom: draft.subjectFrom.trim() } : {}),
    ...(keep.subject && draft.subjectFrom.trim() ? { subject: keep.subject } : {}),
  };
}

function FiltersEditor({ hook, invoke, language, onSaved }: { hook: BotWebhookView; invoke: ConnectorInvoke; language?: Language; onSaved(hook: BotWebhookView): void }): React.JSX.Element {
  const t = connectorCopy(language);
  const [draft, setDraft] = useState<Draft>(() => draftOf(hook.filters));
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);
  const setClause = (index: number, change: Partial<Draft["where"][number]>): void => {
    setSaved(false);
    setDraft({ ...draft, where: draft.where.map((clause, at) => at === index ? { ...clause, ...change } : clause) });
  };
  return (
    <div className="connector-filters">
      <p className="settings-hint">{t.hooks.filtersHint}</p>
      {draft.where.map((clause, index) => (
        <div key={index} className="connector-clause">
          <input aria-label={`${t.hooks.filters} ${index + 1}`} placeholder={t.hooks.pathPlaceholder} value={clause.path} spellCheck={false} onChange={(event) => setClause(index, { path: event.target.value })} />
          <select aria-label={`${t.hooks.filters} ${index + 1} op`} value={clause.op} onChange={(event) => setClause(index, { op: event.target.value as WebhookWhereOp })}>
            {WEBHOOK_WHERE_OPS.map((op) => <option key={op} value={op}>{op}</option>)}
          </select>
          {clause.op === "exists" || clause.op === "!exists" ? <span /> : (
            <input aria-label={`${t.hooks.filters} ${index + 1} value`} placeholder={t.hooks.valuePlaceholder} value={clause.value} onChange={(event) => setClause(index, { value: event.target.value })} />
          )}
          <button type="button" className="settings-button settings-button--small settings-button--ghost" onClick={() => setDraft({ ...draft, where: draft.where.filter((_, at) => at !== index) })}>{t.remove}</button>
        </div>
      ))}
      <button type="button" className="settings-button settings-button--small settings-button--ghost" onClick={() => setDraft({ ...draft, where: [...draft.where, { path: "", op: "=", value: "" }] })}>{t.hooks.addClause}</button>
      <label className="connector-field"><span>{t.hooks.contains}</span><input value={draft.textContains} onChange={(event) => { setSaved(false); setDraft({ ...draft, textContains: event.target.value }); }} /></label>
      <label className="connector-field"><span>{t.hooks.pick}</span><input placeholder={t.hooks.pickPlaceholder} value={draft.pick} spellCheck={false} onChange={(event) => { setSaved(false); setDraft({ ...draft, pick: event.target.value }); }} /></label>
      <label className="connector-field"><span>{t.hooks.subjectFrom}</span><input placeholder={t.hooks.subjectPlaceholder} value={draft.subjectFrom} spellCheck={false} onChange={(event) => { setSaved(false); setDraft({ ...draft, subjectFrom: event.target.value }); }} /></label>
      {error ? <p className="connector-error" role="alert">{botPanelMessage(error, language)}</p> : null}
      <div className="connector-row-actions">
        <button type="button" className="settings-button settings-button--small" onClick={() => {
          setError(undefined);
          void invoke<BotWebhookView>(connectorChannels.webhookUpdate, { hookId: hook.id, filters: filtersOf(draft, hook.filters) })
            .then((next) => { setSaved(true); onSaved(next); }, (reason: unknown) => setError(errorText(reason)));
        }}>{saved ? t.saved : t.hooks.saveFilters}</button>
      </div>
    </div>
  );
}

function RecentCalls({ hook, invoke, language, version }: { hook: BotWebhookView; invoke: ConnectorInvoke; language?: Language; version: number }): React.JSX.Element {
  const t = connectorCopy(language);
  const [calls, setCalls] = useState<BotWebhookCall[]>();
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    void invoke<BotWebhookCall[]>(connectorChannels.webhookCalls, { hookId: hook.id }).then((next) => { if (current) setCalls(next); }, () => undefined);
    return () => { current = false; };
  }, [hook.id, invoke, version, hook.lastCallAt]);
  if (!calls) return <p className="settings-hint">{t.loading}</p>;
  if (!calls.length) return <p className="settings-hint">{t.hooks.noCalls}</p>;
  return (
    <ul className="connector-calls" aria-label={t.hooks.calls}>
      {calls.slice(0, 10).map((call) => (
        <li key={call.id} className={`connector-call connector-call--${call.state}`}>
          <button type="button" className="connector-call__line" aria-expanded={open === call.id} onClick={() => setOpen(open === call.id ? null : call.id)}>
            <span className="connector-pill">{t.hooks.states[call.state]}</span>
            <span>{timeText(call.receivedAt, language)}{call.sample ? ` · ${t.hooks.test}` : ""}{call.subject ? ` · ${call.subject}` : ""}</span>
            {call.reason ? <small>{botPanelMessage(call.reason, language, t.hooks.states[call.state])}</small> : null}
          </button>
          {open === call.id && call.preview ? <pre className="connector-call__preview">{call.preview}</pre> : null}
        </li>
      ))}
    </ul>
  );
}

function HookRow({ hook, invoke, language, onChanged, onSecret }: { hook: BotWebhookView; invoke: ConnectorInvoke; language?: Language; onChanged(): void; onSecret(shown: BotWebhookCreated): void }): React.JSX.Element {
  const t = connectorCopy(language);
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const [secretCopied, setSecretCopied] = useState(false);
  const [version, setVersion] = useState(0);
  const [error, setError] = useState<string>();
  const run = (work: () => Promise<unknown>): void => {
    setError(undefined);
    void work().then(() => { setVersion((value) => value + 1); onChanged(); }, (reason: unknown) => setError(errorText(reason)));
  };
  return (
    <li className="connector-hook">
      <div className="connector-hook__head">
        <button type="button" className="connector-hook__name" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          <strong>{hook.name} <span className="connector-pill">{t.hooks.kinds[hook.kind]}</span></strong>
          <small>{hook.enabled ? (hook.lastCallAt ? t.hooks.lastCall(timeText(hook.lastCallAt, language)) : t.hooks.noCalls) : t.hooks.paused}</small>
        </button>
        <div className="connector-row-actions">
          {hook.url ? <button type="button" className="settings-button settings-button--small" onClick={() => { copyText(hook.url!); setCopied(true); }}>{copied ? t.copied : t.hooks.copyUrl}</button> : null}
          <button type="button" className="settings-button settings-button--small settings-button--ghost" onClick={() => run(() => invoke(connectorChannels.webhookUpdate, { hookId: hook.id, enabled: !hook.enabled }))}>{hook.enabled ? t.hooks.pause : t.hooks.resume}</button>
        </div>
      </div>
      {hook.url ? <code className="connector-hook__url">{hook.url}</code> : null}
      {error ? <p className="connector-error" role="alert">{botPanelMessage(error, language)}</p> : null}
      {expanded ? (
        <div className="connector-hook__body">
          {hook.kind !== "generic" ? <>
            <p className="settings-hint">{t.secret[hook.kind === "github" ? "githubHint" : "gitlabHint"]}</p>
            <button type="button" className="settings-button settings-button--small" onClick={() => run(async () => {
              await invoke(connectorChannels.webhookCopy, { hookId: hook.id, kind: "secret" });
              setSecretCopied(true);
            })}>{secretCopied ? t.copied : t.hooks.copySecret}</button>
          </> : null}
          <h4 className="connector-subtitle">{t.hooks.filters}</h4>
          <FiltersEditor hook={hook} invoke={invoke} language={language} onSaved={() => onChanged()} />
          <h4 className="connector-subtitle connector-title-row">
            <span>{t.hooks.calls}</span>
            <button type="button" className="settings-button settings-button--small" onClick={() => run(() => invoke(connectorChannels.webhookSample, { hookId: hook.id }))}>{t.hooks.sample}</button>
          </h4>
          <RecentCalls hook={hook} invoke={invoke} language={language} version={version} />
          <div className="connector-row-actions connector-hook__danger">
            <button type="button" className="settings-button settings-button--small settings-button--ghost" onClick={() => {
              void (async () => {
                if (!(await confirmAction({ message: t.hooks.rotateConfirm, danger: true }))) return;
                setError(undefined);
                void invoke<BotWebhookCreated>(connectorChannels.webhookRotate, { hookId: hook.id }).then((shown) => { onSecret(shown); onChanged(); }, (reason: unknown) => setError(errorText(reason)));
              })();
            }}>{hook.kind === "generic" ? t.hooks.rotate : t.hooks.regenerate}</button>
            <button type="button" className="settings-button settings-button--small settings-button--ghost connector-danger-text" onClick={() => {
              void (async () => {
                if (await confirmAction({ message: t.hooks.deleteConfirm(hook.name), danger: true })) {
                  run(() => invoke(connectorChannels.webhookDelete, { hookId: hook.id }));
                }
              })();
            }}>{t.hooks.delete}</button>
          </div>
        </div>
      ) : null}
    </li>
  );
}

export function BotWebhooksCard({ botId, hooks, listening, invoke, language, onChanged }: {
  botId: string;
  hooks: readonly BotWebhookView[];
  listening: boolean;
  invoke: ConnectorInvoke;
  language?: Language;
  onChanged(): void;
}): React.JSX.Element {
  const t = connectorCopy(language);
  const [name, setName] = useState("");
  const [kind, setKind] = useState<WebhookKind>("generic");
  const [shown, setShown] = useState<BotWebhookCreated | null>(null);
  const [error, setError] = useState<string>();
  return (
    <BotConnectorChannel icon={<WebhookIcon />} title={t.hooks.title} hint={listening ? t.hooks.hint : t.hooks.serverOff}>
      {hooks.length ? (
        <ul className="connector-hooks">
          {hooks.map((hook) => <HookRow key={hook.id} hook={hook} invoke={invoke} language={language} onChanged={onChanged} onSecret={setShown} />)}
        </ul>
      ) : null}
      <form className="connector-inline-form bot-webhook-create" onSubmit={(event) => {
        event.preventDefault();
        setError(undefined);
        void invoke<BotWebhookCreated>(connectorChannels.webhookCreate, { botId, name, kind }).then((next) => { setName(""); setShown(next); onChanged(); }, (reason: unknown) => setError(errorText(reason)));
      }}>
        <select aria-label={t.hooks.kind} value={kind} onChange={(event) => setKind(event.target.value as WebhookKind)}>
          {WEBHOOK_KINDS.map((value) => <option key={value} value={value}>{t.hooks.kinds[value]}</option>)}
        </select>
        <input aria-label={t.hooks.namePlaceholder} placeholder={t.hooks.namePlaceholder} value={name} onChange={(event) => setName(event.target.value)} />
        <button type="submit" className="settings-button settings-button--small" disabled={!name.trim()}>{t.hooks.create}</button>
      </form>
      {error ? <p className="connector-error" role="alert">{botPanelMessage(error, language)}</p> : null}
      {shown ? <SecretDialog shown={shown} language={language} invoke={invoke} onClose={() => setShown(null)} /> : null}
    </BotConnectorChannel>
  );
}
