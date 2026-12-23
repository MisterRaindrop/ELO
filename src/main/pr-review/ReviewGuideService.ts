import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { HostRecord } from "../../shared/contracts";
import {
  prReviewChannels,
  type ReviewGuideChecklistItem,
  type ReviewGuideGroup,
  type ReviewGuideRequest,
  type ReviewGuideResult,
  type ReviewGuideRisk,
} from "../../shared/pr-review";
import { STAGED_DIFF_BYTE_BUDGET, truncateDiffForPrompt } from "../../shared/orca/source-control/commit-message-prompt";
import type { RemoteCommandRunner } from "../remote";
import type { GitReadService } from "../workbench/GitReadService";
import type { GitAgentDraftService } from "../workbench/git-actions/GitAgentDraftService";
import type { GitWriteService } from "../workbench/git-actions/GitWriteService";
import { writeMobileFile } from "../mobile/mobile-persistence";
import { serializeWorkspaceMutation, workspaceForwarder, type RustCoreForwarder } from "../shell/ipc-routing-table";
import type { LineAttributionService } from "./LineAttributionService";

export interface ReviewGuideServiceOptions {
  dataDirectory: string;
  host: (hostId: string) => Promise<HostRecord | undefined>;
  gitWrite: Pick<GitWriteService, "branchState" | "pullRequestContext">;
  gitRead?: Pick<GitReadService, "inspect" | "diff">;
  runner: RemoteCommandRunner;
  drafts: Pick<GitAgentDraftService, "runPrompt">;
  attribution: Pick<LineAttributionService, "getFileAttribution" | "getRepoSnapshot">;
  now?: () => Date;
  rustCoreForwarder?: RustCoreForwarder;
  onUpdated?: (guide: ReviewGuideResult) => void;
}

interface PersistedGuidesFile {
  version: 1;
  guides: Record<string, ReviewGuideResult>;
}

const MAX_CACHED_GUIDES = 60;
const MAX_DIFF_PROMPT_BYTES = STAGED_DIFF_BYTE_BUDGET;

function normalizeRepoPath(repoPath: string): string {
  return repoPath.replace(/\\/gu, "/").replace(/\/+$/u, "") || "/";
}

function cacheKey(
  hostId: string,
  repositoryPath: string,
  baseRef: string | undefined,
  headSha: string | undefined,
  diffHash: string,
): string {
  return JSON.stringify([hostId, normalizeRepoPath(repositoryPath), baseRef ?? "", headSha ?? "", diffHash]);
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 24);
}

/**
 * Safely strips markdown code fences and extracts the outermost JSON object from agent output.
 */
export function extractJsonObject(raw: string): unknown {
  let text = raw.trim();
  const fenced = /```(?:json)?\s*\n([\s\S]*?)```/iu.exec(text);
  if (fenced?.[1]) {
    text = fenced[1].trim();
  }
  const firstBrace = text.indexOf("{");
  const lastBrace = text.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    text = text.slice(firstBrace, lastBrace + 1);
  }
  return JSON.parse(text);
}

function normalizeRisk(value: unknown): ReviewGuideRisk {
  if (value === "high" || value === "medium" || value === "low") return value;
  const lower = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (lower === "high" || lower === "critical" || lower === "severe") return "high";
  if (lower === "low" || lower === "minor" || lower === "info") return "low";
  return "medium";
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : undefined;
}

function parseChangedFileList(nameStatus: string): string[] {
  const files: string[] = [];
  for (const line of nameStatus.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split("\t").filter(Boolean);
    const filePath = parts.length >= 2 ? parts[parts.length - 1] : parts[0];
    if (filePath && !files.includes(filePath)) files.push(filePath);
  }
  return files;
}

export function parseReviewGuideJson(
  stdout: string,
  meta: {
    hostId: string;
    repositoryPath: string;
    baseRef?: string;
    headSha?: string;
    diffHash: string;
    truncated: boolean;
    agentLabel: string;
    generatedAt: string;
    aiRatioForFile: (filePath: string) => number | undefined;
  },
): ReviewGuideResult {
  let parsed: unknown;
  try {
    parsed = extractJsonObject(stdout);
  } catch {
    throw new Error("AI 返回的评审指南不是有效的 JSON，请重试。");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("AI 返回的评审指南格式无效，请重试。");
  }
  const record = parsed as Record<string, unknown>;
  const overview = typeof record.overview === "string" ? record.overview.trim() : "";
  const riskSummary = typeof record.riskSummary === "string" ? record.riskSummary.trim() : "";
  if (!overview) {
    throw new Error("AI 返回的评审指南缺少概览内容（overview），请重试。");
  }

  const rawGroups = Array.isArray(record.walkthroughOrder) ? record.walkthroughOrder : [];
  const walkthroughOrder: ReviewGuideGroup[] = [];
  for (let index = 0; index < rawGroups.length; index += 1) {
    const item = rawGroups[index];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const g = item as Record<string, unknown>;
    const title = typeof g.title === "string" ? g.title.trim() : "";
    const filePath = typeof g.filePath === "string" ? g.filePath.trim().replace(/^\.\//u, "") : "";
    const focusReason = typeof g.focusReason === "string" ? g.focusReason.trim() : "";
    if (!title || !filePath) continue;
    const startLine = positiveInt(g.startLine);
    const endLineRaw = positiveInt(g.endLine);
    const endLine = startLine && endLineRaw && endLineRaw >= startLine ? endLineRaw : startLine;
    const aiRatio = meta.aiRatioForFile(filePath);
    walkthroughOrder.push({
      id: typeof g.id === "string" && g.id.trim() ? g.id.trim() : `stop-${index + 1}`,
      title,
      risk: normalizeRisk(g.risk),
      focusReason: focusReason || title,
      filePath,
      ...(startLine ? { startLine } : {}),
      ...(endLine ? { endLine } : {}),
      ...(aiRatio !== undefined ? { aiRatio } : {}),
      ...(typeof g.summary === "string" && g.summary.trim() ? { summary: g.summary.trim() } : {}),
    });
  }

  const riskOrder: Record<ReviewGuideRisk, number> = { high: 0, medium: 1, low: 2 };
  walkthroughOrder.sort((a, b) => riskOrder[a.risk] - riskOrder[b.risk]);

  const rawChecklist = Array.isArray(record.checklist) ? record.checklist : [];
  const checklist: ReviewGuideChecklistItem[] = [];
  for (let index = 0; index < rawChecklist.length; index += 1) {
    const item = rawChecklist[index];
    if (typeof item === "string" && item.trim()) {
      checklist.push({ id: `check-${index + 1}`, label: item.trim(), checked: false });
      continue;
    }
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const c = item as Record<string, unknown>;
    const label = typeof c.label === "string" ? c.label.trim() : "";
    if (!label) continue;
    const filePath = typeof c.filePath === "string" && c.filePath.trim() ? c.filePath.trim().replace(/^\.\//u, "") : undefined;
    const line = positiveInt(c.line);
    checklist.push({
      id: typeof c.id === "string" && c.id.trim() ? c.id.trim() : `check-${index + 1}`,
      label,
      checked: false,
      ...(filePath ? { filePath } : {}),
      ...(line ? { line } : {}),
    });
  }

  return {
    id: randomUUID(),
    hostId: meta.hostId,
    repositoryPath: normalizeRepoPath(meta.repositoryPath),
    ...(meta.baseRef ? { baseRef: meta.baseRef } : {}),
    ...(meta.headSha ? { headSha: meta.headSha } : {}),
    diffHash: meta.diffHash,
    overview,
    riskSummary: riskSummary || overview,
    walkthroughOrder,
    checklist,
    truncated: meta.truncated,
    agentLabel: meta.agentLabel,
    generatedAt: meta.generatedAt,
  };
}

export class ReviewGuideService {
  private readonly filePath: string;
  private readonly cache = new Map<string, ReviewGuideResult>();
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(private readonly options: ReviewGuideServiceOptions) {
    this.filePath = join(options.dataDirectory, "pr-review-guides.json");
  }

  private nowIso(): string {
    return (this.options.now?.() ?? new Date()).toISOString();
  }

  private loadSync(): void {
    this.cache.clear();
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedGuidesFile>;
      if (!parsed?.guides || typeof parsed.guides !== "object" || Array.isArray(parsed.guides)) {
        throw new Error("Invalid PR review guides store");
      }
      for (const [key, guide] of Object.entries(parsed.guides)) {
        if (guide && typeof guide === "object" && typeof guide.overview === "string" && Array.isArray(guide.walkthroughOrder)) {
          this.cache.set(key, guide);
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  private pruneCache(): void {
    if (this.cache.size <= MAX_CACHED_GUIDES) return;
    const oldest = [...this.cache.entries()]
      .sort((a, b) => a[1].generatedAt.localeCompare(b[1].generatedAt))
      .slice(0, this.cache.size - MAX_CACHED_GUIDES);
    for (const [key] of oldest) this.cache.delete(key);
  }

  private save(key: string, result: ReviewGuideResult): Promise<void> {
    const task = serializeWorkspaceMutation(this.filePath, async () => {
      const forward = workspaceForwarder(this.options.dataDirectory, this.options.rustCoreForwarder);
      if (forward) {
        await forward("pr-review:review-guide-save", result);
        return;
      }
      this.loadSync();
      this.cache.set(key, result);
      this.pruneCache();
      const payload: PersistedGuidesFile = { version: 1, guides: Object.fromEntries(this.cache) };
      await writeMobileFile(this.filePath, `${JSON.stringify(payload, null, 2)}\n`);
    });
    this.writeQueue = task.catch(() => undefined);
    return task;
  }

  async flush(): Promise<void> {
    await this.writeQueue;
  }

  getLatest(hostId: string, repositoryPath: string, baseRef?: string): ReviewGuideResult | null {
    this.loadSync();
    const normalizedRepo = normalizeRepoPath(repositoryPath);
    let latest: ReviewGuideResult | null = null;
    for (const guide of this.cache.values()) {
      if (guide.hostId !== hostId || guide.repositoryPath !== normalizedRepo) continue;
      if (baseRef && guide.baseRef && guide.baseRef !== baseRef) continue;
      if (!latest || guide.generatedAt > latest.generatedAt) {
        latest = guide;
      }
    }
    return latest ? { ...latest, cached: true } : null;
  }

  async generate(request: ReviewGuideRequest): Promise<ReviewGuideResult> {
    const host = await this.options.host(request.hostId);
    if (!host) throw new Error("找不到这台主机，请刷新后再试。");
    const repoPath = normalizeRepoPath(request.repositoryPath);

    const diffData = await this.gatherDiffContext(host, repoPath, request.baseRef);
    const diffHash = sha256(
      JSON.stringify([diffData.baseRef ?? "", diffData.headSha ?? "", diffData.changedFiles, diffData.patch]),
    );
    const key = cacheKey(host.id, repoPath, diffData.baseRef, diffData.headSha, diffHash);
    if (!request.forceRefresh) {
      const forward = workspaceForwarder(this.options.dataDirectory, this.options.rustCoreForwarder);
      if (!forward) this.loadSync();
      const cached = forward
        ? await forward(prReviewChannels.reviewGuideGet, {
          hostId: host.id, repositoryPath: repoPath, baseRef: diffData.baseRef, headSha: diffData.headSha, diffHash,
        }) as ReviewGuideResult | null
        : this.cache.get(key);
      if (cached) return { ...cached, cached: true };
    }

    const attribution = this.options.attribution.getRepoSnapshot(host.id, repoPath).files;
    const fileStatsLines = diffData.changedFiles.map((filePath) => {
      const attr = attribution[filePath];
      const pct = attr && attr.aiLines + attr.humanLines > 0 ? `${Math.round(attr.aiRatio * 100)}% AI (${attr.aiLines} AI / ${attr.humanLines} human lines)` : "unattributed";
      return `- ${filePath} [${pct}]`;
    });

    const truncated = diffData.patch.length > MAX_DIFF_PROMPT_BYTES;
    const clippedPatch = truncateDiffForPrompt(diffData.patch, MAX_DIFF_PROMPT_BYTES);

    const prompt = buildReviewGuidePrompt({
      branch: diffData.branch,
      baseRef: diffData.baseRef,
      commitSummary: diffData.commitSummary,
      fileStatsLines,
      patch: clippedPatch,
    });

    const { stdout, agentLabel } = await this.options.drafts.runPrompt(host, repoPath, "pullRequest", prompt);
    if (!stdout.trim()) {
      throw new Error(`${agentLabel} 没有返回评审指南，请重试。`);
    }

    const result = parseReviewGuideJson(stdout, {
      hostId: host.id,
      repositoryPath: repoPath,
      baseRef: diffData.baseRef,
      headSha: diffData.headSha,
      diffHash,
      truncated,
      agentLabel,
      generatedAt: this.nowIso(),
      aiRatioForFile: (filePath) => {
        const attr = attribution[filePath];
        return attr && attr.aiLines + attr.humanLines > 0 ? attr.aiRatio : undefined;
      },
    });

    await this.save(key, result);
    this.options.onUpdated?.(result);
    return result;
  }

  private async gatherDiffContext(
    host: HostRecord,
    repositoryPath: string,
    requestedBaseRef?: string,
  ): Promise<{
    branch?: string;
    baseRef?: string;
    headSha?: string;
    commitSummary: string;
    changedFiles: string[];
    patch: string;
  }> {
    const [headResult, branchState] = await Promise.all([
      this.options.runner.run(host, ["git", "-C", repositoryPath, "rev-parse", "--verify", "HEAD"], { timeoutMs: 15_000 }).catch(() => ({ exitCode: 1, stdout: "", stderr: "" })),
      this.options.gitWrite.branchState(host, repositoryPath).catch(() => undefined),
    ]);
    const headSha = headResult.exitCode === 0 ? headResult.stdout.trim() || undefined : undefined;
    const baseCandidate = requestedBaseRef?.trim() || (branchState?.defaultBase && branchState.defaultBase !== branchState.branch ? branchState.defaultBase : undefined);

    if (baseCandidate) {
      try {
        const prCtx = await this.options.gitWrite.pullRequestContext(host, repositoryPath, {
          base: baseCandidate,
          currentTitle: "",
          currentBody: "",
          currentDraft: false,
        });
        if (prCtx && (prCtx.changeSummary || prCtx.patch)) {
          return {
            branch: prCtx.branch ?? branchState?.branch,
            baseRef: prCtx.base,
            headSha,
            commitSummary: prCtx.commitSummary,
            changedFiles: parseChangedFileList(prCtx.changeSummary),
            patch: prCtx.patch,
          };
        }
      } catch {
        // Fall through to working tree diff when branch-vs-base comparison is unavailable.
      }
    }

    const [nameStatus, workingDiff] = await Promise.all([
      this.options.runner.run(host, ["git", "-C", repositoryPath, "diff", "--name-status", "HEAD"], { timeoutMs: 20_000 }).catch(() => ({ exitCode: 1, stdout: "", stderr: "" })),
      this.options.runner.run(host, ["git", "-C", repositoryPath, "diff", "--patch", "--minimal", "--no-color", "--no-ext-diff", "HEAD"], { timeoutMs: 30_000 }).catch(() => ({ exitCode: 1, stdout: "", stderr: "" })),
    ]);

    let changedFiles = nameStatus.exitCode === 0 ? parseChangedFileList(nameStatus.stdout) : [];
    let patch = workingDiff.exitCode === 0 ? workingDiff.stdout.trim() : "";

    if (!patch && this.options.gitRead) {
      const status = await this.options.gitRead.inspect(host, repositoryPath).catch(() => undefined);
      if (status && status.changes.length > 0) {
        changedFiles = status.changes.map((item) => item.path);
        const diffs = await Promise.all(
          status.changes.slice(0, 12).map((item) =>
            this.options.gitRead!.diff(host, repositoryPath, item.path).then((d) => d.content).catch(() => ""),
          ),
        );
        patch = diffs.filter(Boolean).join("\n");
      }
    }

    if (!patch && changedFiles.length === 0) {
      throw new Error("当前分支与工作区没有可评审的变更。");
    }

    return {
      branch: branchState?.branch,
      baseRef: baseCandidate,
      headSha,
      commitSummary: "",
      changedFiles,
      patch,
    };
  }
}

function buildReviewGuidePrompt(input: {
  branch?: string;
  baseRef?: string;
  commitSummary: string;
  fileStatsLines: string[];
  patch: string;
}): string {
  const lines = [
    "You are a senior staff engineer preparing a focused, high-signal code review walkthrough guide.",
    "Analyze the git diff below and prioritize high-risk changes, security/correctness hazards, state transitions, and heavily AI-authored code.",
    "",
    "Return ONLY valid JSON matching this exact schema (no prose outside JSON):",
    "{",
    '  "overview": "2-3 sentence summary of what changed and why",',
    '  "riskSummary": "1-2 sentence summary of the top risks to verify",',
    '  "walkthroughOrder": [',
    "    {",
    '      "title": "Short step title",',
    '      "risk": "high" | "medium" | "low",',
    '      "focusReason": "Why the reviewer must inspect this area carefully",',
    '      "filePath": "relative/path/to/file.ts",',
    '      "startLine": 10,',
    '      "endLine": 35,',
    '      "summary": "Brief description of the change at this stop"',
    "    }",
    "  ],",
    '  "checklist": [',
    '    { "label": "Concrete verification item", "filePath": "relative/path/to/file.ts", "line": 10 }',
    "  ]",
    "}",
    "",
    `Branch: ${input.branch ?? "(detached)"}${input.baseRef ? ` -> base: ${input.baseRef}` : ""}`,
  ];
  if (input.commitSummary) {
    lines.push("", "Commits:", input.commitSummary);
  }
  if (input.fileStatsLines.length > 0) {
    lines.push("", "Changed files with AI-authorship ratio:", ...input.fileStatsLines);
  }
  lines.push("", "Diff:", input.patch);
  return lines.join("\n");
}
