/**
 * Single source of truth for ELO Cloud Agent execution targets (Codex Cloud & AGY Cloud),
 * unified Cloud Projects (shared across Desktop & iOS with stable project IDs),
 * persisted session references, sandbox execution policy, status probes, IPC channels,
 * and unified capability gating.
 */

export type CloudProvider = "codex" | "agy";
export type CloudProviderOrUnknown = CloudProvider | "unknown";

/** Unified cloud project record shared across Desktop and iOS with a single stable ID. */
export interface CloudProjectRecord {
  /** Stable project ID shared across desktop and iOS (e.g. `cp_...`). */
  id: string;
  /** User-facing project name (e.g. `ELO`, `cloudberry`). */
  name: string;
  /** Canonical GitHub `owner/repo` identifier (e.g. `MisterRaindrop/ELO`). */
  repo: string;
  /** Optional Codex Cloud environment ID (`asenvcfg_...`). */
  codexEnvId?: string;
  /** Optional AGY Cloud remote project name or ID. */
  agyProject?: string;
  /** Optional local repository checkout path on this host (for git remote matching / git pull). */
  localDirectory?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SaveCloudProjectInput {
  id?: string;
  name: string;
  repo: string;
  codexEnvId?: string;
  agyProject?: string;
  localDirectory?: string;
}

export interface DeleteCloudProjectInput {
  id: string;
}

/** Request-side cloud execution target (StartSessionInput / mobile:session-start). */
export type CloudExecutionTarget =
  | { provider: "codex"; envId?: string; projectId?: string }
  | { provider: "agy"; project?: string; projectId?: string };

/**
 * Persisted terminal session cloud metadata (SessionRecord.cloud).
 * Written exclusively by main-process cloud session launch; external session:create rejects it.
 * Any malformed, corrupt, or agent-mismatched persisted value degrades to `{ provider: "unknown" }`
 * and NEVER degrades into a local session.
 */
export type CloudSessionRef =
  | {
      provider: "codex";
      envId?: string;
      threadId?: string;
      projectId?: string;
      projectName?: string;
      repo?: string;
    }
  | {
      provider: "agy";
      requestedProject?: string;
      confirmedProject?: string;
      conversationId?: string;
      projectId?: string;
      projectName?: string;
      repo?: string;
    }
  | { provider: "unknown" };

/** Phase 2 structured chat cloud reference (also degrades corrupt values to unknown). */
export type StructuredChatCloudRef = CloudExecutionTarget | { provider: "unknown" };

/** Separate policy file (cloud-execution-policy.json) so SandboxSettingsStore's strict Zod schema stays intact. */
export interface CloudExecutionPolicy {
  allowCloudExecution: boolean;
  /** Optional per-project overrides keyed by normalized repository root path. */
  projectOverrides?: Record<string, boolean>;
}

export const DEFAULT_CLOUD_EXECUTION_POLICY: Readonly<CloudExecutionPolicy> = {
  allowCloudExecution: false,
};

export interface CodexCloudStatus {
  cliInstalled: boolean;
  cliVersion?: string;
  supportsCloudFlag: boolean;
  authKind: "chatgpt" | "api_key" | "none" | "unknown";
  activeAccountId?: string;
  activeAccountLabel?: string;
  customBaseUrlWarning?: boolean;
  ignoredExtraArgs?: boolean;
  commandOverrideError?: string;
  ready: boolean;
  reason?: string;
}

export interface AgyCloudStatus {
  cliInstalled: boolean;
  cliVersion?: string;
  supportsRemoteAgentFlag: boolean;
  authKind: "google-account" | "none" | "unknown";
  modelProviderOverrideActive?: boolean;
  remoteEligibility: "available" | "unavailable" | "unknown";
  ignoredExtraArgs?: boolean;
  commandOverrideError?: string;
  ready: boolean;
  reason?: string;
}

export interface CloudReconnectInput {
  sessionId: string;
  /** Codex cloud thread id or AGY conversation id to explicitly reconnect. */
  remoteId?: string;
}

export interface CloudReconnectResult {
  sessionId: string;
  launch: "sent" | "unavailable" | "busy" | "copy_mode" | "failed";
  launchError?: string;
}

export const cloudChannels = {
  codexStatus: "codex-cloud:status",
  agyStatus: "agy-cloud:status",
  policyGet: "cloud-policy:get",
  policySet: "cloud-policy:set",
  reconnect: "session:reconnect-cloud",
  projectsList: "cloud-projects:list",
  projectsSave: "cloud-projects:save",
  projectsDelete: "cloud-projects:delete",
} as const;

export const cloudInvokeChannels: readonly string[] = Object.values(cloudChannels);

/** Desktop-only cloud channels; cloud-projects:* are shared with authenticated mobile clients. */
export const cloudDesktopOnlyChannels: readonly string[] = [
  cloudChannels.codexStatus,
  cloudChannels.agyStatus,
  cloudChannels.policyGet,
  cloudChannels.policySet,
  cloudChannels.reconnect,
];

/** Must not start with `-` to prevent CLI option injection; matches IDs like `asenvcfg_*`. */
export const CLOUD_ENV_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u;

/** Project names or IDs for AGY remote agents: no leading `-`, no control characters, max 160 chars. */
export const CLOUD_PROJECT_PATTERN = /^(?!-)(?!.*[\u0000-\u001f\u007f])[A-Za-z0-9_\p{L}][^\u0000-\u001f\u007f]{0,159}$/u;

/** Unified cloud project ID pattern shared across desktop & iOS. */
export const CLOUD_PROJECT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

/** Thread / conversation identifier for explicit manual reconnect. */
export const CLOUD_REMOTE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u;

/** Canonical GitHub `owner/repo` format. */
export const GITHUB_REPO_PATTERN = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/u;

/** Empirically verified cumulative post-base64 image payload limit for Codex Cloud (`codex-cli 0.180.0`). */
export const CODEX_CLOUD_MAX_IMAGES_BASE64_BYTES = 4 * 1024 * 1024;

export const CODEX_CLOUD_WEB_URL = "https://chatgpt.com/codex";
export const AGY_CLOUD_WEB_URL = "https://antigravity.google.com";

export function isValidCloudEnvId(value: unknown): value is string {
  return typeof value === "string" && CLOUD_ENV_ID_PATTERN.test(value);
}

export function isValidCloudProject(value: unknown): value is string {
  return typeof value === "string" && value.trim() === value && CLOUD_PROJECT_PATTERN.test(value);
}

export function isValidCloudProjectId(value: unknown): value is string {
  return typeof value === "string" && CLOUD_PROJECT_ID_PATTERN.test(value);
}

export function isValidCloudRemoteId(value: unknown): value is string {
  return typeof value === "string" && CLOUD_REMOTE_ID_PATTERN.test(value);
}

/**
 * Normalizes a GitHub repository reference (`owner/repo`, `https://github.com/owner/repo(.git)`,
 * or `git@github.com:owner/repo(.git)`) into canonical `owner/repo`. Returns `undefined` if invalid.
 */
export function normalizeGitHubRepo(value: unknown): string | undefined {
  if (typeof value !== "string" || /[\u0000-\u001f\u007f]/u.test(value)) return undefined;
  let candidate = value.trim();
  if (!candidate) return undefined;
  if (/^git@github\.com:/iu.test(candidate)) {
    candidate = candidate.replace(/^git@github\.com:/iu, "");
  } else if (/^ssh:\/\/git@github\.com\//iu.test(candidate)) {
    candidate = candidate.replace(/^ssh:\/\/git@github\.com\//iu, "");
  } else if (/^https?:\/\/(?:www\.)?github\.com\//iu.test(candidate)) {
    try {
      const parsed = new URL(candidate);
      if (parsed.username || parsed.password) return undefined;
      candidate = parsed.pathname.replace(/^\/+/u, "");
    } catch {
      return undefined;
    }
  } else if (/^github\.com\//iu.test(candidate)) {
    candidate = candidate.replace(/^github\.com\//iu, "");
  }
  candidate = candidate.replace(/\/+$/u, "").replace(/\.git$/iu, "");
  if (!GITHUB_REPO_PATTERN.test(candidate)) return undefined;
  const [owner, repo] = candidate.split("/");
  if (!owner || !repo || owner === "." || owner === ".." || repo === "." || repo === "..") return undefined;
  return `${owner}/${repo}`;
}

export function estimateBase64Bytes(rawBytes: number): number {
  if (!Number.isFinite(rawBytes) || rawBytes <= 0) return 0;
  return Math.ceil(rawBytes / 3) * 4;
}

export function cloudAgentForProvider(provider: CloudProvider): "codex" | "antigravity" {
  return provider === "codex" ? "codex" : "antigravity";
}

export function cloudProviderMatchesAgent(provider: CloudProvider, agentType?: string): boolean {
  if (!agentType) return true;
  return agentType === cloudAgentForProvider(provider);
}

function parseOptionalProjectId(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string" || /[\u0000-\u001f\u007f]/u.test(raw)) {
    throw new Error("无效的云端项目 ID / Invalid cloud projectId");
  }
  const projectId = raw.trim();
  if (!projectId) return undefined;
  if (!isValidCloudProjectId(projectId)) {
    throw new Error("无效的云端项目 ID / Invalid cloud projectId");
  }
  return projectId;
}

/**
 * Strictly validates a request-side `cloud` target.
 * Rejects any malformed, unknown, or non-object value by throwing — never drops `cloud` silently.
 */
export function parseCloudExecutionTarget(value: unknown): CloudExecutionTarget {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("无效的云端执行目标 / Invalid cloud execution target");
  }
  const raw = value as Record<string, unknown>;
  const provider = raw.provider;
  const projectId = parseOptionalProjectId(raw.projectId);
  if (provider === "codex") {
    if (raw.project !== undefined) {
      throw new Error("Codex 云端不支持 project 参数 / Codex cloud does not accept project");
    }
    const envIdRaw = raw.envId;
    if (envIdRaw === undefined || envIdRaw === null || envIdRaw === "") {
      return { provider: "codex", ...(projectId ? { projectId } : {}) };
    }
    if (typeof envIdRaw !== "string") {
      throw new Error("无效的 Codex 云端环境 ID / Invalid Codex cloud envId");
    }
    if (/[\u0000-\u001f\u007f]/u.test(envIdRaw)) {
      throw new Error("无效的 Codex 云端环境 ID（不能包含控制字符）/ Invalid Codex cloud envId");
    }
    const envId = envIdRaw.trim();
    if (!envId) return { provider: "codex", ...(projectId ? { projectId } : {}) };
    if (!isValidCloudEnvId(envId)) {
      throw new Error("无效的 Codex 云端环境 ID（不能以 - 开头，仅允许字母数字与 . _ : -）/ Invalid Codex cloud envId");
    }
    return { provider: "codex", envId, ...(projectId ? { projectId } : {}) };
  }
  if (provider === "agy") {
    if (raw.envId !== undefined) {
      throw new Error("AGY 云端不支持 envId 参数 / AGY cloud does not accept envId");
    }
    const projectRaw = raw.project;
    if (projectRaw === undefined || projectRaw === null || projectRaw === "") {
      return { provider: "agy", ...(projectId ? { projectId } : {}) };
    }
    if (typeof projectRaw !== "string") {
      throw new Error("无效的 AGY 云端项目名称 / Invalid AGY cloud project");
    }
    if (/[\u0000-\u001f\u007f]/u.test(projectRaw)) {
      throw new Error("无效的 AGY 云端项目名称（不能包含控制字符）/ Invalid AGY cloud project");
    }
    const project = projectRaw.trim();
    if (!project) return { provider: "agy", ...(projectId ? { projectId } : {}) };
    if (!isValidCloudProject(project)) {
      throw new Error("无效的 AGY 云端项目名称（不能以 - 开头或包含控制字符）/ Invalid AGY cloud project");
    }
    return { provider: "agy", project, ...(projectId ? { projectId } : {}) };
  }
  throw new Error("不支持的云端目标 / Unsupported cloud provider");
}

function parsePersistedProjectMeta(raw: Record<string, unknown>): {
  ok: true;
  projectId?: string;
  projectName?: string;
  repo?: string;
} | { ok: false } {
  const projectId = raw.projectId === undefined
    ? undefined
    : (isValidCloudProjectId(raw.projectId) ? raw.projectId : null);
  const projectName = raw.projectName === undefined
    ? undefined
    : (typeof raw.projectName === "string" && raw.projectName.trim() === raw.projectName
        && raw.projectName.length > 0 && raw.projectName.length <= 120
        && !/[\u0000-\u001f\u007f]/u.test(raw.projectName)
      ? raw.projectName
      : null);
  const repo = raw.repo === undefined
    ? undefined
    : (typeof raw.repo === "string" && normalizeGitHubRepo(raw.repo) === raw.repo ? raw.repo : null);
  if (projectId === null || projectName === null || repo === null) return { ok: false };
  return {
    ok: true,
    ...(projectId ? { projectId } : {}),
    ...(projectName ? { projectName } : {}),
    ...(repo ? { repo } : {}),
  };
}

/**
 * Safely parses persisted `cloud` metadata.
 * - Returns `undefined` ONLY when `value === undefined`.
 * - Any non-undefined invalid/corrupt/unknown/agent-mismatched value degrades to `{ provider: "unknown" }`
 *   so a cloud session NEVER silently becomes a local session.
 */
export function parseCloudSessionRef(value: unknown, agentType?: string): CloudSessionRef | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { provider: "unknown" };
  }
  const raw = value as Record<string, unknown>;
  if (raw.provider === "unknown") return { provider: "unknown" };
  const meta = parsePersistedProjectMeta(raw);
  if (!meta.ok) return { provider: "unknown" };
  if (raw.provider === "codex") {
    if (!cloudProviderMatchesAgent("codex", agentType)) return { provider: "unknown" };
    const envId = raw.envId === undefined ? undefined : (isValidCloudEnvId(raw.envId) ? raw.envId : null);
    const threadId = raw.threadId === undefined ? undefined : (isValidCloudRemoteId(raw.threadId) ? raw.threadId : null);
    if (envId === null || threadId === null) return { provider: "unknown" };
    return {
      provider: "codex",
      ...(envId ? { envId } : {}),
      ...(threadId ? { threadId } : {}),
      ...(meta.projectId ? { projectId: meta.projectId } : {}),
      ...(meta.projectName ? { projectName: meta.projectName } : {}),
      ...(meta.repo ? { repo: meta.repo } : {}),
    };
  }
  if (raw.provider === "agy") {
    if (!cloudProviderMatchesAgent("agy", agentType)) return { provider: "unknown" };
    const requestedProject = raw.requestedProject === undefined
      ? undefined
      : (isValidCloudProject(raw.requestedProject) ? raw.requestedProject : null);
    const confirmedProject = raw.confirmedProject === undefined
      ? undefined
      : (isValidCloudProject(raw.confirmedProject) ? raw.confirmedProject : null);
    const conversationId = raw.conversationId === undefined
      ? undefined
      : (isValidCloudRemoteId(raw.conversationId) ? raw.conversationId : null);
    if (requestedProject === null || confirmedProject === null || conversationId === null) {
      return { provider: "unknown" };
    }
    return {
      provider: "agy",
      ...(requestedProject ? { requestedProject } : {}),
      ...(confirmedProject ? { confirmedProject } : {}),
      ...(conversationId ? { conversationId } : {}),
      ...(meta.projectId ? { projectId: meta.projectId } : {}),
      ...(meta.projectName ? { projectName: meta.projectName } : {}),
      ...(meta.repo ? { repo: meta.repo } : {}),
    };
  }
  return { provider: "unknown" };
}

export function cloudRefFromTarget(
  target: CloudExecutionTarget,
  project?: Pick<CloudProjectRecord, "id" | "name" | "repo">,
): CloudSessionRef {
  const shared = {
    ...(project?.id ?? target.projectId ? { projectId: project?.id ?? target.projectId } : {}),
    ...(project?.name ? { projectName: project.name } : {}),
    ...(project?.repo ? { repo: project.repo } : {}),
  };
  if (target.provider === "codex") {
    return { provider: "codex", ...(target.envId ? { envId: target.envId } : {}), ...shared };
  }
  return { provider: "agy", ...(target.project ? { requestedProject: target.project } : {}), ...shared };
}

export function isCloudSession(session: { cloud?: CloudSessionRef } | null | undefined): boolean {
  return Boolean(session?.cloud);
}

export function cloudProviderOf(session: { cloud?: CloudSessionRef } | null | undefined): CloudProviderOrUnknown | undefined {
  return session?.cloud?.provider;
}

export function cloudWebUrlForProvider(provider?: CloudProviderOrUnknown): string | undefined {
  if (provider === "codex") return CODEX_CLOUD_WEB_URL;
  if (provider === "agy") return AGY_CLOUD_WEB_URL;
  return undefined;
}

export function cloudDisplayLabel(provider: CloudProviderOrUnknown | undefined, language: "zh-CN" | "en"): string {
  if (provider === "codex") return language === "en" ? "Codex Cloud" : "Codex 云端";
  if (provider === "agy") return language === "en" ? "AGY Cloud" : "AGY 云端";
  return language === "en" ? "Cloud" : "云端";
}

export interface SessionCapabilities {
  isCloud: boolean;
  cloudProvider?: CloudProviderOrUnknown;
  canUseLocalTranscript: boolean;
  canAutoTitle: boolean;
  canHandoffToChat: boolean;
  canAdoptByBot: boolean;
  canPasteLocalImagePath: boolean;
  canSleepWorktree: boolean;
  canQuickDeleteWorktree: boolean;
  canMobileWriteTerminal: boolean;
  canAutoResume: boolean;
  webClientUrl?: string;
}

/**
 * Single authoritative capability resolver for terminal sessions.
 * Known cloud providers ("codex" / "agy") allow interactive terminal text writes from
 * authorized mobile clients so Desktop and iOS share bidirectional cloud control, while
 * keeping local-only features (transcripts, auto-title, handoff, Bot adoption, local image
 * path paste, auto-resume, worktree sleep/quick-delete) strictly blocked.
 */
export function sessionCapabilities(session: { cloud?: CloudSessionRef } | null | undefined): SessionCapabilities {
  const provider = session?.cloud?.provider;
  if (!provider) {
    return {
      isCloud: false,
      canUseLocalTranscript: true,
      canAutoTitle: true,
      canHandoffToChat: true,
      canAdoptByBot: true,
      canPasteLocalImagePath: true,
      canSleepWorktree: true,
      canQuickDeleteWorktree: true,
      canMobileWriteTerminal: true,
      canAutoResume: true,
    };
  }
  return {
    isCloud: true,
    cloudProvider: provider,
    canUseLocalTranscript: false,
    canAutoTitle: false,
    canHandoffToChat: false,
    canAdoptByBot: false,
    canPasteLocalImagePath: false,
    canSleepWorktree: false,
    canQuickDeleteWorktree: false,
    canMobileWriteTerminal: provider !== "unknown",
    canAutoResume: false,
    webClientUrl: cloudWebUrlForProvider(provider),
  };
}
