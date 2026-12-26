import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  activeAutopilotStates,
  defaultAutopilotSettings,
  terminalAutopilotStates,
  type AutopilotLoop,
  type AutopilotProject,
  type AutopilotRun,
  type AutopilotRunDetail,
  type AutopilotRunState,
  type AutopilotSnapshot,
  type DesignModeCapture,
  type RunDiffSnapshot,
  type ShipRunInput,
} from "../../../shared/autopilot-contracts";
import type { HostSnapshot, Language, TaskRecord } from "../../../shared/contracts";
import { agentBackendLabel } from "../../../shared/execution-contracts";
import { activeLanguage, localeTag } from "../locale";
import {
  copyTextToClipboard,
  createAutopilotClient,
  type AutopilotClient,
  type RunTerminalCommandInfo,
} from "./autopilot-client";
import { AutopilotTaskDialog, type TaskDialogMode } from "./AutopilotTaskDialog";
import { DiffReviewPane } from "./DiffReviewPane";
import { EmbeddedBrowserPane, type BrowserCommandOutcome } from "./EmbeddedBrowserPane";
import { ProjectSettingsModal, type ProjectSettingsTab } from "./ProjectSettingsModal";
import { shownOnScreen } from "../activity/terminal-exposure";
import { BACKGROUND_STATES, INBOX_STATES, summarizeRuns } from "./summary";
import { useBrowserCommands } from "./use-browser-commands";
import "./autopilot.css";

export interface AutopilotSidebarRun {
  id: string;
  title: string;
  state: AutopilotRunState;
  stateLabel: string;
  tone: string;
  unread?: boolean;
  projectName?: string;
}

export interface AutopilotWorkspaceProps {
  active?: boolean;
  covered?: boolean;
  sidebarToggle?: ReactNode;
  hosts: HostSnapshot[];
  tasks: TaskRecord[];
  language?: Language;
  focusRunId?: string;
  onFocusHandled?: () => void;
  createTaskRequest?: number;
  onCreateTaskHandled?: () => void;
  onRunsChange?: (runs: AutopilotSidebarRun[], selectedRunId?: string) => void;
  onSummaryChange?: (summary: {
    unreadInbox: number;
    running: number;
    waitingAction: number;
  }) => void;
  onSummaryReady?: (ready: boolean) => void;
  browserCommands?: ReturnType<typeof useBrowserCommands>;
  onOpenTerminalPath?: (input: { hostId?: string; cwd: string; command?: string }) => void;
  client?: AutopilotClient;
}

type WorkbenchTab = "overview" | "diff" | "browser" | "terminal";
type RunDiffState = {
  runId: string;
  diff?: RunDiffSnapshot;
  loading: boolean;
  error?: string;
};
type ShipAction = ShipRunInput["action"];

const SIDEBAR_HISTORY_LIMIT = 8;

const SHIP_BLOCKED_RUNNING_STATES: readonly AutopilotRunState[] = [
  "queued",
  "preparing",
  "running",
  "verifying",
  "cross_reviewing",
  "waiting_approval",
  "waiting_decision",
];

function getShipRunningTooltip(en: boolean): string {
  return en
    ? "Task is still running. Wait for it to finish or pause it before shipping."
    : "任务仍在运行，请先等待完成或暂停后再交付";
}

const EMPTY_SNAPSHOT: AutopilotSnapshot = {
  projects: [],
  forges: [],
  loops: [],
  runs: [],
  openDecisions: [],
  openApprovals: [],
  settings: defaultAutopilotSettings,
  backends: [],
};

function posixQuote(value: string): string {
  return `'${value.replace(/'/gu, `'\\''`)}'`;
}

export function buildNativeResumeCommand(
  backend: string,
  sessionId: string | undefined,
): string | undefined {
  if (!sessionId || !sessionId.trim()) return undefined;
  const quoted = posixQuote(sessionId.trim());
  if (backend === "codex") return `codex resume ${quoted}`;
  if (backend === "claude") return `claude --resume ${quoted}`;
  return undefined;
}

export function runStateLabel(state: AutopilotRunState, language?: Language): string {
  const en = activeLanguage(language) === "en";
  switch (state) {
    case "queued":
      return en ? "Queued" : "排队中";
    case "preparing":
      return en ? "Preparing Worktree" : "准备 Worktree";
    case "running":
      return en ? "Running" : "执行中";
    case "verifying":
      return en ? "Verifying" : "独立验收中";
    case "cross_reviewing":
      return en ? "Cross-Reviewing" : "交叉复审中";
    case "waiting_decision":
      return en ? "Needs Decision" : "等待决策";
    case "waiting_approval":
      return en ? "Needs Approval" : "等待审批";
    case "rate_limited":
      return en ? "Rate Limited" : "额度受限";
    case "paused":
      return en ? "Paused" : "已暂停";
    case "inbox_ready":
      return en ? "Ready for Review" : "待 Review";
    case "silent_done":
      return en ? "Silent Done" : "静默完成";
    case "merged":
      return en ? "Merged" : "已合并";
    case "pr_opened":
      return en ? "PR/MR Opened" : "已创建 PR/MR";
    case "discarded":
      return en ? "Discarded" : "已丢弃";
    case "failed":
      return en ? "Failed" : "失败";
    case "cancelled":
      return en ? "Cancelled" : "已取消";
  }
}

export function runStateTone(state: AutopilotRunState): string {
  switch (state) {
    case "inbox_ready":
    case "merged":
    case "pr_opened":
      return "ok";
    case "waiting_decision":
    case "waiting_approval":
    case "rate_limited":
    case "paused":
      return "warn";
    case "failed":
      return "danger";
    case "running":
    case "verifying":
    case "cross_reviewing":
    case "preparing":
    case "queued":
      return "active";
    default:
      return "muted";
  }
}

function formatTime(iso?: string, language?: Language): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString(localeTag(language), {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function AutopilotWorkspace({
  active = true,
  covered = false,
  sidebarToggle,
  hosts,
  tasks,
  language,
  focusRunId,
  onFocusHandled,
  createTaskRequest = 0,
  onCreateTaskHandled,
  onRunsChange,
  onSummaryChange,
  onSummaryReady,
  browserCommands,
  onOpenTerminalPath,
  client: providedClient,
}: AutopilotWorkspaceProps) {
  const resolvedLanguage = activeLanguage(language);
  const en = resolvedLanguage === "en";
  const shipRunningTooltip = getShipRunningTooltip(en);
  const defaultClientRef = useRef<AutopilotClient | null>(null);
  const client = useMemo(() => {
    if (providedClient) return providedClient;
    if (!defaultClientRef.current) {
      defaultClientRef.current = createAutopilotClient();
    }
    return defaultClientRef.current;
  }, [providedClient]);

  const [snapshot, setSnapshot] = useState<AutopilotSnapshot>(EMPTY_SNAPSHOT);
  const [snapshotSettled, setSnapshotSettled] = useState(false);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [runDetail, setDetail] = useState<AutopilotRunDetail | null>(null);
  const [runDiff, setRunDiff] = useState<RunDiffState>();
  const [sendingBatch, setSendingBatch] = useState(false);
  const [terminalInfo, setTerminalInfo] = useState<RunTerminalCommandInfo | null>(null);
  const [workbenchTab, setWorkbenchTab] = useState<WorkbenchTab>("overview");
  const [projectFilterId, setProjectFilterId] = useState<string | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const [statusBanner, setStatusBanner] = useState<{ kind: "ok" | "error"; text: string } | null>(
    null,
  );
  const [copiedNotice, setCopiedNotice] = useState<string | null>(null);

  // Dialog states
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<ProjectSettingsTab>("projects");
  const [taskDialogOpen, setTaskDialogOpen] = useState(false);
  const [taskDialogMode, setTaskDialogMode] = useState<TaskDialogMode>("create");
  const lastCreateTaskRequest = useRef(0);

  // Interactive workbench states
  const [customAnswers, setCustomAnswers] = useState<Record<string, string>>({});
  const [followUpText, setFollowUpText] = useState("");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const localCommands = useBrowserCommands(browserCommands ? undefined : client);
  const { command: pendingBrowserCommand, reply } = browserCommands ?? localCommands;

  // Ship confirmation popover state
  const [shipPopover, setShipPopover] = useState<{
    action: ShipAction;
    commitMessage: string;
    prTitle: string;
    prBody: string;
    targetBranch: string;
    cleanWorktree: boolean;
  } | null>(null);

  const selectedRunIdRef = useRef<string | null>(selectedRunId);
  selectedRunIdRef.current = selectedRunId;
  const diffRequestIdRef = useRef(0);
  const detailRequest = useRef(0);
  const snapshotRequest = useRef(0);
  const overview = useRef<HTMLDivElement>(null);
  const markingRead = useRef(new Set<string>());
  const acknowledged = useRef(new Set<string>());

  const detail = runDetail?.run.id === selectedRunId ? runDetail : null;
  const selectedDiff = runDiff?.runId === selectedRunId ? runDiff : undefined;

  const projectById = useMemo(() => {
    const map = new Map<string, AutopilotProject>();
    for (const p of snapshot.projects) map.set(p.id, p);
    return map;
  }, [snapshot.projects]);

  const hostById = useMemo(() => {
    const map = new Map<string, HostSnapshot>();
    for (const h of hosts) map.set(h.host.id, h);
    return map;
  }, [hosts]);

  const loadRunDetail = useCallback(
    async (runId: string): Promise<void> => {
      if (selectedRunIdRef.current !== runId) return;
      const request = ++detailRequest.current;
      try {
        const nextDetail = await client.runDetail(runId);
        if (selectedRunIdRef.current === runId && request === detailRequest.current) {
          setDetail(nextDetail);
        }
      } catch (err) {
        if (selectedRunIdRef.current === runId && request === detailRequest.current) {
          setStatusBanner({
            kind: "error",
            text: err instanceof Error ? err.message : String(err),
          });
        }
      }
    },
    [client],
  );

  const loadRunDiff = useCallback(
    async (runId: string): Promise<void> => {
      const requestId = ++diffRequestIdRef.current;
      const isCurrentRequest = () =>
        selectedRunIdRef.current === runId && diffRequestIdRef.current === requestId;
      setRunDiff((prev) => ({
        runId,
        diff: prev?.runId === runId ? prev.diff : undefined,
        loading: true,
      }));
      try {
        const nextDiff = await client.runDiff(runId);
        if (isCurrentRequest()) {
          setRunDiff({ runId, diff: nextDiff, loading: false });
        }
      } catch (err) {
        if (isCurrentRequest()) {
          setRunDiff({
            runId,
            loading: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    },
    [client],
  );

  const loadTerminalInfo = useCallback(
    async (run: AutopilotRun, project: AutopilotProject | undefined): Promise<void> => {
      try {
        const info = await client.runTerminalCommand(run.id);
        if (selectedRunIdRef.current === run.id) {
          setTerminalInfo(info);
        }
      } catch {
        if (selectedRunIdRef.current === run.id) {
          setTerminalInfo({
            cwd: run.worktree?.workPath ?? project?.path ?? "",
            hostId: project?.location.kind === "ssh" ? project.location.hostId : undefined,
            branch: run.worktree?.branch,
            sessionId: run.sessionId,
            resumeCommand: buildNativeResumeCommand(run.backend, run.sessionId),
          });
        }
      }
    },
    [client],
  );

  const refreshSnapshot = useCallback(async (): Promise<void> => {
    const request = ++snapshotRequest.current;
    try {
      const next = await client.snapshot();
      if (request !== snapshotRequest.current || !next || !Array.isArray(next.runs)) return;
      // A snapshot requested before runMarkRead settled may still contain the old
      // unread flag. Keep receipts only until the server catches up or the revision changes.
      if (acknowledged.current.size) {
        const stale = new Set<string>();
        const runs = next.runs.map((run) => {
          if (!run.unread) return run;
          const key = `${run.id}:${run.updatedAt}`;
          if (!acknowledged.current.has(key)) return run;
          stale.add(key);
          return { ...run, unread: false };
        });
        acknowledged.current = stale;
        setSnapshot({ ...next, runs });
      } else setSnapshot(next);
      setSelectedRunId((prev) => {
        if (prev && next.runs.some((r) => r.id === prev)) return prev;
        const firstInbox = next.runs.find((r) => INBOX_STATES.includes(r.state));
        const firstActive = next.runs.find((r) => BACKGROUND_STATES.includes(r.state));
        return firstInbox?.id ?? firstActive?.id ?? next.runs[0]?.id ?? null;
      });
    } catch (err) {
      if (request !== snapshotRequest.current) return;
      setStatusBanner({
        kind: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (request === snapshotRequest.current) setSnapshotSettled(true);
    }
  }, [client]);

  useEffect(() => {
    void refreshSnapshot();
  }, [refreshSnapshot]);

  const activeAutopilotRef = useRef(active);
  activeAutopilotRef.current = active;

  useEffect(() => {
    const unsubChanged = client.onAutopilotChanged((event) => {
      void refreshSnapshot();
      const current = selectedRunIdRef.current;
      if (activeAutopilotRef.current && current && (!event.runIds || event.runIds.includes(current))) {
        void loadRunDetail(current);
      }
    });
    const unsubFocus = client.onAutopilotFocus((runId) => {
      setSelectedRunId(runId);
      setWorkbenchTab("overview");
    });
    return () => {
      unsubChanged();
      unsubFocus();
    };
  }, [client, loadRunDetail, refreshSnapshot]);

  useEffect(() => {
    if (!focusRunId) return;
    setSelectedRunId(focusRunId);
    setWorkbenchTab("overview");
    onFocusHandled?.();
  }, [focusRunId, onFocusHandled]);

  useEffect(() => {
    if (lastCreateTaskRequest.current === createTaskRequest) return;
    lastCreateTaskRequest.current = createTaskRequest;
    if (createTaskRequest > 0) {
      setTaskDialogMode("create");
      setTaskDialogOpen(true);
      onCreateTaskHandled?.();
    }
  }, [createTaskRequest, onCreateTaskHandled]);

  // Report summary badges to parent navigation rail.
  const summaryReady = snapshot !== EMPTY_SNAPSHOT;
  useEffect(() => {
    if (!summaryReady || !onSummaryReady) return;
    onSummaryReady(true);
    return () => onSummaryReady(false);
  }, [onSummaryReady, summaryReady]);
  useEffect(() => {
    if (summaryReady) onSummaryChange?.(summarizeRuns(snapshot.runs));
  }, [onSummaryChange, snapshot.runs, summaryReady]);

  // Select only the queue head. A cold snapshot can take longer than the lazy
  // import, and the next request may belong to a different run.
  useEffect(() => {
    if (!pendingBrowserCommand) return;
    setSelectedRunId(pendingBrowserCommand.runId);
    setWorkbenchTab("browser");
  }, [pendingBrowserCommand, snapshotSettled]);

  const selectedRun = useMemo(() => {
    if (!selectedRunId) return null;
    return (
      detail?.run ??
      snapshot.runs.find((r) => r.id === selectedRunId) ??
      null
    );
  }, [detail, selectedRunId, snapshot.runs]);

  const selectedProject = selectedRun ? projectById.get(selectedRun.projectId) : undefined;

  // A new or older run may be absent from the bounded snapshot. Resolve just
  // that run even when the workspace is hidden, without marking it as read.
  const missingBrowserRun = pendingBrowserCommand && !selectedRun
    && pendingBrowserCommand.runId === selectedRunId && snapshotSettled
    ? pendingBrowserCommand : undefined;
  useEffect(() => {
    if (!missingBrowserRun) return;
    let cancelled = false;
    const { runId, requestId } = missingBrowserRun;
    void client.runDetail(runId).then((next) => {
      if (cancelled) return;
      if (next?.run?.id === runId) setDetail(next);
      else reply({ requestId, error: "Autopilot run unavailable" });
    }).catch((error: unknown) => {
      if (!cancelled) reply({ requestId, error: error instanceof Error ? error.message : String(error) });
    });
    return () => { cancelled = true; };
  }, [client, missingBrowserRun, reply]);

  useEffect(() => {
    diffRequestIdRef.current += 1;
    setRunDiff(undefined);
    setDetail(null);
    if (!selectedRunId) {
      setTerminalInfo(null);
      return;
    }
    setShipPopover(null);
  }, [selectedRunId]);

  useEffect(() => {
    if (!active || !selectedRunId) return;
    void loadRunDetail(selectedRunId);
    return () => { detailRequest.current++; };
  }, [active, selectedRunId, loadRunDetail]);

  // Selection is not a read receipt. Wait for the matching revision to be rendered in
  // the overview, with no dialog covering it. An old completion cannot clear newer work.
  const inboxRun = snapshot.runs.find((run) => run.id === selectedRunId);
  const unreadRevision = inboxRun?.unread ? inboxRun.updatedAt : undefined;
  useEffect(() => {
    const node = overview.current;
    if (!active || covered || !node || !selectedRunId || !unreadRevision || detail?.run.updatedAt !== unreadRevision
      || workbenchTab !== "overview" || settingsOpen || taskDialogOpen || shipPopover || createTaskRequest
      || (focusRunId && focusRunId !== selectedRunId)) return;
    const key = `${selectedRunId}:${unreadRevision}`;
    let disposed = false;
    let intersecting = typeof IntersectionObserver === "undefined";
    let windowFocused = document.hasFocus();
    const acknowledge = () => {
      if (disposed || !intersecting || !windowFocused || document.visibilityState !== "visible"
        || !activeAutopilotRef.current || selectedRunIdRef.current !== selectedRunId
        || markingRead.current.has(key) || acknowledged.current.has(key) || !shownOnScreen(node)
        || [...document.querySelectorAll("[aria-modal='true'], .dialog-backdrop")].some(shownOnScreen)) return;
      markingRead.current.add(key);
      void client.runMarkRead(selectedRunId).then(() => {
        acknowledged.current.add(key);
        setSnapshot((prev) => ({
          ...prev,
          runs: prev.runs.map((run) => run.id === selectedRunId && run.updatedAt === unreadRevision
            ? { ...run, unread: false } : run),
        }));
      }).catch(() => undefined).finally(() => markingRead.current.delete(key));
    };
    const focus = () => { windowFocused = true; acknowledge(); };
    const blur = () => { windowFocused = false; };
    const observer = typeof IntersectionObserver === "undefined" ? undefined : new IntersectionObserver(([entry]) => {
      intersecting = Boolean(entry?.isIntersecting && entry.intersectionRatio > 0);
      acknowledge();
    });
    observer?.observe(node);
    window.addEventListener("focus", focus);
    window.addEventListener("blur", blur);
    document.addEventListener("visibilitychange", acknowledge);
    acknowledge();
    return () => {
      disposed = true;
      observer?.disconnect();
      window.removeEventListener("focus", focus);
      window.removeEventListener("blur", blur);
      document.removeEventListener("visibilitychange", acknowledge);
    };
  }, [active, client, covered, createTaskRequest, detail?.run.updatedAt, focusRunId, selectedRunId, settingsOpen,
    shipPopover, taskDialogOpen, unreadRevision, workbenchTab]);

  useEffect(() => {
    if (!active || !selectedRunId) return;
    if (workbenchTab === "diff") {
      void loadRunDiff(selectedRunId);
    } else if (workbenchTab === "terminal" && selectedRun) {
      void loadTerminalInfo(selectedRun, selectedProject);
    }
  }, [active, workbenchTab, selectedRunId, selectedRun, selectedProject, loadRunDiff, loadTerminalInfo]);

  const runGroups = useMemo(
    () => ({
      inboxRuns: snapshot.runs.filter((run) => INBOX_STATES.includes(run.state)),
      backgroundRuns: snapshot.runs.filter((run) => BACKGROUND_STATES.includes(run.state)),
      historyRuns: snapshot.runs.filter((run) => terminalAutopilotStates.includes(run.state)),
    }),
    [snapshot.runs],
  );

  useEffect(() => {
    if (!onRunsChange) return;
    // Snapshots are newest first. The sidebar spans all projects, even when the workbench is filtered.
    const recent = runGroups.historyRuns.filter((run) => run.state !== "discarded").slice(0, SIDEBAR_HISTORY_LIMIT);
    const runs = [...runGroups.inboxRuns, ...runGroups.backgroundRuns, ...recent];
    onRunsChange(
      runs.map((run) => ({
        id: run.id,
        title: run.title,
        state: run.state,
        stateLabel: runStateLabel(run.state, resolvedLanguage),
        tone: runStateTone(run.state),
        unread: run.unread,
        projectName: projectById.get(run.projectId)?.name,
      })),
      selectedRunId ?? undefined,
    );
  }, [onRunsChange, projectById, resolvedLanguage, runGroups, selectedRunId]);

  const { inboxRuns, backgroundRuns, historyRuns } = useMemo(() => {
    if (!projectFilterId) return runGroups;
    const inProject = (run: AutopilotRun) => run.projectId === projectFilterId;
    return {
      inboxRuns: runGroups.inboxRuns.filter(inProject),
      backgroundRuns: runGroups.backgroundRuns.filter(inProject),
      historyRuns: runGroups.historyRuns.filter(inProject),
    };
  }, [runGroups, projectFilterId]);

  const unreadInboxCount = useMemo(
    () => inboxRuns.filter((r) => r.unread).length,
    [inboxRuns],
  );

  const draftCommentsCount = useMemo(
    () => (detail?.comments ?? []).filter((c) => c.status === "draft").length,
    [detail?.comments],
  );

  const openDecisions = useMemo(
    () => (detail?.decisions ?? []).filter((d) => d.status === "open"),
    [detail?.decisions],
  );

  const openApprovals = useMemo(
    () => (detail?.approvals ?? []).filter((a) => a.status === "open"),
    [detail?.approvals],
  );

  const withBannerError = async (key: string, fn: () => Promise<void>): Promise<void> => {
    setBusyAction(key);
    setStatusBanner(null);
    try {
      await fn();
    } catch (err) {
      setStatusBanner({
        kind: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleLoop = async (loop: AutopilotLoop): Promise<void> => {
    await withBannerError(`loop-toggle-${loop.id}`, async () => {
      await client.loopSave({
        id: loop.id,
        projectId: loop.projectId,
        name: loop.name,
        runKind: loop.runKind,
        triggerKind: loop.triggerKind,
        enabled: !loop.enabled,
        prompt: loop.prompt,
        readOnly: loop.readOnly,
        backend: loop.backend,
        model: loop.model,
        effort: loop.effort,
        intervalMinutes: loop.intervalMinutes,
        dailyTime: loop.dailyTime,
        watcher: loop.watcher,
        verifyCommands: loop.verifyCommands,
        crossReviewEnabled: loop.crossReviewEnabled,
      });
      await refreshSnapshot();
    });
  };

  const handleRunLoopNow = async (loop: AutopilotLoop): Promise<void> => {
    await withBannerError(`loop-run-${loop.id}`, async () => {
      const created = await client.loopRunNow(loop.id);
      await refreshSnapshot();
      if (created) {
        setSelectedRunId(created.id);
        setWorkbenchTab("overview");
        setStatusBanner({
          kind: "ok",
          text: en ? `Started loop task: ${created.title}` : `已启动循环任务：${created.title}`,
        });
      } else {
        setStatusBanner({
          kind: "ok",
          text: en
            ? `Probed "${loop.name}": no pending changes`
            : `已执行「${loop.name}」探测，当前无待处理变更`,
        });
      }
    });
  };

  const handleAnswerDecision = async (decisionId: string, answer: string): Promise<void> => {
    const trimmed = answer.trim();
    if (!trimmed) return;
    await withBannerError(`decision-${decisionId}`, async () => {
      await client.decisionAnswer({ decisionId, answer: trimmed });
      setCustomAnswers((prev) => ({ ...prev, [decisionId]: "" }));
      if (selectedRunId) await loadRunDetail(selectedRunId);
      await refreshSnapshot();
    });
  };

  const handleDecideApproval = async (
    approvalId: string,
    decision: "approved" | "denied",
  ): Promise<void> => {
    await withBannerError(`approval-${approvalId}`, async () => {
      await client.approvalDecide({ approvalId, decision });
      if (selectedRunId) await loadRunDetail(selectedRunId);
      await refreshSnapshot();
    });
  };

  const handleFollowUp = async (): Promise<void> => {
    if (!selectedRun || !followUpText.trim()) return;
    await withBannerError("follow-up", async () => {
      await client.runFollowUp({ runId: selectedRun.id, prompt: followUpText.trim() });
      setFollowUpText("");
      await loadRunDetail(selectedRun.id);
      await refreshSnapshot();
    });
  };

  const handleAddComment = async (input: {
    filePath: string;
    line: number;
    side: "old" | "new";
    body: string;
  }): Promise<void> => {
    if (!selectedRun) return;
    const added = await client.commentAdd({ runId: selectedRun.id, ...input });
    setDetail((prev) =>
      prev && prev.run.id === selectedRun.id
        ? { ...prev, comments: [...prev.comments, added] }
        : prev,
    );
  };

  const handleDeleteComment = async (commentId: string): Promise<void> => {
    if (!selectedRun) return;
    await client.commentDelete({ runId: selectedRun.id, commentId });
    setDetail((prev) =>
      prev && prev.run.id === selectedRun.id
        ? { ...prev, comments: prev.comments.filter((c) => c.id !== commentId) }
        : prev,
    );
  };

  const handleSendCommentBatch = async (): Promise<void> => {
    if (!selectedRun) return;
    setSendingBatch(true);
    setStatusBanner(null);
    try {
      await client.commentSendBatch({ runId: selectedRun.id });
      await loadRunDetail(selectedRun.id);
      await refreshSnapshot();
      setStatusBanner({
        kind: "ok",
        text: en
          ? "Sent inline comments to Agent for revision and re-verification"
          : "已将行内批注打包发送给 Agent 重修并自动重新验收",
      });
    } catch (err) {
      setStatusBanner({
        kind: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSendingBatch(false);
    }
  };

  const handleBrowserSendCapture = async (
    capture: DesignModeCapture,
    note: string,
  ): Promise<void> => {
    if (!selectedRun) return;
    await withBannerError("browser-capture", async () => {
      await client.browserSendCapture({
        runId: selectedRun.id,
        capture,
        note: note || undefined,
      });
      await loadRunDetail(selectedRun.id);
      await refreshSnapshot();
      setStatusBanner({
        kind: "ok",
        text: en
          ? `Sent Design Mode context for ${capture.selector} to Agent`
          : `已将 ${capture.selector} 的 Design Mode 上下文发送给 Agent`,
      });
    });
  };

  const handleBrowserCommandResult = useCallback(
    (outcome: BrowserCommandOutcome): void => {
      reply({
        requestId: outcome.requestId,
        ...(outcome.ok
          ? { result: outcome.result }
          : { error: outcome.error ?? (en ? "Browser command failed" : "浏览器命令执行失败") }),
      });
    },
    [reply, en],
  );

  const isShipBlockedWhileRunning = Boolean(
    selectedRun && SHIP_BLOCKED_RUNNING_STATES.includes(selectedRun.state),
  );

  useEffect(() => {
    if (isShipBlockedWhileRunning) {
      setShipPopover(null);
    }
  }, [isShipBlockedWhileRunning]);

  const openShipConfirmation = (action: ShipAction): void => {
    if (!selectedRun || isShipBlockedWhileRunning) return;
    const defaultMsg = selectedRun.title || `autopilot: ${selectedRun.kind}`;
    setShipPopover({
      action,
      commitMessage: defaultMsg,
      prTitle: defaultMsg,
      prBody: selectedRun.summary ?? "",
      targetBranch: selectedProject?.baseBranch ?? "main",
      cleanWorktree: action === "discard" || action === "merge",
    });
  };

  const handleConfirmShip = async (): Promise<void> => {
    if (!selectedRun || !shipPopover) return;
    await withBannerError(`ship-${shipPopover.action}`, async () => {
      const result = await client.runShip({
        runId: selectedRun.id,
        action: shipPopover.action,
        commitMessage: shipPopover.commitMessage.trim() || undefined,
        prTitle: shipPopover.prTitle.trim() || undefined,
        prBody: shipPopover.prBody.trim() || undefined,
        targetBranch: shipPopover.targetBranch.trim() || undefined,
        cleanWorktree: shipPopover.cleanWorktree,
      });
      setShipPopover(null);
      setStatusBanner({
        kind: result.ok ? "ok" : "error",
        text: result.url ? `${result.message} · ${result.url}` : result.message,
      });
      await loadRunDetail(selectedRun.id);
      await refreshSnapshot();
    });
  };

  const handleCopy = async (label: string, text: string): Promise<void> => {
    const ok = await copyTextToClipboard(text);
    setCopiedNotice(
      en ? (ok ? `Copied ${label}` : `Failed to copy ${label}`) : ok ? `已复制${label}` : `复制${label}失败`,
    );
    setTimeout(() => setCopiedNotice(null), 2000);
  };

  const locationBadgeText = (project: AutopilotProject | undefined): string => {
    if (!project) return "Unknown";
    if (project.location.kind === "local") return "Local";
    const host = hostById.get(project.location.hostId);
    return host ? `SSH: ${host.host.displayName}` : `SSH: ${project.location.hostId}`;
  };

  const isSelectedActive = selectedRun
    ? activeAutopilotStates.includes(selectedRun.state)
    : false;
  const canPause =
    selectedRun &&
    (selectedRun.state === "queued" ||
      selectedRun.state === "running" ||
      selectedRun.state === "verifying" ||
      selectedRun.state === "cross_reviewing");
  const canResume =
    selectedRun &&
    (selectedRun.state === "paused" || selectedRun.state === "rate_limited");
  const showShipBar = Boolean(
    selectedRun &&
      !selectedRun.readOnly &&
      (selectedRun.worktree || selectedRun.state === "inbox_ready"),
  );

  const effectiveWorkPath =
    terminalInfo?.cwd || selectedRun?.worktree?.workPath || selectedProject?.path || "";
  const effectiveResumeCommand =
    terminalInfo?.resumeCommand ||
    (selectedRun ? buildNativeResumeCommand(selectedRun.backend, selectedRun.sessionId) : undefined);
  const effectiveHostId =
    terminalInfo?.hostId ??
    (selectedProject?.location.kind === "ssh" ? selectedProject.location.hostId : undefined);

  const renderRunItem = (run: AutopilotRun) => {
    const proj = projectById.get(run.projectId);
    const isSelected = run.id === selectedRunId;
    return (
      <button
        key={run.id}
        type="button"
        className={`ap-run-item ${isSelected ? "is-selected" : ""}`}
        onClick={() => setSelectedRunId(run.id)}
      >
        <div className="ap-run-item__top">
          <span className="ap-run-item__title">
            {run.unread && <span className="ap-unread-dot" aria-label={en ? "Unread" : "未读"} />}
            {run.title}
          </span>
          <span className={`ap-state-pill ap-state-pill--${runStateTone(run.state)}`}>
            {runStateLabel(run.state, resolvedLanguage)}
          </span>
        </div>
        <div className="ap-run-item__meta">
          <span>{proj?.name ?? run.projectId}</span>
          <span>·</span>
          <span>{agentBackendLabel(run.backend)}</span>
          {run.rounds > 0 && (
            <>
              <span>·</span>
              <span>
                R{run.rounds}/{run.maxRounds}
              </span>
            </>
          )}
        </div>
      </button>
    );
  };

  return (
    <div
      className="ap-workspace"
      hidden={!active}
      data-testid="autopilot-workspace"
    >
      <aside className="ap-rail" aria-label={en ? "Autopilot Navigation" : "Autopilot 导航栏"}>
        <div className="ap-rail__header">
          <div className="ap-rail__brand">
            {sidebarToggle ? <div className="ap-rail__sidebar-toggle">{sidebarToggle}</div> : null}
            <h1 className="ap-rail__title">Autopilot</h1>
            <span className="ap-pill ap-pill--mono">v0.9</span>
          </div>
          <div className="ap-rail__header-actions">
            <button
              type="button"
              className="ap-btn ap-btn--primary ap-btn--sm"
              onClick={() => {
                setTaskDialogMode("create");
                setTaskDialogOpen(true);
              }}
            >
              {en ? "+ New Task" : "+ 新建任务"}
            </button>
            {tasks.length > 0 && (
              <button
                type="button"
                className="ap-btn ap-btn--ghost ap-btn--sm"
                onClick={() => {
                  setTaskDialogMode("dispatch");
                  setTaskDialogOpen(true);
                }}
              >
                {en ? "From Board" : "看板派发"}
              </button>
            )}
            <button
              type="button"
              className="ap-btn ap-btn--ghost ap-btn--sm"
              onClick={() => {
                setSettingsTab("projects");
                setSettingsOpen(true);
              }}
            >
              {en ? "Settings / Forge" : "配置/Forge"}
            </button>
          </div>
        </div>

        <div className="ap-rail__scroll">
          {/* Section 1: Review Inbox */}
          <section className="ap-rail-section" aria-label={en ? "Review Inbox" : "Review 收件箱"}>
            <div className="ap-rail-section__head">
              <span>{en ? "Review Inbox" : "Review 收件箱"}</span>
              {unreadInboxCount > 0 && (
                <span className="ap-badge ap-badge--accent" data-testid="inbox-unread-badge">
                  {unreadInboxCount}
                </span>
              )}
            </div>
            {inboxRuns.length === 0 ? (
              <div className="ap-rail-empty">
                {en ? "No items awaiting review" : "暂无待处理任务"}
              </div>
            ) : (
              <div className="ap-run-list">{inboxRuns.map(renderRunItem)}</div>
            )}
          </section>

          {/* Section 2: Running in Background */}
          <section
            className="ap-rail-section"
            aria-label={en ? "Running in Background" : "后台运行中"}
          >
            <div className="ap-rail-section__head">
              <span>{en ? "Running in Background" : "后台运行中"}</span>
              {backgroundRuns.length > 0 && (
                <span className="ap-badge">{backgroundRuns.length}</span>
              )}
            </div>
            {backgroundRuns.length === 0 ? (
              <div className="ap-rail-empty">
                {en ? "No active background runs" : "当前无运行中任务"}
              </div>
            ) : (
              <div className="ap-run-list">{backgroundRuns.map(renderRunItem)}</div>
            )}
          </section>

          {/* Section 3: Loops & Watchers */}
          <section
            className="ap-rail-section"
            aria-label={en ? "Loops & Watchers" : "自治循环 & Watcher"}
          >
            <div className="ap-rail-section__head">
              <span>{en ? "Loops & Watchers" : "自治循环 & Watcher"}</span>
              <button
                type="button"
                className="ap-btn ap-btn--text"
                onClick={() => {
                  setSettingsTab("loops");
                  setSettingsOpen(true);
                }}
              >
                {en ? "Manage" : "管理"}
              </button>
            </div>
            {snapshot.loops.length === 0 ? (
              <div className="ap-rail-empty">
                {en ? "No loops or watchers configured" : "尚未配置循环或 Watcher"}
              </div>
            ) : (
              <div className="ap-loop-list">
                {snapshot.loops.map((loop) => (
                  <div key={loop.id} className="ap-loop-item">
                    <label
                      className="ap-switch"
                      title={
                        loop.enabled
                          ? en
                            ? "Click to disable"
                            : "点击停用"
                          : en
                            ? "Click to enable"
                            : "点击启用"
                      }
                    >
                      <input
                        type="checkbox"
                        aria-label={en ? `Toggle loop ${loop.name}` : `切换循环 ${loop.name}`}
                        checked={loop.enabled}
                        disabled={busyAction === `loop-toggle-${loop.id}`}
                        onChange={() => void handleToggleLoop(loop)}
                      />
                      <span className="ap-loop-item__name">{loop.name}</span>
                    </label>
                    <button
                      type="button"
                      className="ap-btn ap-btn--ghost ap-btn--xs"
                      disabled={busyAction === `loop-run-${loop.id}`}
                      onClick={() => void handleRunLoopNow(loop)}
                    >
                      {en ? "▶ Run Now" : "▶ 立即运行"}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Section 4: Projects & History */}
          <section className="ap-rail-section" aria-label={en ? "Projects" : "项目列表"}>
            <div className="ap-rail-section__head">
              <span>{en ? "Projects" : "项目列表"}</span>
              {projectFilterId && (
                <button
                  type="button"
                  className="ap-btn ap-btn--text"
                  onClick={() => setProjectFilterId(null)}
                >
                  {en ? "Show All" : "显示全部"}
                </button>
              )}
            </div>
            {snapshot.projects.length === 0 ? (
              <div className="ap-rail-empty">
                {en ? "Add a local or SSH project first" : "请先添加本地或 SSH 项目"}
              </div>
            ) : (
              <div className="ap-project-list">
                {snapshot.projects.map((project) => {
                  const selected = projectFilterId === project.id;
                  return (
                    <button
                      key={project.id}
                      type="button"
                      className={`ap-project-item ${selected ? "is-selected" : ""}`}
                      onClick={() =>
                        setProjectFilterId((prev) => (prev === project.id ? null : project.id))
                      }
                    >
                      <span className="ap-project-item__name">{project.name}</span>
                      <span className="ap-project-item__badges">
                        <span className="ap-pill">
                          {project.location.kind === "local" ? "Local" : "SSH"}
                        </span>
                        {project.forge && (
                          <span className="ap-pill">
                            {project.forge.kind === "github" ? "GitHub" : "GitLab"}
                          </span>
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}

            <div className="ap-history-block">
              <button
                type="button"
                className="ap-btn ap-btn--text ap-history-toggle"
                aria-expanded={showHistory}
                onClick={() => setShowHistory((prev) => !prev)}
              >
                {showHistory ? "▾" : "▸"} {en ? "History" : "历史记录"} ({historyRuns.length})
              </button>
              {showHistory && (
                <div className="ap-run-list">
                  {historyRuns.length === 0 ? (
                    <div className="ap-rail-empty">{en ? "No past runs" : "暂无历史任务"}</div>
                  ) : (
                    historyRuns.map(renderRunItem)
                  )}
                </div>
              )}
            </div>
          </section>
        </div>
      </aside>

      <main className="ap-workbench" aria-label={en ? "Autopilot Workbench" : "Autopilot 任务工作台"}>
        {statusBanner && (
          <div
            className={`ap-banner ${
              statusBanner.kind === "error" ? "ap-banner--danger" : "ap-banner--ok"
            }`}
            role="status"
          >
            <span>{statusBanner.text}</span>
            <button
              type="button"
              className="ap-btn ap-btn--text"
              onClick={() => setStatusBanner(null)}
            >
              {en ? "Close" : "关闭"}
            </button>
          </div>
        )}

        {!selectedRun ? (
          <div className="ap-empty-workbench">
            <h2>ELO Autopilot IDE</h2>
            <p>
              {en
                ? "Autonomously run development, code audits, CI fixes, and cross-reviews in isolated worktrees or SSH directories, then deliver finished results from the Review Inbox."
                : "在隔离的 Worktree 或 SSH 构建目录中自主推进开发、巡检、CI 修复与交叉复审，完成后进入 Review 收件箱等待人工一键交付。"}
            </p>
            <div className="ap-empty-workbench__actions">
              <button
                type="button"
                className="ap-btn ap-btn--primary"
                onClick={() => {
                  setTaskDialogMode("create");
                  setTaskDialogOpen(true);
                }}
              >
                {en ? "+ New Autopilot Task" : "+ 新建自治任务"}
              </button>
              <button
                type="button"
                className="ap-btn ap-btn--ghost"
                onClick={() => {
                  setSettingsTab("projects");
                  setSettingsOpen(true);
                }}
              >
                {en ? "Configure Projects / Git Forge" : "配置项目 / Git Forge"}
              </button>
            </div>
          </div>
        ) : (
          <>
            <header className="ap-run-header">
              <div className="ap-run-header__main">
                <div className="ap-run-header__title-row">
                  <h2 className="ap-run-header__title">{selectedRun.title}</h2>
                  <span
                    className={`ap-state-pill ap-state-pill--${runStateTone(selectedRun.state)}`}
                  >
                    {runStateLabel(selectedRun.state, resolvedLanguage)}
                  </span>
                  {selectedRun.readOnly && (
                    <span className="ap-pill">{en ? "Read-Only Sandbox" : "只读沙盒"}</span>
                  )}
                </div>
                <div className="ap-run-header__meta">
                  <span className="ap-pill">
                    {selectedProject?.name ?? selectedRun.projectId} ·{" "}
                    {locationBadgeText(selectedProject)}
                  </span>
                  {selectedRun.worktree?.branch && (
                    <span className="ap-pill ap-pill--mono">
                      ⎇ {selectedRun.worktree.branch}
                    </span>
                  )}
                  <span className="ap-pill">{agentBackendLabel(selectedRun.backend)}</span>
                  <span className="ap-muted">
                    {en
                      ? `Rounds ${selectedRun.rounds}/${selectedRun.maxRounds} · Verify retries ${selectedRun.verifyRetries}/${selectedRun.maxVerifyRetries} · Review retries ${selectedRun.reviewRetries}/${selectedRun.maxReviewRetries}`
                      : `轮次 ${selectedRun.rounds}/${selectedRun.maxRounds} · 验收重试 ${selectedRun.verifyRetries}/${selectedRun.maxVerifyRetries} · 复审重试 ${selectedRun.reviewRetries}/${selectedRun.maxReviewRetries}`}
                  </span>
                  {selectedRun.rateLimitResetsAt && selectedRun.state === "rate_limited" && (
                    <span className="ap-pill ap-pill--warn">
                      {en ? "Resets at " : "预计恢复："}
                      {formatTime(selectedRun.rateLimitResetsAt, resolvedLanguage)}
                    </span>
                  )}
                  {selectedRun.shipUrl && (
                    <a
                      href={selectedRun.shipUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="ap-link"
                    >
                      {en ? "View PR/MR ↗" : "查看 PR/MR ↗"}
                    </a>
                  )}
                </div>
              </div>

              <div className="ap-run-header__controls">
                {canPause && (
                  <button
                    type="button"
                    className="ap-btn ap-btn--ghost ap-btn--sm"
                    disabled={busyAction === "pause"}
                    onClick={() =>
                      void withBannerError("pause", async () => {
                        await client.runPause(selectedRun.id);
                        await loadRunDetail(selectedRun.id);
                        await refreshSnapshot();
                      })
                    }
                  >
                    {en ? "Pause" : "暂停"}
                  </button>
                )}
                {canResume && (
                  <button
                    type="button"
                    className="ap-btn ap-btn--primary ap-btn--sm"
                    disabled={busyAction === "resume"}
                    onClick={() =>
                      void withBannerError("resume", async () => {
                        await client.runResume(selectedRun.id);
                        await loadRunDetail(selectedRun.id);
                        await refreshSnapshot();
                      })
                    }
                  >
                    {en ? "Resume" : "恢复执行"}
                  </button>
                )}
                {isSelectedActive && (
                  <button
                    type="button"
                    className="ap-btn ap-btn--danger ap-btn--sm"
                    disabled={busyAction === "cancel"}
                    onClick={() =>
                      void withBannerError("cancel", async () => {
                        await client.runCancel(selectedRun.id);
                        await loadRunDetail(selectedRun.id);
                        await refreshSnapshot();
                      })
                    }
                  >
                    {en ? "Cancel Task" : "取消任务"}
                  </button>
                )}
              </div>
            </header>

            {showShipBar && (
              <div className="ap-ship-bar" aria-label={en ? "Manual ship controls" : "人工确认交付栏"}>
                <span className="ap-ship-bar__label">{en ? "Ship:" : "人工确认交付："}</span>
                <button
                  type="button"
                  className="ap-btn ap-btn--ghost ap-btn--sm"
                  disabled={isShipBlockedWhileRunning}
                  title={isShipBlockedWhileRunning ? shipRunningTooltip : undefined}
                  onClick={() => openShipConfirmation("commit")}
                >
                  Commit
                </button>
                <button
                  type="button"
                  className="ap-btn ap-btn--primary ap-btn--sm"
                  disabled={isShipBlockedWhileRunning}
                  title={isShipBlockedWhileRunning ? shipRunningTooltip : undefined}
                  onClick={() => openShipConfirmation("create_pr")}
                >
                  {en ? "Create PR/MR" : "创建 PR·MR"}
                </button>
                <button
                  type="button"
                  className="ap-btn ap-btn--ghost ap-btn--sm"
                  disabled={isShipBlockedWhileRunning}
                  title={isShipBlockedWhileRunning ? shipRunningTooltip : undefined}
                  onClick={() => openShipConfirmation("merge")}
                >
                  {en ? "Merge to Base" : "合并回主分支"}
                </button>
                <button
                  type="button"
                  className="ap-btn ap-btn--danger ap-btn--sm"
                  disabled={isShipBlockedWhileRunning}
                  title={isShipBlockedWhileRunning ? shipRunningTooltip : undefined}
                  onClick={() => openShipConfirmation("discard")}
                >
                  {en ? "Discard & Clean Worktree" : "丢弃并清理 Worktree"}
                </button>
                {isShipBlockedWhileRunning && (
                  <span className="ap-muted">{shipRunningTooltip}</span>
                )}

                {shipPopover && (
                  <div
                    className="ap-ship-popover"
                    role="region"
                    aria-label={en ? "Confirm ship options" : "确认交付参数"}
                  >
                    <div className="ap-ship-popover__title">
                      {shipPopover.action === "commit" &&
                        (en ? "Confirm commit to worktree branch" : "确认提交变更到 Worktree 分支")}
                      {shipPopover.action === "create_pr" &&
                        (en ? "Confirm creating GitHub PR / GitLab MR" : "确认创建 GitHub PR / GitLab MR")}
                      {shipPopover.action === "merge" &&
                        (en ? "Confirm merge to target branch" : "确认合并回目标分支")}
                      {shipPopover.action === "discard" &&
                        (en
                          ? "Confirm discarding changes & cleaning worktree"
                          : "确认丢弃改动并清理 Worktree")}
                    </div>

                    {(shipPopover.action === "commit" || shipPopover.action === "merge") && (
                      <label className="ap-field">
                        <span>Commit Message</span>
                        <input
                          className="ap-input"
                          aria-label="Commit Message"
                          value={shipPopover.commitMessage}
                          onChange={(e) =>
                            setShipPopover({ ...shipPopover, commitMessage: e.target.value })
                          }
                        />
                      </label>
                    )}

                    {shipPopover.action === "create_pr" && (
                      <>
                        <label className="ap-field">
                          <span>{en ? "PR / MR Title" : "PR / MR 标题"}</span>
                          <input
                            className="ap-input"
                            aria-label={en ? "PR / MR Title" : "PR / MR 标题"}
                            value={shipPopover.prTitle}
                            onChange={(e) =>
                              setShipPopover({ ...shipPopover, prTitle: e.target.value })
                            }
                          />
                        </label>
                        <label className="ap-field">
                          <span>{en ? "PR / MR Description" : "PR / MR 描述"}</span>
                          <textarea
                            className="ap-textarea"
                            rows={2}
                            aria-label={en ? "PR / MR Description" : "PR / MR 描述"}
                            value={shipPopover.prBody}
                            onChange={(e) =>
                              setShipPopover({ ...shipPopover, prBody: e.target.value })
                            }
                          />
                        </label>
                      </>
                    )}

                    {(shipPopover.action === "create_pr" || shipPopover.action === "merge") && (
                      <label className="ap-field">
                        <span>{en ? "Target Branch" : "目标分支"}</span>
                        <input
                          className="ap-input"
                          aria-label={en ? "Target Branch" : "目标分支"}
                          value={shipPopover.targetBranch}
                          onChange={(e) =>
                            setShipPopover({ ...shipPopover, targetBranch: e.target.value })
                          }
                        />
                      </label>
                    )}

                    {(shipPopover.action === "merge" || shipPopover.action === "discard") && (
                      <label className="ap-checkbox">
                        <input
                          type="checkbox"
                          checked={shipPopover.cleanWorktree}
                          onChange={(e) =>
                            setShipPopover({ ...shipPopover, cleanWorktree: e.target.checked })
                          }
                        />
                        <span>
                          {en
                            ? "Clean up worktree directory after completion"
                            : "完成后自动清理 Worktree 目录"}
                        </span>
                      </label>
                    )}

                    <div className="ap-ship-popover__actions">
                      <button
                        type="button"
                        className="ap-btn ap-btn--ghost ap-btn--sm"
                        onClick={() => setShipPopover(null)}
                      >
                        {en ? "Cancel" : "取消"}
                      </button>
                      <button
                        type="button"
                        className={`ap-btn ap-btn--sm ${
                          shipPopover.action === "discard" ? "ap-btn--danger" : "ap-btn--primary"
                        }`}
                        disabled={busyAction?.startsWith("ship-")}
                        onClick={() => void handleConfirmShip()}
                      >
                        {en ? "Confirm" : "确认执行"}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            <div className="ap-tabs ap-workbench-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={workbenchTab === "overview"}
                className={`ap-tab ${workbenchTab === "overview" ? "is-active" : ""}`}
                onClick={() => setWorkbenchTab("overview")}
              >
                {en ? "Overview & Evidence" : "概览与证据"}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={workbenchTab === "diff"}
                className={`ap-tab ${workbenchTab === "diff" ? "is-active" : ""}`}
                onClick={() => setWorkbenchTab("diff")}
              >
                {en ? "Diff & Inline Review" : "Diff 行内批注"}
                {draftCommentsCount > 0 && (
                  <span className="ap-badge ap-badge--accent">{draftCommentsCount}</span>
                )}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={workbenchTab === "browser"}
                className={`ap-tab ${workbenchTab === "browser" ? "is-active" : ""}`}
                onClick={() => setWorkbenchTab("browser")}
              >
                {en ? "Embedded Browser & Design Mode" : "内嵌浏览器 & Design Mode"}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={workbenchTab === "terminal"}
                className={`ap-tab ${workbenchTab === "terminal" ? "is-active" : ""}`}
                onClick={() => setWorkbenchTab("terminal")}
              >
                {en ? "Worktree Terminal" : "Worktree 终端"}
              </button>
            </div>

            <div className="ap-workbench-body">
              {workbenchTab === "overview" && (
                <div className="ap-overview" ref={overview}>
                  {/* Open Decision Gates */}
                  {openDecisions.map((decision) => (
                    <section
                      key={decision.id}
                      className="ap-card ap-card--attention"
                      aria-label={en ? `Decision request: ${decision.title}` : `决策请求：${decision.title}`}
                    >
                      <div className="ap-card__header">
                        <span className="ap-pill ap-pill--warn">Decision Gate</span>
                        <h3>{decision.title}</h3>
                      </div>
                      <p className="ap-card__text">{decision.question}</p>
                      {decision.options.length > 0 && (
                        <div className="ap-option-row">
                          {decision.options.map((opt) => (
                            <button
                              key={opt}
                              type="button"
                              className="ap-btn ap-btn--primary ap-btn--sm"
                              disabled={busyAction === `decision-${decision.id}`}
                              onClick={() => void handleAnswerDecision(decision.id, opt)}
                            >
                              {opt}
                            </button>
                          ))}
                        </div>
                      )}
                      {decision.allowCustom && (
                        <div className="ap-input-row">
                          <input
                            className="ap-input"
                            aria-label={
                              en ? `Custom answer for ${decision.title}` : `自定义回答 ${decision.title}`
                            }
                            placeholder={
                              en ? "Or enter custom instructions..." : "或输入自定义决策指令..."
                            }
                            value={customAnswers[decision.id] ?? ""}
                            onChange={(e) =>
                              setCustomAnswers((prev) => ({
                                ...prev,
                                [decision.id]: e.target.value,
                              }))
                            }
                          />
                          <button
                            type="button"
                            className="ap-btn ap-btn--ghost"
                            disabled={
                              !(customAnswers[decision.id] ?? "").trim() ||
                              busyAction === `decision-${decision.id}`
                            }
                            onClick={() =>
                              void handleAnswerDecision(
                                decision.id,
                                customAnswers[decision.id] ?? "",
                              )
                            }
                          >
                            {en ? "Submit Answer" : "提交回答"}
                          </button>
                        </div>
                      )}
                    </section>
                  ))}

                  {/* Open Approvals */}
                  {openApprovals.map((approval) => (
                    <section
                      key={approval.id}
                      className="ap-card ap-card--danger"
                      aria-label={en ? `Approval request: ${approval.title}` : `审批请求：${approval.title}`}
                    >
                      <div className="ap-card__header">
                        <span className="ap-pill ap-pill--danger">
                          {en ? `Approval (${approval.risk})` : `审批 (${approval.risk})`}
                        </span>
                        <h3>{approval.title}</h3>
                      </div>
                      <pre className="ap-code-block">{approval.detail}</pre>
                      <div className="ap-option-row">
                        <button
                          type="button"
                          className="ap-btn ap-btn--primary ap-btn--sm"
                          disabled={busyAction === `approval-${approval.id}`}
                          onClick={() => void handleDecideApproval(approval.id, "approved")}
                        >
                          {en ? "Approve" : "允许"}
                        </button>
                        <button
                          type="button"
                          className="ap-btn ap-btn--danger ap-btn--sm"
                          disabled={busyAction === `approval-${approval.id}`}
                          onClick={() => void handleDecideApproval(approval.id, "denied")}
                        >
                          {en ? "Deny" : "拒绝"}
                        </button>
                      </div>
                    </section>
                  ))}

                  {/* Root Cause Summary & Goal */}
                  <section className="ap-card">
                    <div className="ap-card__header">
                      <h3>{en ? "Root Cause Summary & Goal" : "根因总结与任务目标"}</h3>
                    </div>
                    {selectedRun.summary ? (
                      <div className="ap-summary-text">{selectedRun.summary}</div>
                    ) : (
                      <div className="ap-muted">
                        {en ? "Waiting for Agent summary..." : "等待 Agent 汇总结论..."}
                      </div>
                    )}
                    {selectedRun.failure && (
                      <div className="ap-banner ap-banner--danger">{selectedRun.failure}</div>
                    )}
                    <details className="ap-details">
                      <summary>
                        {en
                          ? `Original Task Goal (${selectedRun.kind})`
                          : `原始任务目标 (${selectedRun.kind})`}
                      </summary>
                      <pre className="ap-code-block">{selectedRun.goal}</pre>
                    </details>
                  </section>

                  {/* Structured Findings */}
                  {(detail?.findings.length ?? 0) > 0 && (
                    <section className="ap-card">
                      <div className="ap-card__header">
                        <h3>
                          {en
                            ? `Structured Findings (${detail?.findings.length})`
                            : `结构化发现 (${detail?.findings.length})`}
                        </h3>
                      </div>
                      <div className="ap-findings-list">
                        {detail!.findings.map((finding) => (
                          <div key={finding.id} className="ap-finding-item">
                            <div className="ap-finding-item__head">
                              <span className={`ap-pill ap-pill--sev-${finding.severity}`}>
                                {finding.severity.toUpperCase()}
                              </span>
                              <strong>{finding.title}</strong>
                              {finding.reproduced && (
                                <span className="ap-pill ap-pill--ok">
                                  {en ? "Reproduced" : "已复现"}
                                </span>
                              )}
                              {finding.file && (
                                <code className="ap-pill ap-pill--mono">
                                  {finding.file}
                                  {finding.line !== undefined ? `:${finding.line}` : ""}
                                </code>
                              )}
                            </div>
                            <pre className="ap-code-block">{finding.evidence}</pre>
                          </div>
                        ))}
                      </div>
                    </section>
                  )}

                  {/* Independent Verification Checks */}
                  {selectedRun.lastVerification && (
                    <section className="ap-card">
                      <div className="ap-card__header">
                        <h3>{en ? "Independent Verification" : "独立验收结果"}</h3>
                        <span
                          className={`ap-pill ${
                            selectedRun.lastVerification.passed ? "ap-pill--ok" : "ap-pill--danger"
                          }`}
                        >
                          {en
                            ? `${selectedRun.lastVerification.passed ? "All Passed" : "Failed"} · Attempt ${selectedRun.lastVerification.attempt}`
                            : `${selectedRun.lastVerification.passed ? "全部通过" : "存在失败"} · 第 ${selectedRun.lastVerification.attempt} 次`}
                        </span>
                      </div>
                      <div className="ap-verify-list">
                        {selectedRun.lastVerification.checks.map((check, idx) => (
                          <details key={`${check.command}-${idx}`} className="ap-details">
                            <summary className="ap-verify-summary">
                              <span
                                className={`ap-pill ${
                                  check.exitCode === 0 ? "ap-pill--ok" : "ap-pill--danger"
                                }`}
                              >
                                exit {check.exitCode}
                              </span>
                              <code>{check.command}</code>
                              <span className="ap-muted">{check.durationMs}ms</span>
                            </summary>
                            <pre className="ap-code-block">
                              {check.output || (en ? "(no output)" : "(无输出)")}
                            </pre>
                          </details>
                        ))}
                      </div>
                    </section>
                  )}

                  {/* Cross-Review Verdict */}
                  {selectedRun.lastCrossReview && (
                    <section className="ap-card">
                      <div className="ap-card__header">
                        <h3>{en ? "Cross-Model Review" : "跨模型交叉复审"}</h3>
                        <span className="ap-pill">
                          {agentBackendLabel(selectedRun.lastCrossReview.backend)}
                        </span>
                        <span
                          className={`ap-pill ${
                            selectedRun.lastCrossReview.verdict === "approve"
                              ? "ap-pill--ok"
                              : selectedRun.lastCrossReview.verdict === "changes_requested"
                                ? "ap-pill--danger"
                                : "ap-pill--warn"
                          }`}
                        >
                          {selectedRun.lastCrossReview.verdict}
                        </span>
                      </div>
                      <div className="ap-summary-text">{selectedRun.lastCrossReview.findings}</div>
                    </section>
                  )}

                  {/* Sub-Workers */}
                  {(detail?.subWorkers.length ?? 0) > 0 && (
                    <section className="ap-card">
                      <div className="ap-card__header">
                        <h3>
                          {en
                            ? `Sub-Workers (${detail?.subWorkers.length})`
                            : `子 Worker (${detail?.subWorkers.length})`}
                        </h3>
                      </div>
                      <div className="ap-workers-list">
                        {detail!.subWorkers.map((worker) => (
                          <div key={worker.id} className="ap-worker-item">
                            <div className="ap-worker-item__head">
                              <span className="ap-pill">{agentBackendLabel(worker.backend)}</span>
                              <span className="ap-pill">{worker.state}</span>
                              {worker.readOnly && (
                                <span className="ap-pill">{en ? "Read-Only" : "只读"}</span>
                              )}
                            </div>
                            <div className="ap-worker-item__prompt">{worker.prompt}</div>
                            {worker.result && (
                              <pre className="ap-code-block">{worker.result}</pre>
                            )}
                            {worker.error && (
                              <div className="ap-banner ap-banner--danger">{worker.error}</div>
                            )}
                          </div>
                        ))}
                      </div>
                    </section>
                  )}

                  {/* Timeline */}
                  <section className="ap-card">
                    <div className="ap-card__header">
                      <h3>
                        {en
                          ? `Execution Timeline (${detail?.events.length ?? 0})`
                          : `执行时间线 (${detail?.events.length ?? 0})`}
                      </h3>
                    </div>
                    {!detail || detail.events.length === 0 ? (
                      <div className="ap-muted">
                        {en ? "No timeline events yet" : "暂无时间线记录"}
                      </div>
                    ) : (
                      <ol className="ap-timeline">
                        {detail.events.map((ev) => (
                          <li key={ev.id} className="ap-timeline__item">
                            <span className="ap-timeline__time">
                              {formatTime(ev.at, resolvedLanguage)}
                            </span>
                            <span className="ap-pill ap-pill--mono">{ev.kind}</span>
                            <span className="ap-timeline__title">{ev.title}</span>
                            {ev.detail && (
                              <div className="ap-timeline__detail">{ev.detail}</div>
                            )}
                          </li>
                        ))}
                      </ol>
                    )}
                  </section>

                  {/* Follow-up Input Box */}
                  <section className="ap-card ap-followup-card">
                    <div className="ap-card__header">
                      <h3>{en ? "Follow-Up Instructions" : "追问 / 补充指令"}</h3>
                    </div>
                    <div className="ap-followup-row">
                      <textarea
                        className="ap-textarea"
                        rows={2}
                        aria-label={en ? "Follow-up instructions" : "追问或补充指令"}
                        placeholder={
                          en
                            ? "Add follow-up requirements or further investigation instructions..."
                            : "向当前会话补充新要求或进一步排查指令..."
                        }
                        value={followUpText}
                        onChange={(e) => setFollowUpText(e.target.value)}
                      />
                      <button
                        type="button"
                        className="ap-btn ap-btn--primary"
                        disabled={!followUpText.trim() || busyAction === "follow-up"}
                        onClick={() => void handleFollowUp()}
                      >
                        {en ? "Send" : "发送指令"}
                      </button>
                    </div>
                  </section>
                </div>
              )}

              {workbenchTab === "diff" && (
                <DiffReviewPane
                  key={selectedRun.id}
                  diff={selectedDiff?.diff ?? null}
                  comments={detail?.comments ?? []}
                  loading={selectedDiff?.loading}
                  error={selectedDiff?.error}
                  sendingBatch={sendingBatch}
                  language={resolvedLanguage}
                  onRefresh={() => loadRunDiff(selectedRun.id)}
                  onAddComment={handleAddComment}
                  onDeleteComment={handleDeleteComment}
                  onSendBatch={handleSendCommentBatch}
                />
              )}

              {workbenchTab === "browser" && (
                <EmbeddedBrowserPane
                  active={active}
                  runId={selectedRun.id}
                  initialUrl={selectedProject?.previewUrl || "http://127.0.0.1:5173"}
                  language={resolvedLanguage}
                  pendingCommand={pendingBrowserCommand}
                  onCommandResult={handleBrowserCommandResult}
                  onCapturePixels={
                    client.browserCapturePage
                      ? (rect) => client.browserCapturePage!(rect)
                      : undefined
                  }
                  onNavigate={(url) =>
                    client.browserNavigate({ runId: selectedRun.id, url }).then(() => undefined)
                  }
                  onSendCapture={handleBrowserSendCapture}
                />
              )}

              {workbenchTab === "terminal" && (
                <div className="ap-terminal-pane" data-testid="worktree-terminal-pane">
                  <section className="ap-card">
                    <div className="ap-card__header">
                      <h3>
                        {en ? "Worktree & Native Session Handoff" : "Worktree & 原生会话接管"}
                      </h3>
                      {copiedNotice && <span className="ap-pill ap-pill--ok">{copiedNotice}</span>}
                    </div>

                    <dl className="ap-kv-grid">
                      <dt>{en ? "Working Directory" : "工作目录"}</dt>
                      <dd>
                        <code>
                          {effectiveWorkPath ||
                            (en ? "(Worktree not created yet)" : "（尚未创建 Worktree）")}
                        </code>
                      </dd>

                      <dt>{en ? "Branch" : "分支"}</dt>
                      <dd>
                        <code>{terminalInfo?.branch || selectedRun.worktree?.branch || "-"}</code>
                      </dd>

                      <dt>{en ? "Isolation Mode" : "隔离模式"}</dt>
                      <dd>{selectedRun.worktree?.mode ?? selectedProject?.isolation ?? "-"}</dd>

                      <dt>{en ? "Native Session ID" : "原生 Session ID"}</dt>
                      <dd>
                        <code>
                          {terminalInfo?.sessionId ||
                            selectedRun.sessionId ||
                            (en ? "Not generated yet" : "尚未生成")}
                        </code>
                      </dd>

                      <dt>{en ? "Native Resume Command" : "原生 Resume 命令"}</dt>
                      <dd>
                        <code>
                          {effectiveResumeCommand ||
                            (en ? "No resumable native session yet" : "暂无可恢复的原生会话")}
                        </code>
                      </dd>
                    </dl>

                    <div className="ap-terminal-actions">
                      <button
                        type="button"
                        className="ap-btn ap-btn--ghost"
                        disabled={!effectiveWorkPath}
                        onClick={() =>
                          void handleCopy(
                            en ? "working directory path" : "工作目录路径",
                            effectiveWorkPath,
                          )
                        }
                      >
                        {en ? "Copy Path" : "复制目录路径"}
                      </button>
                      <button
                        type="button"
                        className="ap-btn ap-btn--ghost"
                        disabled={!effectiveResumeCommand}
                        onClick={() =>
                          effectiveResumeCommand &&
                          void handleCopy(
                            en ? "resume command" : "Resume 命令",
                            effectiveResumeCommand,
                          )
                        }
                      >
                        {en ? "Copy Resume Command" : "复制 Resume 命令"}
                      </button>
                      <button
                        type="button"
                        className="ap-btn ap-btn--ghost"
                        disabled={!effectiveWorkPath || !onOpenTerminalPath}
                        onClick={() =>
                          onOpenTerminalPath?.({
                            hostId: effectiveHostId,
                            cwd: effectiveWorkPath,
                          })
                        }
                      >
                        {en ? "Open Worktree in Terminal" : "在终端打开 Worktree"}
                      </button>
                      <button
                        type="button"
                        className="ap-btn ap-btn--primary"
                        disabled={
                          !effectiveWorkPath || !effectiveResumeCommand || !onOpenTerminalPath
                        }
                        onClick={() =>
                          onOpenTerminalPath?.({
                            hostId: effectiveHostId,
                            cwd: effectiveWorkPath,
                            command: effectiveResumeCommand,
                          })
                        }
                      >
                        {en ? "Resume Agent Session in Terminal" : "在终端恢复 Agent 会话"}
                      </button>
                    </div>
                  </section>
                </div>
              )}
            </div>
          </>
        )}
      </main>

      <ProjectSettingsModal
        open={settingsOpen}
        initialTab={settingsTab}
        snapshot={snapshot}
        hosts={hosts}
        language={resolvedLanguage}
        client={client}
        onClose={() => setSettingsOpen(false)}
        onUpdated={refreshSnapshot}
      />

      <AutopilotTaskDialog
        open={taskDialogOpen}
        mode={taskDialogMode}
        projects={snapshot.projects}
        backends={snapshot.backends}
        defaultProjectId={projectFilterId ?? selectedRun?.projectId}
        defaultBackend={snapshot.settings.defaultBackend}
        tasks={tasks}
        language={resolvedLanguage}
        client={client}
        onClose={() => setTaskDialogOpen(false)}
        onOpenSettings={() => {
          setSettingsTab("projects");
          setSettingsOpen(true);
        }}
        onCreated={(runs) => {
          void refreshSnapshot();
          if (runs[0]) {
            setSelectedRunId(runs[0].id);
            setWorkbenchTab("overview");
          }
        }}
      />
    </div>
  );
}
