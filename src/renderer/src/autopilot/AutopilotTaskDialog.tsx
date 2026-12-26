import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  AutopilotProject,
  AutopilotRun,
  AutopilotRunKind,
} from "../../../shared/autopilot-contracts";
import type { Language, TaskRecord } from "../../../shared/contracts";
import {
  agentBackendLabel,
  type AgentBackendDescription,
  type AgentBackendId,
} from "../../../shared/execution-contracts";
import { activeLanguage } from "../locale";
import type { AutopilotClient } from "./autopilot-client";

export type TaskDialogMode = "create" | "dispatch";

/** Both Autopilot dialogs stay mounted while closed. Only capture the opener on the open transition. */
export function useAutopilotModalFocus(open: boolean, onClose: () => void) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const dismiss = useEffectEvent(onClose);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!open || !dialog) return;
    const opener = document.activeElement;
    const controls = () => Array.from(dialog.querySelectorAll<HTMLElement>(
      "button, input:not([type=hidden]), select, textarea, a[href], [tabindex]",
    )).filter((element) =>
      element.tabIndex >= 0 && !element.matches(":disabled") && !element.closest("[hidden], [inert]"),
    );
    const isTopmost = () => Array.from(document.querySelectorAll(".ap-modal-backdrop"))
      .filter((modal) => !modal.closest("[hidden], [inert]")).at(-1) === dialog;
    const focusFirst = () => (controls()[0] ?? dialog).focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" && event.key !== "Tab") return;
      if (event.isComposing || event.defaultPrevented || !isTopmost()) return;
      if (event.target instanceof Element && !dialog.contains(event.target) && event.target.closest('[aria-modal="true"]')) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        dismiss();
      } else if (event.key === "Tab") {
        event.preventDefault();
        event.stopPropagation();
        // Tabs, conditional fields and disabled actions can change between keystrokes.
        const items = controls();
        const index = items.findIndex((item) => item === document.activeElement);
        const next = event.shiftKey
          ? (index <= 0 ? items.at(-1) : items[index - 1])
          : items[index + 1] ?? items[0];
        (next ?? dialog).focus();
      }
    };
    const onFocusIn = (event: FocusEvent) => {
      if (!(event.target instanceof Element) || dialog.contains(event.target)) return;
      if (!event.target.closest('[aria-modal="true"]') && isTopmost()) focusFirst();
    };
    focusFirst();
    window.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("focusin", onFocusIn, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("focusin", onFocusIn, true);
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, [open]);

  return dialogRef;
}

export interface AutopilotTaskDialogProps {
  open: boolean;
  mode?: TaskDialogMode;
  projects: AutopilotProject[];
  backends: AgentBackendDescription[];
  defaultProjectId?: string;
  defaultBackend?: AgentBackendId;
  tasks?: TaskRecord[];
  preselectedTaskIds?: string[];
  language?: Language;
  client: AutopilotClient;
  onClose: () => void;
  onCreated?: (runs: AutopilotRun[]) => void;
  onOpenSettings?: () => void;
}

function getRunKinds(en: boolean): Array<{ value: AutopilotRunKind; label: string; hint: string }> {
  if (en) {
    return [
      { value: "general", label: "General Dev / Fix", hint: "Implement features or fix bugs in an isolated worktree" },
      { value: "audit", label: "Code Audit", hint: "Read-only defect analysis and reproduction; finishes silently if clean" },
      { value: "fix_ci", label: "Fix CI Failure", hint: "Analyze failure logs, apply fixes, and rerun verification commands" },
      { value: "fix_experiment", label: "Fix Experiment / Training", hint: "Diagnose errors and verify reproduction, ideal for remote SSH experiments" },
      { value: "fix_review", label: "Address PR / MR Review", hint: "Apply review feedback item by item and verify" },
    ];
  }
  return [
    { value: "general", label: "通用开发 / 修复", hint: "在独立 Worktree 内实现功能或修复缺陷" },
    { value: "audit", label: "代码巡检 (Audit)", hint: "只读分析缺陷并复现取证，零发现静默完成" },
    { value: "fix_ci", label: "修复 CI 失败", hint: "分析失败日志，修复后独立重跑验收命令" },
    { value: "fix_experiment", label: "修复实验 / 训练", hint: "定位报错并复现验证，适合 SSH 远端实验" },
    { value: "fix_review", label: "处理 PR / MR Review", hint: "按 Review 意见逐条修改并验收" },
  ];
}

const FALLBACK_BACKENDS: AgentBackendId[] = ["codex", "deepseek"];

interface BackendChoice {
  id: AgentBackendId;
  label: string;
  available: boolean;
  reason?: string;
}

function buildBackendChoices(
  backends: readonly AgentBackendDescription[],
  selectedId?: AgentBackendId,
): BackendChoice[] {
  const choices: BackendChoice[] = [];
  const seen = new Set<AgentBackendId>();
  if (backends.length > 0) {
    for (const item of backends) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      choices.push({
        id: item.id,
        label: item.label || agentBackendLabel(item.id),
        available: item.availability.ok,
        reason: item.availability.ok ? undefined : item.availability.reason,
      });
    }
  } else {
    for (const id of FALLBACK_BACKENDS) {
      seen.add(id);
      choices.push({
        id,
        label: agentBackendLabel(id),
        available: true,
      });
    }
  }
  if (selectedId && !seen.has(selectedId)) {
    choices.push({
      id: selectedId,
      label: agentBackendLabel(selectedId),
      available: false,
    });
  }
  return choices;
}

function resolvePreferredBackend(
  backends: readonly AgentBackendDescription[],
  preferred?: AgentBackendId,
): AgentBackendId {
  const choices = buildBackendChoices(backends);
  if (preferred && choices.some((item) => item.id === preferred && item.available)) {
    return preferred;
  }
  if (choices.some((item) => item.id === "codex" && item.available)) {
    return "codex";
  }
  return choices.find((item) => item.available)?.id ?? "codex";
}

export function AutopilotTaskDialog({
  open,
  mode = "create",
  projects,
  backends,
  defaultProjectId,
  defaultBackend = "codex",
  tasks = [],
  preselectedTaskIds,
  language,
  client,
  onClose,
  onCreated,
  onOpenSettings,
}: AutopilotTaskDialogProps) {
  const en = activeLanguage(language) === "en";
  const runKinds = useMemo(() => getRunKinds(en), [en]);
  const [activeMode, setActiveMode] = useState<TaskDialogMode>(mode);
  const [projectId, setProjectId] = useState<string>(defaultProjectId || projects[0]?.id || "");
  const [kind, setKind] = useState<AutopilotRunKind>("general");
  const [backend, setBackend] = useState<AgentBackendId>(() => {
    const resolvedProjectId = defaultProjectId || projects[0]?.id || "";
    const selectedProj = projects.find((p) => p.id === resolvedProjectId);
    return selectedProj?.defaultBackend ?? resolvePreferredBackend(backends, defaultBackend);
  });
  const [title, setTitle] = useState("");
  const [goal, setGoal] = useState("");
  const [readOnly, setReadOnly] = useState(false);
  const userTouchedReadOnly = useRef(false);
  const [selectedTaskIds, setSelectedTaskIds] = useState<string[]>(preselectedTaskIds ?? []);
  const [taskQuery, setTaskQuery] = useState("");
  const [extraPrompt, setExtraPrompt] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const backendChoices = useMemo(
    () => buildBackendChoices(backends, backend),
    [backends, backend],
  );
  const selectedBackendChoice = useMemo(
    () => backendChoices.find((item) => item.id === backend),
    [backendChoices, backend],
  );
  const isSelectedBackendUnavailable = Boolean(
    selectedBackendChoice && !selectedBackendChoice.available,
  );

  const wasOpenRef = useRef(false);
  const dialogRef = useAutopilotModalFocus(open, () => {
    if (!submitting) onClose();
  });

  useEffect(() => {
    const wasOpen = wasOpenRef.current;
    wasOpenRef.current = open;
    if (!open || wasOpen) return;

    setActiveMode(mode);
    setError(null);
    const resolvedProjectId =
      defaultProjectId && projects.some((p) => p.id === defaultProjectId)
        ? defaultProjectId
        : projects[0]?.id ?? "";
    setProjectId(resolvedProjectId);
    const selectedProj = projects.find((p) => p.id === resolvedProjectId);
    setBackend(selectedProj?.defaultBackend ?? resolvePreferredBackend(backends, defaultBackend));
    setKind("general");
    userTouchedReadOnly.current = false;
    setReadOnly(false);
    setTitle("");
    setGoal("");
    setExtraPrompt("");
    setTaskQuery("");
    setSelectedTaskIds(
      preselectedTaskIds && preselectedTaskIds.length > 0
        ? preselectedTaskIds
        : tasks.length > 0 && mode === "dispatch"
          ? [tasks[0].id]
          : [],
    );
  }, [open, mode, defaultProjectId, defaultBackend, backends, projects, preselectedTaskIds, tasks]);

  useEffect(() => {
    if (!open || projectId || projects.length === 0) return;
    const resolvedProjectId =
      defaultProjectId && projects.some((p) => p.id === defaultProjectId)
        ? defaultProjectId
        : projects[0]?.id ?? "";
    if (!resolvedProjectId) return;
    setProjectId(resolvedProjectId);
    const selectedProj = projects.find((p) => p.id === resolvedProjectId);
    if (selectedProj?.defaultBackend) {
      setBackend(selectedProj.defaultBackend);
    }
  }, [open, projectId, projects, defaultProjectId]);

  // Preserve selections across filters, but never submit a task removed by a board refresh.
  const dispatchIds = useMemo(() => {
    const available = new Set(tasks.map((task) => task.id));
    return selectedTaskIds.filter((id) => available.has(id));
  }, [selectedTaskIds, tasks]);

  const filteredTasks = useMemo(() => {
    const q = taskQuery.trim().toLowerCase();
    if (!q) return tasks;
    return tasks.filter(
      (task) =>
        task.title.toLowerCase().includes(q) ||
        (task.description ?? "").toLowerCase().includes(q) ||
        task.stage.toLowerCase().includes(q),
    );
  }, [tasks, taskQuery]);

  if (!open) return null;

  const toggleTask = (id: string): void => {
    setSelectedTaskIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const handleKindChange = (nextKind: AutopilotRunKind): void => {
    setKind(nextKind);
    if (!userTouchedReadOnly.current) setReadOnly(nextKind === "audit");
  };

  const handleProjectChange = (nextProjectId: string): void => {
    setProjectId(nextProjectId);
    const proj = projects.find((p) => p.id === nextProjectId);
    if (proj?.defaultBackend) {
      setBackend(proj.defaultBackend);
    }
  };

  const handleSubmit = async (): Promise<void> => {
    if (!projectId) {
      setError(en ? "Please select a project first" : "请先选择一个项目");
      return;
    }

    if (isSelectedBackendUnavailable) {
      const label = selectedBackendChoice?.label ?? agentBackendLabel(backend);
      setError(
        en
          ? `Selected Agent "${label}" is unavailable. Please select an available Agent (such as Codex).`
          : `当前所选执行 Agent「${label}」不可用，请改选可用的 Agent（如 Codex）。`,
      );
      return;
    }

    if (activeMode === "create") {
      if (!goal.trim()) {
        setError(
          en
            ? "Please enter a task goal, error log, or PR/MR URL"
            : "请输入任务目标、报错日志或 PR/MR 链接",
        );
        return;
      }
      setSubmitting(true);
      setError(null);
      try {
        const created = await client.runCreate({
          projectId,
          title: title.trim() || undefined,
          goal: goal.trim(),
          kind,
          trigger: "manual",
          readOnly,
          backend,
        });
        onCreated?.([created]);
        onClose();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (dispatchIds.length === 0) {
      setError(en ? "Please select at least one board task" : "请至少勾选一个看板任务");
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const runs = await client.taskDispatch({
        taskIds: dispatchIds,
        projectId,
        kind,
        backend,
        readOnly,
        extraPrompt: extraPrompt.trim() || undefined,
      });
      onCreated?.(runs);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      className="ap-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={
        activeMode === "create"
          ? en
            ? "New Autopilot Task"
            : "新建自治任务"
          : en
            ? "Dispatch Board Tasks to Autopilot"
            : "从看板任务派发到 Autopilot"
      }
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="ap-modal">
        <div className="ap-modal__header">
          <div>
            <h2 className="ap-modal__title">
              {activeMode === "create"
                ? en
                  ? "New Autopilot Task"
                  : "新建自治任务"
                : en
                  ? "Dispatch Board Tasks to Autopilot"
                  : "从看板任务派发到 Autopilot"}
            </h2>
            <p className="ap-modal__subtitle">
              {en
                ? "Tasks run automatically in an isolated worktree or lock environment, get verified, and arrive in the Review Inbox."
                : "任务将在独立 Worktree / 独占锁环境中自动执行、验收并推送到 Review 收件箱"}
            </p>
          </div>
          <button type="button" className="ap-btn ap-modal__close" aria-label={en ? "Close" : "关闭"} onClick={onClose}>
            ×
          </button>
        </div>

        <div className="ap-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={activeMode === "create"}
            className={`ap-tab ${activeMode === "create" ? "is-active" : ""}`}
            onClick={() => {
              setActiveMode("create");
              setError(null);
            }}
          >
            {en ? "New Task" : "新建自治任务"}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeMode === "dispatch"}
            className={`ap-tab ${activeMode === "dispatch" ? "is-active" : ""}`}
            onClick={() => {
              setActiveMode("dispatch");
              setError(null);
            }}
          >
            {en ? `From Board (${tasks.length})` : `从看板派发 (${tasks.length})`}
          </button>
        </div>

        {error && (
          <div className="ap-banner ap-banner--danger" role="alert">
            {error}
          </div>
        )}

        <div className="ap-modal__body">
          {projects.length === 0 ? (
            <div className="ap-empty-state">
              <p>
                {en
                  ? "No projects configured yet. Add a local or SSH repository first."
                  : "还没有配置任何项目。请先添加一个本地或 SSH 仓库。"}
              </p>
              {onOpenSettings && (
                <button
                  type="button"
                  className="ap-btn ap-btn--primary"
                  onClick={() => {
                    onClose();
                    onOpenSettings();
                  }}
                >
                  {en ? "Configure Projects" : "前往配置项目"}
                </button>
              )}
            </div>
          ) : (
            <div className="ap-settings-single">
              <div className="ap-form-grid ap-form-grid--3">
                <label className="ap-field">
                  <span>{en ? "Target Project" : "目标项目"}</span>
                  <select
                    className="ap-select"
                    aria-label={en ? "Target Project" : "目标项目"}
                    value={projectId}
                    onChange={(e) => handleProjectChange(e.target.value)}
                  >
                    {projects.map((project) => (
                      <option key={project.id} value={project.id}>
                        {project.name} ({project.location.kind === "local" ? "Local" : "SSH"})
                      </option>
                    ))}
                  </select>
                </label>

                <label className="ap-field">
                  <span>{en ? "Task Type" : "任务类型"}</span>
                  <select
                    className="ap-select"
                    aria-label={en ? "Task Type" : "任务类型"}
                    value={kind}
                    onChange={(e) => handleKindChange(e.target.value as AutopilotRunKind)}
                  >
                    {runKinds.map((item) => (
                      <option key={item.value} value={item.value}>
                        {item.label}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="ap-field">
                  <span>{en ? "Agent" : "执行 Agent"}</span>
                  <select
                    className="ap-select"
                    aria-label={en ? "Agent" : "执行 Agent"}
                    value={backend}
                    onChange={(e) => {
                      setBackend(e.target.value);
                      setError(null);
                    }}
                  >
                    {backendChoices.map((item) => (
                      <option key={item.id} value={item.id} disabled={!item.available}>
                        {item.available
                          ? item.label
                          : `${item.label} (${en ? "Unavailable" : "不可用"})`}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              {isSelectedBackendUnavailable && (
                <div className="ap-banner ap-banner--warn" role="status">
                  {en
                    ? `Current project Agent "${selectedBackendChoice?.label ?? agentBackendLabel(backend)}" is unavailable${selectedBackendChoice?.reason ? ` (${selectedBackendChoice.reason})` : ""}. Please choose an available Agent (such as Codex).`
                    : `当前项目所选 Agent「${selectedBackendChoice?.label ?? agentBackendLabel(backend)}」不可用${selectedBackendChoice?.reason ? `（${selectedBackendChoice.reason}）` : ""}，请改选可用的 Agent（如 Codex）。`}
                </div>
              )}

              {activeMode === "create" ? (
                <>
                  <label className="ap-field">
                    <span>
                      {en
                        ? "Task Title (optional, auto-extracted if blank)"
                        : "任务标题（可选，留空自动提取）"}
                    </span>
                    <input
                      className="ap-input"
                      aria-label={en ? "Task Title" : "任务标题"}
                      placeholder={
                        en ? "e.g. Fix mobile auth refresh flicker" : "例如：修复移动端登录态刷新闪烁"
                      }
                      value={title}
                      onChange={(e) => setTitle(e.target.value)}
                    />
                  </label>

                  <label className="ap-field">
                    <span>
                      {en
                        ? "Task Goal / Paste Error Log / PR or MR URL"
                        : "任务目标 / 粘贴报错日志 / PR 或 MR 链接"}
                    </span>
                    <textarea
                      className="ap-textarea"
                      rows={5}
                      aria-label={en ? "Task Goal" : "任务目标"}
                      placeholder={
                        en
                          ? "Describe the requirement, or paste a CI stack trace, experiment log, or GitHub PR / GitLab MR URL..."
                          : "描述需求，或直接粘贴 CI 报错栈、实验失败日志、GitHub PR / GitLab MR URL..."
                      }
                      value={goal}
                      onChange={(e) => setGoal(e.target.value)}
                    />
                  </label>
                </>
              ) : (
                <>
                  <div className="ap-field">
                    <div className="ap-field__head">
                      <span>
                        {en
                          ? `Select board tasks to dispatch (${dispatchIds.length} selected)`
                          : `选择要派发的看板任务（已选 ${dispatchIds.length} 项）`}
                      </span>
                      <input
                        className="ap-input ap-input--compact"
                        placeholder={en ? "Filter tasks..." : "筛选任务..."}
                        value={taskQuery}
                        onChange={(e) => setTaskQuery(e.target.value)}
                      />
                    </div>

                    {filteredTasks.length === 0 ? (
                      <div className="ap-empty-state ap-empty-state--compact">
                        <p>{tasks.length === 0
                          ? (en ? "No board tasks available to dispatch" : "暂无可派发的看板任务")
                          : (en ? "No matching board tasks" : "没有匹配的看板任务")}</p>
                      </div>
                    ) : (
                      <div className="ap-task-picker">
                        {filteredTasks.map((task) => {
                          const checked = selectedTaskIds.includes(task.id);
                          const doneChecklist = task.checklist.filter((c) => c.done).length;
                          return (
                            <label
                              key={task.id}
                              className={`ap-task-picker__item ${checked ? "is-selected" : ""}`}
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => toggleTask(task.id)}
                              />
                              <div className="ap-task-picker__body">
                                <div className="ap-task-picker__title">{task.title}</div>
                                <div className="ap-task-picker__meta">
                                  <span className="ap-pill">{task.stage}</span>
                                  <span className={`ap-pill ap-pill--prio-${task.priority}`}>
                                    {task.priority}
                                  </span>
                                  {task.checklist.length > 0 && (
                                    <span className="ap-muted">
                                      {en ? "Checklist" : "清单"} {doneChecklist}/{task.checklist.length}
                                    </span>
                                  )}
                                </div>
                              </div>
                            </label>
                          );
                        })}
                      </div>
                    )}
                    {dispatchIds.length === 0 && filteredTasks.length > 0 && (
                      <small>{en ? "Select at least one task to dispatch." : "请至少勾选一个看板任务后再派发。"}</small>
                    )}
                  </div>

                  <label className="ap-field">
                    <span>{en ? "Additional Instructions (optional)" : "补充指令（可选）"}</span>
                    <textarea
                      className="ap-textarea"
                      rows={2}
                      aria-label={en ? "Additional Instructions" : "补充指令"}
                      placeholder={
                        en
                          ? "Add extra constraints or verification criteria for dispatched tasks"
                          : "为派发任务附带额外约束或验收要求"
                      }
                      value={extraPrompt}
                      onChange={(e) => setExtraPrompt(e.target.value)}
                    />
                  </label>
                </>
              )}

              <label className="ap-checkbox">
                <input
                  type="checkbox"
                  checked={readOnly}
                  onChange={(e) => {
                    userTouchedReadOnly.current = true;
                    setReadOnly(e.target.checked);
                  }}
                />
                <span>
                  {en
                    ? "Read-only sandbox mode (blocks file writes and mutating commands)"
                    : "只读沙盒模式（禁止写入文件与执行写命令）"}
                </span>
              </label>
            </div>
          )}
        </div>
        <footer className="ap-form-actions">
          <button type="button" className="ap-btn ap-btn--ghost" onClick={onClose}>
            {en ? "Cancel" : "取消"}
          </button>
          {projects.length > 0 && (
            <button
              type="button"
              className="ap-btn ap-btn--primary"
              disabled={submitting || isSelectedBackendUnavailable || (activeMode === "dispatch" && !dispatchIds.length)}
              onClick={() => void handleSubmit()}
            >
              {submitting
                ? (en ? "Starting..." : "正在启动...")
                : activeMode === "create"
                  ? (en ? "Start Autopilot Task" : "启动自治任务")
                  : en
                    ? `Dispatch ${dispatchIds.length} ${dispatchIds.length === 1 ? "Task" : "Tasks"} to Autopilot`
                    : `派发 ${dispatchIds.length} 个任务到 Autopilot`}
            </button>
          )}
        </footer>
      </div>
    </div>
  );
}
