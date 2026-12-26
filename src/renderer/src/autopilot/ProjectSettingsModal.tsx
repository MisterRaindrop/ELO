import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  type AutopilotLocation,
  type AutopilotLoop,
  type AutopilotProject,
  type AutopilotRunKind,
  type AutopilotSettings,
  type AutopilotSnapshot,
  type ForgeInstanceConfig,
  type ForgeKind,
  type IsolationMode,
  type WatcherSource,
} from "../../../shared/autopilot-contracts";
import { reasoningEfforts, type ReasoningEffort } from "../../../shared/bot-contracts";
import type { HostSnapshot, Language } from "../../../shared/contracts";
import {
  agentBackendLabel,
  type AgentBackendDescription,
  type AgentBackendId,
} from "../../../shared/execution-contracts";
import { activeLanguage } from "../locale";
import type { AutopilotClient, SaveLoopInput, SaveProjectInput } from "./autopilot-client";
import { useAutopilotModalFocus } from "./AutopilotTaskDialog";

export type ProjectSettingsTab = "projects" | "forges" | "loops" | "settings";

export interface ProjectSettingsModalProps {
  open: boolean;
  initialTab?: ProjectSettingsTab;
  snapshot: AutopilotSnapshot;
  hosts: HostSnapshot[];
  language?: Language;
  client: AutopilotClient;
  onClose: () => void;
  onUpdated: () => Promise<void> | void;
}

const DEFAULT_BACKEND_IDS: AgentBackendId[] = ["codex", "deepseek"];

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
    for (const id of DEFAULT_BACKEND_IDS) {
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

function getRunKindOptions(en: boolean): Array<{ value: AutopilotRunKind; label: string }> {
  if (en) {
    return [
      { value: "audit", label: "Code Audit (audit)" },
      { value: "fix_ci", label: "Fix CI (fix_ci)" },
      { value: "fix_experiment", label: "Fix Experiment (fix_experiment)" },
      { value: "fix_review", label: "Address Review (fix_review)" },
      { value: "general", label: "General Task (general)" },
    ];
  }
  return [
    { value: "audit", label: "代码巡检 (audit)" },
    { value: "fix_ci", label: "修复 CI (fix_ci)" },
    { value: "fix_experiment", label: "修复实验 (fix_experiment)" },
    { value: "fix_review", label: "处理 Review (fix_review)" },
    { value: "general", label: "通用任务 (general)" },
  ];
}

function linesToArray(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

function arrayToLines(items: readonly string[] | undefined): string {
  return (items ?? []).join("\n");
}

interface ProjectDraft {
  id?: string;
  name: string;
  locationKind: "local" | "ssh";
  hostId: string;
  path: string;
  forgeId: string;
  repoPath: string;
  isolation: IsolationMode;
  baseBranch: string;
  defaultBackend: AgentBackendId;
  defaultModel: string;
  defaultEffort: ReasoningEffort;
  symlinksText: string;
  copyIgnoredText: string;
  setupCommandsText: string;
  verifyCommandsText: string;
  previewUrl: string;
  crossReviewEnabled: boolean;
  crossReviewBackend: AgentBackendId;
  crossReviewSpec: string;
}

function emptyProjectDraft(
  settings: AutopilotSettings,
  hosts: HostSnapshot[],
  backends: readonly AgentBackendDescription[] = [],
): ProjectDraft {
  return {
    name: "",
    locationKind: "local",
    hostId: hosts[0]?.host.id ?? "",
    path: "",
    forgeId: "",
    repoPath: "",
    isolation: "worktree",
    baseBranch: "main",
    defaultBackend: resolvePreferredBackend(backends, settings.defaultBackend),
    defaultModel: "",
    defaultEffort: "auto",
    symlinksText: "node_modules",
    copyIgnoredText: ".env",
    setupCommandsText: "",
    verifyCommandsText: "",
    previewUrl: "",
    crossReviewEnabled: false,
    crossReviewBackend: resolvePreferredBackend(backends, settings.defaultCrossReviewBackend),
    crossReviewSpec: "",
  };
}

function projectToDraft(project: AutopilotProject, hosts: HostSnapshot[]): ProjectDraft {
  return {
    id: project.id,
    name: project.name,
    locationKind: project.location.kind,
    hostId: project.location.kind === "ssh" ? project.location.hostId : hosts[0]?.host.id ?? "",
    path: project.path,
    forgeId: project.forge?.forgeId ?? "",
    repoPath: project.forge?.repoPath ?? "",
    isolation: project.isolation,
    baseBranch: project.baseBranch ?? "",
    defaultBackend: project.defaultBackend,
    defaultModel: project.defaultModel ?? "",
    defaultEffort: project.defaultEffort ?? "auto",
    symlinksText: arrayToLines(project.symlinks),
    copyIgnoredText: arrayToLines(project.copyIgnored),
    setupCommandsText: arrayToLines(project.setupCommands),
    verifyCommandsText: arrayToLines(project.verifyCommands),
    previewUrl: project.previewUrl ?? "",
    crossReviewEnabled: project.crossReviewEnabled,
    crossReviewBackend: project.crossReviewBackend ?? "codex",
    crossReviewSpec: project.crossReviewSpec ?? "",
  };
}

interface ForgeDraft {
  id?: string;
  kind: ForgeKind;
  name: string;
  baseUrl: string;
  authMode: "cli" | "token";
  token: string;
  hasToken?: boolean;
}

function emptyForgeDraft(
  preset: "github" | "gitlab" | "selfhosted" = "github",
  en = false,
): ForgeDraft {
  if (preset === "gitlab") {
    return {
      kind: "gitlab",
      name: "GitLab.com",
      baseUrl: "https://gitlab.com",
      authMode: "cli",
      token: "",
    };
  }
  if (preset === "selfhosted") {
    return {
      kind: "gitlab",
      name: en ? "Self-Hosted GitLab" : "内网 GitLab",
      baseUrl: "https://gitlab.internal.example.com",
      authMode: "token",
      token: "",
    };
  }
  return {
    kind: "github",
    name: "GitHub",
    baseUrl: "github.com",
    authMode: "cli",
    token: "",
  };
}

function forgeToDraft(forge: ForgeInstanceConfig): ForgeDraft {
  return {
    id: forge.id,
    kind: forge.kind,
    name: forge.name,
    baseUrl: forge.baseUrl,
    authMode: forge.authMode,
    token: "",
    hasToken: forge.hasToken,
  };
}

interface LoopDraft {
  id?: string;
  projectId: string;
  name: string;
  runKind: AutopilotRunKind;
  triggerKind: "schedule" | "continuous" | "watcher";
  enabled: boolean;
  prompt: string;
  readOnly: boolean;
  backend: string;
  intervalMinutes: string;
  dailyTime: string;
  watcherKind: WatcherSource["kind"];
  watcherCommand: string;
  watcherOnlyUnreviewed: boolean;
  watcherBranch: string;
  watcherLabelsText: string;
  crossReviewEnabled: boolean;
}

function emptyLoopDraft(projects: AutopilotProject[]): LoopDraft {
  return {
    projectId: projects[0]?.id ?? "",
    name: "",
    runKind: "audit",
    triggerKind: "schedule",
    enabled: true,
    prompt: "",
    readOnly: true,
    backend: "",
    intervalMinutes: "60",
    dailyTime: "",
    watcherKind: "forge_ci_failed",
    watcherCommand: "",
    watcherOnlyUnreviewed: true,
    watcherBranch: "",
    watcherLabelsText: "",
    crossReviewEnabled: false,
  };
}

function loopToDraft(loop: AutopilotLoop): LoopDraft {
  const watcher = loop.watcher;
  return {
    id: loop.id,
    projectId: loop.projectId,
    name: loop.name,
    runKind: loop.runKind,
    triggerKind: loop.triggerKind,
    enabled: loop.enabled,
    prompt: loop.prompt,
    readOnly: loop.readOnly,
    backend: loop.backend ?? "",
    intervalMinutes: String(loop.intervalMinutes),
    dailyTime: loop.dailyTime ?? "",
    watcherKind: watcher?.kind ?? "command",
    watcherCommand: watcher?.kind === "command" ? watcher.command : "",
    watcherOnlyUnreviewed: watcher?.kind === "forge_prs" ? Boolean(watcher.onlyUnreviewed) : true,
    watcherBranch: watcher?.kind === "forge_ci_failed" ? watcher.branch ?? "" : "",
    watcherLabelsText:
      watcher?.kind === "forge_issues" ? (watcher.labels ?? []).join(", ") : "",
    crossReviewEnabled: Boolean(loop.crossReviewEnabled),
  };
}

export function ProjectSettingsModal({
  open,
  initialTab = "projects",
  snapshot,
  hosts,
  language,
  client,
  onClose,
  onUpdated,
}: ProjectSettingsModalProps) {
  const en = activeLanguage(language) === "en";
  const runKindOptions = useMemo(() => getRunKindOptions(en), [en]);
  const [tab, setTab] = useState<ProjectSettingsTab>(initialTab);
  const [notice, setNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const dialogRef = useAutopilotModalFocus(open, onClose);
  const intervalRef = useRef<HTMLInputElement>(null);
  const dailyTimeRef = useRef<HTMLInputElement>(null);
  const intervalErrorId = useId();
  const dailyTimeErrorId = useId();

  // Projects tab state
  const [projectDraft, setProjectDraft] = useState<ProjectDraft>(() =>
    snapshot.projects[0]
      ? projectToDraft(snapshot.projects[0], hosts)
      : emptyProjectDraft(snapshot.settings, hosts, snapshot.backends),
  );

  // Forges tab state
  const [forgeDraft, setForgeDraft] = useState<ForgeDraft>(() =>
    snapshot.forges[0] ? forgeToDraft(snapshot.forges[0]) : emptyForgeDraft("github"),
  );
  const [forgeTestMsg, setForgeTestMsg] = useState<{ ok: boolean; text: string } | null>(null);

  // Loops tab state
  const [loopDraft, setLoopDraft] = useState<LoopDraft>(() =>
    snapshot.loops[0] ? loopToDraft(snapshot.loops[0]) : emptyLoopDraft(snapshot.projects),
  );

  // Global settings tab state
  const [settingsDraft, setSettingsDraft] = useState<AutopilotSettings>(snapshot.settings);
  const [secretStatus, setSecretStatus] = useState<Record<string, boolean>>({});
  const [deepseekKey, setDeepseekKey] = useState("");

  const projectBackendChoices = useMemo(
    () => buildBackendChoices(snapshot.backends, projectDraft.defaultBackend),
    [snapshot.backends, projectDraft.defaultBackend],
  );
  const projectCrossReviewChoices = useMemo(
    () => buildBackendChoices(snapshot.backends, projectDraft.crossReviewBackend),
    [snapshot.backends, projectDraft.crossReviewBackend],
  );
  const settingsBackendChoices = useMemo(
    () => buildBackendChoices(snapshot.backends, settingsDraft.defaultBackend),
    [snapshot.backends, settingsDraft.defaultBackend],
  );
  const settingsCrossReviewChoices = useMemo(
    () => buildBackendChoices(snapshot.backends, settingsDraft.defaultCrossReviewBackend),
    [snapshot.backends, settingsDraft.defaultCrossReviewBackend],
  );

  const renderBackendOptions = (choices: readonly BackendChoice[]) =>
    choices.map((item) => (
      <option key={item.id} value={item.id} disabled={!item.available}>
        {item.available
          ? item.label
          : `${item.label} (${en ? "Unavailable" : "不可用"})`}
      </option>
    ));

  const renderUnavailableBackendHint = (
    choices: readonly BackendChoice[],
    selectedId: AgentBackendId,
    fieldZh: string,
    fieldEn: string,
  ) => {
    const selected = choices.find((item) => item.id === selectedId);
    if (!selected || selected.available) return null;
    return (
      <div className="ap-banner ap-banner--warn" role="alert">
        {en
          ? `${fieldEn} "${selected.label}" is unavailable${selected.reason ? ` (${selected.reason})` : ""}. Please select an available Agent (such as Codex).`
          : `当前${fieldZh}「${selected.label}」不可用${selected.reason ? `（${selected.reason}）` : ""}，请改选可用的 Agent（如 Codex）。`}
      </div>
    );
  };

  const wasOpenRef = useRef(false);

  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (!justOpened) return;
    setTab(initialTab);
    setNotice(null);
    setSettingsDraft(snapshot.settings);
    void client
      .agentSecretStatus()
      .then((status) => setSecretStatus(status ?? {}))
      .catch(() => setSecretStatus({}));
    // Only reset draft on closed -> open transition so background snapshot updates never wipe user edits.
  }, [open, initialTab, client]);

  if (!open) return null;

  const showError = (err: unknown): void => {
    const text = err instanceof Error ? err.message : String(err);
    setNotice({ kind: "error", text });
  };

  const handlePickLocalFolder = async (): Promise<void> => {
    setNotice(null);
    try {
      const picked = await client.projectPickLocal();
      if (!picked) return;
      setProjectDraft((prev) => ({
        ...prev,
        locationKind: "local",
        path: picked.path,
        name: prev.name || picked.name || picked.path.split("/").filter(Boolean).pop() || "",
      }));
    } catch (err) {
      showError(err);
    }
  };

  const handleInspectWorkspaceYaml = async (): Promise<void> => {
    if (!projectDraft.path.trim()) {
      setNotice({
        kind: "error",
        text: en ? "Please enter or select a project path first" : "请先填写或选择项目路径",
      });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const location: AutopilotLocation =
        projectDraft.locationKind === "ssh"
          ? { kind: "ssh", hostId: projectDraft.hostId }
          : { kind: "local" };
      const yaml = await client.projectInspectYaml({
        location,
        path: projectDraft.path.trim(),
      });
      if (!yaml) {
        setNotice({
          kind: "error",
          text: en ? "No .moshi/workspace.yaml file detected" : "未检测到 .moshi/workspace.yaml 文件",
        });
        return;
      }
      setProjectDraft((prev) => ({
        ...prev,
        isolation: yaml.isolation ?? prev.isolation,
        baseBranch: yaml.baseBranch ?? prev.baseBranch,
        symlinksText: yaml.symlinks ? arrayToLines(yaml.symlinks) : prev.symlinksText,
        copyIgnoredText: yaml.copyIgnored ? arrayToLines(yaml.copyIgnored) : prev.copyIgnoredText,
        setupCommandsText: yaml.setupCommands
          ? arrayToLines(yaml.setupCommands)
          : prev.setupCommandsText,
        verifyCommandsText: yaml.verifyCommands
          ? arrayToLines(yaml.verifyCommands)
          : prev.verifyCommandsText,
        previewUrl: yaml.previewUrl ?? prev.previewUrl,
        crossReviewEnabled: yaml.crossReview?.enabled ?? prev.crossReviewEnabled,
        crossReviewBackend: yaml.crossReview?.reviewerBackend ?? prev.crossReviewBackend,
        crossReviewSpec: yaml.crossReview?.spec ?? prev.crossReviewSpec,
      }));
      setNotice({
        kind: "ok",
        text: en
          ? "Imported project settings from .moshi/workspace.yaml"
          : "已从 .moshi/workspace.yaml 导入项目配置",
      });
    } catch (err) {
      showError(err);
    } finally {
      setBusy(false);
    }
  };

  const handleSaveProject = async (): Promise<void> => {
    if (!projectDraft.name.trim() || !projectDraft.path.trim()) {
      setNotice({
        kind: "error",
        text: en ? "Project name and path are required" : "项目名称和路径不能为空",
      });
      return;
    }
    if (projectDraft.locationKind === "ssh" && !projectDraft.hostId) {
      setNotice({
        kind: "error",
        text: en ? "Please select a remote SSH host" : "请选择远程 SSH 主机",
      });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const boundForge = snapshot.forges.find((f) => f.id === projectDraft.forgeId);
      const input: SaveProjectInput = {
        id: projectDraft.id,
        name: projectDraft.name.trim(),
        location:
          projectDraft.locationKind === "ssh"
            ? { kind: "ssh", hostId: projectDraft.hostId }
            : { kind: "local" },
        path: projectDraft.path.trim(),
        forge:
          boundForge && projectDraft.repoPath.trim()
            ? {
                forgeId: boundForge.id,
                kind: boundForge.kind,
                repoPath: projectDraft.repoPath.trim(),
                baseUrl: boundForge.baseUrl,
              }
            : undefined,
        isolation: projectDraft.isolation,
        baseBranch: projectDraft.baseBranch.trim() || undefined,
        defaultBackend: projectDraft.defaultBackend,
        defaultModel: projectDraft.defaultModel.trim() || undefined,
        defaultEffort: projectDraft.defaultEffort,
        symlinks: linesToArray(projectDraft.symlinksText),
        copyIgnored: linesToArray(projectDraft.copyIgnoredText),
        setupCommands: linesToArray(projectDraft.setupCommandsText),
        verifyCommands: linesToArray(projectDraft.verifyCommandsText),
        previewUrl: projectDraft.previewUrl.trim() || undefined,
        crossReviewEnabled: projectDraft.crossReviewEnabled,
        crossReviewBackend: projectDraft.crossReviewBackend || undefined,
        crossReviewSpec: projectDraft.crossReviewSpec.trim() || undefined,
      };
      const saved = await client.projectSave(input);
      setProjectDraft(projectToDraft(saved, hosts));
      await onUpdated();
      setNotice({
        kind: "ok",
        text: en ? `Project "${saved.name}" saved` : `项目「${saved.name}」已保存`,
      });
    } catch (err) {
      showError(err);
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteProject = async (id: string): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      await client.projectDelete(id);
      setProjectDraft(emptyProjectDraft(snapshot.settings, hosts, snapshot.backends));
      await onUpdated();
      setNotice({ kind: "ok", text: en ? "Project deleted" : "项目已删除" });
    } catch (err) {
      showError(err);
    } finally {
      setBusy(false);
    }
  };

  const handleSaveForge = async (): Promise<void> => {
    if (!forgeDraft.name.trim() || !forgeDraft.baseUrl.trim()) {
      setNotice({
        kind: "error",
        text: en ? "Forge name and Base URL are required" : "Forge 名称和 Base URL 不能为空",
      });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const saved = await client.forgeSave({
        id: forgeDraft.id,
        kind: forgeDraft.kind,
        name: forgeDraft.name.trim(),
        baseUrl: forgeDraft.baseUrl.trim(),
        authMode: forgeDraft.authMode,
        token: forgeDraft.token.trim() || undefined,
      });
      setForgeDraft(forgeToDraft(saved));
      await onUpdated();
      setNotice({
        kind: "ok",
        text: en ? `Git Forge "${saved.name}" saved` : `Git Forge「${saved.name}」已保存`,
      });
    } catch (err) {
      showError(err);
    } finally {
      setBusy(false);
    }
  };

  const handleTestForge = async (): Promise<void> => {
    if (!forgeDraft.baseUrl.trim()) {
      setForgeTestMsg({
        ok: false,
        text: en ? "Please enter a Base URL first" : "请先填写 Base URL",
      });
      return;
    }
    setBusy(true);
    setForgeTestMsg(null);
    try {
      const res = await client.forgeTest({
        id: forgeDraft.id,
        kind: forgeDraft.kind,
        baseUrl: forgeDraft.baseUrl.trim(),
        authMode: forgeDraft.authMode,
        token: forgeDraft.token.trim() || undefined,
      });
      setForgeTestMsg({
        ok: res.ok,
        text: res.username ? `${res.message} (${res.username})` : res.message,
      });
    } catch (err) {
      setForgeTestMsg({
        ok: false,
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteForge = async (id: string): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      await client.forgeDelete(id);
      setForgeDraft(emptyForgeDraft("github", en));
      await onUpdated();
      setNotice({
        kind: "ok",
        text: en ? "Git Forge instance deleted" : "Git Forge 实例已删除",
      });
    } catch (err) {
      showError(err);
    } finally {
      setBusy(false);
    }
  };

  const buildWatcherSource = (): WatcherSource | undefined => {
    if (loopDraft.triggerKind !== "watcher") return undefined;
    switch (loopDraft.watcherKind) {
      case "command":
        return { kind: "command", command: loopDraft.watcherCommand.trim() };
      case "forge_prs":
        return {
          kind: "forge_prs",
          states: ["open"],
          onlyUnreviewed: loopDraft.watcherOnlyUnreviewed,
        };
      case "forge_ci_failed":
        return {
          kind: "forge_ci_failed",
          branch: loopDraft.watcherBranch.trim() || undefined,
        };
      case "forge_issues":
        return {
          kind: "forge_issues",
          labels: loopDraft.watcherLabelsText
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
        };
    }
  };

  const intervalMinutes = Number(loopDraft.intervalMinutes);
  const invalidInterval = !Number.isSafeInteger(intervalMinutes) || intervalMinutes < 1;
  const dailyTime = loopDraft.triggerKind === "schedule" ? loopDraft.dailyTime || undefined : undefined;
  const invalidTime = dailyTime !== undefined && !/^([01]\d|2[0-3]):[0-5]\d$/u.test(dailyTime);

  const handleSaveLoop = async (): Promise<void> => {
    if (invalidInterval || invalidTime) {
      setNotice(null);
      (invalidInterval ? intervalRef : dailyTimeRef).current?.focus();
      return;
    }
    if (!loopDraft.projectId || !loopDraft.name.trim() || !loopDraft.prompt.trim()) {
      setNotice({
        kind: "error",
        text: en
          ? "Please select a project and enter a loop name and prompt"
          : "请选择项目，并填写循环名称和执行指令",
      });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const payload: SaveLoopInput = {
        id: loopDraft.id,
        projectId: loopDraft.projectId,
        name: loopDraft.name.trim(),
        runKind: loopDraft.runKind,
        triggerKind: loopDraft.triggerKind,
        enabled: loopDraft.enabled,
        prompt: loopDraft.prompt.trim(),
        readOnly: loopDraft.readOnly,
        backend: loopDraft.backend || undefined,
        intervalMinutes,
        dailyTime,
        watcher: buildWatcherSource(),
        crossReviewEnabled: loopDraft.crossReviewEnabled,
      };
      const saved = await client.loopSave(payload);
      setLoopDraft(loopToDraft(saved));
      await onUpdated();
      setNotice({
        kind: "ok",
        text: en ? `Autopilot loop "${saved.name}" saved` : `自治循环「${saved.name}」已保存`,
      });
    } catch (err) {
      showError(err);
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteLoop = async (id: string): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      await client.loopDelete(id);
      setLoopDraft(emptyLoopDraft(snapshot.projects));
      await onUpdated();
      setNotice({ kind: "ok", text: en ? "Autopilot loop deleted" : "自治循环已删除" });
    } catch (err) {
      showError(err);
    } finally {
      setBusy(false);
    }
  };

  const handleRunLoopNow = async (id: string): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      const run = await client.loopRunNow(id);
      await onUpdated();
      setNotice({
        kind: "ok",
        text: run
          ? en
            ? `Triggered run: ${run.title}`
            : `已触发运行：${run.title}`
          : en
            ? "Probe completed (no new changes requiring a run)"
            : "已触发探测（当前无新变更需启动任务）",
      });
    } catch (err) {
      showError(err);
    } finally {
      setBusy(false);
    }
  };

  const handleSaveSettings = async (): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      const saved = await client.settingsSave({
        ...settingsDraft,
        maxConcurrentRuns: Math.max(1, Number(settingsDraft.maxConcurrentRuns) || 1),
        defaultMaxRounds: Math.max(1, Number(settingsDraft.defaultMaxRounds) || 1),
        defaultMaxVerifyRetries: Math.max(0, Number(settingsDraft.defaultMaxVerifyRetries) || 0),
        defaultMaxReviewRetries: Math.max(0, Number(settingsDraft.defaultMaxReviewRetries) || 0),
        maxDurationMinutes: Math.max(5, Number(settingsDraft.maxDurationMinutes) || 5),
        maxSubWorkerDepth: Math.max(0, Number(settingsDraft.maxSubWorkerDepth) || 0),
      });
      setSettingsDraft(saved);
      await onUpdated();
      setNotice({ kind: "ok", text: en ? "Global settings saved" : "全局设置已保存" });
    } catch (err) {
      showError(err);
    } finally {
      setBusy(false);
    }
  };

  const handleSaveDeepSeekKey = async (): Promise<void> => {
    if (!deepseekKey.trim()) return;
    setBusy(true);
    setNotice(null);
    try {
      await client.agentSecretSet({ provider: "deepseek", secret: deepseekKey.trim() });
      setDeepseekKey("");
      const status = await client.agentSecretStatus();
      setSecretStatus(status ?? { deepseek: true });
      setNotice({
        kind: "ok",
        text: en
          ? "DeepSeek API Key saved to macOS Keychain"
          : "DeepSeek API Key 已保存到 macOS Keychain",
      });
    } catch (err) {
      showError(err);
    } finally {
      setBusy(false);
    }
  };

  const handleClearDeepSeekKey = async (): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      await client.agentSecretClear({ provider: "deepseek" });
      const status = await client.agentSecretStatus();
      setSecretStatus(status ?? { deepseek: false });
      setNotice({ kind: "ok", text: en ? "DeepSeek API Key cleared" : "已清除 DeepSeek API Key" });
    } catch (err) {
      showError(err);
    } finally {
      setBusy(false);
    }
  };

  const saveAction = {
    projects: { label: en ? "Save Project" : "保存项目", run: handleSaveProject },
    forges: { label: en ? "Save Forge" : "保存 Forge", run: handleSaveForge },
    loops: { label: en ? "Save Loop" : "保存循环", run: handleSaveLoop },
    settings: { label: en ? "Save Global Settings" : "保存全局设置", run: handleSaveSettings },
  }[tab];
  const deleteAction = {
    projects: projectDraft.id && { id: projectDraft.id, label: en ? "Delete Project" : "删除项目", run: handleDeleteProject },
    forges: forgeDraft.id && { id: forgeDraft.id, label: en ? "Delete Instance" : "删除实例", run: handleDeleteForge },
    loops: loopDraft.id && { id: loopDraft.id, label: en ? "Delete Loop" : "删除循环", run: handleDeleteLoop },
    settings: undefined,
  }[tab];

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      className="ap-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={en ? "Autopilot Settings" : "Autopilot 配置中心"}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="ap-modal ap-modal--wide">
        <div className="ap-modal__header">
          <div>
            <h2 className="ap-modal__title">
              {en ? "Autopilot IDE Settings" : "Autopilot IDE 配置中心"}
            </h2>
            <p className="ap-modal__subtitle">
              {en
                ? "Manage local/SSH projects, GitHub / self-hosted GitLab, autopilot loops & watchers, and execution budgets"
                : "管理本地/SSH 项目、GitHub / 自托管 GitLab、自治循环 Watcher 与执行预算"}
            </p>
          </div>
          <button type="button" className="ap-btn ap-modal__close" aria-label={en ? "Close" : "关闭"} onClick={onClose}>
            ×
          </button>
        </div>

        <div className="ap-tabs" role="tablist">
          {(
            [
              ["projects", en ? `Projects (${snapshot.projects.length})` : `项目 (${snapshot.projects.length})`],
              ["forges", en ? `Git Forges (${snapshot.forges.length})` : `Git Forge (${snapshot.forges.length})`],
              ["loops", en ? `Loops & Watchers (${snapshot.loops.length})` : `自治循环 & Watcher (${snapshot.loops.length})`],
              ["settings", en ? "Global Settings" : "全局设置"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              className={`ap-tab ${tab === id ? "is-active" : ""}`}
              onClick={() => {
                setTab(id);
                setNotice(null);
              }}
            >
              {label}
            </button>
          ))}
        </div>

        {notice && (
          <div
            className={`ap-banner ${notice.kind === "error" ? "ap-banner--danger" : "ap-banner--ok"}`}
            role="status"
          >
            {notice.text}
          </div>
        )}

        <div className="ap-modal__body">
          {tab === "projects" && (
            <div className="ap-settings-split">
              <div className="ap-settings-list">
                <button
                  type="button"
                  className="ap-btn ap-btn--primary ap-btn--block"
                  onClick={() => setProjectDraft(emptyProjectDraft(snapshot.settings, hosts, snapshot.backends))}
                >
                  {en ? "+ New Project" : "+ 新建项目"}
                </button>
                {snapshot.projects.map((project) => (
                  <button
                    key={project.id}
                    type="button"
                    className={`ap-settings-list__item ${
                      projectDraft.id === project.id ? "is-selected" : ""
                    }`}
                    onClick={() => setProjectDraft(projectToDraft(project, hosts))}
                  >
                    <div className="ap-settings-list__title">{project.name}</div>
                    <div className="ap-settings-list__meta">
                      <span className="ap-pill">
                        {project.location.kind === "local" ? "Local" : "SSH"}
                      </span>
                      <span className="ap-pill">{project.isolation}</span>
                      {project.forge && (
                        <span className="ap-pill">
                          {project.forge.kind === "github" ? "GitHub" : "GitLab"}
                        </span>
                      )}
                    </div>
                  </button>
                ))}
              </div>

              <div className="ap-settings-form">
                <div className="ap-form-grid">
                  <label className="ap-field">
                    <span>{en ? "Project Name" : "项目名称"}</span>
                    <input
                      className="ap-input"
                      value={projectDraft.name}
                      placeholder={en ? "e.g. elo" : "例如 elo"}
                      onChange={(e) => setProjectDraft({ ...projectDraft, name: e.target.value })}
                    />
                  </label>

                  <label className="ap-field">
                    <span>{en ? "Environment" : "执行环境"}</span>
                    <select
                      className="ap-select"
                      value={projectDraft.locationKind}
                      onChange={(e) =>
                        setProjectDraft({
                          ...projectDraft,
                          locationKind: e.target.value === "ssh" ? "ssh" : "local",
                        })
                      }
                    >
                      <option value="local">{en ? "Local Mac" : "本地 Mac (Local)"}</option>
                      <option value="ssh">{en ? "Remote Host (SSH)" : "远程主机 (SSH)"}</option>
                    </select>
                  </label>
                </div>

                {projectDraft.locationKind === "ssh" && (
                  <label className="ap-field">
                    <span>{en ? "SSH Host" : "SSH 主机"}</span>
                    <select
                      className="ap-select"
                      value={projectDraft.hostId}
                      onChange={(e) => setProjectDraft({ ...projectDraft, hostId: e.target.value })}
                    >
                      <option value="">{en ? "Select a host..." : "请选择主机..."}</option>
                      {hosts.map((h) => (
                        <option key={h.host.id} value={h.host.id}>
                          {h.host.displayName} ({h.host.username}@{h.host.address})
                        </option>
                      ))}
                    </select>
                  </label>
                )}

                <div className="ap-field">
                  <span>{en ? "Absolute Repository Path" : "仓库绝对路径"}</span>
                  <div className="ap-input-row">
                    <input
                      className="ap-input"
                      value={projectDraft.path}
                      placeholder={
                        projectDraft.locationKind === "local"
                          ? "/Users/you/workspace/repo"
                          : "/home/dev/workspace/repo"
                      }
                      onChange={(e) => setProjectDraft({ ...projectDraft, path: e.target.value })}
                    />
                    {projectDraft.locationKind === "local" && (
                      <button
                        type="button"
                        className="ap-btn ap-btn--ghost"
                        onClick={() => void handlePickLocalFolder()}
                      >
                        {en ? "Choose Folder" : "选择目录"}
                      </button>
                    )}
                    <button
                      type="button"
                      className="ap-btn ap-btn--ghost"
                      disabled={busy}
                      onClick={() => void handleInspectWorkspaceYaml()}
                    >
                      {en ? "Import .moshi/workspace.yaml" : "导入 .moshi/workspace.yaml"}
                    </button>
                  </div>
                </div>

                <div className="ap-form-grid">
                  <label className="ap-field">
                    <span>{en ? "Isolation Mode" : "隔离模式"}</span>
                    <select
                      className="ap-select"
                      value={projectDraft.isolation}
                      onChange={(e) =>
                        setProjectDraft({
                          ...projectDraft,
                          isolation: e.target.value === "direct_lock" ? "direct_lock" : "worktree",
                        })
                      }
                    >
                      <option value="worktree">
                        {en
                          ? "worktree (isolated branch & directory, recommended)"
                          : "worktree（独立分支与目录，推荐）"}
                      </option>
                      <option value="direct_lock">
                        {en
                          ? "direct_lock (exclusive lock on shared build directory)"
                          : "direct_lock（共享构建目录独占锁）"}
                      </option>
                    </select>
                  </label>

                  <label className="ap-field">
                    <span>{en ? "Base Branch (baseBranch)" : "基准分支 (baseBranch)"}</span>
                    <input
                      className="ap-input"
                      value={projectDraft.baseBranch}
                      placeholder="main"
                      onChange={(e) =>
                        setProjectDraft({ ...projectDraft, baseBranch: e.target.value })
                      }
                    />
                  </label>
                </div>

                <div className="ap-form-grid">
                  <label className="ap-field">
                    <span>{en ? "Linked Git Forge" : "绑定 Git Forge"}</span>
                    <select
                      className="ap-select"
                      value={projectDraft.forgeId}
                      onChange={(e) =>
                        setProjectDraft({ ...projectDraft, forgeId: e.target.value })
                      }
                    >
                      <option value="">{en ? "None" : "不绑定"}</option>
                      {snapshot.forges.map((forge) => (
                        <option key={forge.id} value={forge.id}>
                          {forge.name} ({forge.kind} · {forge.baseUrl})
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="ap-field">
                    <span>{en ? "Forge Repo Path (repoPath)" : "Forge 仓库路径 (repoPath)"}</span>
                    <input
                      className="ap-input"
                      value={projectDraft.repoPath}
                      placeholder={
                        en
                          ? "owner/repo or group/subgroup/project"
                          : "owner/repo 或 group/subgroup/project"
                      }
                      onChange={(e) =>
                        setProjectDraft({ ...projectDraft, repoPath: e.target.value })
                      }
                    />
                  </label>
                </div>

                <div className="ap-form-grid ap-form-grid--3">
                  <label className="ap-field">
                    <span>{en ? "Default Agent" : "默认 Agent"}</span>
                    <select
                      className="ap-select"
                      value={projectDraft.defaultBackend}
                      onChange={(e) =>
                        setProjectDraft({ ...projectDraft, defaultBackend: e.target.value })
                      }
                    >
                      {renderBackendOptions(projectBackendChoices)}
                    </select>
                  </label>

                  <label className="ap-field">
                    <span>{en ? "Default Model (optional)" : "默认模型（可选）"}</span>
                    <input
                      className="ap-input"
                      value={projectDraft.defaultModel}
                      placeholder={en ? "Leave blank for default" : "留空使用默认"}
                      onChange={(e) =>
                        setProjectDraft({ ...projectDraft, defaultModel: e.target.value })
                      }
                    />
                  </label>

                  <label className="ap-field">
                    <span>{en ? "Reasoning Effort" : "推理深度"}</span>
                    <select
                      className="ap-select"
                      value={projectDraft.defaultEffort}
                      onChange={(e) =>
                        setProjectDraft({
                          ...projectDraft,
                          defaultEffort: e.target.value as ReasoningEffort,
                        })
                      }
                    >
                      {reasoningEfforts.map((effort) => (
                        <option key={effort} value={effort}>
                          {effort}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>

                {renderUnavailableBackendHint(
                  projectBackendChoices,
                  projectDraft.defaultBackend,
                  "默认 Agent",
                  "Default Agent",
                )}

                <div className="ap-form-grid">
                  <label className="ap-field">
                    <span>{en ? "Symlinks (one per line)" : "Symlinks（每行一项）"}</span>
                    <textarea
                      className="ap-textarea"
                      rows={2}
                      value={projectDraft.symlinksText}
                      placeholder={"node_modules\n.venv"}
                      onChange={(e) =>
                        setProjectDraft({ ...projectDraft, symlinksText: e.target.value })
                      }
                    />
                  </label>

                  <label className="ap-field">
                    <span>{en ? "Copy Ignored (one per line)" : "Copy Ignored（每行一项）"}</span>
                    <textarea
                      className="ap-textarea"
                      rows={2}
                      value={projectDraft.copyIgnoredText}
                      placeholder={".env\n.env.local"}
                      onChange={(e) =>
                        setProjectDraft({ ...projectDraft, copyIgnoredText: e.target.value })
                      }
                    />
                  </label>
                </div>

                <div className="ap-form-grid">
                  <label className="ap-field">
                    <span>{en ? "Setup Commands (one per line)" : "Setup 命令（每行一条）"}</span>
                    <textarea
                      className="ap-textarea"
                      rows={2}
                      value={projectDraft.setupCommandsText}
                      placeholder="npm run prepare"
                      onChange={(e) =>
                        setProjectDraft({ ...projectDraft, setupCommandsText: e.target.value })
                      }
                    />
                  </label>

                  <label className="ap-field">
                    <span>
                      {en
                        ? "Verification Commands (verifyCommands, one per line)"
                        : "独立验收命令 verifyCommands（每行一条）"}
                    </span>
                    <textarea
                      className="ap-textarea"
                      rows={2}
                      value={projectDraft.verifyCommandsText}
                      placeholder={"npm run typecheck\nnpm test"}
                      onChange={(e) =>
                        setProjectDraft({ ...projectDraft, verifyCommandsText: e.target.value })
                      }
                    />
                  </label>
                </div>

                <label className="ap-field">
                  <span>
                    {en
                      ? "Preview URL (for Embedded Browser & Design Mode)"
                      : "预览地址 previewUrl（用于内嵌浏览器 & Design Mode）"}
                  </span>
                  <input
                    className="ap-input"
                    value={projectDraft.previewUrl}
                    placeholder="http://127.0.0.1:5173"
                    onChange={(e) =>
                      setProjectDraft({ ...projectDraft, previewUrl: e.target.value })
                    }
                  />
                </label>

                <div className="ap-subsection">
                  <label className="ap-checkbox">
                    <input
                      type="checkbox"
                      checked={projectDraft.crossReviewEnabled}
                      onChange={(e) =>
                        setProjectDraft({
                          ...projectDraft,
                          crossReviewEnabled: e.target.checked,
                        })
                      }
                    />
                    <span>
                      {en
                        ? "Enable read-only cross-model review (Cross-Review)"
                        : "启用跨模型只读交叉复审（Cross-Review）"}
                    </span>
                  </label>

                  {projectDraft.crossReviewEnabled && (
                    <>
                      <div className="ap-form-grid">
                        <label className="ap-field">
                          <span>{en ? "Reviewer Agent" : "复审 Agent"}</span>
                          <select
                            className="ap-select"
                            value={projectDraft.crossReviewBackend}
                            onChange={(e) =>
                              setProjectDraft({
                                ...projectDraft,
                                crossReviewBackend: e.target.value,
                              })
                            }
                          >
                            {renderBackendOptions(projectCrossReviewChoices)}
                          </select>
                        </label>
                        <label className="ap-field">
                          <span>{en ? "Review Guidelines (optional)" : "复审规范（可选）"}</span>
                          <input
                            className="ap-input"
                            value={projectDraft.crossReviewSpec}
                            placeholder={
                              en
                                ? "e.g. Only block on P0/P1 critical issues"
                                : "例如：仅阻塞 P0/P1 严重缺陷"
                            }
                            onChange={(e) =>
                              setProjectDraft({ ...projectDraft, crossReviewSpec: e.target.value })
                            }
                          />
                        </label>
                      </div>
                      {renderUnavailableBackendHint(
                        projectCrossReviewChoices,
                        projectDraft.crossReviewBackend,
                        "复审 Agent",
                        "Reviewer Agent",
                      )}
                    </>
                  )}
                </div>
              </div>
            </div>
          )}

          {tab === "forges" && (
            <div className="ap-settings-split">
              <div className="ap-settings-list">
                <div className="ap-forge-presets">
                  <button
                    type="button"
                    className="ap-btn ap-btn--primary ap-btn--sm"
                    onClick={() => {
                      setForgeDraft(emptyForgeDraft("github", en));
                      setForgeTestMsg(null);
                    }}
                  >
                    + GitHub
                  </button>
                  <button
                    type="button"
                    className="ap-btn ap-btn--ghost ap-btn--sm"
                    onClick={() => {
                      setForgeDraft(emptyForgeDraft("gitlab", en));
                      setForgeTestMsg(null);
                    }}
                  >
                    + GitLab.com
                  </button>
                  <button
                    type="button"
                    className="ap-btn ap-btn--ghost ap-btn--sm"
                    onClick={() => {
                      setForgeDraft(emptyForgeDraft("selfhosted", en));
                      setForgeTestMsg(null);
                    }}
                  >
                    {en ? "+ Self-Hosted GitLab" : "+ 自托管 GitLab"}
                  </button>
                </div>
                {snapshot.forges.map((forge) => (
                  <button
                    key={forge.id}
                    type="button"
                    className={`ap-settings-list__item ${
                      forgeDraft.id === forge.id ? "is-selected" : ""
                    }`}
                    onClick={() => {
                      setForgeDraft(forgeToDraft(forge));
                      setForgeTestMsg(null);
                    }}
                  >
                    <div className="ap-settings-list__title">{forge.name}</div>
                    <div className="ap-settings-list__meta">
                      <span className="ap-pill">
                        {forge.kind === "github" ? "GitHub" : "GitLab"}
                      </span>
                      <span className="ap-pill">{forge.authMode}</span>
                      {forge.hasToken && <span className="ap-pill ap-pill--ok">Keychain</span>}
                    </div>
                  </button>
                ))}
              </div>

              <div className="ap-settings-form">
                <div className="ap-form-grid">
                  <label className="ap-field">
                    <span>{en ? "Instance Name" : "实例名称"}</span>
                    <input
                      className="ap-input"
                      value={forgeDraft.name}
                      placeholder={en ? "e.g. Internal GitLab" : "例如 公司内网 GitLab"}
                      onChange={(e) => setForgeDraft({ ...forgeDraft, name: e.target.value })}
                    />
                  </label>
                  <label className="ap-field">
                    <span>{en ? "Forge Type" : "Forge 类型"}</span>
                    <select
                      className="ap-select"
                      value={forgeDraft.kind}
                      onChange={(e) =>
                        setForgeDraft({
                          ...forgeDraft,
                          kind: e.target.value === "gitlab" ? "gitlab" : "github",
                        })
                      }
                    >
                      <option value="github">GitHub</option>
                      <option value="gitlab">GitLab / Self-Hosted GitLab</option>
                    </select>
                  </label>
                </div>

                <label className="ap-field">
                  <span>Base URL / Hostname</span>
                  <input
                    className="ap-input"
                    value={forgeDraft.baseUrl}
                    placeholder="github.com / https://gitlab.com / https://gitlab.example.com"
                    onChange={(e) => setForgeDraft({ ...forgeDraft, baseUrl: e.target.value })}
                  />
                </label>

                <label className="ap-field">
                  <span>{en ? "Authentication" : "认证方式"}</span>
                  <select
                    className="ap-select"
                    value={forgeDraft.authMode}
                    onChange={(e) =>
                      setForgeDraft({
                        ...forgeDraft,
                        authMode: e.target.value === "token" ? "token" : "cli",
                      })
                    }
                  >
                    <option value="cli">
                      {en
                        ? "CLI Mode (prefer local gh / glab login)"
                        : "CLI 模式（优先使用本机 gh / glab 登录态）"}
                    </option>
                    <option value="token">
                      {en
                        ? "API Token Mode (PAT stored in macOS Keychain)"
                        : "API Token 模式（macOS Keychain 存储 PAT）"}
                    </option>
                  </select>
                </label>

                <label className="ap-field">
                  <span>
                    {en
                      ? "Personal Access Token (saved to macOS Keychain)"
                      : "Personal Access Token（保存到 macOS Keychain）"}
                    {forgeDraft.hasToken ? (en ? " · Saved" : " · 当前已保存") : ""}
                  </span>
                  <input
                    type="password"
                    className="ap-input"
                    value={forgeDraft.token}
                    placeholder={
                      forgeDraft.hasToken
                        ? en
                          ? "Leave blank to keep existing Keychain token, or enter a new token to replace"
                          : "留空保持现有 Keychain Token，或输入新 Token 覆盖"
                        : en
                          ? "e.g. GitLab or GitHub personal access token"
                          : "例如 GitLab 或 GitHub 个人访问令牌"
                    }
                    onChange={(e) => setForgeDraft({ ...forgeDraft, token: e.target.value })}
                  />
                </label>

                {forgeTestMsg && (
                  <div
                    className={`ap-banner ${
                      forgeTestMsg.ok ? "ap-banner--ok" : "ap-banner--danger"
                    }`}
                  >
                    {forgeTestMsg.text}
                  </div>
                )}
              </div>
            </div>
          )}

          {tab === "loops" && (
            <div className="ap-settings-split">
              <div className="ap-settings-list">
                <button
                  type="button"
                  className="ap-btn ap-btn--primary ap-btn--block"
                  onClick={() => setLoopDraft(emptyLoopDraft(snapshot.projects))}
                >
                  {en ? "+ New Loop / Watcher" : "+ 新建自治循环 / Watcher"}
                </button>
                {snapshot.loops.map((loop) => {
                  const project = snapshot.projects.find((p) => p.id === loop.projectId);
                  return (
                    <div
                      key={loop.id}
                      className={`ap-settings-list__item ${
                        loopDraft.id === loop.id ? "is-selected" : ""
                      }`}
                    >
                      <button
                        type="button"
                        className="ap-settings-list__select"
                        onClick={() => setLoopDraft(loopToDraft(loop))}
                      >
                        <div className="ap-settings-list__title">{loop.name}</div>
                        <div className="ap-settings-list__meta">
                          <span className={`ap-pill ${loop.enabled ? "ap-pill--ok" : ""}`}>
                            {loop.enabled ? (en ? "Enabled" : "启用") : en ? "Disabled" : "停用"}
                          </span>
                          <span className="ap-pill">{loop.triggerKind}</span>
                          {project && <span className="ap-muted">{project.name}</span>}
                        </div>
                      </button>
                      <button
                        type="button"
                        className="ap-btn ap-btn--ghost ap-btn--sm"
                        disabled={busy}
                        onClick={() => void handleRunLoopNow(loop.id)}
                      >
                        {en ? "▶ Run Now" : "▶ 立即运行"}
                      </button>
                    </div>
                  );
                })}
              </div>

              <div className="ap-settings-form">
                <div className="ap-form-grid">
                  <label className="ap-field">
                    <span>{en ? "Loop Name" : "循环名称"}</span>
                    <input
                      className="ap-input"
                      value={loopDraft.name}
                      placeholder={
                        en
                          ? "e.g. Nightly security & performance audit"
                          : "例如 每日夜间安全与性能巡检"
                      }
                      onChange={(e) => setLoopDraft({ ...loopDraft, name: e.target.value })}
                    />
                  </label>
                  <label className="ap-field">
                    <span>{en ? "Target Project" : "目标项目"}</span>
                    <select
                      className="ap-select"
                      value={loopDraft.projectId}
                      onChange={(e) => setLoopDraft({ ...loopDraft, projectId: e.target.value })}
                    >
                      <option value="">{en ? "Select a project..." : "请选择项目..."}</option>
                      {snapshot.projects.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>

                <div className="ap-form-grid ap-form-grid--3">
                  <label className="ap-field">
                    <span>{en ? "Trigger Type" : "触发类型"}</span>
                    <select
                      className="ap-select"
                      value={loopDraft.triggerKind}
                      onChange={(e) =>
                        setLoopDraft({
                          ...loopDraft,
                          triggerKind: e.target.value as LoopDraft["triggerKind"],
                        })
                      }
                    >
                      <option value="schedule">
                        {en ? "Scheduled (schedule)" : "定时计划 (schedule)"}
                      </option>
                      <option value="continuous">
                        {en ? "Continuous (continuous)" : "持续巡检 (continuous)"}
                      </option>
                      <option value="watcher">
                        {en ? "Event Watcher (watcher)" : "事件监听 (watcher)"}
                      </option>
                    </select>
                  </label>

                  <label className="ap-field">
                    <span>{en ? "Task Type" : "任务类型"}</span>
                    <select
                      className="ap-select"
                      value={loopDraft.runKind}
                      onChange={(e) =>
                        setLoopDraft({
                          ...loopDraft,
                          runKind: e.target.value as AutopilotRunKind,
                        })
                      }
                    >
                      {runKindOptions.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="ap-field">
                    <span>
                      {en ? "Polling / Run Interval (minutes)" : "轮询/执行间隔（分钟）"}
                    </span>
                    <input
                      ref={intervalRef}
                      type="number"
                      min={1}
                      step={1}
                      required
                      aria-invalid={invalidInterval}
                      aria-describedby={invalidInterval ? intervalErrorId : undefined}
                      className="ap-input"
                      value={loopDraft.intervalMinutes}
                      onChange={(e) => {
                        setNotice(null);
                        setLoopDraft({ ...loopDraft, intervalMinutes: e.target.value });
                      }}
                    />
                    {invalidInterval && (
                      <span id={intervalErrorId} className="ap-field__error" role="alert">
                        {en ? "Enter a whole number of minutes, at least 1." : "间隔至少 1 分钟，请输入整数。"}
                      </span>
                    )}
                  </label>
                </div>

                {loopDraft.triggerKind === "schedule" && (
                  <label className="ap-field">
                    <span>
                      {en ? "Daily Fixed Time (optional, HH:MM)" : "每日固定时间（可选，HH:MM）"}
                    </span>
                    <input
                      ref={dailyTimeRef}
                      className="ap-input"
                      aria-invalid={invalidTime}
                      aria-describedby={invalidTime ? dailyTimeErrorId : undefined}
                      value={loopDraft.dailyTime}
                      placeholder={en ? "e.g. 02:30" : "例如 02:30"}
                      onChange={(e) => {
                        setNotice(null);
                        setLoopDraft({ ...loopDraft, dailyTime: e.target.value });
                      }}
                    />
                    {invalidTime && (
                      <span id={dailyTimeErrorId} className="ap-field__error" role="alert">
                        {en ? "Use HH:MM (00:00–23:59) or leave blank." : "请按 HH:MM 格式输入时间（00:00–23:59），或留空。"}
                      </span>
                    )}
                  </label>
                )}

                {loopDraft.triggerKind === "watcher" && (
                  <div className="ap-subsection">
                    <label className="ap-field">
                      <span>{en ? "Watcher Source" : "Watcher 探测源"}</span>
                      <select
                        className="ap-select"
                        value={loopDraft.watcherKind}
                        onChange={(e) =>
                          setLoopDraft({
                            ...loopDraft,
                            watcherKind: e.target.value as WatcherSource["kind"],
                          })
                        }
                      >
                        <option value="command">
                          {en ? "Shell Command Probe (command)" : "Shell 命令探测 (command)"}
                        </option>
                        <option value="forge_prs">
                          {en ? "New PR / MR (forge_prs)" : "新 PR / MR (forge_prs)"}
                        </option>
                        <option value="forge_ci_failed">
                          {en
                            ? "Failed CI / Pipeline (forge_ci_failed)"
                            : "失败 CI / Pipeline (forge_ci_failed)"}
                        </option>
                        <option value="forge_issues">
                          {en ? "Issue Labels (forge_issues)" : "Issue 标签 (forge_issues)"}
                        </option>
                      </select>
                    </label>

                    {loopDraft.watcherKind === "command" && (
                      <label className="ap-field">
                        <span>
                          {en
                            ? "Probe Shell Command (triggers on non-zero exit or output change)"
                            : "探测 Shell 命令（非零退出或输出变化时触发）"}
                        </span>
                        <input
                          className="ap-input"
                          value={loopDraft.watcherCommand}
                          placeholder={
                            en
                              ? "e.g. test ! -f /tmp/train_failed.flag"
                              : "例如 test ! -f /tmp/train_failed.flag"
                          }
                          onChange={(e) =>
                            setLoopDraft({ ...loopDraft, watcherCommand: e.target.value })
                          }
                        />
                      </label>
                    )}

                    {loopDraft.watcherKind === "forge_prs" && (
                      <label className="ap-checkbox">
                        <input
                          type="checkbox"
                          checked={loopDraft.watcherOnlyUnreviewed}
                          onChange={(e) =>
                            setLoopDraft({
                              ...loopDraft,
                              watcherOnlyUnreviewed: e.target.checked,
                            })
                          }
                        />
                        <span>
                          {en
                            ? "Only trigger on unreviewed open PRs / MRs"
                            : "仅触发未 Review 的开放 PR / MR"}
                        </span>
                      </label>
                    )}

                    {loopDraft.watcherKind === "forge_ci_failed" && (
                      <label className="ap-field">
                        <span>{en ? "Branch Filter (optional)" : "限定分支（可选）"}</span>
                        <input
                          className="ap-input"
                          value={loopDraft.watcherBranch}
                          placeholder={
                            en
                              ? "Leave blank for all branches, or enter e.g. main"
                              : "留空监听全部分支，或填写 main"
                          }
                          onChange={(e) =>
                            setLoopDraft({ ...loopDraft, watcherBranch: e.target.value })
                          }
                        />
                      </label>
                    )}

                    {loopDraft.watcherKind === "forge_issues" && (
                      <label className="ap-field">
                        <span>
                          {en ? "Watched Labels (comma-separated)" : "监听 Labels（逗号分隔）"}
                        </span>
                        <input
                          className="ap-input"
                          value={loopDraft.watcherLabelsText}
                          placeholder="bug, autopilot"
                          onChange={(e) =>
                            setLoopDraft({ ...loopDraft, watcherLabelsText: e.target.value })
                          }
                        />
                      </label>
                    )}
                  </div>
                )}

                <label className="ap-field">
                  <span>{en ? "Prompt" : "执行指令 (Prompt)"}</span>
                  <textarea
                    className="ap-textarea"
                    rows={4}
                    value={loopDraft.prompt}
                    placeholder={
                      en
                        ? "Describe the checks, reproduction, or fix steps the Agent should run when triggered"
                        : "描述触发后 Agent 应执行的检查、复现或修复步骤"
                    }
                    onChange={(e) => setLoopDraft({ ...loopDraft, prompt: e.target.value })}
                  />
                </label>

                <div className="ap-checkbox-row">
                  <label className="ap-checkbox">
                    <input
                      type="checkbox"
                      checked={loopDraft.enabled}
                      onChange={(e) => setLoopDraft({ ...loopDraft, enabled: e.target.checked })}
                    />
                    <span>{en ? "Enable this loop" : "启用该循环"}</span>
                  </label>
                  <label className="ap-checkbox">
                    <input
                      type="checkbox"
                      checked={loopDraft.readOnly}
                      onChange={(e) => setLoopDraft({ ...loopDraft, readOnly: e.target.checked })}
                    />
                    <span>
                      {en
                        ? "Read-only audit mode (finishes silently if no findings)"
                        : "只读巡检模式（零发现将自动静默完成）"}
                    </span>
                  </label>
                  <label className="ap-checkbox">
                    <input
                      type="checkbox"
                      checked={loopDraft.crossReviewEnabled}
                      onChange={(e) =>
                        setLoopDraft({ ...loopDraft, crossReviewEnabled: e.target.checked })
                      }
                    />
                    <span>{en ? "Enable Cross-Review" : "启用交叉复审"}</span>
                  </label>
                </div>
              </div>
            </div>
          )}

          {tab === "settings" && (
            <div className="ap-settings-single">
              <div className="ap-form-grid ap-form-grid--3">
                <label className="ap-field">
                  <span>{en ? "Max Concurrent Runs" : "最大并发任务数"}</span>
                  <input
                    type="number"
                    min={1}
                    className="ap-input"
                    value={settingsDraft.maxConcurrentRuns}
                    onChange={(e) =>
                      setSettingsDraft({
                        ...settingsDraft,
                        maxConcurrentRuns: Number(e.target.value),
                      })
                    }
                  />
                </label>
                <label className="ap-field">
                  <span>
                    {en ? "Default Max Rounds (maxRounds)" : "默认最大轮数 (maxRounds)"}
                  </span>
                  <input
                    type="number"
                    min={1}
                    className="ap-input"
                    value={settingsDraft.defaultMaxRounds}
                    onChange={(e) =>
                      setSettingsDraft({
                        ...settingsDraft,
                        defaultMaxRounds: Number(e.target.value),
                      })
                    }
                  />
                </label>
                <label className="ap-field">
                  <span>{en ? "Max Run Duration (minutes)" : "单任务最大时长（分钟）"}</span>
                  <input
                    type="number"
                    min={5}
                    className="ap-input"
                    value={settingsDraft.maxDurationMinutes}
                    onChange={(e) =>
                      setSettingsDraft({
                        ...settingsDraft,
                        maxDurationMinutes: Number(e.target.value),
                      })
                    }
                  />
                </label>
              </div>

              <div className="ap-form-grid ap-form-grid--3">
                <label className="ap-field">
                  <span>{en ? "Max Verification Retries" : "验收失败自动重试次数"}</span>
                  <input
                    type="number"
                    min={0}
                    className="ap-input"
                    value={settingsDraft.defaultMaxVerifyRetries}
                    onChange={(e) =>
                      setSettingsDraft({
                        ...settingsDraft,
                        defaultMaxVerifyRetries: Number(e.target.value),
                      })
                    }
                  />
                </label>
                <label className="ap-field">
                  <span>{en ? "Max Cross-Review Retries" : "交叉复审打回重试次数"}</span>
                  <input
                    type="number"
                    min={0}
                    className="ap-input"
                    value={settingsDraft.defaultMaxReviewRetries}
                    onChange={(e) =>
                      setSettingsDraft({
                        ...settingsDraft,
                        defaultMaxReviewRetries: Number(e.target.value),
                      })
                    }
                  />
                </label>
                <label className="ap-field">
                  <span>{en ? "Max Sub-Worker Nesting Depth" : "子 Worker 最大嵌套深度"}</span>
                  <input
                    type="number"
                    min={0}
                    className="ap-input"
                    value={settingsDraft.maxSubWorkerDepth}
                    onChange={(e) =>
                      setSettingsDraft({
                        ...settingsDraft,
                        maxSubWorkerDepth: Number(e.target.value),
                      })
                    }
                  />
                </label>
              </div>

              <div className="ap-form-grid">
                <label className="ap-field">
                  <span>{en ? "Default Execution Agent" : "全局默认执行 Agent"}</span>
                  <select
                    className="ap-select"
                    value={settingsDraft.defaultBackend}
                    onChange={(e) =>
                      setSettingsDraft({ ...settingsDraft, defaultBackend: e.target.value })
                    }
                  >
                    {renderBackendOptions(settingsBackendChoices)}
                  </select>
                </label>
                <label className="ap-field">
                  <span>{en ? "Default Cross-Review Agent" : "全局默认交叉复审 Agent"}</span>
                  <select
                    className="ap-select"
                    value={settingsDraft.defaultCrossReviewBackend}
                    onChange={(e) =>
                      setSettingsDraft({
                        ...settingsDraft,
                        defaultCrossReviewBackend: e.target.value,
                      })
                    }
                  >
                    {renderBackendOptions(settingsCrossReviewChoices)}
                  </select>
                </label>
              </div>

              {renderUnavailableBackendHint(
                settingsBackendChoices,
                settingsDraft.defaultBackend,
                "全局默认执行 Agent",
                "Default Execution Agent",
              )}
              {renderUnavailableBackendHint(
                settingsCrossReviewChoices,
                settingsDraft.defaultCrossReviewBackend,
                "全局默认交叉复审 Agent",
                "Default Cross-Review Agent",
              )}

              <p className="ap-hint">
                {en
                  ? "Network proxy settings are managed globally under Settings → Advanced → Network."
                  : "网络代理已统一至全局「设置 → 高级 → 网络」管理。"}
              </p>

              <div className="ap-checkbox-row">
                <label className="ap-checkbox">
                  <input
                    type="checkbox"
                    checked={settingsDraft.autoResumeRateLimits}
                    onChange={(e) =>
                      setSettingsDraft({
                        ...settingsDraft,
                        autoResumeRateLimits: e.target.checked,
                      })
                    }
                  />
                  <span>
                    {en
                      ? "Auto-resume after rate limit reset"
                      : "额度受限 (Rate Limit) 到点自动断点续跑"}
                  </span>
                </label>
                <label className="ap-checkbox">
                  <input
                    type="checkbox"
                    checked={settingsDraft.preventSleep}
                    onChange={(e) =>
                      setSettingsDraft({ ...settingsDraft, preventSleep: e.target.checked })
                    }
                  />
                  <span>
                    {en
                      ? "Prevent Mac sleep while background runs are active"
                      : "后台任务运行期间防止 Mac 休眠"}
                  </span>
                </label>
                <label className="ap-checkbox">
                  <input
                    type="checkbox"
                    checked={settingsDraft.launchAtLogin}
                    onChange={(e) =>
                      setSettingsDraft({ ...settingsDraft, launchAtLogin: e.target.checked })
                    }
                  />
                  <span>
                    {en ? "Launch Core daemon at login" : "开机自启动 Core 守护进程"}
                  </span>
                </label>
              </div>

              <div className="ap-subsection">
                <div className="ap-subsection__title">
                  {en
                    ? "DeepSeek API Key (for OpenCode / DeepSeek backend)"
                    : "DeepSeek API Key（用于 OpenCode / DeepSeek 后端）"}
                  {secretStatus.deepseek && (
                    <span className="ap-pill ap-pill--ok">
                      {en ? "Saved in Keychain" : "已保存到 Keychain"}
                    </span>
                  )}
                </div>
                <div className="ap-input-row">
                  <input
                    type="password"
                    className="ap-input"
                    aria-label="DeepSeek API Key"
                    value={deepseekKey}
                    placeholder={
                      secretStatus.deepseek
                        ? en
                          ? "Configured (enter a new key to replace)"
                          : "已配置（输入新 Key 可覆盖）"
                        : en
                          ? "Paste API key here"
                          : "在此粘贴 API 密钥"
                    }
                    onChange={(e) => setDeepseekKey(e.target.value)}
                  />
                  <button
                    type="button"
                    className="ap-btn ap-btn--ghost"
                    disabled={busy || !deepseekKey.trim()}
                    onClick={() => void handleSaveDeepSeekKey()}
                  >
                    {en ? "Save Key" : "保存 Key"}
                  </button>
                  {secretStatus.deepseek && (
                    <button
                      type="button"
                      className="ap-btn ap-btn--danger"
                      disabled={busy}
                      onClick={() => void handleClearDeepSeekKey()}
                    >
                      {en ? "Clear" : "清除"}
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
        <footer className="ap-form-actions">
          {deleteAction && (
            <button
              type="button"
              className="ap-btn ap-btn--danger"
              disabled={busy}
              onClick={() => void deleteAction.run(deleteAction.id)}
            >
              {deleteAction.label}
            </button>
          )}
          <button type="button" className="ap-btn ap-btn--ghost" onClick={onClose}>
            {en ? "Cancel" : "取消"}
          </button>
          {tab === "forges" && (
            <button type="button" className="ap-btn ap-btn--ghost" disabled={busy} onClick={() => void handleTestForge()}>
              {en ? "Test Connection" : "测试连接"}
            </button>
          )}
          <button type="button" className="ap-btn ap-btn--primary" disabled={busy} onClick={() => void saveAction.run()}>
            {saveAction.label}
          </button>
        </footer>
      </div>
    </div>
  );
}
