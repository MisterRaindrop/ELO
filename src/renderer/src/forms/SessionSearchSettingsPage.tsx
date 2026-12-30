/*
 * 设置 › 对话搜索, after Orca's Agent Session Search pane (https://github.com/stablyai/orca,
 * src/renderer/src/components/settings/session-history: the consent line, one switch per computer
 * with its index's state, 在所有电脑上开启, the computers ordered by what can be done with them, and
 * clearing the searchable copy under 高级, turning search off first when it is on).
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { Language } from "../../../shared/contracts";
import { sessionSearchChannels, type SessionSearchSource } from "../../../shared/session-search";
import { confirmAction } from "../components/ConfirmSheet";
import { indexStatusText, sourceName } from "../search/session-search-model";
import "../search/session-search.css";

type Invoke = <T>(channel: string, payload?: unknown) => Promise<T>;
const bridgeInvoke: Invoke = (channel, payload) => window.moshi.invoke(channel, payload);
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "");
/** Orca's poll: every two seconds while an index catches up, otherwise every ten (Moshi's cache, not the hosts). */
const BUSY_POLL_MS = 2_000;
const IDLE_POLL_MS = 10_000;
/** Computers shown before 显示更多, this Mac included (Orca's limit). */
const VISIBLE_COMPUTERS = 6;

const copy = {
  "zh-CN": {
    heading: "在对话里搜索",
    consent: "每台电脑各自保存一份可搜索的 Agent 对话索引：这台 Mac 的在 ELO 的数据目录里，主机的在那台主机的 ~/.moshi/search/ 里。对话内容不会离开它所在的主机，只有搜索结果的片段会传回这台 Mac。",
    enableAll: "在所有电脑上开启",
    thisMac: "这台 Mac",
    hosts: "主机",
    switchLabel: (name: string) => `在 ${name} 上搜索对话`,
    checking: "正在检查…",
    off: "已关闭",
    showMore: (n: number) => `显示另外 ${n} 台`,
    showFewer: "收起",
    open: "打开对话搜索",
    openHint: "输入记得的词，例如「修登录超时的那次」；也可以按 ⇧⌘F。",
    openButton: "打开",
    advanced: "高级",
    clearTitle: "清除搜索数据",
    clearOn: "关闭搜索并删除这台电脑上的可搜索副本。你的 Agent 会话不受影响。",
    clearOff: "删除这台电脑上的可搜索副本。你的 Agent 会话不受影响。",
    clear: "清除",
    turnOffAndClear: "关闭并清除",
    confirm: (name: string, on: boolean) => `清除 ${name} 上的搜索数据？\n\n${on ? "这会先关闭搜索，再删除这台电脑上的可搜索副本。" : "这会删除这台电脑上的可搜索副本。"}你的 Agent 会话不受影响。`,
    clearedAndOff: (name: string) => `已关闭 ${name} 上的搜索并清除了搜索数据。`,
    cleared: (name: string) => `已清除 ${name} 上的搜索数据。`,
    unreachable: "连不上",
    saveError: (message: string) => `没能保存：${message}`,
  },
  en: {
    heading: "Search inside sessions",
    consent: "Each computer keeps its own searchable index of agent conversations: this Mac's in ELO's data directory, a host's in ~/.moshi/search/ on that host. Conversations never leave their computer; only result snippets come back to this Mac.",
    enableAll: "Enable on all computers",
    thisMac: "This computer",
    hosts: "Hosts",
    switchLabel: (name: string) => `Search sessions on ${name}`,
    checking: "Checking…",
    off: "Off",
    showMore: (n: number) => `Show ${n} more`,
    showFewer: "Show fewer",
    open: "Open session search",
    openHint: "Type what you remember, e.g. “the session where we fixed the login timeout”; or press ⇧⌘F.",
    openButton: "Open",
    advanced: "Advanced",
    clearTitle: "Clear search data",
    clearOn: "Turns off search and removes the searchable copy from this computer. Your agent sessions are not affected.",
    clearOff: "Removes the searchable copy from this computer. Your agent sessions are not affected.",
    clear: "Clear",
    turnOffAndClear: "Turn off and clear",
    confirm: (name: string, on: boolean) => `Clear search data on ${name}?\n\n${on ? "Search is turned off first, then the searchable copy is removed from this computer." : "The searchable copy is removed from this computer."} Your agent sessions are not affected.`,
    clearedAndOff: (name: string) => `Search turned off and search data cleared on ${name}.`,
    cleared: (name: string) => `Search data cleared on ${name}.`,
    unreachable: "Unreachable",
    saveError: (message: string) => `Could not save: ${message}`,
  },
} as const;

/** On first, then what can be turned on, then what cannot be reached; by name within each (Orca's order). */
function orderHosts(hosts: readonly SessionSearchSource[]): SessionSearchSource[] {
  const rank = (source: SessionSearchSource): number => source.enabled ? 0 : source.reachable ? 1 : 2;
  return [...hosts].sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label));
}

export function SessionSearchSettingsPage({ language, invoke = bridgeInvoke, onOpenSearch }: {
  language: Language;
  invoke?: Invoke;
  /** 打开对话搜索; the settings close first. */
  onOpenSearch?(): void;
}): React.JSX.Element {
  const t = copy[language];
  const [sources, setSources] = useState<SessionSearchSource[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [expanded, setExpanded] = useState(false);
  const mounted = useRef(true);
  // Set again on every mount: development StrictMode unmounts and remounts once, and a flag left
  // false by that drops every answer, so the page stays on 正在检查….
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  /** Every read or change of the list; an answer to an older one is not shown over a newer (a poll after a switch). */
  const generation = useRef(0);
  /** A change is being saved: polls wait, so they do not answer over it with what was there before. */
  const changing = useRef(false);

  const read = useCallback(async (refresh: boolean): Promise<void> => {
    const current = ++generation.current;
    try {
      const next = await invoke<SessionSearchSource[]>(sessionSearchChannels.sources, refresh ? { refresh: true } : {});
      if (mounted.current && current === generation.current) setSources(next);
    } catch (reason) {
      if (mounted.current && current === generation.current) setError(errorText(reason));
    }
  }, [invoke]);
  // Opening the page asks every enabled computer how its index is; after that Moshi's own record is read.
  useEffect(() => {
    void read(true);
  }, [read]);
  const indexing = Boolean(sources?.some((source) => source.indexing));
  useEffect(() => {
    const timer = window.setInterval(() => { if (!changing.current) void read(false); }, indexing ? BUSY_POLL_MS : IDLE_POLL_MS);
    return () => window.clearInterval(timer);
  }, [indexing, read]);

  const act = async (work: () => Promise<SessionSearchSource[]>, done?: string, failed: (message: string) => string = t.saveError): Promise<void> => {
    setBusy(true);
    changing.current = true;
    setError(undefined);
    setNotice(undefined);
    const current = ++generation.current;
    try {
      const next = await work();
      if (!mounted.current) return;
      if (current === generation.current) setSources(next);
      if (done) setNotice(done);
    } catch (reason) {
      if (mounted.current) setError(failed(errorText(reason)));
    } finally {
      changing.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  const toggle = (source: SessionSearchSource): Promise<void> =>
    act(() => invoke(sessionSearchChannels.setEnabled, { source: source.key, enabled: !source.enabled }));
  const clear = async (source: SessionSearchSource): Promise<void> => {
    const name = sourceName(source, language);
    if (!(await confirmAction({ message: t.confirm(name, source.enabled), danger: true }))) return;
    await act(() => invoke(sessionSearchChannels.clear, { source: source.key }), source.enabled ? t.clearedAndOff(name) : t.cleared(name), (message) => message);
  };

  const local = sources?.find((source) => source.local);
  const hosts = orderHosts((sources ?? []).filter((source) => !source.local));
  const shownHosts = expanded ? hosts : hosts.slice(0, VISIBLE_COMPUTERS - 1);
  const canEnableAll = (sources ?? []).some((source) => !source.enabled && source.reachable);
  const row = (source: SessionSearchSource): React.JSX.Element => {
    const name = sourceName(source, language);
    const status = source.enabled ? indexStatusText(source, language) : !source.reachable && source.problem ? `${t.off} · ${t.unreachable}` : t.off;
    return (
      <label key={source.key} className={`settings-row settings-row--switch session-search-settings__row${source.reachable ? "" : " settings-row--dim session-search-settings__row--dim"}`}>
        <span>
          <strong>{name}</strong>
          {status ? <small role="status">{source.indexing && source.enabled && !source.problem ? `${status} · ${t.checking}` : status}</small> : null}
        </span>
        <input type="checkbox" role="switch" aria-label={t.switchLabel(name)} checked={source.enabled}
          disabled={busy || (!source.enabled && !source.reachable)} onChange={() => void toggle(source)} />
      </label>
    );
  };

  return (
    <div className="session-search-settings">
      <div className="settings-box">
        <div className="settings-row">
          <span><strong>{t.heading}</strong><small>{t.consent}</small></span>
          {canEnableAll ? (
            <button type="button" className="settings-button settings-button--primary" disabled={busy} onClick={() => void act(() => invoke(sessionSearchChannels.setEnabled, { all: true }))}>{t.enableAll}</button>
          ) : null}
        </div>
      </div>

      {sources ? (
        <>
          {hosts.length ? <h3 className="settings-section-title">{t.thisMac}</h3> : null}
          {local ? <div className="settings-box">{row(local)}</div> : null}
          {hosts.length ? (
            <>
              <h3 className="settings-section-title">{t.hosts}</h3>
              <div className="settings-box">{shownHosts.map(row)}</div>
            </>
          ) : null}
          {hosts.length > VISIBLE_COMPUTERS - 1 ? (
            <button type="button" className="settings-button settings-button--small settings-button--ghost" onClick={() => setExpanded((value) => !value)}>
              {expanded ? t.showFewer : t.showMore(hosts.length - (VISIBLE_COMPUTERS - 1))}
            </button>
          ) : null}
        </>
      ) : <p className="settings-hint" role="status">{t.checking}</p>}

      {onOpenSearch ? (
        <div className="settings-box">
          <div className="settings-row">
            <span><strong>{t.open}</strong><small>{t.openHint}</small></span>
            <button type="button" className="settings-button" onClick={onOpenSearch}>{t.openButton}</button>
          </div>
        </div>
      ) : null}

      {sources ? (
        <details className="session-search-settings__advanced">
          <summary>{t.advanced}</summary>
          <h3 className="settings-section-title">{t.clearTitle}</h3>
          <div className="settings-box">
            {[...(local ? [local] : []), ...hosts].map((source) => (
              <div key={source.key} className="settings-row">
                <span>
                  <strong>{sourceName(source, language)}</strong>
                  <small>{source.enabled ? t.clearOn : t.clearOff}</small>
                </span>
                <button type="button" className="settings-button" disabled={busy || !source.reachable} onClick={() => void clear(source)}>
                  {source.reachable ? (source.enabled ? t.turnOffAndClear : t.clear) : t.unreachable}
                </button>
              </div>
            ))}
          </div>
        </details>
      ) : null}

      {notice ? <p className="settings-hint" role="status">{notice}</p> : null}
      {error ? <p className="settings-hint session-search-settings__error" role="alert">{error}</p> : null}
    </div>
  );
}
