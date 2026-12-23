import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import type { TurnFileEdit } from "../../shared/chat-turn-activity";
import {
  prReviewChannels,
  type FileLineAttribution,
  type HumanEditedRange,
  type LineAttributionRange,
  type RepoAttributionSnapshot,
} from "../../shared/pr-review";
import { writeMobileFile } from "../mobile/mobile-persistence";
import { serializeWorkspaceMutation, workspaceForwarder, type RustCoreForwarder } from "../shell/ipc-routing-table";

export interface LineAttributionMeta {
  agent?: string;
  sessionId?: string;
  updatedAt?: string;
}

export interface LineAttributionServiceOptions {
  dataDirectory: string;
  now?: () => Date;
  rustCoreForwarder?: RustCoreForwarder;
  onChange?: (event: {
    hostId: string;
    repositoryPath: string;
    relativePath?: string;
    snapshot: RepoAttributionSnapshot;
  }) => void;
}

export interface DiffMicroHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
}

interface StoredRepoAttribution {
  hostId: string;
  repositoryPath: string;
  files: Record<string, LineAttributionRange[]>;
  updatedAt: string;
}

interface PersistedAttributionFile {
  version: 1;
  repos: Record<string, StoredRepoAttribution>;
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u;
const MAX_REPOS = 100;
const MAX_FILES_PER_REPO = 500;

function normalizeRepoPath(repoPath: string): string {
  const cleaned = repoPath.replace(/\\/gu, "/").replace(/\/+$/u, "");
  return cleaned || "/";
}

function normalizeRelativePath(relativePath: string): string | undefined {
  const cleaned = relativePath.replace(/\\/gu, "/").replace(/^\.\//u, "").replace(/^\/+/u, "");
  if (!cleaned || cleaned === "." || cleaned === ".." || cleaned.startsWith("../") || cleaned.includes("/../")) {
    return undefined;
  }
  return posix.normalize(cleaned);
}

function repoKey(hostId: string, repositoryPath: string): string {
  return JSON.stringify([hostId, normalizeRepoPath(repositoryPath)]);
}

/**
 * Parses a unified diff (supports -U0, -U3, multi-hunk, and header-only hunks)
 * into sorted, non-overlapping micro-hunks in old-file coordinates.
 */
export function parseUnifiedDiffHunks(patch: string): DiffMicroHunk[] {
  if (!patch) return [];
  const lines = patch.replace(/\r\n/gu, "\n").split("\n");
  const microHunks: DiffMicroHunk[] = [];

  let i = 0;
  while (i < lines.length) {
    const match = HUNK_HEADER_RE.exec(lines[i] ?? "");
    if (!match) {
      i += 1;
      continue;
    }

    const oldStart = Number.parseInt(match[1]!, 10);
    const oldCount = match[2] === undefined ? 1 : Number.parseInt(match[2], 10);
    const newStart = Number.parseInt(match[3]!, 10);
    const newCount = match[4] === undefined ? 1 : Number.parseInt(match[4], 10);
    i += 1;

    const bodyLines: string[] = [];
    while (i < lines.length) {
      const line = lines[i]!;
      if (
        HUNK_HEADER_RE.test(line)
        || line.startsWith("diff --git ")
        || line.startsWith("--- ")
        || line.startsWith("+++ ")
      ) {
        break;
      }
      if (line.startsWith("+") || line.startsWith("-") || line.startsWith(" ") || line.startsWith("\\")) {
        bodyLines.push(line);
      }
      i += 1;
    }

    const hasChangeOrContext = bodyLines.some(
      (line) => line.startsWith("+") || line.startsWith("-") || line.startsWith(" "),
    );
    if (!hasChangeOrContext) {
      if (oldCount > 0 || newCount > 0) {
        microHunks.push({ oldStart, oldCount, newStart, newCount });
      }
      continue;
    }

    let oldLine = oldStart;
    let newLine = newStart;
    let inChange = false;
    let blockOldStart = 0;
    let blockOldCount = 0;
    let blockNewStart = 0;
    let blockNewCount = 0;

    const flushBlock = (): void => {
      if (!inChange) return;
      if (blockOldCount > 0 || blockNewCount > 0) {
        // For `-U0` pure-insertion hunks (`oldCount === 0`), the hunk header's `oldStart` already
        // names the line immediately before the insertion. For contextual hunks (`oldCount > 0`),
        // `blockOldStart` is the next unconsumed old line, so subtract 1 to get the line before.
        const normalizedOldStart = blockOldCount === 0
          ? (oldCount === 0 ? blockOldStart : Math.max(0, blockOldStart - 1))
          : blockOldStart;
        microHunks.push({
          oldStart: normalizedOldStart,
          oldCount: blockOldCount,
          newStart: blockNewStart,
          newCount: blockNewCount,
        });
      }
      inChange = false;
      blockOldStart = 0;
      blockOldCount = 0;
      blockNewStart = 0;
      blockNewCount = 0;
    };

    for (const line of bodyLines) {
      if (line.startsWith("\\")) continue;
      if (line.startsWith(" ")) {
        flushBlock();
        oldLine += 1;
        newLine += 1;
      } else if (line.startsWith("-")) {
        if (!inChange) {
          inChange = true;
          blockOldStart = oldLine;
          blockNewStart = newLine;
        }
        blockOldCount += 1;
        oldLine += 1;
      } else if (line.startsWith("+")) {
        if (!inChange) {
          inChange = true;
          blockOldStart = oldLine;
          blockNewStart = newLine;
        }
        blockNewCount += 1;
        newLine += 1;
      }
    }
    flushBlock();
  }

  return microHunks.sort((a, b) => a.oldStart - b.oldStart || a.newStart - b.newStart);
}

/**
 * Normalizes ranges: drops invalid ranges, sorts by startLine, and merges
 * adjacent/overlapping ranges with matching attribution metadata.
 */
export function normalizeRanges(ranges: readonly LineAttributionRange[]): LineAttributionRange[] {
  const valid = ranges
    .filter((range) => Number.isSafeInteger(range.startLine) && Number.isSafeInteger(range.endLine) && range.startLine >= 1 && range.endLine >= range.startLine)
    .map((range) => ({ ...range }))
    .sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);

  const merged: LineAttributionRange[] = [];
  for (const range of valid) {
    const prev = merged[merged.length - 1];
    if (
      prev
      && range.startLine <= prev.endLine + 1
      && prev.origin === range.origin
      && prev.agent === range.agent
      && prev.sessionId === range.sessionId
    ) {
      prev.endLine = Math.max(prev.endLine, range.endLine);
      if (range.updatedAt > prev.updatedAt) prev.updatedAt = range.updatedAt;
      continue;
    }
    merged.push(range);
  }
  return merged;
}

/**
 * Transforms existing ranges using old->new micro-hunks, then marks all newly
 * inserted/modified new-file lines with the given origin and metadata.
 */
export function applyMicroHunks(
  existing: readonly LineAttributionRange[],
  hunks: readonly DiffMicroHunk[],
  replacement: Omit<LineAttributionRange, "startLine" | "endLine">,
): LineAttributionRange[] {
  if (hunks.length === 0) return normalizeRanges(existing);

  const survived: LineAttributionRange[] = [];
  for (const range of existing) {
    let curStart = range.startLine;
    const curEnd = range.endLine;
    let cumDelta = 0;

    for (const hunk of hunks) {
      if (curStart > curEnd) break;
      const beforeEnd = hunk.oldCount === 0 ? hunk.oldStart : hunk.oldStart - 1;
      const afterStart = hunk.oldCount === 0 ? hunk.oldStart + 1 : hunk.oldStart + hunk.oldCount;

      if (curStart <= beforeEnd) {
        const segEnd = Math.min(curEnd, beforeEnd);
        const shiftedStart = curStart + cumDelta;
        const shiftedEnd = segEnd + cumDelta;
        if (shiftedStart >= 1 && shiftedEnd >= shiftedStart) {
          survived.push({ ...range, startLine: shiftedStart, endLine: shiftedEnd });
        }
      }

      if (curStart < afterStart) {
        curStart = afterStart;
      }
      cumDelta += hunk.newCount - hunk.oldCount;
    }

    if (curStart <= curEnd) {
      const shiftedStart = curStart + cumDelta;
      const shiftedEnd = curEnd + cumDelta;
      if (shiftedStart >= 1 && shiftedEnd >= shiftedStart) {
        survived.push({ ...range, startLine: shiftedStart, endLine: shiftedEnd });
      }
    }
  }

  for (const hunk of hunks) {
    if (hunk.newCount > 0 && hunk.newStart >= 1) {
      survived.push({
        ...replacement,
        startLine: hunk.newStart,
        endLine: hunk.newStart + hunk.newCount - 1,
      });
    }
  }

  return normalizeRanges(survived);
}

/**
 * Subtracts `[cutStart, cutEnd]` from existing ranges (splitting overlapping ranges)
 * and inserts a replacement range for `[cutStart, cutEnd]`.
 */
function overwriteRangeWithoutShift(
  existing: readonly LineAttributionRange[],
  cutStart: number,
  cutEnd: number,
  replacement: Omit<LineAttributionRange, "startLine" | "endLine">,
): LineAttributionRange[] {
  const next: LineAttributionRange[] = [];
  for (const range of existing) {
    if (range.endLine < cutStart || range.startLine > cutEnd) {
      next.push({ ...range });
      continue;
    }
    if (range.startLine < cutStart) {
      next.push({ ...range, endLine: cutStart - 1 });
    }
    if (range.endLine > cutEnd) {
      next.push({ ...range, startLine: cutEnd + 1 });
    }
  }
  next.push({ ...replacement, startLine: cutStart, endLine: cutEnd });
  return normalizeRanges(next);
}

function summarizeFile(relativePath: string, ranges: readonly LineAttributionRange[], fallbackUpdatedAt: string): FileLineAttribution {
  const normalized = normalizeRanges(ranges);
  let aiLines = 0;
  let humanLines = 0;
  let updatedAt = fallbackUpdatedAt;
  for (const range of normalized) {
    const count = range.endLine - range.startLine + 1;
    if (range.origin === "ai") aiLines += count;
    else humanLines += count;
    if (range.updatedAt > updatedAt) updatedAt = range.updatedAt;
  }
  const total = aiLines + humanLines;
  return {
    relativePath,
    ranges: normalized,
    aiLines,
    humanLines,
    aiRatio: total > 0 ? aiLines / total : 0,
    updatedAt,
  };
}

export class LineAttributionService {
  private readonly filePath: string;
  private readonly repos = new Map<string, StoredRepoAttribution>();
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(private readonly options: LineAttributionServiceOptions) {
    this.filePath = join(options.dataDirectory, "pr-review-attribution.json");
  }

  private nowIso(): string {
    return (this.options.now?.() ?? new Date()).toISOString();
  }

  private loadSync(): void {
    this.repos.clear();
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedAttributionFile>;
      if (!parsed?.repos || typeof parsed.repos !== "object" || Array.isArray(parsed.repos)) {
        throw new Error("Invalid PR review attribution store");
      }
      for (const [key, entry] of Object.entries(parsed.repos)) {
        if (
          !entry
          || typeof entry !== "object"
          || typeof entry.hostId !== "string"
          || typeof entry.repositoryPath !== "string"
          || !entry.files
          || typeof entry.files !== "object"
        ) {
          continue;
        }
        const files: Record<string, LineAttributionRange[]> = {};
        for (const [rel, rawRanges] of Object.entries(entry.files)) {
          const safeRel = normalizeRelativePath(rel);
          if (!safeRel || !Array.isArray(rawRanges)) continue;
          const cleaned = normalizeRanges(
            rawRanges.filter(
              (item): item is LineAttributionRange =>
                Boolean(item)
                && typeof item === "object"
                && (item.origin === "ai" || item.origin === "human")
                && typeof item.startLine === "number"
                && typeof item.endLine === "number"
                && typeof item.updatedAt === "string",
            ),
          );
          if (cleaned.length > 0) files[safeRel] = cleaned;
        }
        this.repos.set(key, {
          hostId: entry.hostId,
          repositoryPath: normalizeRepoPath(entry.repositoryPath),
          files,
          updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : this.nowIso(),
        });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  private ensureRepo(hostId: string, repositoryPath: string): StoredRepoAttribution {
    const normalizedRepo = normalizeRepoPath(repositoryPath);
    const key = repoKey(hostId, normalizedRepo);
    let repo = this.repos.get(key);
    if (!repo) {
      repo = {
        hostId,
        repositoryPath: normalizedRepo,
        files: {},
        updatedAt: this.nowIso(),
      };
      this.repos.set(key, repo);
      this.pruneRepos();
    }
    return repo;
  }

  private pruneRepos(): void {
    if (this.repos.size <= MAX_REPOS) return;
    const oldest = [...this.repos.entries()]
      .sort((a, b) => a[1].updatedAt.localeCompare(b[1].updatedAt))
      .slice(0, this.repos.size - MAX_REPOS);
    for (const [key] of oldest) this.repos.delete(key);
  }

  private pruneRepoFiles(repo: StoredRepoAttribution): void {
    const keys = Object.keys(repo.files);
    if (keys.length <= MAX_FILES_PER_REPO) return;
    const oldest = keys
      .map((rel) => ({
        rel,
        updatedAt: repo.files[rel]?.reduce((acc, r) => (r.updatedAt > acc ? r.updatedAt : acc), "") ?? "",
      }))
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
      .slice(0, keys.length - MAX_FILES_PER_REPO);
    for (const item of oldest) delete repo.files[item.rel];
  }

  private mutate<T>(operation: (forward: RustCoreForwarder | undefined) => Promise<T>): Promise<T> {
    const task = serializeWorkspaceMutation(this.filePath, () => {
      const forward = workspaceForwarder(this.options.dataDirectory, this.options.rustCoreForwarder);
      if (!forward) this.loadSync();
      return operation(forward);
    });
    this.writeQueue = task.then(() => undefined, () => undefined);
    return task;
  }

  private persist(): Promise<void> {
    const payload: PersistedAttributionFile = { version: 1, repos: Object.fromEntries(this.repos) };
    return writeMobileFile(this.filePath, `${JSON.stringify(payload, null, 2)}\n`);
  }

  async flush(): Promise<void> {
    await this.writeQueue;
  }

  private emitChange(hostId: string, repositoryPath: string, relativePath?: string): void {
    if (!this.options.onChange) return;
    const snapshot = this.getRepoSnapshot(hostId, repositoryPath);
    this.options.onChange({
      hostId,
      repositoryPath: normalizeRepoPath(repositoryPath),
      ...(relativePath ? { relativePath } : {}),
      snapshot,
    });
  }

  /**
   * Records AI-authored patches (from structured chat turn activity or terminal agent diffs).
   */
  recordAiPatch(
    hostId: string,
    repositoryPath: string,
    edits: readonly TurnFileEdit[],
    meta: LineAttributionMeta = {},
  ): Promise<RepoAttributionSnapshot> {
    return this.mutate(async (forward) => {
      const request = { hostId, repositoryPath, edits, meta };
      if (forward) {
        const snapshot = await forward("pr-review:attribution-record-ai", request) as RepoAttributionSnapshot;
        this.emitChange(hostId, repositoryPath);
        return snapshot;
      }
      const path = await this.applyAiPatch(hostId, repositoryPath, edits, meta);
      if (path !== false) this.emitChange(hostId, repositoryPath, path);
      return this.getRepoSnapshot(hostId, repositoryPath);
    });
  }

  private async applyAiPatch(hostId: string, repositoryPath: string,
    edits: readonly TurnFileEdit[], meta: LineAttributionMeta): Promise<string | undefined | false> {
    const repo = this.ensureRepo(hostId, repositoryPath);
    const updatedAt = meta.updatedAt ?? this.nowIso();
    let changed = false;
    let singlePath: string | undefined;

    for (const edit of edits) {
      const rel = normalizeRelativePath(edit.path);
      if (!rel) continue;
      const prevRel = edit.previousPath ? normalizeRelativePath(edit.previousPath) : undefined;
      if (prevRel && prevRel !== rel && repo.files[prevRel]) {
        repo.files[rel] = repo.files[prevRel];
        delete repo.files[prevRel];
        changed = true;
      }
      const hunks = parseUnifiedDiffHunks(edit.patch);
      if (hunks.length === 0) continue;
      const existing = repo.files[rel] ?? [];
      const next = applyMicroHunks(existing, hunks, {
        origin: "ai",
        ...(meta.agent ? { agent: meta.agent } : {}),
        ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
        updatedAt,
      });
      if (next.length > 0) repo.files[rel] = next;
      else delete repo.files[rel];
      changed = true;
      singlePath = edits.length === 1 ? rel : undefined;
    }

    if (changed) {
      repo.updatedAt = updatedAt;
      this.pruneRepoFiles(repo);
      await this.persist();
      return singlePath;
    }
    return false;
  }

  /**
   * Records human edits from Monaco or manual file saves, splitting any overlapping AI ranges.
   */
  recordHumanEdit(
    hostId: string,
    repositoryPath: string,
    relativePath: string,
    editedRanges: readonly HumanEditedRange[],
  ): Promise<FileLineAttribution> {
    return this.mutate(async (forward) => {
      if (forward) {
        const result = await forward(prReviewChannels.attributionRecordHuman, {
          hostId, repositoryPath, relativePath, editedRanges,
        }) as FileLineAttribution;
        this.emitChange(hostId, repositoryPath, relativePath);
        return result;
      }
      return this.applyHumanEdit(hostId, repositoryPath, relativePath, editedRanges);
    });
  }

  private async applyHumanEdit(hostId: string, repositoryPath: string, relativePath: string,
    editedRanges: readonly HumanEditedRange[]): Promise<FileLineAttribution> {
    const safeRel = normalizeRelativePath(relativePath);
    const updatedAt = this.nowIso();
    if (!safeRel || editedRanges.length === 0) {
      return this.getFileAttribution(hostId, repositoryPath, relativePath);
    }

    const repo = this.ensureRepo(hostId, repositoryPath);
    let current = repo.files[safeRel] ?? [];

    const validEdits = editedRanges
      .filter((entry) => Number.isSafeInteger(entry.startLine) && Number.isSafeInteger(entry.endLine) && entry.startLine >= 1 && entry.endLine >= entry.startLine);

    for (const entry of validEdits) {
      const delta = typeof entry.lineDelta === "number" && Number.isSafeInteger(entry.lineDelta) ? entry.lineDelta : 0;
      if (delta !== 0) {
        const newCount = entry.endLine - entry.startLine + 1;
        const oldCount = Math.max(0, newCount - delta);
        const oldStart = oldCount === 0 ? Math.max(0, entry.startLine - 1) : entry.startLine;
        current = applyMicroHunks(
          current,
          [{ oldStart, oldCount, newStart: entry.startLine, newCount }],
          { origin: "human", updatedAt },
        );
      } else {
        current = overwriteRangeWithoutShift(current, entry.startLine, entry.endLine, {
          origin: "human",
          updatedAt,
        });
      }
    }

    if (current.length > 0) repo.files[safeRel] = current;
    else delete repo.files[safeRel];
    repo.updatedAt = updatedAt;
    this.pruneRepoFiles(repo);
    await this.persist();
    this.emitChange(hostId, repositoryPath, safeRel);
    return summarizeFile(safeRel, current, updatedAt);
  }

  getFileAttribution(hostId: string, repositoryPath: string, relativePath: string): FileLineAttribution {
    this.loadSync();
    const safeRel = normalizeRelativePath(relativePath) ?? relativePath;
    const repo = this.repos.get(repoKey(hostId, repositoryPath));
    const ranges = repo?.files[safeRel] ?? [];
    return summarizeFile(safeRel, ranges, repo?.updatedAt ?? this.nowIso());
  }

  getRepoSnapshot(hostId: string, repositoryPath: string): RepoAttributionSnapshot {
    this.loadSync();
    const normalizedRepo = normalizeRepoPath(repositoryPath);
    const repo = this.repos.get(repoKey(hostId, normalizedRepo));
    const files: Record<string, FileLineAttribution> = {};
    let aiLines = 0;
    let humanLines = 0;
    const fallbackUpdatedAt = repo?.updatedAt ?? this.nowIso();

    if (repo) {
      for (const [rel, ranges] of Object.entries(repo.files)) {
        const fileAttr = summarizeFile(rel, ranges, fallbackUpdatedAt);
        if (fileAttr.ranges.length === 0) continue;
        files[rel] = fileAttr;
        aiLines += fileAttr.aiLines;
        humanLines += fileAttr.humanLines;
      }
    }

    const total = aiLines + humanLines;
    return {
      hostId,
      repositoryPath: normalizedRepo,
      files,
      aiLines,
      humanLines,
      aiRatio: total > 0 ? aiLines / total : 0,
      updatedAt: fallbackUpdatedAt,
    };
  }

  clearFile(hostId: string, repositoryPath: string, relativePath: string): Promise<FileLineAttribution> {
    return this.mutate(async (forward) => {
      if (forward) {
        const result = await forward(prReviewChannels.attributionClearFile, {
          hostId, repositoryPath, relativePath,
        }) as FileLineAttribution;
        this.emitChange(hostId, repositoryPath, relativePath);
        return result;
      }
      return this.clearStoredFile(hostId, repositoryPath, relativePath);
    });
  }

  private async clearStoredFile(hostId: string, repositoryPath: string, relativePath: string): Promise<FileLineAttribution> {
    const safeRel = normalizeRelativePath(relativePath) ?? relativePath;
    const repo = this.repos.get(repoKey(hostId, repositoryPath));
    const updatedAt = this.nowIso();
    if (repo && repo.files[safeRel]) {
      delete repo.files[safeRel];
      repo.updatedAt = updatedAt;
      await this.persist();
      this.emitChange(hostId, repositoryPath, safeRel);
    }
    return {
      relativePath: safeRel,
      ranges: [],
      aiLines: 0,
      humanLines: 0,
      aiRatio: 0,
      updatedAt,
    };
  }
}
