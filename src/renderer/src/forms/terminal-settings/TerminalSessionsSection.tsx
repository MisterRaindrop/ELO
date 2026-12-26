// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { createContext, useContext, useEffect, useRef, useState } from "react";
import type { HostSnapshot, Language } from "../../../../shared/contracts";
import {
  terminalSettingsChannels as channels,
  type TerminalDaemonDiagnostic,
  type TerminalSettingsBackend,
  type TerminalSettingsSession,
} from "../../../../shared/settings/terminal-channels";
import { SettingsGroupCard } from "../orca-settings-controls";

export interface TerminalSettingsContextValue {
  hosts: HostSnapshot[];
  skinName?: string;
  invoke: (channel: string, payload?: unknown) => Promise<unknown>;
  onOpen(session: TerminalSettingsSession): void | Promise<void>;
  onCloseView(session: TerminalSettingsSession): void | Promise<void>;
}
export const TerminalSettingsContext = createContext<TerminalSettingsContextValue | undefined>(undefined);

const copy = {
  "zh-CN": { title: "会话管理", desc: "按主机与后端查看并管理活跃的终端会话。", host: "主机", backend: "后端", daemon: "ELO 后台进程", plain: "普通终端", refresh: "刷新", jump: "跳转会话", close: "关闭视图", end: "结束 tmux 会话", restart: "重启后台进程", cancel: "取消", confirm: "确认", empty: "没有会话", unavailable: "请从工作台打开设置以管理会话。", error: "操作失败，请重试。", closeHint: "只关闭 ELO 里的视图和连接。普通终端的进程会随连接结束；tmux 和后台进程中的会话继续运行。", endHint: "结束这个 tmux 会话及其中运行的所有程序。", restartHint: "重启所选主机的 ELO 后台进程；其中的终端会中断并尝试恢复，tmux 不受影响。", loading: "正在刷新…" },
  en: { title: "Session management", desc: "Inspect and manage active terminal sessions per host and backend.", host: "Host", backend: "Backend", daemon: "ELO daemon", plain: "Plain terminal", refresh: "Refresh", jump: "Jump to session", close: "Close view", end: "End tmux session", restart: "Restart daemon", cancel: "Cancel", confirm: "Confirm", empty: "No sessions", unavailable: "Open settings from the workbench to manage sessions.", error: "Action failed. Try again.", closeHint: "Closes the ELO view and connection. A plain terminal's process ends with its connection; tmux and daemon sessions keep running.", endHint: "Ends this tmux session and every program running in it.", restartHint: "Restarts the selected host's ELO daemon. Its terminals are interrupted and recovery is attempted. tmux keeps running.", loading: "Refreshing…" },
} as const;

const diagnosticCopy = {
  "zh-CN": {
    title: "后台进程诊断",
    version: "版本",
    engine: "引擎",
    terminals: "活跃终端",
    accepting: "接收新终端",
    draining: "停止接收新终端",
    current: "当前使用的后台进程",
    routingBlock: {
      "missing-owner-proof": "无法切换引擎，因为有后台进程无法验证终端归属。",
      "endpoint-unreachable": "无法切换引擎，因为有后台进程无法连接。",
    },
    error: "无法读取后台进程诊断，请刷新重试。",
    multiple: "检测到多个后台进程同时运行。活跃终端结束后会自动释放资源。也可以点击「重启后台进程」并确认。",
  },
  en: {
    title: "Daemon diagnostics",
    version: "Version",
    engine: "Engine",
    terminals: "Active terminals",
    accepting: "Accepting new terminals",
    draining: "Closed to new terminals",
    current: "Current daemon",
    routingBlock: {
      "missing-owner-proof": "Cannot switch engines because a daemon cannot verify terminal ownership.",
      "endpoint-unreachable": "Cannot switch engines because a daemon is unreachable.",
    },
    error: "Could not read daemon diagnostics. Refresh to try again.",
    multiple: "Multiple daemons are running. Active terminals release their resources automatically when they finish. You can also choose Restart daemon and confirm.",
  },
} as const;

export interface TerminalSessionsSectionProps {
  language: Language;
  onDiagnosticsChange?: (diagnostics: TerminalDaemonDiagnostic[] | null) => void;
}

export function TerminalSessionsSection({
  language,
  onDiagnosticsChange,
}: TerminalSessionsSectionProps): React.JSX.Element {
  const context = useContext(TerminalSettingsContext);
  const t = copy[language];
  const d = diagnosticCopy[language];
  const [chosenHostId, setHostId] = useState(context?.hosts[0]?.host.id);
  const host = (context?.hosts.find((entry) => entry.host.id === chosenHostId) ?? context?.hosts[0])?.host;
  const hostId = host?.id ?? "";
  const [override, setOverride] = useState<TerminalSettingsBackend>();
  const backend = (chosenHostId === hostId ? override : undefined) ?? (host?.sessionKeeper === "daemon" ? "moshi" : "tmux");
  const [rows, setRows] = useState<TerminalSettingsSession[]>([]);
  const [diagnostics, setDiagnostics] = useState<TerminalDaemonDiagnostic[] | null>([]);
  const [loading, setLoading] = useState(true);
  const [listFailed, setListFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [pending, setPending] = useState<{ action: "close" | "end-tmux" | "restart-daemon"; row?: TerminalSettingsSession }>();
  const sequence = useRef(0);
  const invoke = context?.invoke;
  const refresh = async (): Promise<void> => {
    const request = ++sequence.current;
    setRows([]);
    setDiagnostics([]);
    setError(false);
    setListFailed(false);
    if (!invoke || !hostId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    const scope = { hostId, backend };
    try {
      const result = await invoke(channels.sessionsList, scope) as TerminalSettingsSession[];
      if (request === sequence.current) setRows(result.filter((row) => row.hostId === hostId && row.backend === backend));
    } catch { if (request === sequence.current) setListFailed(true); }
    if (request !== sequence.current) return;
    setLoading(false);

    // Listing Moshi sessions lets the manager discover daemons before taking the snapshot.
    if (backend === "moshi") {
      void invoke(channels.daemonDiagnostics, scope).then(
        (result) => { if (request === sequence.current) setDiagnostics(result as TerminalDaemonDiagnostic[]); },
        () => { if (request === sequence.current) setDiagnostics(null); },
      );
    }
  };
  useEffect(() => {
    onDiagnosticsChange?.(diagnostics);
  }, [diagnostics, onDiagnosticsChange]);
  useEffect(() => { setPending(undefined); void refresh(); return () => { sequence.current += 1; }; }, [hostId, backend, invoke]);
  useEffect(() => {
    if (hostId !== chosenHostId) {
      setHostId(hostId);
      setOverride(undefined);
    }
  }, [chosenHostId, hostId]);
  const run = async (): Promise<void> => {
    if (!pending || busy || !context) return;
    const request = sequence.current;
    setBusy(true); setError(false);
    try {
      if (pending.action === "close" && pending.row) await context.onCloseView(pending.row);
      else {
        await context.invoke(channels.sessionsAction, { hostId, backend, action: pending.action, ...(pending.row ? { name: pending.row.name } : {}), confirmed: true });
        if (pending.action === "end-tmux" && pending.row) await context.onCloseView(pending.row);
      }
      if (request === sequence.current) {
        setPending(undefined);
        await refresh();
      }
    } catch { if (request === sequence.current) setError(true); }
    finally { setBusy(false); }
  };
  const label = pending?.action === "close" ? t.close : pending?.action === "end-tmux" ? t.end : t.restart;
  return (
    <SettingsGroupCard title={t.title} description={t.desc}>
      {!context ? (
        <div className="orca-settings-block"><p className="settings-hint">{t.unavailable}</p></div>
      ) : (
        <>
          <div className="orca-settings-block">
            <div className="terminal-settings-sessions__controls">
              <label>
                <span>{t.host}</span>
                <select aria-label={t.host} disabled={busy} value={hostId} onChange={(e) => { setOverride(undefined); setHostId(e.currentTarget.value); }}>
                  {context.hosts.map(({ host }) => <option key={host.id} value={host.id}>{host.displayName}</option>)}
                </select>
              </label>
              <label>
                <span>{t.backend}</span>
                <select aria-label={t.backend} disabled={busy} value={backend} onChange={(e) => setOverride(e.currentTarget.value as TerminalSettingsBackend)}>
                  <option value="tmux">tmux</option>
                  <option value="moshi">{t.daemon}</option>
                  <option value="plain">{t.plain}</option>
                </select>
              </label>
            </div>
            <div className="terminal-settings-sessions__actions">
              <button type="button" className="settings-button settings-button--small" disabled={busy || loading || !hostId} onClick={() => void refresh()}>{loading ? t.loading : t.refresh}</button>
              {backend === "moshi" && <button type="button" className="settings-button settings-button--small" disabled={busy || loading || listFailed || !hostId} onClick={() => setPending({ action: "restart-daemon" })}>{t.restart}</button>}
              <span className="settings-hint" style={{ marginLeft: "auto" }}>
                {context.hosts.find((h) => h.host.id === hostId)?.host.displayName} · {backend === "moshi" ? t.daemon : backend === "plain" ? t.plain : "tmux"}
              </span>
            </div>
            {listFailed && <p className="orca-settings-error" role="alert">{language === "zh-CN"
              ? "无法读取会话列表。请检查主机连接和所选后端，然后刷新。"
              : "Could not load sessions. Check the host connection and selected backend, then refresh."}</p>}
            {hostId && !loading && !listFailed && !error && rows.length === 0 && <p className="settings-hint">{t.empty}</p>}
            {error && <p className="orca-settings-error" role="alert">{t.error}</p>}
            {diagnostics === null && <p className="orca-settings-error" role="alert">{d.error}</p>}
          </div>
          {diagnostics && diagnostics.length > 0 && (
            <>
              <div className="orca-settings-block">
                <h4 className="orca-settings-group__title">{d.title}</h4>
                {diagnostics.length > 1 && <p className="settings-hint" role="status">{d.multiple}</p>}
              </div>
              <ul className="terminal-settings-sessions__list" role="list" aria-label={d.title}>
                {diagnostics.map((daemon) => (
                  <li key={`${daemon.engine}:${daemon.daemonVersion}:${daemon.pid}`}>
                    <strong>{d.version} {daemon.daemonVersion}</strong>
                    <span className="settings-hint">{d.engine} {daemon.engine}</span>
                    <span className="settings-hint">PID {daemon.pid}</span>
                    <span className="settings-hint">{d.terminals} {daemon.terminals}</span>
                    <span className="settings-hint">{daemon.acceptingTerminals ? d.accepting : d.draining}</span>
                    {daemon.isCurrentOwn && <span className="settings-hint">{d.current}</span>}
                    {daemon.routingBlock && <span className="settings-hint">{d.routingBlock[daemon.routingBlock]}</span>}
                  </li>
                ))}
              </ul>
            </>
          )}
          {rows.length > 0 ? (
            <ul className="terminal-settings-sessions__list">
              {rows.map((row) => (
                <li key={row.sessionId ?? row.terminalId ?? row.name}>
                  <strong>{row.label ?? row.name}</strong>
                  <button type="button" className="settings-button settings-button--small" disabled={busy} onClick={() => { void Promise.resolve(context.onOpen(row)).catch(() => setError(true)); }}>{t.jump}</button>
                  {row.sessionId && <button type="button" className="settings-button settings-button--small" disabled={busy} onClick={() => setPending({ action: "close", row })}>{t.close}</button>}
                  {backend === "tmux" && <button type="button" className="settings-button settings-button--small settings-button--danger" disabled={busy} onClick={() => setPending({ action: "end-tmux", row })}>{t.end}</button>}
                </li>
              ))}
            </ul>
          ) : null}
        </>
      )}
      {pending && (
        <div className="close-pane-backdrop" onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Escape" && !busy) setPending(undefined); }}>
          <section role="alertdialog" aria-modal="true" aria-label={label} className="close-pane-dialog">
            <h2>{label}</h2>
            <p>{context?.hosts.find((h) => h.host.id === hostId)?.host.displayName} · {backend === "moshi" ? t.daemon : backend === "plain" ? t.plain : "tmux"} {pending.row?.label ?? pending.row?.name}</p>
            <p>{language === "zh-CN" ? `影响 ${pending.row ? 1 : rows.length} 个会话` : `Affects ${pending.row ? 1 : rows.length} ${pending.row || rows.length === 1 ? "session" : "sessions"}`}</p>
            <p>{pending.action === "close" ? t.closeHint : pending.action === "end-tmux" ? t.endHint : t.restartHint}</p>
            <div className="close-pane-dialog__actions">
              <button type="button" autoFocus disabled={busy} onClick={() => setPending(undefined)}>{t.cancel}</button>
              <button type="button" disabled={busy} onClick={() => void run()}>{t.confirm}</button>
            </div>
          </section>
        </div>
      )}
    </SettingsGroupCard>
  );
}
