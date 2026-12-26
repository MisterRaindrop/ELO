import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";

import {
  activeAutopilotStates,
  defaultAutopilotSettings,
  type AutopilotApprovalRecord,
  type AutopilotChangedEvent,
  type AutopilotFinding,
  type AutopilotLocation,
  type AutopilotLoop,
  type AutopilotProject,
  type AutopilotRun,
  type AutopilotRunDetail,
  type AutopilotRunKind,
  type AutopilotRunState,
  type AutopilotSettings,
  type AutopilotTimelineEvent,
  type DecisionGateRecord,
  type ForgeInstanceConfig,
  type ForgeKind,
  type InlineReviewComment,
  type IsolationMode,
  type ProjectForgeBinding,
  type RunCrossReviewRecord,
  type RunVerificationRecord,
  type RunWorktreeInfo,
  type SubWorkerRecord,
  type TriggerKind,
  type WatcherSource,
} from "../../shared/autopilot-contracts";
import type { ReasoningEffort } from "../../shared/bot-contracts";
import type { AgentBackendId, ApprovalRisk } from "../../shared/execution-contracts";
import { AUTOPILOT_SCHEMA_SQL } from "./schema";

export interface SqliteDatabaseLike {
  readonly db: DatabaseSync;
  transaction<T>(fn: () => T): T;
}

export type SaveForgeInput = Omit<ForgeInstanceConfig, "id" | "createdAt" | "updatedAt"> & {
  id?: string;
  createdAt?: string;
  updatedAt?: string;
};

export type SaveProjectInput = Omit<
  AutopilotProject,
  | "id"
  | "isolation"
  | "defaultBackend"
  | "verifyCommands"
  | "symlinks"
  | "copyIgnored"
  | "setupCommands"
  | "crossReviewEnabled"
  | "createdAt"
  | "updatedAt"
> & {
  id?: string;
  isolation?: IsolationMode;
  defaultBackend?: AgentBackendId;
  verifyCommands?: string[];
  symlinks?: string[];
  copyIgnored?: string[];
  setupCommands?: string[];
  crossReviewEnabled?: boolean;
  createdAt?: string;
  updatedAt?: string;
};

export type SaveLoopInput = Omit<
  AutopilotLoop,
  "id" | "enabled" | "readOnly" | "intervalMinutes" | "createdAt" | "updatedAt"
> & {
  id?: string;
  enabled?: boolean;
  readOnly?: boolean;
  intervalMinutes?: number;
  createdAt?: string;
  updatedAt?: string;
};

export type AddFindingInput = Omit<AutopilotFinding, "id" | "createdAt"> & {
  id?: string;
  createdAt?: string;
};

export type CreateDecisionInput = Omit<
  DecisionGateRecord,
  "id" | "status" | "options" | "allowCustom" | "createdAt" | "answer" | "answeredBy" | "answeredAt"
> & {
  id?: string;
  options?: string[];
  allowCustom?: boolean;
  createdAt?: string;
};

export type CreateApprovalInput = Omit<
  AutopilotApprovalRecord,
  "id" | "status" | "createdAt" | "decidedBy" | "decidedAt"
> & {
  id?: string;
  createdAt?: string;
};

export type AddCommentInput = Omit<InlineReviewComment, "id" | "status" | "createdAt"> & {
  id?: string;
  status?: InlineReviewComment["status"];
  createdAt?: string;
};

export type CreateSubWorkerInput = Omit<SubWorkerRecord, "id" | "createdAt"> & {
  id?: string;
  createdAt?: string;
};

export interface AutopilotTaskLink {
  taskId: string;
  runId: string;
  projectId: string;
  title: string;
  state: AutopilotRunState;
  updatedAt: string;
}

export interface ListRunsOptions {
  projectId?: string;
  state?: AutopilotRunState[];
  limit?: number;
}

interface ForgeRow {
  id: string;
  kind: ForgeKind;
  name: string;
  base_url: string;
  auth_mode: "cli" | "token";
  has_token: number;
  created_at: string;
  updated_at: string;
}

interface ProjectRow {
  id: string;
  name: string;
  location_kind: "local" | "ssh";
  location_host_id: string | null;
  path: string;
  forge_json: string | null;
  isolation: IsolationMode;
  base_branch: string | null;
  default_backend: AgentBackendId;
  default_model: string | null;
  default_effort: ReasoningEffort | null;
  verify_commands_json: string;
  symlinks_json: string;
  copy_ignored_json: string;
  setup_commands_json: string;
  preview_url: string | null;
  cross_review_enabled: number;
  cross_review_backend: AgentBackendId | null;
  cross_review_spec: string | null;
  created_at: string;
  updated_at: string;
}

interface LoopRow {
  id: string;
  project_id: string;
  name: string;
  run_kind: AutopilotRunKind;
  trigger_kind: Exclude<TriggerKind, "manual">;
  enabled: number;
  prompt: string;
  read_only: number;
  backend: AgentBackendId | null;
  model: string | null;
  effort: ReasoningEffort | null;
  interval_minutes: number;
  daily_time: string | null;
  watcher_json: string | null;
  verify_commands_json: string | null;
  cross_review_enabled: number | null;
  last_triggered_at: string | null;
  last_fingerprint: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

interface RunRow {
  id: string;
  project_id: string;
  loop_id: string | null;
  task_id: string | null;
  title: string;
  goal: string;
  kind: AutopilotRunKind;
  trigger: TriggerKind;
  read_only: number;
  backend: AgentBackendId;
  model: string | null;
  effort: ReasoningEffort | null;
  state: AutopilotRunState;
  session_id: string | null;
  worktree_json: string | null;
  rounds: number;
  max_rounds: number;
  verify_retries: number;
  max_verify_retries: number;
  review_retries: number;
  max_review_retries: number;
  verify_commands_json: string | null;
  cross_review_enabled: number | null;
  summary: string | null;
  last_verification_json: string | null;
  last_cross_review_json: string | null;
  rate_limit_resets_at: string | null;
  failure: string | null;
  ship_url: string | null;
  fingerprint: string | null;
  unread: number;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
}

interface EventRow {
  seq: number;
  id: string;
  run_id: string;
  at: string;
  kind: AutopilotTimelineEvent["kind"];
  title: string;
  detail: string | null;
}

interface FindingRow {
  id: string;
  run_id: string;
  severity: AutopilotFinding["severity"];
  title: string;
  file: string | null;
  line: number | null;
  evidence: string;
  reproduced: number;
  created_at: string;
}

interface DecisionRow {
  id: string;
  run_id: string;
  title: string;
  question: string;
  options_json: string;
  allow_custom: number;
  status: DecisionGateRecord["status"];
  answer: string | null;
  answered_by: "desktop" | "mobile" | null;
  created_at: string;
  answered_at: string | null;
}

interface ApprovalRow {
  id: string;
  run_id: string;
  title: string;
  detail: string;
  risk: ApprovalRisk;
  status: AutopilotApprovalRecord["status"];
  decided_by: "desktop" | "mobile" | "auto" | null;
  created_at: string;
  decided_at: string | null;
}

interface CommentRow {
  id: string;
  run_id: string;
  file_path: string;
  line: number;
  side: "old" | "new";
  body: string;
  status: InlineReviewComment["status"];
  created_at: string;
}

interface SubWorkerRow {
  id: string;
  parent_run_id: string;
  backend: AgentBackendId;
  prompt: string;
  read_only: number;
  cwd: string;
  state: SubWorkerRecord["state"];
  result: string | null;
  error: string | null;
  created_at: string;
  finished_at: string | null;
}

interface SettingRow {
  key: string;
  value: string;
}

interface TaskLinkRow {
  task_id: string;
  id: string;
  project_id: string;
  title: string;
  state: AutopilotRunState;
  updated_at: string;
}

const DEFAULT_FINGERPRINT_WINDOW_MS = 24 * 60 * 60 * 1000;

function nowIso(): string {
  return new Date().toISOString();
}

function parseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function parseOptionalJson<T>(raw: string | null): T | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

function toForge(row: ForgeRow): ForgeInstanceConfig {
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    baseUrl: row.base_url,
    authMode: row.auth_mode,
    hasToken: row.has_token === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toProject(row: ProjectRow): AutopilotProject {
  const location: AutopilotLocation =
    row.location_kind === "ssh"
      ? { kind: "ssh", hostId: row.location_host_id ?? "" }
      : { kind: "local" };
  const forge = parseOptionalJson<ProjectForgeBinding>(row.forge_json);
  return {
    id: row.id,
    name: row.name,
    location,
    path: row.path,
    ...(forge ? { forge } : {}),
    isolation: row.isolation,
    ...(row.base_branch !== null ? { baseBranch: row.base_branch } : {}),
    defaultBackend: row.default_backend,
    ...(row.default_model !== null ? { defaultModel: row.default_model } : {}),
    ...(row.default_effort !== null ? { defaultEffort: row.default_effort } : {}),
    verifyCommands: parseJson<string[]>(row.verify_commands_json, []),
    symlinks: parseJson<string[]>(row.symlinks_json, []),
    copyIgnored: parseJson<string[]>(row.copy_ignored_json, []),
    setupCommands: parseJson<string[]>(row.setup_commands_json, []),
    ...(row.preview_url !== null ? { previewUrl: row.preview_url } : {}),
    crossReviewEnabled: row.cross_review_enabled === 1,
    ...(row.cross_review_backend !== null ? { crossReviewBackend: row.cross_review_backend } : {}),
    ...(row.cross_review_spec !== null ? { crossReviewSpec: row.cross_review_spec } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toLoop(row: LoopRow): AutopilotLoop {
  const watcher = parseOptionalJson<WatcherSource>(row.watcher_json);
  const verifyCommands = parseOptionalJson<string[]>(row.verify_commands_json);
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    runKind: row.run_kind,
    triggerKind: row.trigger_kind,
    enabled: row.enabled === 1,
    prompt: row.prompt,
    readOnly: row.read_only === 1,
    ...(row.backend !== null ? { backend: row.backend } : {}),
    ...(row.model !== null ? { model: row.model } : {}),
    ...(row.effort !== null ? { effort: row.effort } : {}),
    intervalMinutes: row.interval_minutes,
    ...(row.daily_time !== null ? { dailyTime: row.daily_time } : {}),
    ...(watcher ? { watcher } : {}),
    ...(verifyCommands ? { verifyCommands } : {}),
    ...(row.cross_review_enabled !== null ? { crossReviewEnabled: row.cross_review_enabled === 1 } : {}),
    ...(row.last_triggered_at !== null ? { lastTriggeredAt: row.last_triggered_at } : {}),
    ...(row.last_fingerprint !== null ? { lastFingerprint: row.last_fingerprint } : {}),
    ...(row.last_error !== null ? { lastError: row.last_error } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toRun(row: RunRow): AutopilotRun {
  const worktree = parseOptionalJson<RunWorktreeInfo>(row.worktree_json);
  const verifyCommands = parseOptionalJson<string[]>(row.verify_commands_json);
  const lastVerification = parseOptionalJson<RunVerificationRecord>(row.last_verification_json);
  const lastCrossReview = parseOptionalJson<RunCrossReviewRecord>(row.last_cross_review_json);
  return {
    id: row.id,
    projectId: row.project_id,
    ...(row.loop_id !== null ? { loopId: row.loop_id } : {}),
    ...(row.task_id !== null ? { taskId: row.task_id } : {}),
    title: row.title,
    goal: row.goal,
    kind: row.kind,
    trigger: row.trigger,
    readOnly: row.read_only === 1,
    backend: row.backend,
    ...(row.model !== null ? { model: row.model } : {}),
    ...(row.effort !== null ? { effort: row.effort } : {}),
    state: row.state,
    ...(row.session_id !== null ? { sessionId: row.session_id } : {}),
    ...(worktree ? { worktree } : {}),
    rounds: row.rounds,
    maxRounds: row.max_rounds,
    verifyRetries: row.verify_retries,
    maxVerifyRetries: row.max_verify_retries,
    reviewRetries: row.review_retries,
    maxReviewRetries: row.max_review_retries,
    ...(verifyCommands !== undefined ? { verifyCommands } : {}),
    ...(row.cross_review_enabled !== null
      ? { crossReviewEnabled: row.cross_review_enabled === 1 }
      : {}),
    ...(row.summary !== null ? { summary: row.summary } : {}),
    ...(lastVerification ? { lastVerification } : {}),
    ...(lastCrossReview ? { lastCrossReview } : {}),
    ...(row.rate_limit_resets_at !== null ? { rateLimitResetsAt: row.rate_limit_resets_at } : {}),
    ...(row.failure !== null ? { failure: row.failure } : {}),
    ...(row.ship_url !== null ? { shipUrl: row.ship_url } : {}),
    ...(row.fingerprint !== null ? { fingerprint: row.fingerprint } : {}),
    unread: row.unread === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.started_at !== null ? { startedAt: row.started_at } : {}),
    ...(row.finished_at !== null ? { finishedAt: row.finished_at } : {}),
  };
}

function toEvent(row: EventRow): AutopilotTimelineEvent {
  return {
    id: row.id,
    runId: row.run_id,
    at: row.at,
    kind: row.kind,
    title: row.title,
    ...(row.detail !== null ? { detail: row.detail } : {}),
  };
}

function toFinding(row: FindingRow): AutopilotFinding {
  return {
    id: row.id,
    runId: row.run_id,
    severity: row.severity,
    title: row.title,
    ...(row.file !== null ? { file: row.file } : {}),
    ...(row.line !== null ? { line: row.line } : {}),
    evidence: row.evidence,
    reproduced: row.reproduced === 1,
    createdAt: row.created_at,
  };
}

function toDecision(row: DecisionRow): DecisionGateRecord {
  return {
    id: row.id,
    runId: row.run_id,
    title: row.title,
    question: row.question,
    options: parseJson<string[]>(row.options_json, []),
    allowCustom: row.allow_custom === 1,
    status: row.status,
    ...(row.answer !== null ? { answer: row.answer } : {}),
    ...(row.answered_by !== null ? { answeredBy: row.answered_by } : {}),
    createdAt: row.created_at,
    ...(row.answered_at !== null ? { answeredAt: row.answered_at } : {}),
  };
}

function toApproval(row: ApprovalRow): AutopilotApprovalRecord {
  return {
    id: row.id,
    runId: row.run_id,
    title: row.title,
    detail: row.detail,
    risk: row.risk,
    status: row.status,
    ...(row.decided_by !== null ? { decidedBy: row.decided_by } : {}),
    createdAt: row.created_at,
    ...(row.decided_at !== null ? { decidedAt: row.decided_at } : {}),
  };
}

function toComment(row: CommentRow): InlineReviewComment {
  return {
    id: row.id,
    runId: row.run_id,
    filePath: row.file_path,
    line: row.line,
    side: row.side,
    body: row.body,
    status: row.status,
    createdAt: row.created_at,
  };
}

function toSubWorker(row: SubWorkerRow): SubWorkerRecord {
  return {
    id: row.id,
    parentRunId: row.parent_run_id,
    backend: row.backend,
    prompt: row.prompt,
    readOnly: row.read_only === 1,
    cwd: row.cwd,
    state: row.state,
    ...(row.result !== null ? { result: row.result } : {}),
    ...(row.error !== null ? { error: row.error } : {}),
    createdAt: row.created_at,
    ...(row.finished_at !== null ? { finishedAt: row.finished_at } : {}),
  };
}

function positiveInt(value: unknown, fallback: number, min = 1): number {
  return typeof value === "number" && Number.isFinite(value) && value >= min ? Math.floor(value) : fallback;
}

function nonNegativeInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

export class AutopilotStore {
  private readonly listeners = new Set<(event: AutopilotChangedEvent) => void>();

  constructor(private readonly core: SqliteDatabaseLike) {
    this.core.db.exec("PRAGMA foreign_keys = ON");
    this.core.db.exec(AUTOPILOT_SCHEMA_SQL);
    const runColumns = this.core.db
      .prepare("PRAGMA table_info(autopilot_runs)")
      .all() as Array<{ name: string }>;
    if (!runColumns.some((col) => col.name === "verify_commands_json")) {
      this.core.db.exec("ALTER TABLE autopilot_runs ADD COLUMN verify_commands_json TEXT");
    }
    if (!runColumns.some((col) => col.name === "cross_review_enabled")) {
      this.core.db.exec(
        "ALTER TABLE autopilot_runs ADD COLUMN cross_review_enabled INTEGER CHECK (cross_review_enabled IS NULL OR cross_review_enabled IN (0, 1))",
      );
    }
    // Claude's native backend is disabled. Drop its model overrides when switching providers.
    // Run and session records retain the provider with which they were created.
    this.core.transaction(() => {
      this.core.db.prepare(
        "UPDATE autopilot_projects SET default_backend = ?, default_model = NULL, default_effort = NULL WHERE default_backend = 'claude'",
      ).run(defaultAutopilotSettings.defaultBackend);
      this.core.db.prepare(
        "UPDATE autopilot_loops SET backend = ?, model = NULL, effort = NULL WHERE backend = 'claude'",
      ).run(defaultAutopilotSettings.defaultBackend);
      this.core.db.exec("UPDATE autopilot_projects SET cross_review_backend = NULL WHERE cross_review_backend = 'claude'");
      this.core.db.prepare(
        "DELETE FROM autopilot_settings WHERE key IN ('defaultBackend', 'defaultCrossReviewBackend') AND value = ?",
      ).run(JSON.stringify("claude"));
    });
  }

  onChange(listener: (event: AutopilotChangedEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: AutopilotChangedEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors so store mutations always complete cleanly.
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Forges
  // ---------------------------------------------------------------------------

  listForges(): ForgeInstanceConfig[] {
    const rows = this.core.db
      .prepare("SELECT * FROM autopilot_forges ORDER BY created_at ASC, rowid ASC")
      .all() as unknown as ForgeRow[];
    return rows.map(toForge);
  }

  getForge(id: string): ForgeInstanceConfig | undefined {
    const row = this.core.db
      .prepare("SELECT * FROM autopilot_forges WHERE id = ?")
      .get(id) as unknown as ForgeRow | undefined;
    return row ? toForge(row) : undefined;
  }

  saveForge(input: SaveForgeInput): ForgeInstanceConfig {
    const now = nowIso();
    const id = input.id?.trim() || `forge-${randomUUID()}`;
    const existing = this.getForge(id);
    const record: ForgeInstanceConfig = {
      id,
      kind: input.kind,
      name: input.name,
      baseUrl: input.baseUrl,
      authMode: input.authMode,
      hasToken: input.hasToken !== undefined ? input.hasToken : (existing?.hasToken ?? false),
      createdAt: input.createdAt ?? existing?.createdAt ?? now,
      updatedAt: input.updatedAt ?? now,
    };

    this.core.db
      .prepare(
        `INSERT INTO autopilot_forges (id, kind, name, base_url, auth_mode, has_token, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           kind = excluded.kind,
           name = excluded.name,
           base_url = excluded.base_url,
           auth_mode = excluded.auth_mode,
           has_token = excluded.has_token,
           updated_at = excluded.updated_at`,
      )
      .run(
        record.id,
        record.kind,
        record.name,
        record.baseUrl,
        record.authMode,
        record.hasToken ? 1 : 0,
        record.createdAt,
        record.updatedAt,
      );

    this.emit({ reason: existing ? "forge:updated" : "forge:created" });
    return record;
  }

  deleteForge(id: string): boolean {
    const result = this.core.db.prepare("DELETE FROM autopilot_forges WHERE id = ?").run(id);
    const deleted = Number(result.changes) > 0;
    if (deleted) this.emit({ reason: "forge:deleted" });
    return deleted;
  }

  // ---------------------------------------------------------------------------
  // Projects
  // ---------------------------------------------------------------------------

  listProjects(): AutopilotProject[] {
    const rows = this.core.db
      .prepare("SELECT * FROM autopilot_projects ORDER BY created_at ASC, rowid ASC")
      .all() as unknown as ProjectRow[];
    return rows.map(toProject);
  }

  getProject(id: string): AutopilotProject | undefined {
    const row = this.core.db
      .prepare("SELECT * FROM autopilot_projects WHERE id = ?")
      .get(id) as unknown as ProjectRow | undefined;
    return row ? toProject(row) : undefined;
  }

  saveProject(input: SaveProjectInput): AutopilotProject {
    const now = nowIso();
    const id = input.id?.trim() || `proj-${randomUUID()}`;
    const existing = this.getProject(id);

    const record: AutopilotProject = {
      id,
      name: input.name,
      location: input.location,
      path: input.path,
      ...(input.forge ? { forge: input.forge } : {}),
      isolation: input.isolation ?? existing?.isolation ?? "worktree",
      ...(input.baseBranch !== undefined ? { baseBranch: input.baseBranch } : {}),
      defaultBackend: input.defaultBackend ?? existing?.defaultBackend ?? defaultAutopilotSettings.defaultBackend,
      ...(input.defaultModel !== undefined ? { defaultModel: input.defaultModel } : {}),
      ...(input.defaultEffort !== undefined ? { defaultEffort: input.defaultEffort } : {}),
      verifyCommands: [...(input.verifyCommands ?? existing?.verifyCommands ?? [])],
      symlinks: [...(input.symlinks ?? existing?.symlinks ?? [])],
      copyIgnored: [...(input.copyIgnored ?? existing?.copyIgnored ?? [])],
      setupCommands: [...(input.setupCommands ?? existing?.setupCommands ?? [])],
      ...(input.previewUrl !== undefined ? { previewUrl: input.previewUrl } : {}),
      crossReviewEnabled: input.crossReviewEnabled ?? existing?.crossReviewEnabled ?? false,
      ...(input.crossReviewBackend !== undefined ? { crossReviewBackend: input.crossReviewBackend } : {}),
      ...(input.crossReviewSpec !== undefined ? { crossReviewSpec: input.crossReviewSpec } : {}),
      createdAt: input.createdAt ?? existing?.createdAt ?? now,
      updatedAt: input.updatedAt ?? now,
    };

    this.core.db
      .prepare(
        `INSERT INTO autopilot_projects (
           id, name, location_kind, location_host_id, path, forge_json, isolation, base_branch,
           default_backend, default_model, default_effort, verify_commands_json, symlinks_json,
           copy_ignored_json, setup_commands_json, preview_url, cross_review_enabled,
           cross_review_backend, cross_review_spec, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           location_kind = excluded.location_kind,
           location_host_id = excluded.location_host_id,
           path = excluded.path,
           forge_json = excluded.forge_json,
           isolation = excluded.isolation,
           base_branch = excluded.base_branch,
           default_backend = excluded.default_backend,
           default_model = excluded.default_model,
           default_effort = excluded.default_effort,
           verify_commands_json = excluded.verify_commands_json,
           symlinks_json = excluded.symlinks_json,
           copy_ignored_json = excluded.copy_ignored_json,
           setup_commands_json = excluded.setup_commands_json,
           preview_url = excluded.preview_url,
           cross_review_enabled = excluded.cross_review_enabled,
           cross_review_backend = excluded.cross_review_backend,
           cross_review_spec = excluded.cross_review_spec,
           updated_at = excluded.updated_at`,
      )
      .run(
        record.id,
        record.name,
        record.location.kind,
        record.location.kind === "ssh" ? record.location.hostId : null,
        record.path,
        record.forge ? JSON.stringify(record.forge) : null,
        record.isolation,
        record.baseBranch ?? null,
        record.defaultBackend,
        record.defaultModel ?? null,
        record.defaultEffort ?? null,
        JSON.stringify(record.verifyCommands),
        JSON.stringify(record.symlinks),
        JSON.stringify(record.copyIgnored),
        JSON.stringify(record.setupCommands),
        record.previewUrl ?? null,
        record.crossReviewEnabled ? 1 : 0,
        record.crossReviewBackend ?? null,
        record.crossReviewSpec ?? null,
        record.createdAt,
        record.updatedAt,
      );

    this.emit({ reason: existing ? "project:updated" : "project:created" });
    return record;
  }

  deleteProject(id: string): boolean {
    const result = this.core.db.prepare("DELETE FROM autopilot_projects WHERE id = ?").run(id);
    const deleted = Number(result.changes) > 0;
    if (deleted) this.emit({ reason: "project:deleted" });
    return deleted;
  }

  // ---------------------------------------------------------------------------
  // Loops
  // ---------------------------------------------------------------------------

  listLoops(projectId?: string): AutopilotLoop[] {
    const rows = (
      projectId !== undefined
        ? this.core.db
            .prepare("SELECT * FROM autopilot_loops WHERE project_id = ? ORDER BY created_at ASC, rowid ASC")
            .all(projectId)
        : this.core.db
            .prepare("SELECT * FROM autopilot_loops ORDER BY created_at ASC, rowid ASC")
            .all()
    ) as unknown as LoopRow[];
    return rows.map(toLoop);
  }

  getLoop(id: string): AutopilotLoop | undefined {
    const row = this.core.db
      .prepare("SELECT * FROM autopilot_loops WHERE id = ?")
      .get(id) as unknown as LoopRow | undefined;
    return row ? toLoop(row) : undefined;
  }

  saveLoop(input: SaveLoopInput): AutopilotLoop {
    const now = nowIso();
    const id = input.id?.trim() || `loop-${randomUUID()}`;
    const existing = this.getLoop(id);
    const intervalMinutes = Math.max(1, Math.floor(input.intervalMinutes ?? existing?.intervalMinutes ?? 15));
    const dailyTime = input.dailyTime?.trim();
    if (dailyTime !== undefined && dailyTime !== "" && !/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(dailyTime)) {
      throw new Error(`Invalid dailyTime "${input.dailyTime}": expected 24-hour HH:MM (00:00-23:59)`);
    }

    const lastTriggeredAt =
      "lastTriggeredAt" in input ? input.lastTriggeredAt : existing?.lastTriggeredAt;
    const lastFingerprint =
      "lastFingerprint" in input ? input.lastFingerprint : existing?.lastFingerprint;
    const lastError = "lastError" in input ? input.lastError : existing?.lastError;

    const record: AutopilotLoop = {
      id,
      projectId: input.projectId,
      name: input.name,
      runKind: input.runKind,
      triggerKind: input.triggerKind,
      enabled: input.enabled ?? existing?.enabled ?? true,
      prompt: input.prompt,
      readOnly: input.readOnly ?? existing?.readOnly ?? false,
      ...(input.backend !== undefined ? { backend: input.backend } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.effort !== undefined ? { effort: input.effort } : {}),
      intervalMinutes,
      ...(input.dailyTime !== undefined ? { dailyTime: input.dailyTime } : {}),
      ...(input.watcher !== undefined ? { watcher: input.watcher } : {}),
      ...(input.verifyCommands !== undefined ? { verifyCommands: [...input.verifyCommands] } : {}),
      ...(input.crossReviewEnabled !== undefined ? { crossReviewEnabled: input.crossReviewEnabled } : {}),
      ...(lastTriggeredAt !== undefined ? { lastTriggeredAt } : {}),
      ...(lastFingerprint !== undefined ? { lastFingerprint } : {}),
      ...(lastError !== undefined ? { lastError } : {}),
      createdAt: input.createdAt ?? existing?.createdAt ?? now,
      updatedAt: input.updatedAt ?? now,
    };

    this.core.db
      .prepare(
        `INSERT INTO autopilot_loops (
           id, project_id, name, run_kind, trigger_kind, enabled, prompt, read_only,
           backend, model, effort, interval_minutes, daily_time, watcher_json,
           verify_commands_json, cross_review_enabled, last_triggered_at, last_fingerprint,
           last_error, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           project_id = excluded.project_id,
           name = excluded.name,
           run_kind = excluded.run_kind,
           trigger_kind = excluded.trigger_kind,
           enabled = excluded.enabled,
           prompt = excluded.prompt,
           read_only = excluded.read_only,
           backend = excluded.backend,
           model = excluded.model,
           effort = excluded.effort,
           interval_minutes = excluded.interval_minutes,
           daily_time = excluded.daily_time,
           watcher_json = excluded.watcher_json,
           verify_commands_json = excluded.verify_commands_json,
           cross_review_enabled = excluded.cross_review_enabled,
           last_triggered_at = excluded.last_triggered_at,
           last_fingerprint = excluded.last_fingerprint,
           last_error = excluded.last_error,
           updated_at = excluded.updated_at`,
      )
      .run(
        record.id,
        record.projectId,
        record.name,
        record.runKind,
        record.triggerKind,
        record.enabled ? 1 : 0,
        record.prompt,
        record.readOnly ? 1 : 0,
        record.backend ?? null,
        record.model ?? null,
        record.effort ?? null,
        record.intervalMinutes,
        record.dailyTime ?? null,
        record.watcher ? JSON.stringify(record.watcher) : null,
        record.verifyCommands ? JSON.stringify(record.verifyCommands) : null,
        record.crossReviewEnabled === undefined ? null : record.crossReviewEnabled ? 1 : 0,
        record.lastTriggeredAt ?? null,
        record.lastFingerprint ?? null,
        record.lastError ?? null,
        record.createdAt,
        record.updatedAt,
      );

    this.emit({ reason: existing ? "loop:updated" : "loop:created" });
    return record;
  }

  deleteLoop(id: string): boolean {
    const result = this.core.db.prepare("DELETE FROM autopilot_loops WHERE id = ?").run(id);
    const deleted = Number(result.changes) > 0;
    if (deleted) this.emit({ reason: "loop:deleted" });
    return deleted;
  }

  markLoopTriggered(id: string, fingerprint?: string, error?: string): AutopilotLoop | undefined {
    const existing = this.getLoop(id);
    if (!existing) return undefined;
    const now = nowIso();
    const nextFingerprint = fingerprint !== undefined ? fingerprint : existing.lastFingerprint;
    this.core.db
      .prepare(
        `UPDATE autopilot_loops
         SET last_triggered_at = ?, last_fingerprint = ?, last_error = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(now, nextFingerprint ?? null, error ?? null, now, id);

    this.emit({ reason: "loop:triggered" });
    return this.getLoop(id);
  }

  // ---------------------------------------------------------------------------
  // Runs
  // ---------------------------------------------------------------------------

  listRuns(opts: ListRunsOptions = {}): AutopilotRun[] {
    if (opts.state !== undefined && opts.state.length === 0) return [];

    const clauses: string[] = [];
    const params: SQLInputValue[] = [];

    if (opts.projectId !== undefined) {
      clauses.push("project_id = ?");
      params.push(opts.projectId);
    }
    if (opts.state && opts.state.length > 0) {
      clauses.push(`state IN (${opts.state.map(() => "?").join(", ")})`);
      params.push(...opts.state);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    let limitSql = "";
    if (opts.limit !== undefined && opts.limit > 0) {
      limitSql = " LIMIT ?";
      params.push(Math.floor(opts.limit));
    }

    const rows = this.core.db
      .prepare(`SELECT * FROM autopilot_runs ${where} ORDER BY created_at DESC, rowid DESC${limitSql}`)
      .all(...params) as unknown as RunRow[];
    return rows.map(toRun);
  }

  /** FIFO by creation time, with rowid as a stable tie-breaker. Filter blocked
   * work before LIMIT so even a full page of lock retries cannot starve a run. */
  listQueuedRunIds(limit: number, blocked: readonly string[] = [], probing: readonly string[] = []): string[] {
    const args: SQLInputValue[] = [];
    const filters: string[] = [];
    if (blocked.length) {
      filters.push("id NOT IN (SELECT value FROM json_each(?))");
      args.push(JSON.stringify(blocked));
    }
    if (probing.length) {
      filters.push(`project_id NOT IN (SELECT id FROM autopilot_projects
        WHERE location_host_id IN (SELECT value FROM json_each(?)))`);
      args.push(JSON.stringify(probing));
    }
    const where = filters.length ? " AND " + filters.join(" AND ") : "";
    const rows = this.core.db.prepare(`SELECT id FROM autopilot_runs WHERE state = 'queued'${where}
      ORDER BY created_at, rowid LIMIT ?`).all(...args, Math.max(0, Math.floor(limit)));
    return rows.map((row) => row.id as string);
  }

  listRecoverableRuns(): Pick<AutopilotRun, "id" | "projectId" | "state" | "rateLimitResetsAt">[] {
    // Keep the final rollback policy in the engine. Exclude completed rollbacks
    // here to avoid loading the result payloads of every historical failure.
    const rows = this.core.db.prepare(`
      SELECT id, project_id, state, rate_limit_resets_at FROM autopilot_runs
      WHERE state IN ('preparing','running','verifying','cross_reviewing','rate_limited')
         OR (state IN ('cancelled','failed') AND read_only = 0 AND ship_url IS NULL
             AND worktree_json IS NOT NULL AND CASE WHEN json_valid(worktree_json) THEN
               json_extract(worktree_json, '$.ownerRef') IS NOT NULL
               AND NOT coalesce(json_extract(worktree_json, '$.cleaned'), 0)
               AND NOT coalesce(json_extract(worktree_json, '$.preserveOnFailure'), 0)
               AND NOT coalesce(json_extract(worktree_json, '$.rollbackAttempted'), 0) END)
      ORDER BY created_at, rowid
    `).all() as unknown as RunRow[];
    return rows.map((row) => ({
      id: row.id, projectId: row.project_id, state: row.state, rateLimitResetsAt: row.rate_limit_resets_at ?? undefined,
    }));
  }

  listDirectLockCandidates(): AutopilotRun[] {
    const states = [...activeAutopilotStates, "inbox_ready"];
    const rows = this.core.db.prepare(`
      SELECT * FROM autopilot_runs WHERE state IN (${states.map(() => "?").join(", ")})
        AND read_only = 0 AND CASE WHEN json_valid(worktree_json) THEN
          json_extract(worktree_json, '$.mode') = 'direct_lock'
          AND NOT coalesce(json_extract(worktree_json, '$.cleaned'), 0) END
      ORDER BY (state = 'queued'), created_at DESC, rowid DESC
    `).all(...states) as unknown as RunRow[];
    return rows.map(toRun);
  }

  lastLoopRunFinishedAt(loopId: string): string | undefined {
    const row = this.core.db.prepare(`SELECT finished_at FROM autopilot_runs
      WHERE loop_id = ? AND finished_at IS NOT NULL ORDER BY finished_at DESC LIMIT 1`).get(loopId);
    return row?.finished_at as string | undefined;
  }

  getRun(id: string): AutopilotRun | undefined {
    const row = this.core.db
      .prepare("SELECT * FROM autopilot_runs WHERE id = ?")
      .get(id) as unknown as RunRow | undefined;
    return row ? toRun(row) : undefined;
  }

  getRunDetail(id: string): AutopilotRunDetail | undefined {
    const run = this.getRun(id);
    if (!run) return undefined;
    return {
      run,
      events: this.listEvents(id),
      findings: this.listFindings(id),
      decisions: this.listDecisions(id),
      approvals: this.listApprovals(id),
      comments: this.listComments(id),
      subWorkers: this.listSubWorkers(id),
    };
  }

  createRun(input: AutopilotRun): AutopilotRun {
    this.core.db
      .prepare(
        `INSERT INTO autopilot_runs (
           id, project_id, loop_id, task_id, title, goal, kind, trigger, read_only,
           backend, model, effort, state, session_id, worktree_json,
           rounds, max_rounds, verify_retries, max_verify_retries, review_retries, max_review_retries,
           verify_commands_json, cross_review_enabled,
           summary, last_verification_json, last_cross_review_json, rate_limit_resets_at,
           failure, ship_url, fingerprint, unread, created_at, updated_at, started_at, finished_at
         ) VALUES (
           ?, ?, ?, ?, ?, ?, ?, ?, ?,
           ?, ?, ?, ?, ?, ?,
           ?, ?, ?, ?, ?, ?,
           ?, ?,
           ?, ?, ?, ?,
           ?, ?, ?, ?, ?, ?, ?, ?
         )`,
      )
      .run(
        input.id,
        input.projectId,
        input.loopId ?? null,
        input.taskId ?? null,
        input.title,
        input.goal,
        input.kind,
        input.trigger,
        input.readOnly ? 1 : 0,
        input.backend,
        input.model ?? null,
        input.effort ?? null,
        input.state,
        input.sessionId ?? null,
        input.worktree ? JSON.stringify(input.worktree) : null,
        input.rounds,
        input.maxRounds,
        input.verifyRetries,
        input.maxVerifyRetries,
        input.reviewRetries,
        input.maxReviewRetries,
        input.verifyCommands !== undefined ? JSON.stringify(input.verifyCommands) : null,
        input.crossReviewEnabled === undefined ? null : input.crossReviewEnabled ? 1 : 0,
        input.summary ?? null,
        input.lastVerification ? JSON.stringify(input.lastVerification) : null,
        input.lastCrossReview ? JSON.stringify(input.lastCrossReview) : null,
        input.rateLimitResetsAt ?? null,
        input.failure ?? null,
        input.shipUrl ?? null,
        input.fingerprint ?? null,
        input.unread ? 1 : 0,
        input.createdAt,
        input.updatedAt,
        input.startedAt ?? null,
        input.finishedAt ?? null,
      );

    this.emit({ runIds: [input.id], reason: "run:created" });
    return this.getRun(input.id)!;
  }

  updateRun(id: string, patch: Partial<AutopilotRun>): AutopilotRun | undefined {
    const existing = this.getRun(id);
    if (!existing) return undefined;

    const merged: AutopilotRun = {
      ...existing,
      ...patch,
      id: existing.id,
      projectId: patch.projectId ?? existing.projectId,
      createdAt: existing.createdAt,
      updatedAt: patch.updatedAt ?? nowIso(),
    };

    this.core.db
      .prepare(
        `UPDATE autopilot_runs SET
           project_id = ?,
           loop_id = ?,
           task_id = ?,
           title = ?,
           goal = ?,
           kind = ?,
           trigger = ?,
           read_only = ?,
           backend = ?,
           model = ?,
           effort = ?,
           state = ?,
           session_id = ?,
           worktree_json = ?,
           rounds = ?,
           max_rounds = ?,
           verify_retries = ?,
           max_verify_retries = ?,
           review_retries = ?,
           max_review_retries = ?,
           verify_commands_json = ?,
           cross_review_enabled = ?,
           summary = ?,
           last_verification_json = ?,
           last_cross_review_json = ?,
           rate_limit_resets_at = ?,
           failure = ?,
           ship_url = ?,
           fingerprint = ?,
           unread = ?,
           updated_at = ?,
           started_at = ?,
           finished_at = ?
         WHERE id = ?`,
      )
      .run(
        merged.projectId,
        merged.loopId ?? null,
        merged.taskId ?? null,
        merged.title,
        merged.goal,
        merged.kind,
        merged.trigger,
        merged.readOnly ? 1 : 0,
        merged.backend,
        merged.model ?? null,
        merged.effort ?? null,
        merged.state,
        merged.sessionId ?? null,
        merged.worktree ? JSON.stringify(merged.worktree) : null,
        merged.rounds,
        merged.maxRounds,
        merged.verifyRetries,
        merged.maxVerifyRetries,
        merged.reviewRetries,
        merged.maxReviewRetries,
        merged.verifyCommands !== undefined ? JSON.stringify(merged.verifyCommands) : null,
        merged.crossReviewEnabled === undefined ? null : merged.crossReviewEnabled ? 1 : 0,
        merged.summary ?? null,
        merged.lastVerification ? JSON.stringify(merged.lastVerification) : null,
        merged.lastCrossReview ? JSON.stringify(merged.lastCrossReview) : null,
        merged.rateLimitResetsAt ?? null,
        merged.failure ?? null,
        merged.shipUrl ?? null,
        merged.fingerprint ?? null,
        merged.unread ? 1 : 0,
        merged.updatedAt,
        merged.startedAt ?? null,
        merged.finishedAt ?? null,
        id,
      );

    this.emit({ runIds: [id], reason: "run:updated" });
    return this.getRun(id);
  }

  hasRecentFingerprint(
    loopId: string,
    fingerprint: string,
    windowMs = DEFAULT_FINGERPRINT_WINDOW_MS,
  ): boolean {
    if (!loopId || !fingerprint) return false;
    const cutoff = new Date(Date.now() - Math.max(0, windowMs)).toISOString();
    const row = this.core.db
      .prepare(
        `SELECT 1 FROM autopilot_runs
         WHERE loop_id = ? AND fingerprint = ? AND created_at >= ?
         LIMIT 1`,
      )
      .get(loopId, fingerprint, cutoff);
    return row !== undefined;
  }

  activeRuns(): AutopilotRun[] {
    const placeholders = activeAutopilotStates.map(() => "?").join(", ");
    const rows = this.core.db
      .prepare(
        `SELECT * FROM autopilot_runs
         WHERE state IN (${placeholders})
         ORDER BY updated_at DESC, rowid DESC`,
      )
      .all(...activeAutopilotStates) as unknown as RunRow[];
    return rows.map(toRun);
  }

  inboxRuns(): AutopilotRun[] {
    const rows = this.core.db
      .prepare(
        `SELECT * FROM autopilot_runs
         WHERE state = 'inbox_ready'
         ORDER BY unread DESC, updated_at DESC, rowid DESC`,
      )
      .all() as unknown as RunRow[];
    return rows.map(toRun);
  }

  taskLinks(): AutopilotTaskLink[] {
    const rows = this.core.db
      .prepare(
        `WITH ranked AS (
           SELECT
             task_id,
             id,
             project_id,
             title,
             state,
             updated_at,
             ROW_NUMBER() OVER (PARTITION BY task_id ORDER BY created_at DESC, rowid DESC) AS rn
           FROM autopilot_runs
           WHERE task_id IS NOT NULL
         )
         SELECT task_id, id, project_id, title, state, updated_at
         FROM ranked
         WHERE rn = 1
         ORDER BY updated_at DESC`,
      )
      .all() as unknown as TaskLinkRow[];

    return rows.map((row) => ({
      taskId: row.task_id,
      runId: row.id,
      projectId: row.project_id,
      title: row.title,
      state: row.state,
      updatedAt: row.updated_at,
    }));
  }

  // ---------------------------------------------------------------------------
  // Timeline Events
  // ---------------------------------------------------------------------------

  appendEvent(
    runId: string,
    event: Omit<AutopilotTimelineEvent, "id" | "runId" | "at"> & { at?: string },
  ): AutopilotTimelineEvent {
    const record: AutopilotTimelineEvent = {
      id: `ev-${randomUUID()}`,
      runId,
      at: event.at ?? nowIso(),
      kind: event.kind,
      title: event.title,
      ...(event.detail !== undefined ? { detail: event.detail } : {}),
    };

    this.core.db
      .prepare(
        `INSERT INTO autopilot_events (id, run_id, at, kind, title, detail)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(record.id, record.runId, record.at, record.kind, record.title, record.detail ?? null);

    this.emit({ runIds: [runId], reason: "event:appended" });
    return record;
  }

  listEvents(runId: string, limit?: number): AutopilotTimelineEvent[] {
    const rows = (
      limit !== undefined && limit > 0
        ? this.core.db
            .prepare(
              `SELECT * FROM (
                 SELECT * FROM autopilot_events
                 WHERE run_id = ?
                 ORDER BY seq DESC
                 LIMIT ?
               ) ORDER BY seq ASC`,
            )
            .all(runId, Math.floor(limit))
        : this.core.db
            .prepare("SELECT * FROM autopilot_events WHERE run_id = ? ORDER BY seq ASC")
            .all(runId)
    ) as unknown as EventRow[];
    return rows.map(toEvent);
  }

  // ---------------------------------------------------------------------------
  // Findings
  // ---------------------------------------------------------------------------

  addFinding(finding: AddFindingInput): AutopilotFinding {
    const record: AutopilotFinding = {
      id: finding.id?.trim() || `find-${randomUUID()}`,
      runId: finding.runId,
      severity: finding.severity,
      title: finding.title,
      ...(finding.file !== undefined ? { file: finding.file } : {}),
      ...(finding.line !== undefined ? { line: finding.line } : {}),
      evidence: finding.evidence,
      reproduced: finding.reproduced,
      createdAt: finding.createdAt ?? nowIso(),
    };

    this.core.db
      .prepare(
        `INSERT INTO autopilot_findings (id, run_id, severity, title, file, line, evidence, reproduced, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.runId,
        record.severity,
        record.title,
        record.file ?? null,
        record.line ?? null,
        record.evidence,
        record.reproduced ? 1 : 0,
        record.createdAt,
      );

    this.emit({ runIds: [record.runId], reason: "finding:added" });
    return record;
  }

  listFindings(runId: string): AutopilotFinding[] {
    const rows = this.core.db
      .prepare("SELECT * FROM autopilot_findings WHERE run_id = ? ORDER BY created_at ASC, rowid ASC")
      .all(runId) as unknown as FindingRow[];
    return rows.map(toFinding);
  }

  // ---------------------------------------------------------------------------
  // Decision Gates
  // ---------------------------------------------------------------------------

  createDecision(input: CreateDecisionInput): DecisionGateRecord {
    const record: DecisionGateRecord = {
      id: input.id?.trim() || `dec-${randomUUID()}`,
      runId: input.runId,
      title: input.title,
      question: input.question,
      options: [...(input.options ?? [])],
      allowCustom: input.allowCustom ?? true,
      status: "open",
      createdAt: input.createdAt ?? nowIso(),
    };

    this.core.db
      .prepare(
        `INSERT INTO autopilot_decisions (id, run_id, title, question, options_json, allow_custom, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.runId,
        record.title,
        record.question,
        JSON.stringify(record.options),
        record.allowCustom ? 1 : 0,
        record.status,
        record.createdAt,
      );

    this.emit({ runIds: [record.runId], reason: "decision:created" });
    return record;
  }

  answerDecision(id: string, answer: string, by: "desktop" | "mobile"): DecisionGateRecord | undefined {
    const answeredAt = nowIso();
    const result = this.core.db
      .prepare(
        `UPDATE autopilot_decisions
         SET status = 'answered', answer = ?, answered_by = ?, answered_at = ?
         WHERE id = ? AND status = 'open'`,
      )
      .run(answer, by, answeredAt, id);

    if (Number(result.changes) === 0) return undefined;
    const row = this.core.db
      .prepare("SELECT * FROM autopilot_decisions WHERE id = ?")
      .get(id) as unknown as DecisionRow | undefined;
    if (!row) return undefined;
    const updated = toDecision(row);
    this.emit({ runIds: [updated.runId], reason: "decision:answered" });
    return updated;
  }

  cancelDecision(id: string): DecisionGateRecord | undefined {
    const result = this.core.db
      .prepare(
        `UPDATE autopilot_decisions
         SET status = 'cancelled'
         WHERE id = ? AND status = 'open'`,
      )
      .run(id);

    if (Number(result.changes) === 0) return undefined;
    const row = this.core.db
      .prepare("SELECT * FROM autopilot_decisions WHERE id = ?")
      .get(id) as unknown as DecisionRow | undefined;
    if (!row) return undefined;
    const updated = toDecision(row);
    this.emit({ runIds: [updated.runId], reason: "decision:cancelled" });
    return updated;
  }

  getDecision(id: string): DecisionGateRecord | undefined {
    const row = this.core.db.prepare("SELECT * FROM autopilot_decisions WHERE id = ?").get(id) as unknown as DecisionRow | undefined;
    return row && toDecision(row);
  }

  listOpenDecisions(): DecisionGateRecord[] {
    const rows = this.core.db
      .prepare("SELECT * FROM autopilot_decisions WHERE status = 'open' ORDER BY created_at ASC, rowid ASC")
      .all() as unknown as DecisionRow[];
    return rows.map(toDecision);
  }

  listDecisions(runId: string): DecisionGateRecord[] {
    const rows = this.core.db
      .prepare("SELECT * FROM autopilot_decisions WHERE run_id = ? ORDER BY created_at ASC, rowid ASC")
      .all(runId) as unknown as DecisionRow[];
    return rows.map(toDecision);
  }

  // ---------------------------------------------------------------------------
  // Approvals
  // ---------------------------------------------------------------------------

  createApproval(input: CreateApprovalInput): AutopilotApprovalRecord {
    const record: AutopilotApprovalRecord = {
      id: input.id?.trim() || `apr-${randomUUID()}`,
      runId: input.runId,
      title: input.title,
      detail: input.detail,
      risk: input.risk,
      status: "open",
      createdAt: input.createdAt ?? nowIso(),
    };

    this.core.db
      .prepare(
        `INSERT INTO autopilot_approvals (id, run_id, title, detail, risk, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.runId,
        record.title,
        record.detail,
        record.risk,
        record.status,
        record.createdAt,
      );

    this.emit({ runIds: [record.runId], reason: "approval:created" });
    return record;
  }

  decideApproval(
    id: string,
    status: "approved" | "denied",
    by: "desktop" | "mobile" | "auto",
  ): AutopilotApprovalRecord | undefined {
    const decidedAt = nowIso();
    const result = this.core.db
      .prepare(
        `UPDATE autopilot_approvals
         SET status = ?, decided_by = ?, decided_at = ?
         WHERE id = ? AND status = 'open'`,
      )
      .run(status, by, decidedAt, id);

    if (Number(result.changes) === 0) return undefined;
    const row = this.core.db
      .prepare("SELECT * FROM autopilot_approvals WHERE id = ?")
      .get(id) as unknown as ApprovalRow | undefined;
    if (!row) return undefined;
    const updated = toApproval(row);
    this.emit({ runIds: [updated.runId], reason: "approval:decided" });
    return updated;
  }

  getApproval(id: string): AutopilotApprovalRecord | undefined {
    const row = this.core.db.prepare("SELECT * FROM autopilot_approvals WHERE id = ?").get(id) as unknown as ApprovalRow | undefined;
    return row && toApproval(row);
  }

  listOpenApprovals(): AutopilotApprovalRecord[] {
    const rows = this.core.db
      .prepare("SELECT * FROM autopilot_approvals WHERE status = 'open' ORDER BY created_at ASC, rowid ASC")
      .all() as unknown as ApprovalRow[];
    return rows.map(toApproval);
  }

  listApprovals(runId: string): AutopilotApprovalRecord[] {
    const rows = this.core.db
      .prepare("SELECT * FROM autopilot_approvals WHERE run_id = ? ORDER BY created_at ASC, rowid ASC")
      .all(runId) as unknown as ApprovalRow[];
    return rows.map(toApproval);
  }

  // ---------------------------------------------------------------------------
  // Inline Review Comments
  // ---------------------------------------------------------------------------

  addComment(input: AddCommentInput): InlineReviewComment {
    const record: InlineReviewComment = {
      id: input.id?.trim() || `cmt-${randomUUID()}`,
      runId: input.runId,
      filePath: input.filePath,
      line: input.line,
      side: input.side,
      body: input.body,
      status: input.status ?? "draft",
      createdAt: input.createdAt ?? nowIso(),
    };

    this.core.db
      .prepare(
        `INSERT INTO autopilot_comments (id, run_id, file_path, line, side, body, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.runId,
        record.filePath,
        record.line,
        record.side,
        record.body,
        record.status,
        record.createdAt,
      );

    this.emit({ runIds: [record.runId], reason: "comment:added" });
    return record;
  }

  deleteComment(id: string): boolean {
    const existing = this.core.db
      .prepare("SELECT run_id FROM autopilot_comments WHERE id = ?")
      .get(id) as { run_id: string } | undefined;
    if (!existing) return false;
    const result = this.core.db.prepare("DELETE FROM autopilot_comments WHERE id = ?").run(id);
    const deleted = Number(result.changes) > 0;
    if (deleted) this.emit({ runIds: [existing.run_id], reason: "comment:deleted" });
    return deleted;
  }

  markCommentsSent(runId: string, ids: readonly string[]): number {
    if (ids.length === 0) return 0;
    const placeholders = ids.map(() => "?").join(", ");
    const result = this.core.db
      .prepare(
        `UPDATE autopilot_comments
         SET status = 'sent'
         WHERE run_id = ? AND id IN (${placeholders})`,
      )
      .run(runId, ...ids);
    const updated = Number(result.changes);
    if (updated > 0) this.emit({ runIds: [runId], reason: "comments:sent" });
    return updated;
  }

  getComment(id: string): InlineReviewComment | undefined {
    const row = this.core.db.prepare("SELECT * FROM autopilot_comments WHERE id = ?").get(id) as unknown as CommentRow | undefined;
    return row && toComment(row);
  }

  listComments(runId: string): InlineReviewComment[] {
    const rows = this.core.db
      .prepare("SELECT * FROM autopilot_comments WHERE run_id = ? ORDER BY created_at ASC, rowid ASC")
      .all(runId) as unknown as CommentRow[];
    return rows.map(toComment);
  }

  // ---------------------------------------------------------------------------
  // Sub-Workers
  // ---------------------------------------------------------------------------

  createSubWorker(worker: CreateSubWorkerInput): SubWorkerRecord {
    const record: SubWorkerRecord = {
      id: worker.id?.trim() || `wrk-${randomUUID()}`,
      parentRunId: worker.parentRunId,
      backend: worker.backend,
      prompt: worker.prompt,
      readOnly: worker.readOnly,
      cwd: worker.cwd,
      state: worker.state,
      ...(worker.result !== undefined ? { result: worker.result } : {}),
      ...(worker.error !== undefined ? { error: worker.error } : {}),
      createdAt: worker.createdAt ?? nowIso(),
      ...(worker.finishedAt !== undefined ? { finishedAt: worker.finishedAt } : {}),
    };

    this.core.db
      .prepare(
        `INSERT INTO autopilot_subworkers (id, parent_run_id, backend, prompt, read_only, cwd, state, result, error, created_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.parentRunId,
        record.backend,
        record.prompt,
        record.readOnly ? 1 : 0,
        record.cwd,
        record.state,
        record.result ?? null,
        record.error ?? null,
        record.createdAt,
        record.finishedAt ?? null,
      );

    this.emit({ runIds: [record.parentRunId], reason: "subworker:created" });
    return record;
  }

  updateSubWorker(id: string, patch: Partial<SubWorkerRecord>): SubWorkerRecord | undefined {
    const existing = this.getSubWorker(id);
    if (!existing) return undefined;

    const merged: SubWorkerRecord = {
      ...existing,
      ...patch,
      id: existing.id,
      parentRunId: existing.parentRunId,
      createdAt: existing.createdAt,
    };

    this.core.db
      .prepare(
        `UPDATE autopilot_subworkers SET
           backend = ?,
           prompt = ?,
           read_only = ?,
           cwd = ?,
           state = ?,
           result = ?,
           error = ?,
           finished_at = ?
         WHERE id = ?`,
      )
      .run(
        merged.backend,
        merged.prompt,
        merged.readOnly ? 1 : 0,
        merged.cwd,
        merged.state,
        merged.result ?? null,
        merged.error ?? null,
        merged.finishedAt ?? null,
        id,
      );

    this.emit({ runIds: [merged.parentRunId], reason: "subworker:updated" });
    return this.getSubWorker(id);
  }

  getSubWorker(id: string): SubWorkerRecord | undefined {
    const row = this.core.db
      .prepare("SELECT * FROM autopilot_subworkers WHERE id = ?")
      .get(id) as unknown as SubWorkerRow | undefined;
    return row ? toSubWorker(row) : undefined;
  }

  listSubWorkers(parentRunId: string): SubWorkerRecord[] {
    const rows = this.core.db
      .prepare("SELECT * FROM autopilot_subworkers WHERE parent_run_id = ? ORDER BY created_at ASC, rowid ASC")
      .all(parentRunId) as unknown as SubWorkerRow[];
    return rows.map(toSubWorker);
  }

  // ---------------------------------------------------------------------------
  // Settings
  // ---------------------------------------------------------------------------

  getSettings(): AutopilotSettings {
    const rows = this.core.db
      .prepare("SELECT key, value FROM autopilot_settings")
      .all() as unknown as SettingRow[];

    const map = new Map<string, unknown>();
    for (const row of rows) {
      map.set(row.key, parseJson<unknown>(row.value, undefined));
    }

    const proxyRaw = map.get("proxy");
    const proxy = typeof proxyRaw === "string" && proxyRaw.trim() ? proxyRaw : undefined;

    return {
      maxConcurrentRuns: positiveInt(map.get("maxConcurrentRuns"), defaultAutopilotSettings.maxConcurrentRuns, 1),
      defaultMaxRounds: positiveInt(map.get("defaultMaxRounds"), defaultAutopilotSettings.defaultMaxRounds, 1),
      defaultMaxVerifyRetries: nonNegativeInt(
        map.get("defaultMaxVerifyRetries"),
        defaultAutopilotSettings.defaultMaxVerifyRetries,
      ),
      defaultMaxReviewRetries: nonNegativeInt(
        map.get("defaultMaxReviewRetries"),
        defaultAutopilotSettings.defaultMaxReviewRetries,
      ),
      maxDurationMinutes: positiveInt(map.get("maxDurationMinutes"), defaultAutopilotSettings.maxDurationMinutes, 1),
      maxSubWorkerDepth: nonNegativeInt(map.get("maxSubWorkerDepth"), defaultAutopilotSettings.maxSubWorkerDepth),
      preventSleep: typeof map.get("preventSleep") === "boolean" ? (map.get("preventSleep") as boolean) : defaultAutopilotSettings.preventSleep,
      launchAtLogin: typeof map.get("launchAtLogin") === "boolean" ? (map.get("launchAtLogin") as boolean) : defaultAutopilotSettings.launchAtLogin,
      ...(proxy !== undefined ? { proxy } : {}),
      defaultBackend:
        typeof map.get("defaultBackend") === "string" && (map.get("defaultBackend") as string).trim()
          ? (map.get("defaultBackend") as AgentBackendId)
          : defaultAutopilotSettings.defaultBackend,
      defaultCrossReviewBackend:
        typeof map.get("defaultCrossReviewBackend") === "string" &&
        (map.get("defaultCrossReviewBackend") as string).trim()
          ? (map.get("defaultCrossReviewBackend") as AgentBackendId)
          : defaultAutopilotSettings.defaultCrossReviewBackend,
      autoResumeRateLimits:
        typeof map.get("autoResumeRateLimits") === "boolean"
          ? (map.get("autoResumeRateLimits") as boolean)
          : defaultAutopilotSettings.autoResumeRateLimits,
    };
  }

  saveSettings(patch: Partial<AutopilotSettings>): AutopilotSettings {
    const current = this.getSettings();
    const merged: AutopilotSettings = {
      ...current,
      ...patch,
    };
    const now = nowIso();

    const entries: Array<[string, unknown]> = [
      ["maxConcurrentRuns", Math.max(1, Math.floor(merged.maxConcurrentRuns))],
      ["defaultMaxRounds", Math.max(1, Math.floor(merged.defaultMaxRounds))],
      ["defaultMaxVerifyRetries", Math.max(0, Math.floor(merged.defaultMaxVerifyRetries))],
      ["defaultMaxReviewRetries", Math.max(0, Math.floor(merged.defaultMaxReviewRetries))],
      ["maxDurationMinutes", Math.max(1, Math.floor(merged.maxDurationMinutes))],
      ["maxSubWorkerDepth", Math.max(0, Math.floor(merged.maxSubWorkerDepth))],
      ["preventSleep", Boolean(merged.preventSleep)],
      ["launchAtLogin", Boolean(merged.launchAtLogin)],
      ["defaultBackend", merged.defaultBackend],
      ["defaultCrossReviewBackend", merged.defaultCrossReviewBackend],
      ["autoResumeRateLimits", Boolean(merged.autoResumeRateLimits)],
    ];

    this.core.transaction(() => {
      const upsert = this.core.db.prepare(
        `INSERT INTO autopilot_settings (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           updated_at = excluded.updated_at`,
      );
      for (const [key, value] of entries) {
        upsert.run(key, JSON.stringify(value), now);
      }
      if (merged.proxy && merged.proxy.trim()) {
        upsert.run("proxy", JSON.stringify(merged.proxy.trim()), now);
      } else {
        this.core.db.prepare("DELETE FROM autopilot_settings WHERE key = 'proxy'").run();
      }
    });

    this.emit({ reason: "settings:saved" });
    return this.getSettings();
  }
}
