export type LineAttributionOrigin = "ai" | "human";

export interface LineAttributionRange {
  startLine: number;
  endLine: number;
  origin: LineAttributionOrigin;
  agent?: string;
  sessionId?: string;
  updatedAt: string;
}

export interface HumanEditedRange {
  startLine: number;
  endLine: number;
  lineDelta?: number;
}

export interface FileLineAttribution {
  relativePath: string;
  ranges: LineAttributionRange[];
  aiLines: number;
  humanLines: number;
  aiRatio: number;
  updatedAt: string;
}

export interface RepoAttributionSnapshot {
  hostId: string;
  repositoryPath: string;
  files: Record<string, FileLineAttribution>;
  aiLines: number;
  humanLines: number;
  aiRatio: number;
  updatedAt: string;
}

export type ReviewGuideRisk = "high" | "medium" | "low";

export interface ReviewGuideGroup {
  id: string;
  title: string;
  risk: ReviewGuideRisk;
  focusReason: string;
  filePath: string;
  startLine?: number;
  endLine?: number;
  aiRatio?: number;
  summary?: string;
}

export interface ReviewGuideChecklistItem {
  id: string;
  label: string;
  checked?: boolean;
  filePath?: string;
  line?: number;
}

export interface ReviewGuideResult {
  id: string;
  hostId: string;
  repositoryPath: string;
  baseRef?: string;
  headSha?: string;
  diffHash: string;
  overview: string;
  riskSummary: string;
  walkthroughOrder: ReviewGuideGroup[];
  checklist: ReviewGuideChecklistItem[];
  truncated: boolean;
  agentLabel: string;
  generatedAt: string;
  cached?: boolean;
}

export interface ReviewGuideRequest {
  hostId: string;
  repositoryPath: string;
  baseRef?: string;
  forceRefresh?: boolean;
}

export type PrWatchForge = "github" | "gitlab";

export type PrWatchMode = "notify" | "fill" | "auto-send";

export type PrWatchTrigger =
  | "check_failed"
  | "review_comment"
  | "changes_requested"
  | "merge_conflict";

export const DEFAULT_PR_WATCH_TRIGGERS: readonly PrWatchTrigger[] = [
  "check_failed",
  "review_comment",
  "changes_requested",
  "merge_conflict",
];

export const DEFAULT_PR_WATCH_MAX_AUTO_RUNS = 3;
export const DEFAULT_PR_WATCH_POLL_INTERVAL_MS = 60_000;
export const DEFAULT_PR_WATCH_COOLDOWN_MS = 120_000;

export interface PrWatchTarget {
  hostId: string;
  repositoryPath: string;
  forge: PrWatchForge;
  prUrl: string;
  prNumber?: number;
  prTitle?: string;
  branch?: string;
  sessionId?: string;
  chatId?: string;
}

export type PrWatchDispatchStatus =
  | "notified"
  | "filled"
  | "auto-sent"
  | "skipped-budget"
  | "skipped-cooldown"
  | "skipped-busy"
  | "skipped-dedupe";

export interface PrWatchEventLogEntry {
  id: string;
  kind: PrWatchTrigger | "merged" | "closed" | "info";
  summary: string;
  at: string;
  dedupeKey?: string;
  dispatched?: PrWatchDispatchStatus;
  detail?: string;
}

export interface PrWatchRecord {
  id: string;
  target: PrWatchTarget;
  active: boolean;
  mode: PrWatchMode;
  triggers: PrWatchTrigger[];
  pollIntervalMs: number;
  maxAutoRuns: number;
  autoRunsUsed: number;
  cooldownMs: number;
  lastPollAt?: string;
  lastAutoRunAt?: string;
  lastHeadSha?: string;
  lastError?: string;
  stoppedReason?: string;
  events: PrWatchEventLogEntry[];
  createdAt: string;
  updatedAt: string;
}

export interface PrWatchUpsertInput {
  hostId: string;
  repositoryPath: string;
  forge: PrWatchForge;
  prUrl: string;
  prNumber?: number;
  prTitle?: string;
  branch?: string;
  sessionId?: string;
  chatId?: string;
  mode?: PrWatchMode;
  triggers?: PrWatchTrigger[];
  pollIntervalMs?: number;
  maxAutoRuns?: number;
  cooldownMs?: number;
  active?: boolean;
}

export type PrReviewEvent =
  | {
      type: "attribution-updated";
      hostId: string;
      repositoryPath: string;
      relativePath?: string;
      snapshot: RepoAttributionSnapshot;
    }
  | {
      type: "review-guide-updated";
      hostId: string;
      repositoryPath: string;
      guide: ReviewGuideResult;
    }
  | {
      type: "pr-watch-updated";
      watch: PrWatchRecord;
    }
  | {
      type: "pr-watch-removed";
      watchId: string;
    }
  | {
      type: "pr-watch-fill-prompt";
      watchId: string;
      hostId: string;
      repositoryPath: string;
      sessionId?: string;
      chatId?: string;
      prompt: string;
      summary: string;
    }
  | {
      type: "pr-watch-notify";
      watchId: string;
      hostId: string;
      repositoryPath: string;
      prUrl: string;
      title: string;
      body: string;
    };

export const prReviewChannels = {
  attributionRepoGet: "pr-review:attribution-repo-get",
  attributionFileGet: "pr-review:attribution-file-get",
  attributionRecordHuman: "pr-review:attribution-record-human",
  attributionClearFile: "pr-review:attribution-clear-file",
  reviewGuideGenerate: "pr-review:review-guide-generate",
  reviewGuideGet: "pr-review:review-guide-get",
  prWatchList: "pr-review:pr-watch-list",
  prWatchUpsert: "pr-review:pr-watch-upsert",
  prWatchRemove: "pr-review:pr-watch-remove",
  prWatchPollNow: "pr-review:pr-watch-poll-now",
} as const;

export const prReviewInvokeChannels = Object.values(prReviewChannels);

export const prReviewEventChannel = "pr-review:event" as const;
