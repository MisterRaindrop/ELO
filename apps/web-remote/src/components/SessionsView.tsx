import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import type { EloRemoteClient } from "../api";
import type {
  HostRecord,
  RepositoryOverview,
  SessionRecord,
  UsageResponse,
  WorktreeEntry,
  WorktreeStatus,
} from "../types";
import {
  formatRelativeTime,
  formatRepoName,
  formatTokens,
  formatUsd,
  normalizeStateTone,
  stripRefPrefix,
} from "../utils";
import {
  CloseIcon,
  GitBranchIcon,
  RefreshIcon,
  SendIcon,
  ServerIcon,
  TerminalIcon,
} from "./Icons";

interface SessionsViewProps {
  client: EloRemoteClient;
  hosts: HostRecord[];
  sessions: SessionRecord[];
  worktrees: RepositoryOverview[];
  usage: UsageResponse | null;
  selectedSessionId: string | null;
  onSelectSession: (sessionId: string | null) => void;
  onNotify: (message: string) => void;
}

function extractScrollbackText(payload: unknown): string {
  if (typeof payload === "string") return payload;
  if (!payload || typeof payload !== "object") return "";
  const record = payload as Record<string, unknown>;
  for (const key of ["content", "text", "history", "screen", "output", "scrollback"]) {
    if (typeof record[key] === "string" && record[key].length > 0) {
      return record[key];
    }
  }
  if (Array.isArray(record.messages)) {
    return record.messages
      .map((msg) => {
        if (!msg || typeof msg !== "object") return "";
        const m = msg as Record<string, unknown>;
        const role = String(m.role ?? m.author ?? "msg");
        const text = String(m.text ?? m.content ?? "");
        return `[${role}] ${text}`;
      })
      .filter(Boolean)
      .join("\n");
  }
  if (Array.isArray(record.lines)) {
    return record.lines.map((line) => String(line)).join("\n");
  }
  return JSON.stringify(payload, null, 2);
}

export function SessionsView({
  client,
  hosts,
  sessions,
  worktrees,
  usage,
  selectedSessionId,
  onSelectSession,
  onNotify,
}: SessionsViewProps) {
  const [showUsageDetail, setShowUsageDetail] = useState(false);
  const [scrollback, setScrollback] = useState<string>("");
  const [scrollbackLoading, setScrollbackLoading] = useState(false);
  const [scrollbackSource, setScrollbackSource] = useState<string>("session");
  const [commandInput, setCommandInput] = useState("");
  const [sending, setSending] = useState(false);

  const selectedSession = useMemo(
    () => sessions.find((s) => s.id === selectedSessionId) ?? null,
    [sessions, selectedSessionId],
  );

  // Build quick lookup from directory path -> worktree + status
  const worktreeByPath = useMemo(() => {
    const map = new Map<
      string,
      { repoName: string; entry: WorktreeEntry; status?: WorktreeStatus }
    >();
    for (const repo of worktrees) {
      const repoName = formatRepoName(repo.commonDir);
      for (const entry of repo.worktrees) {
        map.set(entry.path.replace(/\/+$/, ""), {
          repoName,
          entry,
          status: repo.status[entry.path],
        });
      }
      for (const [dir, top] of Object.entries(repo.directories)) {
        const matched = repo.worktrees.find((wt) => wt.path === top);
        if (matched) {
          map.set(dir.replace(/\/+$/, ""), {
            repoName,
            entry: matched,
            status: repo.status[matched.path],
          });
        }
      }
    }
    return map;
  }, [worktrees]);

  // Group sessions by host
  const groupedHosts = useMemo(() => {
    const hostMap = new Map<string, HostRecord>();
    for (const host of hosts) {
      hostMap.set(host.id, host);
    }
    const groups = new Map<string, { host: HostRecord; sessions: SessionRecord[] }>();
    for (const host of hosts) {
      groups.set(host.id, { host, sessions: [] });
    }
    for (const session of sessions) {
      const hostId = session.hostID || "local";
      let group = groups.get(hostId);
      if (!group) {
        group = {
          host: hostMap.get(hostId) ?? {
            id: hostId,
            name: hostId === "local" ? "Local Machine" : hostId,
            kind: hostId === "local" ? "local" : "ssh",
            address: "",
            username: "",
            port: 22,
            isLocal: hostId === "local",
            online: true,
          },
          sessions: [],
        };
        groups.set(hostId, group);
      }
      group.sessions.push(session);
    }
    return Array.from(groups.values());
  }, [hosts, sessions]);

  const loadScrollback = useCallback(
    async (session: SessionRecord) => {
      setScrollbackLoading(true);
      try {
        if (session.kind === "tmux") {
          try {
            const res = await client.captureTmuxHistory(session.id, 150);
            setScrollback(extractScrollbackText(res.result) || "(empty terminal buffer)");
            setScrollbackSource("tmux:capture-history");
            return;
          } catch {
            // Fall through to session-chat / terminal screen
          }
        }
        try {
          const res = await client.getSessionChat(session.id);
          const text = extractScrollbackText(res.result);
          if (text) {
            setScrollback(text);
            setScrollbackSource("mobile:session-chat");
            return;
          }
        } catch {
          // Fall through to terminal screen
        }
        try {
          const screen = await client.terminalScreen(session.remoteSessionID || session.id);
          const text = extractScrollbackText(screen);
          if (text) {
            setScrollback(text);
            setScrollbackSource("/v1/terminal/screen");
            return;
          }
        } catch {
          // Headless gateways without active PTY stream fall back cleanly to session summary
        }
        setScrollbackSource("metadata");
        setScrollback(
          [
            `Session: ${session.name} (${session.id})`,
            `State:   ${session.state}`,
            `Host:    ${session.hostID}`,
            `CWD:     ${session.directory}`,
            session.agentType ? `Agent:   ${session.agentType}` : null,
            "",
            "Live scrollback stream is not attached for this session.",
            "You can send a prompt or command below.",
          ]
            .filter((line): line is string => line !== null)
            .join("\n"),
        );
      } finally {
        setScrollbackLoading(false);
      }
    },
    [client],
  );

  useEffect(() => {
    if (selectedSession) {
      void loadScrollback(selectedSession);
    } else {
      setScrollback("");
    }
  }, [loadScrollback, selectedSession]);

  const handleSendCommand = async (event: FormEvent) => {
    event.preventDefault();
    if (!selectedSession) return;
    const text = commandInput.trim();
    if (!text) return;

    setSending(true);
    try {
      let sent = false;
      try {
        await client.sendSessionChat(selectedSession.id, text);
        sent = true;
      } catch {
        try {
          await client.terminalWrite(
            selectedSession.remoteSessionID || selectedSession.id,
            `${text}\n`,
          );
          sent = true;
        } catch (err) {
          onNotify(
            err instanceof Error
              ? err.message
              : "Command send is not supported on this session",
          );
        }
      }
      if (sent) {
        setScrollback((prev) => `${prev ? `${prev}\n` : ""}$ ${text}`);
        setCommandInput("");
        onNotify(`Sent input to ${selectedSession.name}`);
      }
    } finally {
      setSending(false);
    }
  };

  const totalTokens = usage?.report?.totals?.tokens?.total ?? 0;
  const totalRequests = usage?.report?.totals?.requests ?? 0;
  const totalCost = usage?.report?.totals?.costUsd ?? null;

  return (
    <section className="stack" aria-label="Sessions and Worktrees">
      <div className="row-between">
        <div className="row">
          <TerminalIcon size={18} />
          <h2 style={{ margin: 0, fontSize: 16 }}>Sessions &amp; Worktrees</h2>
          <span className="pill">{sessions.length} live</span>
        </div>

        <button
          type="button"
          className="pill pill-blue"
          style={{ cursor: "pointer" }}
          data-testid="usage-summary-pill"
          onClick={() => setShowUsageDetail((prev) => !prev)}
          aria-expanded={showUsageDetail}
        >
          <span>Usage:</span>
          <strong>{formatTokens(totalTokens)} tok</strong>
          <span>· {totalRequests} req</span>
          {totalCost !== null && <span>· {formatUsd(totalCost)}</span>}
        </button>
      </div>

      {showUsageDetail && usage && (
        <div className="card card-compact stack" data-testid="usage-detail-panel">
          <div className="row-between">
            <strong style={{ fontSize: 13 }}>Transcript Usage Summary</strong>
            <span className="item-meta">
              Input {formatTokens(usage.report.totals.tokens.input)} · Output{" "}
              {formatTokens(usage.report.totals.tokens.output)} · Cache{" "}
              {formatTokens(usage.report.totals.tokens.cacheRead)}
            </span>
          </div>
          <div className="meta-grid">
            {usage.providers.map((item) => (
              <div key={item.provider} className="meta-tile">
                <span className="meta-tile-label">{item.provider}</span>
                <span className="meta-tile-value">
                  {formatTokens(item.usage?.tokens?.total ?? 0)} tok
                </span>
                <span className="item-meta">
                  {item.usage?.requests ?? 0} req · {formatUsd(item.usage?.costUsd)}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {selectedSession && (
        <div className="terminal-panel" data-testid="terminal-viewer">
          <div className="terminal-header">
            <div className="row" style={{ gap: 8 }}>
              <span className={`status-dot ${normalizeStateTone(selectedSession.state)}`} />
              <strong style={{ fontSize: 13.5 }}>{selectedSession.name}</strong>
              <span className="pill pill-mono">{scrollbackSource}</span>
            </div>
            <div className="row" style={{ gap: 6 }}>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => void loadScrollback(selectedSession)}
                disabled={scrollbackLoading}
                aria-label="Refresh scrollback"
              >
                <RefreshIcon size={14} />
              </button>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => onSelectSession(null)}
                aria-label="Close terminal viewer"
              >
                <CloseIcon size={14} />
              </button>
            </div>
          </div>

          <pre className="terminal-output" data-testid="terminal-scrollback">
            {scrollbackLoading ? "Loading scrollback…" : scrollback}
          </pre>

          <form className="terminal-input-bar" onSubmit={handleSendCommand}>
            <input
              type="text"
              className="input input-mono"
              value={commandInput}
              onChange={(e) => setCommandInput(e.target.value)}
              placeholder={`Send command or prompt to ${selectedSession.name}…`}
              aria-label="Session command input"
              disabled={sending}
            />
            <button
              type="submit"
              className="btn btn-primary"
              disabled={sending || !commandInput.trim()}
            >
              <SendIcon size={14} />
              Send
            </button>
          </form>
        </div>
      )}

      {groupedHosts.length === 0 ? (
        <div className="card empty-state">
          <p className="empty-state-title">No hosts or active sessions</p>
          <p className="empty-state-sub">
            Sessions spawned on connected hosts will appear here automatically.
          </p>
        </div>
      ) : (
        groupedHosts.map(({ host, sessions: hostSessions }) => (
          <div key={host.id} className="stack" data-testid={`host-group-${host.id}`}>
            <div className="row-between">
              <div className="row" style={{ gap: 8 }}>
                <ServerIcon size={15} />
                <strong style={{ fontSize: 13.5 }}>{host.name || host.id}</strong>
                <span className={`pill ${host.online ? "pill-accent" : ""}`}>
                  {host.online ? "Online" : "Offline"}
                </span>
                {host.address && <span className="item-meta">{host.address}</span>}
              </div>
              <span className="item-meta">{hostSessions.length} sessions</span>
            </div>

            {hostSessions.length === 0 ? (
              <div className="card card-compact item-meta">
                No active sessions on this host.
              </div>
            ) : (
              hostSessions.map((session) => {
                const tone = normalizeStateTone(session.state);
                const normalizedDir = (session.directory || "").replace(/\/+$/, "");
                const matchedWt = worktreeByPath.get(normalizedDir);
                const isSelected = selectedSessionId === session.id;
                return (
                  <article
                    key={session.id}
                    className={`item-card ${isSelected ? "selected" : ""}`}
                    data-testid={`session-card-${session.id}`}
                  >
                    <div className="row-between">
                      <div className="row" style={{ gap: 8 }}>
                        <span className={`status-dot ${tone}`} />
                        <h3 className="item-title">{session.name}</h3>
                        {session.agentType && (
                          <span className="pill pill-blue">{session.agentType}</span>
                        )}
                      </div>
                      <span className="item-meta">
                        {formatRelativeTime(session.lastActivityAt ?? session.updatedAt)}
                      </span>
                    </div>

                    <div className="row">
                      <span className="pill pill-mono">{session.kind}</span>
                      <span className="pill">{session.state}</span>
                      <span className="pill pill-mono">{session.directory}</span>
                      {matchedWt && (
                        <span
                          className={`pill ${matchedWt.status?.dirty ? "pill-amber" : "pill-accent"}`}
                        >
                          <GitBranchIcon size={12} />
                          {stripRefPrefix(matchedWt.entry.branch)}
                          {matchedWt.status?.dirty ? " *" : ""}
                        </span>
                      )}
                    </div>

                    <div className="row">
                      <button
                        type="button"
                        className={`btn btn-sm ${isSelected ? "btn-primary" : ""}`}
                        onClick={() => onSelectSession(isSelected ? null : session.id)}
                      >
                        <TerminalIcon size={13} />
                        {isSelected ? "Hide Console" : "Inspect Console"}
                      </button>
                    </div>
                  </article>
                );
              })
            )}
          </div>
        ))
      )}

      {worktrees.length > 0 && (
        <div className="stack" style={{ marginTop: 6 }} data-testid="worktrees-section">
          <div className="row">
            <GitBranchIcon size={16} />
            <h3 style={{ margin: 0, fontSize: 14.5 }}>Git Worktrees</h3>
          </div>
          {worktrees.map((repo) => (
            <div key={repo.commonDir} className="card card-compact stack">
              <div className="row-between">
                <strong style={{ fontSize: 13.5 }}>{formatRepoName(repo.commonDir)}</strong>
                <span className="item-meta">{repo.worktrees.length} worktrees</span>
              </div>
              <div className="stack" style={{ gap: 8 }}>
                {repo.worktrees.map((wt) => {
                  const status = repo.status[wt.path];
                  return (
                    <div
                      key={wt.path}
                      className="row-between"
                      style={{
                        padding: "8px 10px",
                        borderRadius: 8,
                        background: "var(--bg-input)",
                        border: "1px solid var(--border)",
                      }}
                    >
                      <div className="row" style={{ gap: 8 }}>
                        <GitBranchIcon size={14} />
                        <span className="pill pill-mono">{stripRefPrefix(wt.branch)}</span>
                        {wt.main && <span className="pill pill-accent">main</span>}
                        {wt.locked && <span className="pill pill-amber">locked</span>}
                        {status?.dirty && <span className="pill pill-amber">dirty</span>}
                        {typeof status?.ahead === "number" && status.ahead > 0 && (
                          <span className="pill pill-blue">+{status.ahead}</span>
                        )}
                        {typeof status?.behind === "number" && status.behind > 0 && (
                          <span className="pill pill-danger">-{status.behind}</span>
                        )}
                      </div>
                      <span className="item-meta" style={{ fontFamily: "var(--font-mono)" }}>
                        {wt.path}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
