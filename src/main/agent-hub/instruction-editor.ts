import { createHash } from "node:crypto";
import type {
  InstructionPreviewResult,
  InstructionSyncState,
  InstructionTargetStatus,
} from "../../shared/settings/agent-hub-channels";

interface InstructionOptions {
  profile: string;
  composedBody: string;
  placement: "top" | "bottom";
}

interface InstructionInspection {
  state: InstructionSyncState;
  detectedProfile?: string;
  currentRev?: string;
  expectedRev?: string;
  existingManaged?: string;
  detail?: string;
}

type EditFailure =
  | { ok: false; message: string; needsConfirmation?: never }
  | {
    ok: false;
    message: string;
    needsConfirmation: true;
    confirmationReason: "drift" | "other_profile";
    existingManaged?: string;
    composedBody?: string;
  };

export type InstructionMutationResult = { ok: true; changed: boolean } | EditFailure;
type EditResult = { ok: true; nextText: string; changed: boolean } | EditFailure;
type ApplyResult = (Extract<EditResult, { ok: true }> & { expectedRev: string }) | EditFailure;

interface Fence {
  profile: string;
  rev: string;
  body: string;
  // Offsets are into the original string, including any BOM and line endings.
  beginStart: number;
  beginEnd: number;
  endStart: number;
  endEnd: number;
}

type FenceParse = { hasBom: boolean; lineEnding: "\n" | "\r\n" } & (
  | { state: "malformed_fence" }
  | { state: "absent" }
  | { state: "present"; fence: Fence }
);

export const instructionFileNames = { claude: "CLAUDE.md", codex: "AGENTS.md", agy: "GEMINI.md" } as const;

export function instructionRelativePath(client: keyof typeof instructionFileNames): string {
  return (client === "agy" ? ".gemini/config/" : "." + client + "/") + instructionFileNames[client];
}

const reservedMarker = /^<!--\s*moshi:managed:(begin\b|end\b).*-->$/u;
const beginMarker = /^<!--\s*moshi:managed:begin[ \t]+version=1[ \t]+profile=([A-Za-z0-9._-]+)[ \t]+rev=(sha256:[0-9a-fA-F]{64})[ \t]+-->$/u;
const endMarker = /^<!--\s*moshi:managed:end[ \t]+-->$/u;
const profilePattern = /^[A-Za-z0-9._-]+$/u;
const finalLineEnding = /(?:\r\n|\r|\n)$/u;
const malformedMessage = "全局指令文件中的 Moshi 托管围栏格式无效。";

function validProfile(profile: string): boolean {
  return profilePattern.test(profile) && profile !== "." && profile !== "..";
}

function normalizedBody(body: string): string {
  return body.replace(/\r\n?/gu, "\n").replace(/\n+$/u, "");
}

export function computeInstructionRev(body: string): string {
  return `sha256:${createHash("sha256").update(normalizedBody(body.replace(/^\uFEFF/u, ""))).digest("hex")}`;
}

export function containsReservedFenceMarker(text: string): boolean {
  return text.split(/\r\n?|\n/u).some((line) => reservedMarker.test(line.trim()));
}

export function parseManagedFence(fileText: string): FenceParse {
  const hasBom = fileText.startsWith("\uFEFF");
  const start = hasBom ? 1 : 0;
  let crlf = 0;
  let otherEndings = 0;
  let codeFence: { char: string; length: number } | undefined;
  let begin: Omit<Fence, "body" | "endStart" | "endEnd"> | undefined;
  let fence: Fence | undefined;
  let malformed = false;

  const lines = /([^\r\n]*)(\r\n|\r|\n|$)/gu;
  lines.lastIndex = start;
  for (let line = lines.exec(fileText); line && line[0]; line = lines.exec(fileText)) {
    const [, content, ending] = line;
    if (ending === "\r\n") crlf++;
    else if (ending) otherEndings++;
    if (malformed) continue;

    const delimiter = /^ {0,3}(`{3,}|~{3,})([\s\S]*)$/u.exec(content);
    if (codeFence) {
      if (delimiter && delimiter[1][0] === codeFence.char && delimiter[1].length >= codeFence.length
        && /^[ \t]*$/u.test(delimiter[2])) codeFence = undefined;
      continue;
    }
    if (delimiter && (delimiter[1][0] === "~" || !delimiter[2].includes("`"))) {
      codeFence = { char: delimiter[1][0], length: delimiter[1].length };
      continue;
    }

    const marker = content.trim();
    const kind = reservedMarker.exec(marker)?.[1];
    if (kind === "begin") {
      const header = beginMarker.exec(marker);
      if (begin || !header || !validProfile(header[1])) malformed = true;
      else begin = { profile: header[1], rev: header[2].toLowerCase(), beginStart: line.index, beginEnd: lines.lastIndex };
    } else if (kind === "end") {
      if (!begin || fence || !endMarker.test(marker)) malformed = true;
      else fence = {
        ...begin,
        body: fileText.slice(begin.beginEnd, line.index).replace(finalLineEnding, ""),
        endStart: line.index,
        endEnd: lines.lastIndex,
      };
    }
  }

  const lineEnding = crlf > otherEndings ? "\r\n" : "\n";
  if (malformed || (begin && !fence)) return { state: "malformed_fence", hasBom, lineEnding };
  if (fence) return { state: "present", fence, hasBom, lineEnding };
  return { state: "absent", hasBom, lineEnding };
}

function inspectFence(text: string, parsed: FenceParse, options: InstructionOptions): InstructionInspection {
  if (parsed.state === "malformed_fence") return { state: "malformed_fence", detail: malformedMessage };
  const empty = !options.composedBody.trim();
  const expectedRev = computeInstructionRev(options.composedBody);
  if (parsed.state === "absent") return { state: empty ? "empty_source" : "not_installed", expectedRev };

  const { fence } = parsed;
  const currentRev = computeInstructionRev(fence.body);
  const revisions = { currentRev, expectedRev, existingManaged: fence.body };
  if (fence.profile !== options.profile) {
    return { state: "other_profile", ...revisions, detectedProfile: fence.profile };
  }
  if (currentRev !== fence.rev) return { state: "drift", ...revisions };

  const correctlyPlaced = options.placement === "top"
    ? fence.beginStart === Number(parsed.hasBom)
    : fence.endEnd === text.length;
  return {
    state: !empty && correctlyPlaced && fence.rev === expectedRev ? "installed" : "update_available",
    ...revisions,
  };
}

export function inspectInstructionText(fileText: string | null, options: InstructionOptions): InstructionInspection {
  const text = fileText ?? "";
  return inspectFence(text, parseManagedFence(text), options);
}

function confirmation(
  inspection: InstructionInspection, force?: boolean,
): Extract<EditFailure, { needsConfirmation: true }> | undefined {
  if (force || (inspection.state !== "drift" && inspection.state !== "other_profile")) return;
  return {
    ok: false,
    message: inspection.state === "drift"
      ? "Moshi 托管指令已被修改，请确认后继续。"
      : "此 Moshi 托管指令属于另一个 profile，请确认后继续。",
    needsConfirmation: true,
    confirmationReason: inspection.state,
    existingManaged: inspection.existingManaged,
  };
}

function withoutFence(text: string, fence: Fence): string {
  let prefix = text.slice(0, fence.beginStart);
  // An appended block without an EOF newline owns the separator before its begin line.
  if (fence.endEnd === text.length && !finalLineEnding.test(text)) {
    prefix = prefix.replace(finalLineEnding, "");
  }
  return prefix + text.slice(fence.endEnd);
}

export function applyManagedFence(fileText: string | null, options: InstructionOptions & { force?: boolean }): ApplyResult {
  if (containsReservedFenceMarker(options.composedBody)) {
    return { ok: false, message: "Instruction text contains a reserved Moshi managed fence marker." };
  }
  if (!validProfile(options.profile)) return { ok: false, message: "Invalid Moshi instruction profile name." };

  const text = fileText ?? "";
  const parsed = parseManagedFence(text);
  if (parsed.state === "malformed_fence") return { ok: false, message: malformedMessage };
  const inspection = inspectFence(text, parsed, options);
  const pending = confirmation(inspection, options.force);
  if (pending) return { ...pending, composedBody: options.composedBody };
  const expectedRev = computeInstructionRev(options.composedBody);
  if (inspection.state === "installed") return { ok: true, nextText: text, changed: false, expectedRev };

  const outside = parsed.state === "present" ? withoutFence(text, parsed.fence) : text;
  if (!options.composedBody.trim()) {
    return { ok: true, nextText: outside, changed: outside !== text, expectedRev };
  }

  const { hasBom, lineEnding } = parsed;
  const bom = hasBom ? "\uFEFF" : "";
  const userText = outside.slice(bom.length);
  const body = normalizedBody(options.composedBody).replace(/\n/gu, lineEnding);
  const block = [
    `<!-- moshi:managed:begin version=1 profile=${options.profile} rev=${expectedRev} -->`,
    body,
    "<!-- moshi:managed:end -->",
  ].join(lineEnding);
  let nextText: string;
  if (options.placement === "top" || !userText) {
    nextText = bom + block + lineEnding + userText;
  } else if (finalLineEnding.test(userText)) {
    nextText = bom + userText + block + lineEnding;
  } else {
    nextText = bom + userText + lineEnding + block;
  }

  // Unclosed Markdown code blocks in the source or target can hide a newly written marker.
  if (inspectInstructionText(nextText, options).state !== "installed") {
    return { ok: false, message: "无法在未闭合的 Markdown 代码块内插入 Moshi 托管围栏。" };
  }
  return { ok: true, nextText, changed: nextText !== text, expectedRev };
}

export function removeManagedFence(fileText: string | null, options: { profile: string; force?: boolean }): EditResult {
  const text = fileText ?? "";
  const parsed = parseManagedFence(text);
  if (parsed.state === "malformed_fence") return { ok: false, message: malformedMessage };
  if (parsed.state === "absent") return { ok: true, nextText: text, changed: false };

  const inspection = inspectFence(text, parsed, { ...options, composedBody: "", placement: "bottom" });
  const pending = confirmation(inspection, options.force);
  if (pending) return pending;
  return { ok: true, nextText: withoutFence(text, parsed.fence), changed: true };
}

export function previewInstructionText(
  target: InstructionTargetStatus, text: string | null, options: InstructionOptions,
): InstructionPreviewResult {
  const { composedBody } = options;
  if (target.state === "git_repo_blocked" || target.state === "malformed_fence") {
    return { ok: false, message: target.detail, target, composedBody };
  }
  const { existingManaged } = inspectInstructionText(text, options);
  const edit = applyManagedFence(text, { ...options, force: true });
  return edit.ok
    ? { ok: true, target, existingManaged, composedBody, resultingPreview: edit.nextText }
    : { ok: false, message: edit.message, target, existingManaged, composedBody };
}

export function gitRepoBlockedMessage(repo: string): string {
  return `目标路径指向 Git 仓库（${repo}），已拒绝修改`;
}
