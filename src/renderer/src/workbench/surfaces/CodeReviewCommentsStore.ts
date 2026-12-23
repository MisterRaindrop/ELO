import { reviewWasSubmitted, subscribeReviewDelivery } from "../review-delivery";
import type { Language } from "../../../../shared/contracts";

export type ReviewCommentSide = "modified" | "original";
export type ReviewCommentStatus = "pending" | "filled" | "submitted" | "resolved";

export function reviewStatusLabel(status: ReviewCommentStatus, language: Language): string {
  return (language === "zh-CN"
    ? { pending: "待填入", filled: "已填入输入框", submitted: "已确认送出", resolved: "已手动解决" }
    : { pending: "Pending", filled: "Filled into input", submitted: "Submission confirmed", resolved: "Manually resolved" })[status];
}

export interface LocalReviewComment {
  id: string;
  hostId: string;
  repositoryPath: string;
  relativePath: string;
  side: ReviewCommentSide;
  startLine: number;
  endLine: number;
  codeSnippet: string;
  baselineModifiedSnippet?: string;
  body: string;
  status: ReviewCommentStatus;
  deliveryId?: string;
  createdAt: number;
  resolvedAt?: number;
}

export interface AddReviewCommentInput {
  relativePath: string;
  side: ReviewCommentSide;
  startLine: number;
  endLine: number;
  codeSnippet: string;
  baselineModifiedSnippet?: string;
  body: string;
  status?: ReviewCommentStatus;
}

export type UpdateReviewCommentPatch = Partial<
  Pick<LocalReviewComment, "body" | "status" | "startLine" | "endLine" | "codeSnippet" | "baselineModifiedSnippet">
>;

const STORAGE_KEY_PREFIX = "moshi-hub.code-review-comments.v1::";
const REVIEW_COMMENTS_CHANGED_EVENT = "moshi-hub:code-review-comments-changed";
const COMMENT_BODY_LIMIT = 4_000;
const CODE_SNIPPET_LIMIT = 2_400;
const LINE_SHIFT_WINDOW = 3;

export function normalizeReviewPath(value: string): string {
  const trimmed = value.trim().replace(/\\/gu, "/").replace(/\/+$/u, "");
  return trimmed || "/";
}

export function normalizeRelativeReviewPath(value: string): string {
  return value.trim().replace(/\\/gu, "/").replace(/^\/+/u, "").replace(/\/+$/u, "");
}

export function getReviewCommentsStorageKey(hostId: string, repositoryPath: string): string {
  return `${STORAGE_KEY_PREFIX}${hostId || "local"}::${normalizeReviewPath(repositoryPath)}`;
}

function isValidSide(value: unknown): value is ReviewCommentSide {
  return value === "modified" || value === "original";
}

function isValidStatus(value: unknown): value is ReviewCommentStatus {
  return value === "pending" || value === "filled" || value === "submitted" || value === "resolved";
}

function sanitizeComment(
  raw: unknown,
  fallbackHostId: string,
  fallbackRepoPath: string,
): LocalReviewComment | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Record<string, unknown>;
  if (typeof item.id !== "string" || !item.id.trim()) return null;
  if (typeof item.relativePath !== "string" || !item.relativePath.trim()) return null;
  if (typeof item.body !== "string") return null;
  const startRaw = typeof item.startLine === "number" && Number.isFinite(item.startLine) ? Math.max(1, Math.floor(item.startLine)) : 1;
  const endRaw = typeof item.endLine === "number" && Number.isFinite(item.endLine) ? Math.max(1, Math.floor(item.endLine)) : startRaw;
  const startLine = Math.min(startRaw, endRaw);
  const endLine = Math.max(startRaw, endRaw);
  const deliveryId = typeof item.deliveryId === "string" ? item.deliveryId : undefined;
  const status: ReviewCommentStatus = item.status === "sent" ? "filled"
    : item.status === "filled" && reviewWasSubmitted(deliveryId) ? "submitted"
    : isValidStatus(item.status) ? item.status : "pending";
  const createdAt = typeof item.createdAt === "number" && Number.isFinite(item.createdAt) ? item.createdAt : Date.now();
  const resolvedAt =
    status === "resolved" && typeof item.resolvedAt === "number" && Number.isFinite(item.resolvedAt)
      ? item.resolvedAt
      : undefined;

  return {
    id: item.id,
    hostId: typeof item.hostId === "string" && item.hostId ? item.hostId : fallbackHostId,
    repositoryPath:
      typeof item.repositoryPath === "string" && item.repositoryPath
        ? normalizeReviewPath(item.repositoryPath)
        : normalizeReviewPath(fallbackRepoPath),
    relativePath: normalizeRelativeReviewPath(item.relativePath),
    side: isValidSide(item.side) ? item.side : "modified",
    startLine,
    endLine,
    codeSnippet: typeof item.codeSnippet === "string" ? item.codeSnippet : "",
    ...(typeof item.baselineModifiedSnippet === "string"
      ? { baselineModifiedSnippet: item.baselineModifiedSnippet }
      : {}),
    body: item.body,
    ...(deliveryId ? { deliveryId } : {}),
    status,
    createdAt,
    ...(resolvedAt !== undefined ? { resolvedAt } : {}),
  };
}

function readStorage(): Storage | null {
  try {
    return globalThis.window?.localStorage ?? globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function loadReviewComments(hostId: string, repositoryPath: string): LocalReviewComment[] {
  if (!repositoryPath?.trim()) return [];
  const storage = readStorage();
  if (!storage) return [];
  const key = getReviewCommentsStorageKey(hostId, repositoryPath);
  try {
    const raw = storage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const items: LocalReviewComment[] = [];
    for (const entry of parsed) {
      const clean = sanitizeComment(entry, hostId, repositoryPath);
      if (clean) items.push(clean);
    }
    return items;
  } catch {
    return [];
  }
}

export function saveReviewComments(
  hostId: string,
  repositoryPath: string,
  comments: LocalReviewComment[],
): LocalReviewComment[] {
  if (!repositoryPath?.trim()) return [];
  const key = getReviewCommentsStorageKey(hostId, repositoryPath);
  const normRepo = normalizeReviewPath(repositoryPath);
  const sanitized: LocalReviewComment[] = [];
  for (const entry of comments) {
    const clean = sanitizeComment(entry, hostId, normRepo);
    if (clean) sanitized.push(clean);
  }
  const storage = readStorage();
  if (storage) {
    try {
      if (sanitized.length === 0) {
        storage.removeItem(key);
      } else {
        storage.setItem(key, JSON.stringify(sanitized));
      }
    } catch {
      // Ignore storage quota / privacy mode errors
    }
  }
  if (typeof globalThis.window?.dispatchEvent === "function" && typeof CustomEvent === "function") {
    globalThis.window.dispatchEvent(
      new CustomEvent<{ key: string; comments: LocalReviewComment[] }>(REVIEW_COMMENTS_CHANGED_EVENT, {
        detail: { key, comments: sanitized },
      }),
    );
  }
  return sanitized;
}

export function subscribeReviewComments(
  hostId: string,
  repositoryPath: string,
  listener: (comments: LocalReviewComment[]) => void,
): () => void {
  if (!repositoryPath?.trim() || typeof globalThis.window?.addEventListener !== "function") {
    return () => {};
  }
  const key = getReviewCommentsStorageKey(hostId, repositoryPath);
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === key) {
      listener(loadReviewComments(hostId, repositoryPath));
    }
  };
  const onCustom = (event: Event) => {
    const custom = event as CustomEvent<{ key: string; comments: LocalReviewComment[] }>;
    if (custom.detail?.key === key) {
      listener(custom.detail.comments);
    }
  };
  const unsubscribeReceipts = subscribeReviewDelivery(() => listener(loadReviewComments(hostId, repositoryPath)));
  globalThis.window.addEventListener("storage", onStorage);
  globalThis.window.addEventListener(REVIEW_COMMENTS_CHANGED_EVENT, onCustom);
  return () => {
    unsubscribeReceipts();
    globalThis.window.removeEventListener("storage", onStorage);
    globalThis.window.removeEventListener(REVIEW_COMMENTS_CHANGED_EVENT, onCustom);
  };
}

export function addReviewComment(
  hostId: string,
  repositoryPath: string,
  input: AddReviewCommentInput,
): { comments: LocalReviewComment[]; created: LocalReviewComment } {
  const existing = loadReviewComments(hostId, repositoryPath);
  const startLine = Math.max(1, Math.floor(Math.min(input.startLine, input.endLine)));
  const endLine = Math.max(startLine, Math.floor(Math.max(input.startLine, input.endLine)));
  const status: ReviewCommentStatus = input.status ?? "pending";
  const now = Date.now();
  const created: LocalReviewComment = {
    id: `rc-${now}-${Math.random().toString(36).slice(2, 8)}`,
    hostId,
    repositoryPath: normalizeReviewPath(repositoryPath),
    relativePath: normalizeRelativeReviewPath(input.relativePath),
    side: input.side,
    startLine,
    endLine,
    codeSnippet: input.codeSnippet,
    ...(input.baselineModifiedSnippet !== undefined
      ? { baselineModifiedSnippet: input.baselineModifiedSnippet }
      : {}),
    body: input.body.trim(),
    status,
    createdAt: now,
    ...(status === "resolved" ? { resolvedAt: now } : {}),
  };
  const comments = saveReviewComments(hostId, repositoryPath, [...existing, created]);
  return { comments, created };
}

export function updateReviewComment(
  hostId: string,
  repositoryPath: string,
  id: string,
  patch: UpdateReviewCommentPatch,
): LocalReviewComment[] {
  const existing = loadReviewComments(hostId, repositoryPath);
  const now = Date.now();
  const next = existing.map((item) => {
    if (item.id !== id) return item;
    const nextStatus = patch.status ?? item.status;
    const startRaw = patch.startLine ?? item.startLine;
    const endRaw = patch.endLine ?? item.endLine;
    const startLine = Math.max(1, Math.floor(Math.min(startRaw, endRaw)));
    const endLine = Math.max(startLine, Math.floor(Math.max(startRaw, endRaw)));
    const updated: LocalReviewComment = {
      ...item,
      ...(patch.body !== undefined ? { body: patch.body.trim() } : {}),
      ...(patch.codeSnippet !== undefined ? { codeSnippet: patch.codeSnippet } : {}),
      ...(patch.baselineModifiedSnippet !== undefined
        ? { baselineModifiedSnippet: patch.baselineModifiedSnippet }
        : {}),
      startLine,
      endLine,
      status: nextStatus,
    };
    if (nextStatus === "resolved") {
      updated.resolvedAt = item.status === "resolved" ? (item.resolvedAt ?? now) : now;
    } else {
      delete updated.resolvedAt;
    }
    return updated;
  });
  return saveReviewComments(hostId, repositoryPath, next);
}

export function removeReviewComment(
  hostId: string,
  repositoryPath: string,
  id: string,
): LocalReviewComment[] {
  const existing = loadReviewComments(hostId, repositoryPath);
  return saveReviewComments(
    hostId,
    repositoryPath,
    existing.filter((item) => item.id !== id),
  );
}

export function markReviewCommentsStatus(
  hostId: string,
  repositoryPath: string,
  ids: readonly string[],
  status: ReviewCommentStatus,
  deliveryId?: string,
): LocalReviewComment[] {
  if (ids.length === 0) return loadReviewComments(hostId, repositoryPath);
  const idSet = new Set(ids);
  const now = Date.now();
  const existing = loadReviewComments(hostId, repositoryPath);
  const next = existing.map((item) => {
    if (!idSet.has(item.id) || (status === "filled" && item.status !== "pending")) return item;
    const updated: LocalReviewComment = { ...item, status, ...(deliveryId ? { deliveryId } : {}) };
    if (status === "resolved") {
      updated.resolvedAt = item.status === "resolved" ? (item.resolvedAt ?? now) : now;
    } else {
      delete updated.resolvedAt;
    }
    return updated;
  });
  return saveReviewComments(hostId, repositoryPath, next);
}

export function formatReviewCommentLocation(
  comment: Pick<LocalReviewComment, "relativePath" | "startLine" | "endLine">,
): string {
  return comment.endLine > comment.startLine
    ? `${comment.relativePath}:${comment.startLine}-${comment.endLine}`
    : `${comment.relativePath}:${comment.startLine}`;
}

function truncateText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n[truncated: ${text.length - limit} characters omitted]`;
}

export function buildLocalReviewBatchPrompt(
  comments: LocalReviewComment[],
  workspacePath?: string,
): string {
  if (comments.length === 0) return "";

  const sorted = comments.slice().sort((a, b) => {
    const pathCmp = a.relativePath.localeCompare(b.relativePath);
    if (pathCmp !== 0) return pathCmp;
    if (a.startLine !== b.startLine) return a.startLine - b.startLine;
    return a.createdAt - b.createdAt;
  });

  const grouped = new Map<string, LocalReviewComment[]>();
  for (const comment of sorted) {
    const list = grouped.get(comment.relativePath) ?? [];
    list.push(comment);
    grouped.set(comment.relativePath, list);
  }

  const markdownSections: string[] = [];
  const jsonFiles: Array<{
    relativePath: string;
    comments: Array<{
      id: string;
      location: string;
      side: ReviewCommentSide;
      startLine: number;
      endLine: number;
      codeSnippet: string;
      instruction: string;
    }>;
  }> = [];

  for (const [relativePath, items] of grouped) {
    const fileLines: string[] = [`### ${relativePath} (${items.length})`];
    const jsonItems: (typeof jsonFiles)[number]["comments"] = [];

    items.forEach((comment, idx) => {
      const location = formatReviewCommentLocation(comment);
      const snippet = truncateText(comment.codeSnippet, CODE_SNIPPET_LIMIT);
      const body = truncateText(comment.body.trim(), COMMENT_BODY_LIMIT);
      fileLines.push(
        `${idx + 1}. **\`${location}\`** (side: \`${comment.side}\`)`,
        `   - Review comment: ${body.replace(/\r?\n/gu, "\n     ")}`,
      );
      if (snippet.trim()) {
        fileLines.push(
          "   - Referenced code:",
          "   ```",
          ...snippet.split(/\r?\n/u).map((line) => `   ${line}`),
          "   ```",
        );
      }
      jsonItems.push({
        id: comment.id,
        location,
        side: comment.side,
        startLine: comment.startLine,
        endLine: comment.endLine,
        codeSnippet: snippet,
        instruction: body,
      });
    });

    markdownSections.push(fileLines.join("\n"));
    jsonFiles.push({ relativePath, comments: jsonItems });
  }

  const payload = {
    review: {
      kind: "local-diff-review" as const,
      workspacePath: workspacePath ?? null,
      commentCount: sorted.length,
      fileCount: grouped.size,
    },
    files: jsonFiles,
  };

  return [
    `Inspect and address the ${sorted.length} inline diff review comment${sorted.length === 1 ? "" : "s"} across ${grouped.size} file${grouped.size === 1 ? "" : "s"}.`,
    "",
    `- Workspace: ${JSON.stringify(workspacePath ?? "current terminal working directory")}`,
    `- Review comments: ${sorted.length} across ${grouped.size} file${grouped.size === 1 ? "" : "s"}`,
    "",
    "## Review Comments",
    "",
    markdownSections.join("\n\n"),
    "",
    "## Structured Review Data (JSON)",
    "```json",
    JSON.stringify(payload, null, 2),
    "```",
    "",
    "## Rules",
    "- Address only the review comments listed above. Do not broaden into unrelated refactoring or opportunistic cleanup.",
    "- Inspect the current file and nearby context before editing; if line numbers shifted slightly, locate the referenced code snippet accurately.",
    "- Keep changes minimal, clean, and coherent. If two comments conflict or require a design tradeoff, stop and explain before guessing.",
    "- Preserve unrelated staged and unstaged edits. Do not run destructive git commands (`git reset --hard`, `git checkout .`, `git restore .`, `git stash`).",
    "- Do not commit, push, or rewrite git history.",
    "- Run `git diff --check` and the most focused relevant tests, typecheck, or lint verification after making changes.",
    "",
    "Reply with a concise summary of each comment addressed, files changed, validation run, and any remaining items for the user.",
  ].join("\n");
}

function normalizeSnippetLines(text: string): string[] {
  return text
    .replace(/\r\n/gu, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/u, ""));
}

function sliceLinesMatch(fileLines: string[], startIndex: number, snippetLines: string[]): boolean {
  if (startIndex < 0 || startIndex + snippetLines.length > fileLines.length) return false;
  for (let i = 0; i < snippetLines.length; i += 1) {
    if (fileLines[startIndex + i] !== snippetLines[i]) return false;
  }
  return true;
}

export function detectChangedReviewComments(
  comments: LocalReviewComment[],
  relativePath: string,
  currentText: string,
): LocalReviewComment[] {
  const targetRel = normalizeRelativeReviewPath(relativePath);
  if (!targetRel) return [];

  const fileLines = normalizeSnippetLines(currentText);
  const changed: LocalReviewComment[] = [];

  for (const comment of comments) {
    if (comment.status !== "filled" && comment.status !== "submitted") continue;
    if (normalizeRelativeReviewPath(comment.relativePath) !== targetRel) continue;

    // Original-side (HEAD) comments must compare against the working-tree baseline captured
    // when the comment was created/sent; otherwise a deleted/replaced HEAD snippet would
    // falsely appear "Agent edited" immediately after sending.
    let referenceSnippet: string;
    if (comment.side === "original") {
      if (comment.baselineModifiedSnippet === undefined) continue;
      referenceSnippet = comment.baselineModifiedSnippet;
    } else {
      referenceSnippet = comment.codeSnippet;
    }

    const startIndex = Math.max(0, comment.startLine - 1);
    const endIndex = Math.max(startIndex + 1, comment.endLine);

    if (!referenceSnippet.trim()) {
      const currentSlice = fileLines.slice(startIndex, endIndex).join("\n");
      // An original-side selection can already lie beyond the shortened working
      // file. Its empty baseline still matches the absence of those lines.
      if ((comment.side !== "original" && startIndex >= fileLines.length) || currentSlice.trim() !== "") {
        changed.push(comment);
      }
      continue;
    }

    const snippetLines = normalizeSnippetLines(referenceSnippet);
    if (sliceLinesMatch(fileLines, startIndex, snippetLines)) {
      continue;
    }

    let matchedNearby = false;
    for (let delta = 1; delta <= LINE_SHIFT_WINDOW; delta += 1) {
      if (
        sliceLinesMatch(fileLines, startIndex - delta, snippetLines) ||
        sliceLinesMatch(fileLines, startIndex + delta, snippetLines)
      ) {
        matchedNearby = true;
        break;
      }
    }

    if (!matchedNearby) {
      changed.push(comment);
    }
  }

  return changed;
}

export function buildPrReviewChecklistMarkdown(
  comments: LocalReviewComment[],
  language: Language,
): string {
  if (comments.length === 0) return "";
  const resolved = comments.filter((c) => c.status === "resolved");
  const target = resolved.length > 0 ? resolved : comments;
  const heading =
    language === "zh-CN" ? "## 本次审查批注解决清单" : "## Review Comment Checklist";
  const lines = target.map((comment) => {
    const checked = comment.status === "resolved" ? "x" : " ";
    const loc = formatReviewCommentLocation(comment);
    const summary = comment.body.trim().replace(/\s+/gu, " ").slice(0, 160);
    return `- [${checked}] \`${loc}\` — ${summary}`;
  });
  return `${heading}\n${lines.join("\n")}`;
}
