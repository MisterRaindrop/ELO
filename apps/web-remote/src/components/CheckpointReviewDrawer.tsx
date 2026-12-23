import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  EloApiError,
  type CheckpointDiffResult,
  type CheckpointRecord,
  type EloRemoteClient,
} from "../api";
import type { SessionRecord } from "../types";
import { formatRelativeTime } from "../utils";
import { CheckIcon, CloseIcon, GitBranchIcon, RefreshIcon } from "./Icons";

export interface CheckpointReviewDrawerProps {
  client: EloRemoteClient;
  sessions: SessionRecord[];
  selectedSessionId: string | null;
  onClose: () => void;
  onNotify?: (message: string) => void;
  onUnauthorized?: () => void;
}

type DiffLineKind = "add" | "del" | "hunk" | "meta" | "ctx";

function classifyDiffLine(line: string): DiffLineKind {
  if (line.startsWith("@@")) {
    return "hunk";
  }
  if (
    line.startsWith("diff --git ") ||
    line.startsWith("index ") ||
    line.startsWith("--- ") ||
    line.startsWith("+++ ")
  ) {
    return "meta";
  }
  if (line.startsWith("+")) {
    return "add";
  }
  if (line.startsWith("-")) {
    return "del";
  }
  return "ctx";
}

function splitDiffLines(diff: string): string[] {
  if (!diff) return [];
  const normalized = diff.endsWith("\n") ? diff.slice(0, -1) : diff;
  return normalized.length > 0 ? normalized.split("\n") : [];
}

function shortHash(hash: string): string {
  return hash ? hash.slice(0, 8) : "--------";
}

function displayLabel(cp: CheckpointRecord): string {
  const trimmed = cp.label?.trim();
  return trimmed ? trimmed : "Untitled checkpoint";
}

function formatAbsoluteTime(createdAt: number): string {
  if (!Number.isFinite(createdAt) || createdAt <= 0) return "";
  try {
    return new Date(createdAt).toLocaleString();
  } catch {
    return "";
  }
}

function sortReverseChronological(items: CheckpointRecord[]): CheckpointRecord[] {
  return [...items].sort((a, b) => b.createdAt - a.createdAt);
}

function pickInitialSessionId(
  sessions: SessionRecord[],
  selectedSessionId: string | null,
): string {
  if (selectedSessionId && sessions.some((s) => s.id === selectedSessionId)) {
    return selectedSessionId;
  }
  const withAbsDir = sessions.find((s) => s.directory?.startsWith("/"));
  return withAbsDir?.id ?? sessions[0]?.id ?? "";
}

export function CheckpointReviewDrawer({
  client,
  sessions,
  selectedSessionId,
  onClose,
  onNotify,
  onUnauthorized,
}: CheckpointReviewDrawerProps) {
  const [activeSessionId, setActiveSessionId] = useState<string>(() =>
    pickInitialSessionId(sessions, selectedSessionId),
  );
  const [checkpoints, setCheckpoints] = useState<CheckpointRecord[]>([]);
  const [loadingList, setLoadingList] = useState(false);

  const [labelInput, setLabelInput] = useState("");
  const [creating, setCreating] = useState(false);

  const [activeDiffId, setActiveDiffId] = useState<string | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffResult, setDiffResult] = useState<CheckpointDiffResult | null>(null);

  const [pendingRestore, setPendingRestore] = useState<CheckpointRecord | null>(null);
  const [restoring, setRestoring] = useState(false);

  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const listReqRef = useRef(0);
  const diffReqRef = useRef(0);

  // Keep activeSessionId valid if sessions prop updates while drawer is open.
  useEffect(() => {
    if (sessions.length === 0) {
      setActiveSessionId("");
      return;
    }
    if (!sessions.some((s) => s.id === activeSessionId)) {
      setActiveSessionId(pickInitialSessionId(sessions, selectedSessionId));
    }
  }, [activeSessionId, selectedSessionId, sessions]);

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? null,
    [activeSessionId, sessions],
  );

  // Close confirmation or drawer on Escape key.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (pendingRestore && !restoring) {
        setPendingRestore(null);
      } else if (!restoring) {
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose, pendingRestore, restoring]);

  const handleApiError = useCallback(
    (err: unknown, fallbackMessage: string) => {
      if (err instanceof EloApiError && err.status === 401) {
        onUnauthorized?.();
        return;
      }
      setError(err instanceof Error ? err.message : fallbackMessage);
    },
    [onUnauthorized],
  );

  const loadCheckpoints = useCallback(
    async (session: SessionRecord | null) => {
      const reqId = ++listReqRef.current;
      if (!session) {
        setCheckpoints([]);
        setLoadingList(false);
        return;
      }
      setLoadingList(true);
      setError(null);
      try {
        const res = await client.checkpointList({
          sessionId: session.id,
          hostId: session.hostID || undefined,
          directory: session.directory?.startsWith("/") ? session.directory : undefined,
        });
        if (reqId !== listReqRef.current) return;
        const list = Array.isArray(res.result?.checkpoints) ? res.result.checkpoints : [];
        setCheckpoints(sortReverseChronological(list));
      } catch (err) {
        if (reqId !== listReqRef.current) return;
        handleApiError(err, "Failed to load checkpoints");
      } finally {
        if (reqId === listReqRef.current) {
          setLoadingList(false);
        }
      }
    },
    [client, handleApiError],
  );

  useEffect(() => {
    setActiveDiffId(null);
    setDiffResult(null);
    setPendingRestore(null);
    setFeedback(null);
    void loadCheckpoints(activeSession);
  }, [activeSession, loadCheckpoints]);

  const handleCreateCheckpoint = async (event: FormEvent) => {
    event.preventDefault();
    if (!activeSession) return;
    if (!activeSession.directory?.startsWith("/")) {
      setError("This session does not have an absolute Git working directory.");
      return;
    }

    setCreating(true);
    setError(null);
    setFeedback(null);
    try {
      const res = await client.checkpointCreate({
        hostId: activeSession.hostID || "local",
        directory: activeSession.directory,
        sessionId: activeSession.id,
        label: labelInput.trim(),
      });
      const created = res.result?.checkpoint;
      if (created) {
        setCheckpoints((prev) =>
          sortReverseChronological([created, ...prev.filter((item) => item.id !== created.id)]),
        );
        const msg = `Created checkpoint "${displayLabel(created)}" (${shortHash(created.treeHash)})`;
        setFeedback(msg);
        onNotify?.(msg);
      }
      setLabelInput("");
    } catch (err) {
      handleApiError(err, "Failed to create checkpoint");
    } finally {
      setCreating(false);
    }
  };

  const handleToggleDiff = async (checkpoint: CheckpointRecord) => {
    if (activeDiffId === checkpoint.id && !diffLoading) {
      setActiveDiffId(null);
      setDiffResult(null);
      return;
    }

    const reqId = ++diffReqRef.current;
    setActiveDiffId(checkpoint.id);
    setDiffLoading(true);
    setDiffResult(null);
    setError(null);
    try {
      const res = await client.checkpointDiff(checkpoint.id);
      if (reqId !== diffReqRef.current) return;
      setDiffResult(res.result);
    } catch (err) {
      if (reqId !== diffReqRef.current) return;
      setActiveDiffId(null);
      handleApiError(err, "Failed to load checkpoint diff");
    } finally {
      if (reqId === diffReqRef.current) {
        setDiffLoading(false);
      }
    }
  };

  const handleConfirmRestore = async () => {
    if (!pendingRestore) return;
    const target = pendingRestore;
    setRestoring(true);
    setError(null);
    setFeedback(null);
    try {
      const res = await client.checkpointRestore(target.id);
      const restored = res.result?.restored ?? target;
      const backup = res.result?.safetyBackup;
      setPendingRestore(null);
      setActiveDiffId(null);
      setDiffResult(null);

      if (backup) {
        setCheckpoints((prev) =>
          sortReverseChronological([backup, ...prev.filter((item) => item.id !== backup.id)]),
        );
      }

      const msg = backup
        ? `Restored "${displayLabel(restored)}" (${shortHash(restored.treeHash)}). Safety backup saved (${shortHash(backup.treeHash)}).`
        : `Restored "${displayLabel(restored)}" (${shortHash(restored.treeHash)}).`;
      setFeedback(msg);
      onNotify?.(msg);
    } catch (err) {
      handleApiError(err, "Failed to restore checkpoint");
    } finally {
      setRestoring(false);
    }
  };

  const diffLines = useMemo(
    () => (diffResult ? splitDiffLines(diffResult.diff) : []),
    [diffResult],
  );

  const canCreate = Boolean(activeSession && activeSession.directory?.startsWith("/"));

  return (
    <div
      className="drawer-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="checkpoint-drawer-title"
      data-testid="checkpoint-review-drawer"
      onClick={(event) => {
        if (event.target === event.currentTarget && !restoring) {
          onClose();
        }
      }}
    >
      <div className="drawer-panel">
        <header className="drawer-header">
          <div className="row" style={{ gap: 10, minWidth: 0 }}>
            <GitBranchIcon size={18} />
            <div style={{ minWidth: 0 }}>
              <h2 id="checkpoint-drawer-title" className="drawer-title">
                Checkpoints
              </h2>
              {activeSession && (
                <div className="item-meta drawer-subtitle" title={activeSession.directory}>
                  {activeSession.name} · {activeSession.directory}
                </div>
              )}
            </div>
          </div>
          <div className="row" style={{ gap: 6, flexShrink: 0 }}>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => void loadCheckpoints(activeSession)}
              disabled={loadingList || !activeSession}
              aria-label="Refresh checkpoints"
              title="Refresh checkpoints"
            >
              <RefreshIcon size={14} />
            </button>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={onClose}
              disabled={restoring}
              aria-label="Close checkpoints drawer"
              title="Close checkpoints drawer"
            >
              <CloseIcon size={15} />
            </button>
          </div>
        </header>

        {sessions.length > 1 && (
          <div className="drawer-session-bar">
            <label className="field" style={{ flex: 1 }}>
              <span className="field-label">Session</span>
              <select
                className="input drawer-select"
                aria-label="Checkpoint session"
                value={activeSessionId}
                onChange={(event) => setActiveSessionId(event.target.value)}
                disabled={creating || restoring}
              >
                {sessions.map((session) => (
                  <option key={session.id} value={session.id}>
                    {session.name} ({session.directory})
                  </option>
                ))}
              </select>
            </label>
          </div>
        )}

        <form className="drawer-create-bar" onSubmit={handleCreateCheckpoint}>
          <input
            type="text"
            className="input"
            value={labelInput}
            onChange={(event) => setLabelInput(event.target.value)}
            placeholder="Optional checkpoint label…"
            aria-label="Checkpoint label"
            disabled={!canCreate || creating || restoring}
            maxLength={200}
          />
          <button
            type="submit"
            className="btn btn-accent"
            disabled={!canCreate || creating || restoring}
          >
            {creating ? "Creating…" : "Create Checkpoint"}
          </button>
        </form>

        {activeSession && !canCreate && (
          <div className="drawer-notice-wrap">
            <div className="alert-banner alert-amber">
              Checkpoints require a session with an absolute Git working directory path.
            </div>
          </div>
        )}

        {error && (
          <div className="drawer-notice-wrap">
            <div className="alert-banner alert-danger" role="alert" data-testid="checkpoint-error">
              {error}
            </div>
          </div>
        )}

        {feedback && (
          <div className="drawer-notice-wrap">
            <div
              className="alert-banner alert-accent"
              role="status"
              data-testid="checkpoint-feedback"
            >
              <span className="row" style={{ gap: 6 }}>
                <CheckIcon size={14} />
                <span>{feedback}</span>
              </span>
            </div>
          </div>
        )}

        {pendingRestore && (
          <div className="drawer-notice-wrap">
            <div
              className="alert-banner alert-amber restore-confirm-box"
              role="alertdialog"
              aria-labelledby="restore-confirm-title"
              data-testid="restore-confirm-panel"
            >
              <div className="stack" style={{ gap: 8 }}>
                <strong id="restore-confirm-title">
                  Restore this checkpoint? A safety backup will be created automatically.
                </strong>
                <div className="row" style={{ gap: 6 }}>
                  <span>{displayLabel(pendingRestore)}</span>
                  <span className="pill pill-mono">{shortHash(pendingRestore.treeHash)}</span>
                  {pendingRestore.branch && (
                    <span className="pill pill-mono">{pendingRestore.branch}</span>
                  )}
                </div>
                <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => setPendingRestore(null)}
                    disabled={restoring}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-danger"
                    onClick={() => void handleConfirmRestore()}
                    disabled={restoring}
                    data-testid="confirm-restore-btn"
                  >
                    {restoring ? "Restoring…" : "Confirm"}
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        <div className="drawer-body">
          {(diffLoading || diffResult) && (
            <section
              className="diff-pane"
              aria-label="Checkpoint diff viewer"
              data-testid="checkpoint-diff-viewer"
            >
              <div className="diff-pane-header">
                <div className="row" style={{ gap: 8, minWidth: 0 }}>
                  <strong style={{ fontSize: 13 }}>
                    {diffResult ? displayLabel(diffResult.checkpoint) : "Loading diff…"}
                  </strong>
                  {diffResult && (
                    <span className="pill pill-mono">
                      {shortHash(diffResult.checkpoint.treeHash)}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => {
                    setActiveDiffId(null);
                    setDiffResult(null);
                  }}
                  aria-label="Close diff viewer"
                >
                  <CloseIcon size={14} />
                </button>
              </div>

              {diffLoading ? (
                <div className="diff-empty">Loading unified diff…</div>
              ) : (
                diffResult && (
                  <>
                    <div className="diff-stats-bar" data-testid="checkpoint-diff-stats">
                      <span className="pill">
                        {diffResult.filesChanged}{" "}
                        {diffResult.filesChanged === 1 ? "file" : "files"} changed
                      </span>
                      <span className="pill pill-accent pill-mono">
                        +{diffResult.insertions}
                      </span>
                      <span className="pill pill-danger pill-mono">
                        -{diffResult.deletions}
                      </span>
                      {diffResult.truncated && (
                        <span
                          className="pill pill-amber"
                          data-testid="diff-truncated-badge"
                          title="Diff output exceeded 128 KB and was truncated"
                        >
                          Truncated (128 KB limit)
                        </span>
                      )}
                    </div>

                    {diffLines.length === 0 ? (
                      <div className="diff-empty">
                        No differences between this checkpoint and the current working tree.
                      </div>
                    ) : (
                      <div className="diff-code" role="region" aria-label="Unified diff output">
                        {diffLines.map((line, index) => {
                          const kind = classifyDiffLine(line);
                          return (
                            <div
                              key={`${index}-${line.slice(0, 16)}`}
                              className={`diff-line diff-line-${kind}`}
                              data-diff-kind={kind}
                            >
                              {line || " "}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </>
                )
              )}
            </section>
          )}

          {!activeSession ? (
            <div className="empty-state">
              <p className="empty-state-title">No active session</p>
              <p className="empty-state-sub">
                Start or select a workspace session to inspect and create Git checkpoints.
              </p>
            </div>
          ) : loadingList && checkpoints.length === 0 ? (
            <div className="empty-state" data-testid="checkpoints-loading">
              <p className="empty-state-title">Loading checkpoints…</p>
            </div>
          ) : checkpoints.length === 0 ? (
            <div className="empty-state" data-testid="checkpoints-empty">
              <p className="empty-state-title">No checkpoints yet</p>
              <p className="empty-state-sub">
                Create a checkpoint above to snapshot the current working tree before making
                changes.
              </p>
            </div>
          ) : (
            <div className="stack" data-testid="checkpoints-list">
              {checkpoints.map((cp) => {
                const isViewingDiff = activeDiffId === cp.id;
                const isPendingRestore = pendingRestore?.id === cp.id;
                return (
                  <article
                    key={cp.id}
                    className={`item-card checkpoint-card ${isViewingDiff || isPendingRestore ? "selected" : ""}`}
                    data-testid={`checkpoint-item-${cp.id}`}
                  >
                    <div className="row-between">
                      <h3 className="item-title">{displayLabel(cp)}</h3>
                      <span
                        className="item-meta"
                        title={formatAbsoluteTime(cp.createdAt)}
                        data-testid={`checkpoint-time-${cp.id}`}
                      >
                        {formatRelativeTime(cp.createdAt)}
                      </span>
                    </div>

                    <div className="row" style={{ gap: 6 }}>
                      <span
                        className="pill pill-mono"
                        title={cp.treeHash}
                        data-testid={`checkpoint-hash-${cp.id}`}
                      >
                        {shortHash(cp.treeHash)}
                      </span>
                      {cp.branch && (
                        <span className="pill pill-blue pill-mono">
                          <GitBranchIcon size={11} />
                          {cp.branch}
                        </span>
                      )}
                      {cp.summary && <span className="pill">{cp.summary}</span>}
                    </div>

                    <div className="row" style={{ gap: 8 }}>
                      <button
                        type="button"
                        className={`btn btn-sm ${isViewingDiff ? "btn-primary" : ""}`}
                        onClick={() => void handleToggleDiff(cp)}
                        disabled={restoring}
                      >
                        {isViewingDiff ? "Hide Diff" : "View Diff"}
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-danger"
                        onClick={() => {
                          setError(null);
                          setFeedback(null);
                          setPendingRestore(cp);
                        }}
                        disabled={restoring}
                      >
                        Restore
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
