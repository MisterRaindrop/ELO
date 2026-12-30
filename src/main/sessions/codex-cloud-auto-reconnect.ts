import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { isShellCommand } from "../../daemon/agent/agent-state";
import { agentOfProcess } from "../../shared/agent-catalog";
import { type CloudReconnectResult, isValidCloudRemoteId } from "../../shared/cloud-sessions";
import type { HostRecord, OpenTerminalInput } from "../../shared/contracts";
import type { PaneHookState } from "../../shared/hook-contracts";
import {
  agentLooksWorking,
  parseComposerLine,
  showsAnyPrompt,
  type TypeCommandResult,
} from "../executions/AgentTerminal";
import { waitWithSignal } from "../wait-with-signal";
import type { SessionBackend } from "./session-backend";

type DisconnectReason = "sign_in_changed" | "stream_ended";
const TRANSITION_TIMEOUT_MS = 15_000;
const EXIT_HINT_TIMEOUT_MS = 1_500;
const SHELL_PROMPT_GRACE_MS = 4_500;
const SHELL_PROMPT_POLL_MS = 80;
const MAX_SEEN_REPLIES = 64;
const MAX_REPLY_PREVIEW_LENGTH = 512;
const errors = new Map<string, DisconnectReason>([
  ["Your cloud sign-in changed or expired. Sign in again to access this conversation.", "sign_in_changed"],
  ["Cloud stream ended. Reopen the conversation to reconnect.", "stream_ended"],
  ["Cloud could not restore the reply stream for this conversation.", "stream_ended"],
]);
const divider = /^─+$/u;
const indicator = /^(?:[■⚠✖✗]\uFE0F?\s*|Error:\s*)/u;
const modelStatus = /^gpt-[a-z0-9]+(?:[.-][a-z0-9]+)*(?: (?:minimal|low|medium|high|xhigh|max))?\s+·\s+/iu;
const footerHint = /^(?:\? for shortcuts|tab to queue message)$/iu;
const contextLeft = /^(?:100|\d{1,2})% (?:context )?left$/iu;
const footerDirectory = /^(?:~|~?\/(?:[^\s·]| [^\s·])*)$/u;

function isStatusLine(line: string): boolean {
  // Codex separates status fields with dots and right-aligns some using padding.
  const [label, ...fields] = line.split(/\s+·\s+|\s{2,}/u);
  if (!footerHint.test(label) && !contextLeft.test(label) && !modelStatus.test(line)) return false;
  return fields.every((field) => contextLeft.test(field) || footerDirectory.test(field));
}

function isCodexFooter(rows: string[], topDivider?: string): boolean {
  if (rows.length > 4) return false;
  const first = rows[0]?.trimEnd() ?? "";
  const ruled = divider.test(first);
  if (ruled && rows.length < 2) return Boolean(topDivider && first === topDivider);
  return rows.slice(ruled ? 1 : 0).every((row) => {
    // Before a bottom rule an indented line can still belong to a multiline draft.
    if (!ruled && /^\s/u.test(row)) return false;
    return isStatusLine(row.trim());
  });
}

function isReplyContinuation(raw: string): boolean {
  if (!/^\s/u.test(raw)) return false;
  const line = raw.trim();
  return !divider.test(line) && !indicator.test(line) && !parseComposerLine(line) && !isStatusLine(line);
}

interface ReplyPreview {
  text: string;
  prompt?: string;
  atBottom: boolean;
  truncated: boolean;
}

function replyPreviewAt(raw: string[], index: number, end: number): ReplyPreview | undefined {
  const match = /^•\s+(.+)$/u.exec(raw[index]);
  if (!match) return;
  const reply = [match[1]];
  let next = index + 1;
  while (next < end && isReplyContinuation(raw[next])) {
    reply.push(raw[next].trim());
    next++;
  }
  const text = reply.join(" ").trim().replace(/\s+/gu, " ");
  if (!text || errors.has(text) || isStatusLine(text)) return;
  const normalized = text.replace(/\s+/gu, "");
  let prompt: string | undefined;
  for (let i = index - 1; i >= 0; i--) {
    const composer = parseComposerLine(raw[i]);
    if (!composer) continue;
    prompt = composer.input.trim().replace(/\s+/gu, "").slice(0, MAX_REPLY_PREVIEW_LENGTH);
    break;
  }
  return {
    text: normalized.slice(0, MAX_REPLY_PREVIEW_LENGTH),
    ...(prompt ? { prompt } : {}),
    atBottom: next === end,
    truncated: normalized.length > MAX_REPLY_PREVIEW_LENGTH,
  };
}

function lastReplyPreview(raw: string[], end: number): ReplyPreview | undefined {
  for (let index = end - 1; index >= 0; index--) {
    if (parseComposerLine(raw[index])) return;
    // A clipped continuation needs its own opening bullet in the current turn.
    if (isReplyContinuation(raw[index])) {
      while (index > 0 && isReplyContinuation(raw[index])) index--;
      return replyPreviewAt(raw, index, end);
    }
    const reply = replyPreviewAt(raw, index, end);
    if (reply) return reply;
  }
}

// A redraw can omit the latest bullet and expose any earlier answer as the last one.
function visibleReplyPreviews(raw: string[], end: number): ReplyPreview[] {
  const replies: ReplyPreview[] = [];
  for (let index = 0; index < end; index++) {
    const reply = replyPreviewAt(raw, index, end);
    if (reply) replies.push(reply);
  }
  return replies;
}

function matchesSeenReply(seen: readonly ReplyPreview[], current: ReplyPreview): boolean {
  return seen.some((prev) => {
    if (prev.prompt && current.prompt && prev.prompt !== current.prompt) return false;
    if (prev.text === current.text) return true;
    // A shared prefix only indicates a redraw if the shorter preview could have been clipped.
    const samePrompt = Boolean(prev.prompt && current.prompt && prev.prompt === current.prompt);
    if (current.text.startsWith(prev.text)) return prev.truncated || (samePrompt && prev.atBottom);
    if (prev.text.startsWith(current.text)) return current.truncated || (samePrompt && current.atBottom);
    return false;
  });
}

function recordReplies(seen: ReplyPreview[], replies: readonly ReplyPreview[]): void {
  // Refresh visible entries so the least recently seen replies are evicted first.
  for (const reply of replies) {
    const index = seen.findIndex(
      (prev) =>
        prev.text === reply.text &&
        prev.prompt === reply.prompt &&
        prev.atBottom === reply.atBottom &&
        prev.truncated === reply.truncated,
    );
    if (index !== -1) seen.splice(index, 1);
    seen.push(reply);
    if (seen.length > MAX_SEEN_REPLIES) seen.shift();
  }
}

interface ScreenStatus {
  reason: DisconnectReason | "reply";
  contextReply?: ReplyPreview;
  visibleReplies: ReplyPreview[];
  hasBaseline?: boolean;
  hasInlineAnchor?: boolean;
  inlineTailRows?: number;
}

/** Only a complete, final error block immediately above the current empty composer is actionable. */
function screenStatus(screenWithEscapes: string): ScreenStatus | undefined {
  const rows = screenWithEscapes.split("\n").map((raw) => ({ raw, plain: stripVTControlCharacters(raw) }));
  const nonEmpty = rows.filter(({ plain }) => plain.trim());
  const bottomStart = Math.max(0, nonEmpty.length - 25);
  const bottom = nonEmpty.slice(bottomStart);
  // Capture can trim an empty composer to its glyph. Check that exact line
  // so a submitted question above the border can't be mistaken for a draft.
  let prompt = bottom.length - 1;
  for (; prompt >= 1; prompt--) {
    const composer = parseComposerLine(bottom[prompt].raw);
    if (!composer) continue;
    if (composer.input) return;
    break;
  }
  if (prompt < 1) return;
  const screen = rows.map(({ plain }) => plain).join("\n");
  if (agentLooksWorking(screen) || showsAnyPrompt(screen, "codex")) return;

  const allPlain = nonEmpty.map((row) => row.plain);
  const plain = allPlain.slice(bottomStart);
  const lines = plain.map((line) => line.trim());
  const topLine = plain[prompt - 1]?.trimEnd() ?? "";
  const topDivider = divider.test(topLine) ? topLine : undefined;
  if (!isCodexFooter(plain.slice(prompt + 1), topDivider)) return;

  const end = topDivider ? prompt - 1 : prompt;
  const bottomRule = plain[prompt + 1]?.trimEnd() ?? "";
  const hasStatusFooter = plain.length > prompt + 2;
  const hasComposerBox = Boolean(
    topDivider && divider.test(bottomRule) && (hasStatusFooter || bottomRule === topDivider),
  );
  // Codex hard-wraps status text with indentation on narrow terminals.
  for (let start = end - 1; start >= Math.max(0, end - 5); start--) {
    const block = lines.slice(start, end).join(" ");
    const reason = errors.get(block.replace(indicator, ""));
    if (!reason) continue;
    // A reply's bullet may have scrolled out of the capture. Codex starts banners
    // at the left margin, and bare text is only safe at the very top of the capture.
    const fullStart = bottomStart + start;
    if (/^\s/u.test(plain[start]) || (!indicator.test(block) && fullStart > 0)) break;
    const contextReply = lastReplyPreview(allPlain, fullStart);
    // A pasted transcript can contain its own border. An earlier composer with
    // a rule directly above it could be the actual draft enclosing that paste.
    const possibleDraft = nonEmpty.slice(0, fullStart).some(({ raw }, index) => {
      if (!parseComposerLine(raw)) return false;
      // Without a status footer, require a reply separating the last prompt from the banner.
      if (!hasStatusFooter && !contextReply) return true;
      return !hasComposerBox || divider.test(allPlain[index - 1]?.trim() ?? "");
    });
    if (possibleDraft) break;
    const anchor = { hasInlineAnchor: fullStart > 0, inlineTailRows: nonEmpty.length - fullStart };
    if (reason !== "stream_ended") return { reason, ...anchor, visibleReplies: [] };

    const visibleReplies = visibleReplyPreviews(allPlain, fullStart);
    // A welcome screen or first prompt can establish an empty history. A clipped capture cannot.
    const hasBaseline =
      visibleReplies.length > 0 ||
      (fullStart > 0 && !isReplyContinuation(allPlain[0]) && !isReplyContinuation(allPlain[fullStart - 1]));
    return {
      reason,
      ...anchor,
      contextReply,
      visibleReplies,
      hasBaseline,
    };
  }
  const fullEnd = bottomStart + end;
  let replyStart = fullEnd - 1;
  while (replyStart >= 0 && isReplyContinuation(allPlain[replyStart])) replyStart--;
  if (/^•\s+\S/u.test(allPlain[replyStart] ?? "")) {
    const contextReply = replyPreviewAt(allPlain, replyStart, fullEnd);
    if (contextReply) return { reason: "reply", contextReply, visibleReplies: visibleReplyPreviews(allPlain, fullEnd) };
  }
}

export function inspectCodexCloudScreen(screenWithEscapes: string): ScreenStatus["reason"] | undefined {
  return screenStatus(screenWithEscapes)?.reason;
}

/** The only auth information that leaves this function is a one-way key for the in-memory breaker. */
export async function readCodexCloudAuthFingerprint(codexHome: string, now = Date.now()): Promise<string | undefined> {
  try {
    if (!isAbsolute(codexHome)) return;
    const file = join(codexHome, "auth.json");
    const info = await stat(file);
    if (!info.isFile() || info.size > 1024 * 1024) return;
    const auth = JSON.parse(await readFile(file, "utf8"));
    const token = auth?.tokens?.access_token;
    // Legacy ChatGPT profiles can omit auth_mode. Never override an explicit non-ChatGPT mode.
    const legacy =
      auth?.auth_mode === undefined &&
      typeof auth?.tokens?.id_token === "string" &&
      auth.tokens.id_token.length > 0 &&
      !auth.OPENAI_API_KEY;
    if (auth?.auth_mode !== "chatgpt" && !legacy) return;
    if (typeof token !== "string") return;
    const jwt = /^([\w-]+)\.([\w-]+)\.[\w-]+$/u.exec(token);
    if (!jwt) return;
    const header = JSON.parse(Buffer.from(jwt[1], "base64url").toString("utf8"));
    if (!header || typeof header !== "object" || Array.isArray(header)) return;
    const exp = JSON.parse(Buffer.from(jwt[2], "base64url").toString("utf8"))?.exp;
    if (!Number.isFinite(exp) || exp <= (now + 60_000) / 1000) return;
    return createHash("sha256").update(token).digest("hex");
  } catch {
    // File errors and JSON parse errors can contain private data.
    return;
  }
}

// 0.180.0 prints "Session ID: ..." for a cloud thread without a local rollout. Other
// summaries put the resume command on the next line, possibly with its own SGR color.
const exitHeader = /^To (?:reconnect|continue this session), run:\s*(.*)$/u;
const resumeCommand = /^codex\s+(?:--cloud\s+resume|resume(?:\s+--cloud)?)\s+(\S+)$/u;
const incompleteHint =
  /^(?:To (?:reconnect|continue this session)|Session ID:|(?:\w+,\s*)?run:\s*codex\b|codex\s+(?:--cloud|resume))/u;
const hintPrefixes = ["To reconnect", "To continue this session", "Session ID:", "codex --cloud", "codex resume"];
const wrappedToken = /^(?:[A-Za-z0-9._:-]+|--?[A-Za-z0-9].*)$/u;

type ExitThreadHint =
  { status: "none" } | { status: "incomplete" } | { status: "ambiguous" } | { status: "found"; id: string };

function exitRows(screen: string) {
  const raw = stripVTControlCharacters(screen)
    .split("\n")
    .map((line) => line.trim());
  // Blank rows don't affect overlap, but they separate a complete ID from the shell prompt.
  return raw
    .map((line, index) => ({ line, nextRaw: raw[index + 1] ?? "" }))
    .filter(({ line }) => line)
    .slice(-80);
}

function appendedRowStarts(before: string[], after: string[], allowTailTrim: number): number[] {
  if (!before.length) return [0];
  const starts = new Set<number>();
  let longest = 0;
  const match = (beforeStart: number, afterStart: number) => {
    let length = 0;
    while (beforeStart + length < before.length && before[beforeStart + length] === after[afterStart + length]) {
      length++;
    }
    if (!length || length < longest || before.length - (beforeStart + length) > allowTailTrim) return;
    if (length > longest) {
      longest = length;
      starts.clear();
    }
    starts.add(afterStart + length);
  };
  // Either the top scrolled off, or restoring the normal screen revealed older history above it.
  for (let start = 0; start < before.length; start++) match(start, 0);
  for (let start = 1; start < after.length; start++) match(0, start);
  return [...starts];
}

function parseExitRows(candidate: ReturnType<typeof exitRows>): ExitThreadHint {
  let foundId: string | undefined;
  const last = candidate.length - 1;
  for (let index = 0; index < candidate.length; index++) {
    let entry = candidate[index];
    const { line } = entry;

    const header = exitHeader.exec(line);
    let id: string | undefined;
    if (header) {
      if (!header[1]) {
        entry = candidate[++index];
        if (!entry) return { status: "incomplete" };
        // A prompt instead of the expected command already rules out a valid summary.
        if (!entry.line.startsWith("codex") && !"codex".startsWith(entry.line)) return { status: "ambiguous" };
      }
      id = resumeCommand.exec(header[1] || entry.line)?.[1];
    } else {
      id = resumeCommand.exec(line)?.[1] ?? /^Session ID:\s*(\S+)$/u.exec(line)?.[1];
      const splitCommand = line === "codex" && /^(?:--cloud|resume)\b/u.test(entry.nextRaw);
      const partialPrefix = index === last && hintPrefixes.some((prefix) => prefix.startsWith(line));
      if (!id && !incompleteHint.test(line) && !splitCommand && !partialPrefix) continue;
    }

    // A PTY capture can end mid-ID even when the prefix is valid. Wait for another
    // nonempty row before trusting the hint or rejecting a partially rendered command.
    if (index === last) return { status: "incomplete" };
    if (!isValidCloudRemoteId(id) || wrappedToken.test(entry.nextRaw) || (foundId && foundId !== id)) {
      return { status: "ambiguous" };
    }
    foundId = id;
  }
  return foundId ? { status: "found", id: foundId } : { status: "none" };
}

function inspectCodexCloudExitThreadId(screen: string, beforeExit: string, beforeNormal?: string): ExitThreadHint {
  // A known empty normal screen is distinct from an unavailable one. Inline Codex may
  // overwrite the composer and footer on exit, while a restored shell loses fewer rows.
  const before = exitRows(beforeNormal ?? beforeExit).map(({ line }) => line);
  const rows = exitRows(screen);
  const after = rows.map(({ line }) => line);
  // Use six rows only as a fallback. Trimming past a shorter, validated banner
  // could expose a resume command from the transcript as fresh output.
  const allowTailTrim = beforeNormal !== undefined ? 2 : (screenStatus(beforeExit)?.inlineTailRows ?? 6);
  const starts = appendedRowStarts(before, after, allowTailTrim);
  if (!starts.length) return { status: "none" };

  // A repeated prompt can put an old resume command between equally plausible anchors.
  // Only trust a hint if every longest match identifies the same fresh thread.
  const results = starts.map((start) => parseExitRows(rows.slice(start)));
  const first = results[0];
  const agree = results.every((hint) => {
    if (hint.status === "found") return first.status === "found" && hint.id === first.id;
    return hint.status === first.status;
  });
  if (agree) return first;
  if (results.every((hint) => hint.status === "none" || hint.status === "incomplete")) return { status: "incomplete" };
  return { status: "ambiguous" };
}

export function codexCloudExitThreadId(screen: string, beforeExit = "", beforeNormal?: string): string | undefined {
  const hint = inspectCodexCloudExitThreadId(screen, beforeExit, beforeNormal);
  return hint.status === "found" ? hint.id : undefined;
}

type Connection = Pick<OpenTerminalInput, "hostId" | "sessionId">;

export interface TerminalInputGuard {
  writeForSession(sessionId: string, data: string, write: () => void, source?: string): void;
  clearPasteSource?(sessionId: string, source: string): void;
}
export type GuardTerminalAction = <T>(
  sessionId: string,
  write: () => Promise<T>,
  options?: { submitted?: (result: T) => boolean },
) => Promise<T>;
export type TrackCloudWrite = <T>(write: () => Promise<T>) => Promise<T>;

type SendCancel = (signal?: AbortSignal) => Promise<"sent" | "copy_mode" | "replaced">;
type LivePanes = ReadonlyArray<Pick<PaneHookState, "paneId">>;

interface StreamStreak {
  lastAttempt: number;
  attempts: number;
  hasBaseline: boolean;
  seenReplies: ReplyPreview[];
  userSubmitted: boolean;
}

interface Recovery {
  connectionId: string;
  controller: AbortController;
  forgotten?: boolean;
  // Absent during the read-only probe. Installing the deadline also blocks input.
  handoff?: {
    signal: AbortSignal;
    timer: ReturnType<typeof setTimeout>;
    target: TerminalTarget;
    startingCodex?: boolean;
  };
  activeWrite?: Promise<unknown>;
  eofSent: boolean;
  shellConfirmed: boolean;
}

interface InputLock {
  kind: "eof" | "shell";
  paneId: string;
  controller: AbortController;
  cancel: SendCancel;
  target?: TerminalTarget;
  rechecking?: boolean;
  cancelling?: boolean;
  startingCodex?: boolean;
}

interface TerminalTarget {
  host: HostRecord;
  backend: Pick<SessionBackend, "capture" | "getForegroundCommand" | "panes" | "shellPromptReady">;
  pane: Pick<PaneHookState, "paneId" | "currentCommand" | "inCopyMode">;
  executable?: string;
  sendCancel: SendCancel;
}

interface CloudTerminal extends TerminalTarget {
  codexHome: string;
  hasPendingInput?(): boolean;
  captureNormalScreen?(signal?: AbortSignal): Promise<string | null | undefined>;
  sendEof(expectedCommand: string): Promise<TypeCommandResult>;
  resume(threadId: string, signal: AbortSignal, trackWrite?: TrackCloudWrite): Promise<CloudReconnectResult["launch"]>;
}

interface Dependencies {
  resolve(connection: Connection, signal: AbortSignal): Promise<CloudTerminal | undefined>;
  updateInputError?(connectionId: string, error?: CodexCloudInputBlockedError): void;
}

async function foreground({ host, backend, pane }: TerminalTarget, signal: AbortSignal, { beforeEof = false } = {}) {
  // A command-only lookup can't tell us whether tmux started intercepting keys.
  if (pane.inCopyMode === undefined && backend.getForegroundCommand) {
    return backend.getForegroundCommand(pane.paneId, { fresh: true, host });
  }
  const current = (await backend.panes(host, signal)).find((row) => row.paneId === pane.paneId);
  // Only gate EOF on tmux activity. Afterward, follow the process in the original pane by ID.
  if (beforeEof && (current?.inCopyMode || current?.active === false || current?.windowActive === false)) return;
  return current?.currentCommand;
}

// An emulator can batch several replies in one write. A partial reply, keystroke
// or mouse event keeps the entire write subject to the input guard.
const terminalReplyPatterns = [
  /\x1b\[[IO]/u, // Focus in/out
  /\x1b\[(?:[?>=][0-9;]*c|\??[0-9]+;[0-9]+R|\??[0-9]+n|\??[0-9;]*\$y|\?[0-9]*u|[48];[0-9;]+t)/u, // CSI queries
  /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/u, // OSC terminated by BEL or ST
  /\x1b[P_^X][^\x1b]*\x1b\\/u, // DCS, APC, PM and SOS terminated by ST
];
const terminalReplies = new RegExp(`^(?:${terminalReplyPatterns.map((pattern) => pattern.source).join("|")})+$`, "u");

function isAutomaticTerminalReply(data: string): boolean {
  return data === "" || terminalReplies.test(data);
}

interface PasteState {
  inPaste: boolean;
  pendingEsc: string;
  pendingEscAt?: number;
  pasteUpdatedAt?: number;
}

const PASTE_PREFIX_TIMEOUT_MS = 1_000;
const OPEN_PASTE_TIMEOUT_MS = 10_000;
const SESSION_PASTE_SOURCE = "";
const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

// A write can split a paste marker or an escaped newline. Retain only an unfinished escape prefix.
function scanSubmission(data: string, state: PasteState) {
  const text = state.pendingEsc + data;
  let inPaste = state.inPaste;
  let openedPaste = false;
  let closedPaste = false;
  let submitted = false;
  let offset = 0;
  while (offset < text.length) {
    const esc = text.indexOf("\x1b", offset);
    if (!inPaste && /[\r\n]/u.test(text.slice(offset, esc === -1 ? text.length : esc))) submitted = true;
    if (esc === -1) break;

    const marker = text.slice(esc, esc + PASTE_START.length);
    if (marker === PASTE_START || marker === PASTE_END) {
      inPaste = marker === PASTE_START;
      if (inPaste) openedPaste = true;
      else closedPaste = true;
      offset = esc + marker.length;
    } else if (PASTE_START.startsWith(marker) || PASTE_END.startsWith(marker)) {
      return { submitted, openedPaste, closedPaste, inPaste, pendingEsc: marker };
    } else {
      offset = esc + 1;
      if (!inPaste && (text[offset] === "\r" || text[offset] === "\n")) offset++;
    }
  }
  return { submitted, openedPaste, closedPaste, inPaste, pendingEsc: "" };
}

export class CodexCloudInputBlockedError extends Error {
  constructor(reason: "reconnecting" | "unconfirmed") {
    super(
      reason === "reconnecting"
        ? "Codex 云端正在重连，输入未发送，请稍候重试 / Codex Cloud is reconnecting. Input was not sent. Wait a moment and retry."
        : "Input was not sent. Codex Cloud reconnect is incomplete. Choose Reconnect to cloud or press Ctrl+C on the desktop to use the shell.",
    );
  }
}

function isCodexProcess(command: string | undefined, expectedExecutable?: string): boolean {
  if (!command) return false;
  if (agentOfProcess(command) === "codex") return true;
  if (!expectedExecutable) return false;
  const expected = basename(expectedExecutable.trim());
  const actual = basename(command.trim());
  return Boolean(expected) && !isShellCommand(expected) && !isShellCommand(actual) && actual === expected;
}

/** Only a previously observed shell distinguishes a new Codex process from the old one. */
async function codexInForeground(terminal: TerminalTarget, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false;
  const stop = AbortSignal.any([signal, AbortSignal.timeout(1_000)]);
  const command = await waitWithSignal(foreground(terminal, stop), stop);
  return !stop.aborted && isCodexProcess(command, terminal.executable);
}

async function waitForForeground(
  terminal: TerminalTarget,
  signal: AbortSignal,
  target: "shell" | "codex",
): Promise<boolean> {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), 4_500);
  const stop = AbortSignal.any([signal, timeout.signal]);
  try {
    while (!stop.aborted) {
      await delay(100, undefined, { signal: stop });
      const command = await waitWithSignal(foreground(terminal, stop), stop);
      if (!command) continue;
      // A launcher can briefly own the foreground during both shutdown and startup.
      const matched = target === "codex" ? isCodexProcess(command, terminal.executable) : isShellCommand(basename(command));
      if (matched) return !stop.aborted;
    }
    return false;
  } catch {
    // A cancelled or failed foreground read cannot confirm the handoff.
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function waitForShell(terminal: TerminalTarget, signal: AbortSignal): Promise<boolean> {
  return waitForForeground(terminal, signal, "shell");
}

async function waitForCodex(
  terminal: TerminalTarget,
  signal: AbortSignal,
  state: { startingCodex?: boolean },
): Promise<boolean> {
  // Codex can query the terminal before the backend reports it in the foreground.
  state.startingCodex = true;
  try {
    return await waitForForeground(terminal, signal, "codex");
  } finally {
    state.startingCodex = false;
  }
}

// The foreground can switch to the shell before the PTY renders Codex's final output.
async function waitForExitHint(
  terminal: TerminalTarget,
  capture: (signal: AbortSignal) => Promise<string>,
  beforeExit: string,
  beforeNormal: string | undefined,
  signal: AbortSignal,
  timeoutMs = EXIT_HINT_TIMEOUT_MS,
): Promise<ExitThreadHint> {
  const timeout = new AbortController();
  const timer = timeoutMs > 0 ? setTimeout(() => timeout.abort(), timeoutMs) : undefined;
  const stop = AbortSignal.any([signal, timeout.signal]);
  try {
    while (!stop.aborted) {
      const exitScreen = await capture(stop);
      if (stop.aborted) break;
      const hint = inspectCodexCloudExitThreadId(exitScreen, beforeExit, beforeNormal);
      if (hint.status === "found" || hint.status === "ambiguous") return hint;
      if (timeoutMs <= 0) break;
      await delay(100, undefined, { signal: stop });
      if (stop.aborted) break;
      const command = await waitWithSignal(foreground(terminal, stop), stop);
      if (stop.aborted || !command || !isShellCommand(basename(command))) break;
    }
  } catch (error) {
    if (!stop.aborted) throw error;
  } finally {
    clearTimeout(timer);
  }
  return { status: "none" };
}

// The shell can regain the foreground while its prompt hooks are still reading input.
async function waitForShellPrompt(
  terminal: TerminalTarget,
  signal: AbortSignal,
  graceMs = SHELL_PROMPT_GRACE_MS,
  pollMs = SHELL_PROMPT_POLL_MS,
): Promise<boolean> {
  const { backend, host, pane } = terminal;
  if (typeof backend.shellPromptReady !== "function") return true;
  const startedAt = Date.now();
  let promptProbeSupported = true;
  let previous: string | undefined;
  try {
    while (!signal.aborted) {
      if (promptProbeSupported) {
        const readiness = await waitWithSignal(backend.shellPromptReady(host, pane.paneId), signal);
        if (signal.aborted) return false;
        if (readiness === "ready") return true;
        if (readiness === "unsupported") promptProbeSupported = false;
      }
      // As in new-session, wait for stable output if the shell doesn't emit OSC 133 prompt marks.
      if (!promptProbeSupported || Date.now() - startedAt >= graceMs) {
        const screen = await waitWithSignal(backend.capture(host, pane.paneId, { lines: 20 }), signal);
        if (signal.aborted) return false;
        if (screen.trim() && screen === previous) return true;
        previous = screen;
      }
      await delay(pollMs, undefined, { signal });
      if (signal.aborted) return false;
      const command = await waitWithSignal(foreground(terminal, signal), signal);
      if (signal.aborted || !command || !isShellCommand(basename(command))) return false;
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  }
  return false;
}

/** Focus triggers one probe. Recovery never prompts or schedules background retries. */
export class CodexCloudAutoReconnect {
  private readonly lifecycle = new AbortController();
  private readonly connections = new Map<string, Connection>();
  private readonly running = new Map<string, Recovery>();
  private readonly manualReconnects = new Map<string, { writing: boolean }>();
  // Each lock owns its startup check and targeted tmux cancellation.
  private readonly unconfirmedShell = new Map<string, InputLock>();
  private readonly actions = new Map<string, number>();
  private readonly pasteState = new Map<string, Map<string, PasteState>>();
  private readonly signIns = new Map<string, Set<string>>();
  // Bounded reply previews live only in memory for the current retry streak.
  private readonly streams = new Map<string, StreamStreak>();

  constructor(
    private readonly dependencies: Dependencies,
    private readonly options: {
      transitionTimeoutMs?: number;
      exitHintTimeoutMs?: number;
      shellPromptGraceMs?: number;
      shellPromptPollMs?: number;
    } = {},
  ) {}

  private get disposed(): boolean {
    return this.lifecycle.signal.aborted;
  }

  isRunning(sessionId: string): boolean {
    return this.running.has(sessionId);
  }

  resetStreamStreak(sessionId: string): void {
    this.streams.delete(sessionId);
  }

  /** Hold the session from manual launch preparation through the foreground check. */
  claimManualReconnect(sessionId: string): (() => void) | undefined {
    if (this.disposed || this.manualReconnects.has(sessionId) || this.actions.has(sessionId)) return;
    if (this.hasOpenPaste(sessionId) || !this.preemptProbe(sessionId)) return;
    const manual = { writing: false };
    this.manualReconnects.set(sessionId, manual);
    this.refreshInputError(sessionId);
    return () => {
      if (this.manualReconnects.get(sessionId) !== manual) return;
      this.manualReconnects.delete(sessionId);
      this.refreshInputError(sessionId);
    };
  }

  /** Suppress terminal replies while the shell receives the command and Enter. */
  beginManualWrite(sessionId: string): () => void {
    let manual = this.manualReconnects.get(sessionId);
    if (manual) manual.writing = true;
    return () => {
      if (!manual) return;
      manual.writing = false;
      manual = undefined;
    };
  }

  /** A name-addressed tmux session can switch panes while the original shell is still exposed. */
  hasOtherLiveLockedPane(sessionId: string, paneId: string, livePanes: LivePanes): boolean {
    const lock = this.unconfirmedShell.get(sessionId);
    return !!lock && lock.paneId !== paneId && livePanes.some((pane) => pane.paneId === lock.paneId);
  }

  manualReconnectUncertain(
    sessionId: string,
    { paneId, sendCancel, livePanes, target }: {
      paneId: string;
      sendCancel: SendCancel;
      livePanes?: LivePanes;
      target?: TerminalTarget;
    },
  ): void {
    if (this.disposed) return;
    const existing = this.unconfirmedShell.get(sessionId);
    if (existing && existing.paneId !== paneId) {
      if (!livePanes || livePanes.some((pane) => pane.paneId === existing.paneId)) return;
    }
    this.pasteState.delete(sessionId);
    this.setInputState(sessionId, { kind: "shell", paneId, cancel: sendCancel, target });
  }

  async manualReconnectSent(sessionId: string, terminal: TerminalTarget): Promise<void> {
    if (this.disposed) return;
    const { paneId } = terminal.pane;
    const existing = this.unconfirmedShell.get(sessionId);
    if (existing && existing.paneId !== paneId) {
      const { signal } = existing.controller;
      let livePanes: LivePanes;
      try {
        livePanes = await waitWithSignal(terminal.backend.panes(terminal.host, signal), signal);
      } catch {
        // A failed lookup cannot establish that the original pane is gone.
        return;
      }
      if (signal.aborted || this.disposed || this.unconfirmedShell.get(sessionId) !== existing) return;
      if (livePanes.some((pane) => pane.paneId === existing.paneId)) return;
    }
    this.pasteState.delete(sessionId);
    this.resetStreamStreak(sessionId);
    // The shell received Enter. Keep input blocked until Codex takes the foreground.
    let lock = existing;
    if (lock?.paneId === paneId) {
      lock.kind = "shell";
      lock.cancel = terminal.sendCancel;
      lock.target = terminal;
    } else {
      this.setInputState(sessionId, { kind: "shell", paneId, cancel: terminal.sendCancel, target: terminal });
      lock = this.unconfirmedShell.get(sessionId);
    }
    if (!lock || lock.cancelling) return;
    const { signal } = lock.controller;
    if (
      (await waitForCodex(terminal, signal, lock)) &&
      !signal.aborted &&
      !this.disposed &&
      this.unconfirmedShell.get(sessionId) === lock
    ) {
      this.setInputState(sessionId, "ready");
    }
  }

  private setInputState(sessionId: string, state: "ready" | Pick<InputLock, "kind" | "paneId" | "cancel" | "target">): void {
    this.unconfirmedShell.get(sessionId)?.controller.abort();
    if (state === "ready") this.unconfirmedShell.delete(sessionId);
    else this.unconfirmedShell.set(sessionId, { ...state, controller: new AbortController() });
    this.refreshInputError(sessionId);
  }

  private lockError(sessionId: string): CodexCloudInputBlockedError | undefined {
    if (this.manualReconnects.has(sessionId)) return new CodexCloudInputBlockedError("reconnecting");
    if (this.unconfirmedShell.has(sessionId)) return new CodexCloudInputBlockedError("unconfirmed");
  }

  private refreshInputError(sessionId: string): void {
    const error = this.lockError(sessionId);
    for (const [id, connection] of this.connections) {
      if (connection.sessionId === sessionId) this.dependencies.updateInputError?.(id, error);
    }
  }

  /** A manual reconnect can take over until the first terminal write. */
  preemptProbe(sessionId: string): boolean {
    if (this.unconfirmedShell.get(sessionId)?.cancelling) return false;
    const recovery = this.running.get(sessionId);
    if (!recovery) return true;
    if (recovery.handoff) return false;
    this.running.delete(sessionId);
    recovery.controller.abort();
    return true;
  }

  open(connectionId: string, { sessionId, hostId }: Connection): void {
    if (!sessionId || !hostId) return;
    this.connections.set(connectionId, { sessionId, hostId });
  }

  /** Losing focus can preempt this view's probe, but never a handoff or a mirror's probe. */
  blur(connectionId: string): void {
    const sessionId = this.connections.get(connectionId)?.sessionId;
    if (sessionId && this.running.get(sessionId)?.connectionId === connectionId) this.preemptProbe(sessionId);
  }

  close(connectionId: string): void {
    // The view owns the probe. Once EOF starts, the session owns the handoff.
    this.blur(connectionId);
    const sessionId = this.connections.get(connectionId)?.sessionId;
    if (sessionId) this.removePasteSource(sessionId, connectionId);
    this.connections.delete(connectionId);
  }

  /** Only permanent removal ends the session's retry history and input guards. */
  forgetSession(sessionId: string): void {
    this.signIns.delete(sessionId);
    this.streams.delete(sessionId);
    this.pasteState.delete(sessionId);
    const pending = this.running.get(sessionId);
    if (pending) {
      // A pane write can still be acknowledged after the session has gone away.
      pending.forgotten = true;
      pending.controller.abort();
    }
    if (this.unconfirmedShell.has(sessionId)) this.setInputState(sessionId, "ready");
  }

  writeDesktop(connectionId: string, data: string, write: () => void, isText: boolean): void {
    const connection = this.connections.get(connectionId);
    if (!connection) return write();
    const { sessionId } = connection;
    // Only a standalone desktop cancel can accept the shell. Keep it locked if the write fails.
    const cancel = isText && data === "\x03";
    const lock = cancel ? this.unconfirmedShell.get(sessionId) : undefined;
    if (lock && !this.manualReconnects.has(sessionId)) {
      if (lock.cancelling) return;
      this.running.get(sessionId)?.controller.abort();
      void this.cancelPane(sessionId, lock);
      return;
    }
    this.writeForSession(sessionId, data, write, connectionId);
    if (cancel) this.pasteState.delete(sessionId);
  }

  private async cancelPane(sessionId: string, lock: InputLock): Promise<void> {
    lock.cancelling = true;
    let ready = false;
    try {
      const result = await lock.cancel(lock.controller.signal);
      ready = result === "sent" || result === "replaced";
    } catch {
      // Delivery is uncertain. As in copy mode, keep input blocked until the user retries.
    }
    if (this.disposed || this.unconfirmedShell.get(sessionId) !== lock) return;
    lock.cancelling = false;
    if (ready) {
      this.pasteState.delete(sessionId);
      this.setInputState(sessionId, "ready");
    }
  }

  private canDeliverTerminalReply(sessionId: string): boolean {
    if (this.disposed) return false;
    const handoff = this.running.get(sessionId)?.handoff;
    if (handoff) return Boolean(handoff.startingCodex);
    if (this.manualReconnects.get(sessionId)?.writing) return false;
    const lock = this.unconfirmedShell.get(sessionId);
    return !lock || Boolean(lock.startingCodex);
  }

  writeForSession(sessionId: string, data: string, write: () => void, source = SESSION_PASTE_SOURCE): void {
    if (isAutomaticTerminalReply(data)) {
      if (this.canDeliverTerminalReply(sessionId)) write();
      return;
    }
    this.beforeInput(sessionId);
    write();
    const now = Date.now();
    const sources = this.currentPastes(sessionId, now);
    const own = sources?.get(source);
    // All views share the PTY's paste mode, but each source owns its chunks and split escape sequences.
    const anyOpenPaste = sources ? [...sources.values()].some((state) => state.inPaste) : false;
    const { submitted, openedPaste, closedPaste, inPaste, pendingEsc } = scanSubmission(data, {
      inPaste: anyOpenPaste,
      pendingEsc: own?.pendingEsc ?? "",
    });
    if (sources && anyOpenPaste) {
      for (const [id, state] of sources) {
        if (!inPaste || closedPaste) {
          // A single write can close the shared paste and open a new one for this source.
          state.inPaste = false;
          state.pasteUpdatedAt = undefined;
          if (!state.pendingEsc) sources.delete(id);
        } else if (state.inPaste) {
          state.pasteUpdatedAt = now;
        }
      }
    }
    const ownsPaste = inPaste && (openedPaste || (!closedPaste && Boolean(own?.inPaste)));
    if (ownsPaste || pendingEsc) {
      const active = sources ?? new Map<string, PasteState>();
      active.set(source, {
        inPaste: ownsPaste,
        pasteUpdatedAt: ownsPaste ? now : undefined,
        pendingEsc,
        pendingEscAt: pendingEsc ? now : undefined,
      });
      if (!sources) this.pasteState.set(sessionId, active);
    } else if (sources) this.removePasteSource(sessionId, source);
    if (submitted) this.noteSubmission(sessionId);
  }

  clearPasteSource(sessionId: string, source: string): void {
    this.removePasteSource(sessionId, source);
  }

  private removePasteSource(sessionId: string, source: string): void {
    const sources = this.pasteState.get(sessionId);
    if (!sources) return;
    sources.delete(source);
    if (!sources.size) this.pasteState.delete(sessionId);
  }

  private currentPastes(sessionId: string, now: number): Map<string, PasteState> | undefined {
    const sources = this.pasteState.get(sessionId);
    if (!sources) return;
    for (const [source, state] of sources) {
      if (state.pendingEsc && now - (state.pendingEscAt ?? 0) >= PASTE_PREFIX_TIMEOUT_MS) {
        state.pendingEsc = "";
        state.pendingEscAt = undefined;
      }
      if (state.inPaste && now - (state.pasteUpdatedAt ?? 0) >= OPEN_PASTE_TIMEOUT_MS) {
        state.inPaste = false;
        state.pasteUpdatedAt = undefined;
      }
      if (!state.inPaste && !state.pendingEsc) sources.delete(source);
    }
    if (sources.size) return sources;
    this.pasteState.delete(sessionId);
  }

  private hasOpenPaste(sessionId: string): boolean {
    // A split paste opener starts with ESC [. A standalone Escape key must leave recovery available.
    for (const state of this.currentPastes(sessionId, Date.now())?.values() ?? []) {
      if (state.inPaste || (state.pendingEsc.length >= 2 && PASTE_START.startsWith(state.pendingEsc))) return true;
    }
    return false;
  }

  private noteSubmission(sessionId: string): void {
    const stream = this.streams.get(sessionId);
    if (stream) stream.userSubmitted = true;
  }

  private async recheckShellLock(sessionId: string, lock: InputLock): Promise<void> {
    if (!lock.target || lock.rechecking || lock.cancelling) return;
    lock.rechecking = true;
    const { signal } = lock.controller;
    try {
      if (
        (await codexInForeground(lock.target, signal)) &&
        !signal.aborted &&
        !this.disposed &&
        this.unconfirmedShell.get(sessionId) === lock &&
        !lock.cancelling &&
        !this.manualReconnects.has(sessionId)
      ) {
        this.setInputState(sessionId, "ready");
      }
    } catch {
      // A failed foreground lookup leaves the shell lock intact.
    } finally {
      lock.rechecking = false;
    }
  }

  /** Before EOF, input wins. Once the shell may be exposed, reject before starting any write. */
  private beforeInput(sessionId: string): void {
    // Mobile requests can outlive the desktop IPC handlers during shutdown.
    if (this.disposed) throw new Error("Terminal input is closed. Input was not sent.");
    const error = this.lockError(sessionId);
    if (error) {
      const lock = this.unconfirmedShell.get(sessionId);
      // A slow launch may have finished since the startup deadline. Only future input can pass.
      if (lock?.kind === "shell" && !this.manualReconnects.has(sessionId) && !this.isRunning(sessionId)) {
        void this.recheckShellLock(sessionId, lock);
      }
      throw error;
    }
    const pending = this.running.get(sessionId);
    if (pending?.handoff) throw new CodexCloudInputBlockedError("reconnecting");
    pending?.controller.abort();
  }

  /** Checked pastes and sends may await pane resolution. Don't start another probe mid-write. */
  readonly guardAction: GuardTerminalAction = async (sessionId, write, options) => {
    this.beforeInput(sessionId);
    this.actions.set(sessionId, (this.actions.get(sessionId) ?? 0) + 1);
    try {
      const result = await write();
      // A successful paste can return the same result as a submitted turn.
      if (options?.submitted?.(result) === true) this.noteSubmission(sessionId);
      return result;
    } finally {
      const remaining = (this.actions.get(sessionId) ?? 1) - 1;
      if (remaining) this.actions.set(sessionId, remaining);
      else this.actions.delete(sessionId);
    }
  };

  dispose(): void {
    this.lifecycle.abort();
    for (const pending of this.running.values()) pending.controller.abort();
    this.actions.clear();
    this.pasteState.clear();
    this.connections.clear();
    this.running.clear();
    this.manualReconnects.clear();
    for (const lock of this.unconfirmedShell.values()) lock.controller.abort();
    this.unconfirmedShell.clear();
    this.signIns.clear();
    this.streams.clear();
  }

  async focus(connectionId: string): Promise<void> {
    const connection = this.connections.get(connectionId);
    if (!connection) return;
    const { sessionId } = connection;
    if (this.isRunning(sessionId) || this.manualReconnects.has(sessionId) || this.actions.has(sessionId)) return;
    if (this.hasOpenPaste(sessionId)) return;
    const lock = this.unconfirmedShell.get(sessionId);
    if (lock?.cancelling) return;
    const recovery: Recovery = {
      connectionId,
      controller: new AbortController(),
      eofSent: false,
      shellConfirmed: false,
    };
    const { signal } = recovery.controller;
    let confirmed = false;
    this.running.set(sessionId, recovery);
    try {
      const terminal = await waitWithSignal(this.dependencies.resolve(connection, signal), signal);
      if (!terminal || signal.aborted) return;
      if (lock) {
        let lockedPane: TerminalTarget["pane"] | undefined = terminal.pane;
        if (lockedPane.paneId !== lock.paneId) {
          // A name-addressed tmux session can select another pane while the original shell is still live.
          const livePanes = await waitWithSignal(terminal.backend.panes(terminal.host, signal), signal);
          if (signal.aborted) return;
          lockedPane = livePanes.find((pane) => pane.paneId === lock.paneId);
        }
        if (lockedPane) {
          // A queued EOF can still exit the original Codex process after refocus.
          if (lock.kind === "eof") return;
          if (!(await codexInForeground({ ...terminal, pane: lockedPane }, signal)) || signal.aborted) return;
        }
        this.setInputState(sessionId, "ready");
      }
      const launch = await this.recover(sessionId, terminal, recovery);
      const { handoff } = recovery;
      if (!recovery.eofSent || !handoff || handoff.signal.aborted || launch !== "sent") return;
      confirmed = await waitForCodex(terminal, handoff.signal, handoff);
    } catch {
      // Losing a race with close, account changes or a failed backend is non-fatal.
    } finally {
      const { handoff } = recovery;
      clearTimeout(handoff?.timer);
      // A timeout or session removal cannot cancel an in-flight EOF or a pending Enter after a paste.
      // Keep other views and manual reconnects blocked until the backend finishes.
      if (recovery.activeWrite && !this.disposed) {
        await waitWithSignal(recovery.activeWrite, this.lifecycle.signal).catch(() => undefined);
      }
      // A preempted probe can finish after a new probe has claimed the same session.
      if (this.running.get(sessionId) === recovery) this.running.delete(sessionId);
      if (handoff && !this.disposed && !recovery.forgotten) {
        if (recovery.eofSent) this.pasteState.delete(sessionId);
        // Closing a view doesn't end the session. A mirror or phone can still be attached.
        const unsafe = recovery.eofSent && (!confirmed || handoff.signal.aborted);
        const lockKind = recovery.shellConfirmed ? "shell" : "eof";
        const { target } = handoff;
        this.setInputState(
          sessionId,
          unsafe ? { kind: lockKind, paneId: target.pane.paneId, cancel: target.sendCancel, target } : "ready",
        );
      }
    }
  }

  private async recover(sessionId: string, terminal: CloudTerminal, recovery: Recovery) {
    const { signal } = recovery.controller;
    const { backend, host, pane, codexHome, executable, sendEof } = terminal;
    if (pane.inCopyMode || !isCodexProcess(pane.currentCommand, executable) || terminal.hasPendingInput?.()) return;
    const capture = (stop = signal) =>
      waitWithSignal(backend.capture(host, pane.paneId, { escapes: true, lines: 40 }), stop);
    const screen = await capture();
    if (signal.aborted) return;
    const status = screenStatus(screen);
    if (!status) return;
    const { reason, contextReply, visibleReplies } = status;
    const stream = this.streams.get(sessionId);
    // The first visible history after a clipped capture establishes the baseline.
    const newReply = Boolean(
      stream &&
        (stream.hasBaseline || stream.seenReplies.length > 0) &&
        contextReply &&
        !matchesSeenReply(stream.seenReplies, contextReply),
    );
    // Scrolling can reveal an unseen historical reply with or without a disconnect banner.
    const completedTurn = Boolean(stream?.userSubmitted && newReply);
    if (reason === "reply") {
      if (completedTurn) this.resetStreamStreak(sessionId);
      else if (stream) recordReplies(stream.seenReplies, visibleReplies);
      return;
    }
    if (
      reason === "stream_ended" &&
      stream &&
      !completedTurn &&
      (Date.now() - stream.lastAttempt < 60_000 || stream.attempts >= 3)
    ) {
      recordReplies(stream.seenReplies, visibleReplies);
      return;
    }
    const fingerprint = await readCodexCloudAuthFingerprint(codexHome);
    if (!fingerprint || signal.aborted) return;
    if (reason === "sign_in_changed" && this.signIns.get(sessionId)?.has(fingerprint)) return;

    // Daemon pane listings may cache the foreground. Check the process and composer again
    // after reading auth, then block input synchronously before starting the write.
    const beforeExit = await capture();
    const confirmed = screenStatus(beforeExit);
    if (
      signal.aborted ||
      confirmed?.reason !== reason ||
      confirmed.contextReply?.text !== contextReply?.text ||
      confirmed.contextReply?.prompt !== contextReply?.prompt
    ) {
      return;
    }
    const beforeNormal = terminal.captureNormalScreen
      ? await waitWithSignal(terminal.captureNormalScreen(signal), signal).catch(() => null)
      : undefined;
    if (signal.aborted || beforeNormal === null) return;
    // Inline Codex can erase the entire banner, composer and footer when it exits.
    if (beforeNormal === undefined && !confirmed.hasInlineAnchor) return;
    const current = await waitWithSignal(foreground(terminal, signal, { beforeEof: true }), signal);
    if (signal.aborted || !current || !isCodexProcess(current, executable)) return;
    // The input queue can drain between chunks while a bracketed paste is still open.
    if (terminal.hasPendingInput?.() || this.hasOpenPaste(sessionId)) return;

    // Block input before the single Ctrl+D. Even a synchronous write from another
    // view at this point could reach the shell instead of the empty Codex composer.
    const deadline = new AbortController();
    const handoffSignal = AbortSignal.any([signal, deadline.signal]);
    recovery.handoff = {
      signal: handoffSignal,
      timer: setTimeout(() => deadline.abort(), this.options.transitionTimeoutMs ?? TRANSITION_TIMEOUT_MS),
      target: { host, backend, pane: { ...pane }, executable, sendCancel: terminal.sendCancel },
    };
    const trackWrite: TrackCloudWrite = (write) => {
      handoffSignal.throwIfAborted();
      const pending = write();
      recovery.activeWrite = pending;
      return pending;
    };
    // Count an accepted EOF even if the view closes or the deadline expires before acknowledgement.
    const recordAttempt = () => {
      if (this.disposed || recovery.forgotten) return;
      if (reason === "sign_in_changed") {
        const attempts = this.signIns.get(sessionId) ?? new Set<string>();
        attempts.add(fingerprint);
        this.signIns.set(sessionId, attempts);
      } else {
        const seenReplies = stream?.seenReplies ?? [];
        recordReplies(seenReplies, visibleReplies);
        recordReplies(seenReplies, confirmed.visibleReplies);
        this.streams.set(sessionId, {
          lastAttempt: Date.now(),
          attempts: completedTurn ? 1 : (stream?.attempts ?? 0) + 1,
          hasBaseline: Boolean(status.hasBaseline || confirmed.hasBaseline || (!completedTurn && stream?.hasBaseline)),
          seenReplies,
          userSubmitted: false,
        });
      }
    };
    await waitWithSignal(
      trackWrite(async () => {
        try {
          recovery.eofSent = (await sendEof(current)) === "sent";
        } catch (error) {
          // The transport may have failed after the backend accepted Ctrl+D.
          recovery.eofSent = true;
          throw error;
        }
        if (recovery.eofSent) recordAttempt();
      }),
      handoffSignal,
    );
    if (!recovery.eofSent) return;

    if (!(await waitForShell(terminal, handoffSignal)) || handoffSignal.aborted) return;
    recovery.shellConfirmed = true;
    const hint = await waitForExitHint(
      terminal,
      capture,
      beforeExit,
      beforeNormal,
      handoffSignal,
      this.options.exitHintTimeoutMs,
    );
    // A tmux or daemon pane can survive a desktop restart and a manual thread switch.
    // Only a fresh exit hint identifies the conversation that just closed.
    if (handoffSignal.aborted || hint.status !== "found") return;
    const { id } = hint;
    if (!isValidCloudRemoteId(id)) return;
    const ready = await waitForShellPrompt(
      terminal,
      handoffSignal,
      this.options.shellPromptGraceMs,
      this.options.shellPromptPollMs,
    );
    if (!ready || handoffSignal.aborted) return;
    // A user may have signed out or switched profiles while waiting for the shell.
    if ((await waitWithSignal(readCodexCloudAuthFingerprint(codexHome), handoffSignal)) !== fingerprint) return;
    handoffSignal.throwIfAborted();
    return waitWithSignal(terminal.resume(id, handoffSignal, trackWrite), handoffSignal);
  }
}
