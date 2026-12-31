import { posix, win32 } from "node:path";
import type { ChatTurnActivity, TurnCheck, TurnFileEdit } from "../../shared/chat-turn-activity";

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields => value && typeof value === "object" && !Array.isArray(value) ? value as Fields : {};
const MAX_PATCH = 128_000;
const MAX_ENTRIES = 100;
const STATES = new Set(["pass", "fail", "pending", "skipping", "cancel", "success", "failure", "cancelled", "canceled", "skipped", "in_progress", "queued", "running", "failed", "completed", "neutral", "timed_out", "action_required", "waiting", "created", "manual", "blocked", "startup_failure", "stale", "expected"]);

function projectPath(cwd: string, value: unknown): string | undefined {
  const isWin = /^[a-zA-Z]:[/\\]/u.test(cwd) || cwd.startsWith("\\\\");
  const pathApi = isWin ? win32 : posix;
  if ((!isWin && !posix.isAbsolute(cwd)) || typeof value !== "string" || !value || value.length > 4096 || /[\0\r\n]/u.test(value)) return undefined;
  const rel = pathApi.relative(cwd, pathApi.resolve(cwd, value)).replace(/\\/gu, "/");
  if (!rel || rel === ".." || rel.startsWith("../") || rel.split("/").includes(".git")) return undefined;
  return rel;
}

function edit(path: string, patch: string, previousPath?: string): TurnFileEdit {
  let added = 0, removed = 0, inHunk = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) inHunk = true;
    else if (inHunk && line.startsWith("+")) added += 1;
    else if (inHunk && line.startsWith("-")) removed += 1;
  }
  return { path, patch: patch.slice(0, MAX_PATCH), added, removed, ...(previousPath ? { previousPath } : {}), ...(patch.length > MAX_PATCH ? { truncated: true } : {}) };
}

function contentsHunk(contents: string, added: boolean): string {
  const lines = contents ? contents.split("\n") : [];
  if (contents.endsWith("\n")) lines.pop();
  const range = `1,${lines.length}`;
  return [`@@ -${added ? "0,0" : range} +${added ? range : "0,0"} @@`, ...lines.map(line => (added ? "+" : "-") + line),
    ...(contents && !contents.endsWith("\n") ? ["\\ No newline at end of file"] : [])].join("\n");
}

export function codexFileEdits(cwd: string, changes: unknown): TurnFileEdit[] {
  if (!Array.isArray(changes)) return [];
  return changes.flatMap(value => {
    const change = fields(value), kind = fields(change.kind);
    const original = projectPath(cwd, change.path);
    const destination = kind.move_path ?? kind.movePath;
    const path = destination ? projectPath(cwd, destination) : original;
    if (!original || !path || typeof change.diff !== "string") return [];
    if (kind.type === "add" || kind.type === "delete") return [edit(path, contentsHunk(change.diff, kind.type === "add"))];
    if (kind.type !== "update" || (!change.diff && !destination)) return [];
    return [edit(path, change.diff, destination ? original : undefined)];
  });
}

export function claudeFileEdits(cwd: string, value: unknown): TurnFileEdit[] {
  const result = fields(value), path = projectPath(cwd, result.filePath);
  if (!path || result.userModified === true || result.staged === true || !Array.isArray(result.structuredPatch)) return [];
  if (!result.structuredPatch.length) {
    return result.type === "create" && typeof result.content === "string" ? [edit(path, contentsHunk(result.content, true))] : [];
  }
  const hunks: string[] = [];
  for (const raw of result.structuredPatch) {
    const h = fields(raw);
    if (![h.oldStart, h.oldLines, h.newStart, h.newLines].every(n => typeof n === "number" && Number.isSafeInteger(n) && n >= 0)
      || !Array.isArray(h.lines) || !h.lines.every(line => typeof line === "string" && /^[ +\\-]/u.test(line))) return [];
    hunks.push(`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@\n${h.lines.join("\n")}`);
  }
  return [edit(path, hunks.join("\n"))];
}

const ACP_EDIT_TOOL_RE = /(?:edit|write|patch|replace|create|modify|update)[_-]?(?:file|code|text|content)?/iu;

/** Extracts TurnFileEdit records from an ACP edit/write tool completion. */
export function acpFileEdits(
  cwd: string,
  toolName: string,
  rawInput: unknown,
  rawOutput: unknown,
  locations?: unknown,
): TurnFileEdit[] {
  if (typeof rawInput === "string" && rawInput.length <= 512_000) {
    try { rawInput = JSON.parse(rawInput); } catch { /* Not a structured edit. */ }
  }
  const input = fields(rawInput);
  const output = fields(rawOutput);
  const candidatePath =
    input.file_path ?? input.filePath ?? input.path ?? input.target_file ?? input.targetFile
    ?? input.Path ?? input.TargetFile ?? output.file_path ?? output.filePath ?? output.path ?? output.Path
    ?? (Array.isArray(locations) ? fields(locations[0]).path : undefined);
  const path = projectPath(cwd, candidatePath);
  if (!path) return [];

  const patch =
    typeof output.diff === "string" && output.diff.includes("@@") ? output.diff
      : typeof output.patch === "string" && output.patch.includes("@@") ? output.patch
        : typeof input.diff === "string" && input.diff.includes("@@") ? input.diff
          : typeof input.patch === "string" && input.patch.includes("@@") ? input.patch
            : undefined;
  if (patch) return [edit(path, patch)];

  if (!ACP_EDIT_TOOL_RE.test(toolName) && input.new_string === undefined && input.newText === undefined && input.content === undefined) {
    return [];
  }

  const content = input.content ?? input.Content ?? input.new_content ?? input.text;
  if (typeof content === "string" && !Array.isArray(input.Edits) && input.Replacement == null && input.ReplacementContent == null) {
    return [edit(path, contentsHunk(content, true))];
  }

  const hunks: string[] = [];
  const changes = Array.isArray(input.Edits) ? input.Edits : [input];
  let delta = 0, size = 0;
  for (const change of changes.slice(0, MAX_ENTRIES)) {
    const item = fields(change);
    const replacement = item.new_string ?? item.newText ?? item.replacement ?? item.Replacement ?? item.ReplacementContent;
    const target = item.old_string ?? item.oldText ?? item.Target ?? item.TargetContent ?? "";
    if (typeof target !== "string" || typeof replacement !== "string" || target === replacement) continue;
    const line = item.start_line ?? item.startLine ?? item.StartLine ?? item.line ?? (Array.isArray(locations) ? fields(locations[0]).line : undefined);
    const start = typeof line === "number" && Number.isSafeInteger(line) && line >= 1 ? line : 1;
    const lines = (s: string) => s ? s.replace(/\r\n/gu, "\n").replace(/\n$/u, "").split("\n") : [];
    const before = lines(target), after = lines(replacement);
    const newStart = Math.max(1, start + delta);
    const hunk = [
      `@@ -${before.length ? start : start - 1},${before.length} +${after.length ? newStart : newStart - 1},${after.length} @@`,
      ...before.map(l => "-" + l), ...after.map(l => "+" + l),
    ].join("\n");
    hunks.push(hunk);
    delta += after.length - before.length;
    size += hunk.length;
    if (size > MAX_PATCH) break;
  }
  if (!hunks.length) return [];
  const result = edit(path, hunks.join("\n"));
  if (changes.length > MAX_ENTRIES) result.truncated = true;
  return [result];
}

function https(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2048) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url.href : undefined;
  } catch { return undefined; }
}

/** Recognize direct forge CLI invocations. Chained commands and shell substitutions have ambiguous output. */
function commandText(value: unknown): string | undefined {
  if (Array.isArray(value) && value.every(part => typeof part === "string")) {
    if (value.length === 3 && /(?:^|\/)(?:ba|z|da)?sh$/u.test(value[0]) && /^-\w*c$/u.test(value[1])) return commandText(value[2]);
    value = value.join(" ");
  }
  if (typeof value !== "string") return undefined;
  const wrapper = /^\s*(?:\/[^\s]+\/)?(?:ba|z|da)?sh\s+-\w*c\s+(['"])(.*)\1\s*$/u.exec(value);
  const command = (wrapper?.[2] ?? value).trim();
  return /[;&|<>\n`$]/u.test(command) ? undefined : command;
}

/** Stored activity may come from an interrupted write or an older build. Only render usable receipts. */
export function isChatTurnActivity(value: unknown): value is ChatTurnActivity {
  const item = fields(value);
  return Array.isArray(item.edits) && item.edits.every(raw => {
    const entry = fields(raw);
    return typeof entry.path === "string" && typeof entry.patch === "string"
      && Number.isSafeInteger(entry.added) && Number.isSafeInteger(entry.removed)
      && (entry.previousPath === undefined || typeof entry.previousPath === "string");
  }) && Array.isArray(item.pullRequests) && item.pullRequests.every(url => https(url) !== undefined)
    && Array.isArray(item.checks) && item.checks.every(raw => {
      const check = fields(raw);
      return typeof check.name === "string" && typeof check.state === "string" && (check.url === undefined || https(check.url) !== undefined);
    });
}

export class TurnActivityCollector {
  private readonly operations = new Map<string, TurnFileEdit[]>();
  private readonly prs = new Set<string>();
  private readonly checks = new Map<string, TurnCheck>();
  private chars = 0;
  private editCount = 0;
  private partial = false;

  files(callId: string, edits: TurnFileEdit[]): void {
    if (!edits.length || this.operations.has(callId)) return;
    if (this.operations.size >= MAX_ENTRIES) { this.partial = true; return; }
    const kept: TurnFileEdit[] = [];
    for (const entry of edits) {
      if (this.editCount >= MAX_ENTRIES || this.chars >= MAX_PATCH) { this.partial = true; break; }
      const patch = entry.patch.slice(0, MAX_PATCH - this.chars);
      this.chars += patch.length;
      this.editCount += 1;
      kept.push(patch.length === entry.patch.length ? entry : { ...entry, patch, truncated: true });
    }
    this.operations.set(callId, kept);
  }

  forge(server: unknown, tool: unknown, result: unknown): void {
    if (typeof server !== "string" || !/(?:^|[-_:])(?:github|gitlab)(?:[-_:]mcp(?:[-_:]server)?)?$/iu.test(server) || typeof tool !== "string") return;
    const body = fields(result);
    if (body.isError === true || body.is_error === true) return;
    let value: unknown = body.structuredContent ?? body.structured_content ?? result;
    const content = Array.isArray(result) ? result : body.content;
    if (value === result && Array.isArray(content)) {
      const texts = content.map(fields).filter(part => part.type === "text" && typeof part.text === "string");
      if (texts.length !== 1 || (texts[0].text as string).length > 512_000) return;
      try { value = JSON.parse(texts[0].text as string); } catch { return; }
    }
    const record = fields(value);
    if (/^(?:create_pull_request|create_merge_request)$/u.test(tool)) {
      const url = https(record.html_url ?? record.web_url ?? record.url);
      if (url && /\/(?:pull|(?:-\/)?merge_requests)\/\d+\/?$/u.test(new URL(url).pathname) && this.prs.size < MAX_ENTRIES) this.prs.add(url);
    }
    if (/^(?:list_workflow_jobs|list_check_runs|get_job|get_pipeline)$/u.test(tool)) {
      const rows = Array.isArray(record.jobs) ? record.jobs : Array.isArray(record.check_runs) ? record.check_runs : [record];
      for (const raw of rows) {
        const entry = fields(raw);
        this.check(entry.name ?? (typeof entry.id === "number" && tool === "get_pipeline" ? `Pipeline #${entry.id}` : undefined),
          entry.conclusion || entry.status, entry.html_url ?? entry.web_url ?? entry.details_url);
      }
    }
  }

  private check(name: unknown, status: unknown, link: unknown): void {
    const state = typeof status === "string" ? status.toLowerCase() : "";
    if (typeof name !== "string" || !name.trim() || name.length > 240 || !STATES.has(state) || this.checks.size >= MAX_ENTRIES) return;
    const url = https(link);
    this.checks.set(JSON.stringify([name, url]), { name, state, ...(url ? { url } : {}) });
  }

  shell(command: unknown, output: unknown, successful: boolean): void {
    const cmd = commandText(command);
    if (!cmd || typeof output !== "string" || output.length > 512_000) return;
    if (/^(?:gh pr create|glab mr create)(?:\s|$)/u.test(cmd) && successful && !/\s--(?:dry-run|web|print-cmd)(?:[=\s]|$)/u.test(cmd)) {
      for (const line of output.trim().split(/\r?\n/u)) {
        const url = https(line.trim());
        if (url && /\/(?:pull|(?:-\/)?merge_requests)\/\d+\/?$/u.test(new URL(url).pathname) && this.prs.size < MAX_ENTRIES) this.prs.add(url);
      }
      return;
    }
    if (/\s(?:--(?:jq|template)|-[qt])(?:[=\s]|$)/u.test(cmd)) return;
    const ghChecks = /^gh pr checks(?:\s|$)/u.test(cmd);
    if (!ghChecks && !/^gh run view(?:\s|$)/u.test(cmd) && !/^glab (?:ci|pipeline) (?:get|view)(?:\s|$)/u.test(cmd)) return;
    try {
      const parsed: unknown = JSON.parse(output);
      for (const row of Array.isArray(parsed) ? parsed : [parsed]) {
        const item = fields(row);
        this.check(item.name ?? item.workflowName ?? (typeof item.id === "number" ? `Pipeline #${item.id}` : undefined), item.bucket || item.conclusion || item.state || item.status, item.link ?? item.url ?? item.web_url);
      }
    } catch {
      if (ghChecks) for (const line of output.split(/\r?\n/u)) {
        const [name, state, , url] = line.split("\t");
        this.check(name, state, url);
      }
    }
  }

  snapshot(): ChatTurnActivity | undefined {
    if (!this.operations.size && !this.prs.size && !this.checks.size) return undefined;
    return { edits: [...this.operations.values()].flat(), pullRequests: [...this.prs], checks: [...this.checks.values()], ...(this.partial ? { partial: true } : {}) };
  }
}
