import type { TerminalPin } from "../daemon/terminal-pin";
import type { Language } from "../../shared/contracts";
import { agentOfProcess, terminalAgent as catalogAgent, type TerminalAgentSpec } from "../../shared/agent-catalog";
import type { HostRecord } from "../../shared/contracts";
import type { DaemonTerminalIdentity, PaneHookState } from "../../shared/hook-contracts";
import type { BorderBackup } from "./ExecutionStore";
import type { AgentChoiceOption } from "../../shared/execution-contracts";
import type { SessionBackendId } from "../sessions/session-backend";

/** "copy_mode": the pane is scrolled back (tmux copy mode); keys would go to the scrollback, not the Agent. */
export type SendResult = "sent" | "busy" | "shell" | "copy_mode";
export type StartAgentResult = "started" | "busy" | "unavailable" | "copy_mode";
/** "not_agent": the pane runs neither Claude Code nor Codex, so a multi-line paste could run as commands. */
export type PasteResult = "sent" | "not_agent" | "copy_mode";
/** "busy": the terminal runs something other than a shell, so the line was not typed. */
export type TypeCommandResult = "sent" | "busy" | "copy_mode";

/**
 * What the Bot supervisor and the phone do to an Agent running in a terminal: the terminals on a
 * host with their hook state, and checked reads and writes on one of them. A terminal is named by
 * an id its session backend hands out (`%7` for a tmux pane); every write re-checks on the host,
 * right before it, that the Agent is still where the caller saw it.
 *
 * Results mention "copy_mode" (tmux's scrollback mode, keys would go to the scrollback); a backend
 * without such a mode never returns it.
 */
export interface AgentTerminal {
  /** Every terminal on the host with its hook state (`@moshi_*` fields), read fresh. */
  panes(host: HostRecord): Promise<PaneHookState[]>;
  /**
   * The terminal that stands for a session `target` (what `sessionTarget` gives for its record)
   * among `panes`: for tmux a pane id or `name[:window[.pane]]`, preferring a hooked, active pane.
   * `backend` is the backend that keeps the session (`sessionBackendId(record)`): a tmux session and
   * a daemon session may share a name on one host, so a caller that knows the session passes it and
   * only that backend's terminals are considered.
   */
  resolveTarget(panes: readonly PaneHookState[], target: string, backend?: SessionBackendId): PaneHookState | undefined;
  /** Whether `value` is a terminal id (as opposed to a session name) of this terminal's backend. */
  isTerminalId(value: string): boolean;
  /**
   * The last `lines` (default 60) lines of the terminal's screen and scrollback, soft-wrapped lines
   * joined; with `escapes`, each line keeps its SGR colour codes (tmux `capture-pane -p -J [-e]`).
   * Screen recognition (pendingInput, parseChoiceMenu, …) is written against exactly this format.
   */
  capture(host: HostRecord, paneId: string, options?: { escapes?: boolean; lines?: number }): Promise<string>;
  /**
   * Pastes `text` as one bracketed paste and submits it with Enter, but only
   * if, on the host at that moment, the Agent is still idle at sequence
   * `expectSeq` and the pane is not back at a plain shell. With `mark`, the
   * text ends with the pane's "[moshi:…]" marker, which binds a Codex session
   * served by a shared daemon to this pane (hook v7).
   */
  sendText(host: HostRecord, paneId: string, text: string, expectSeq: number, options?: { mark?: boolean; identity?: DaemonTerminalIdentity; terminal?: TerminalPin }): Promise<SendResult>;
  /** Starts Codex or Claude in a pane that is still at an idle shell. */
  startAgent(host: HostRecord, paneId: string, agent: "codex" | "claude", model?: string): Promise<StartAgentResult>;
  /** Pastes text into the Agent's input without pressing Enter, only while the pane runs Claude Code or Codex. */
  pasteText?(host: HostRecord, paneId: string, text: string): Promise<PasteResult>;
  /**
   * Presses an approval key only while the same permission request is open:
   * `permissionSeq` is the pane's @moshi_permseq ("" for hooks older than v3).
   */
  sendApprovalKey(host: HostRecord, paneId: string, key: string, permissionSeq: string, workingSeq?: number, identity?: DaemonTerminalIdentity): Promise<"sent" | "stale" | "copy_mode">;
  /** Sends only navigation/selection keys while the exact same Agent menu is still open. */
  sendChoiceKeys(host: HostRecord, paneId: string, keys: readonly ChoiceKey[], state: ChoicePaneState, seq: number, identity?: DaemonTerminalIdentity): Promise<"sent" | "stale" | "copy_mode">;
  readPayload(host: HostRecord, paneId: string, kind: "stop" | "permission"): Promise<Record<string, unknown> | undefined>;
  /**
   * The base name of the pane's hook state files in `~/.moshi/state` (payloads, transcript identity,
   * lock); for a tmux pane `%7` it is `pane-7`. Throws for an id that is not this terminal's.
   */
  stateKey(paneId: string): string;
  /** Records a turn end Moshi detected itself (a denied Claude permission or a stalled Agent); no hook fires for those. */
  markIdle(host: HostRecord, paneId: string, event: string, expectSeq: number): Promise<boolean>;
  /**
   * Records a state Moshi detected itself, only if no hook event arrived since `expectSeq`;
   * clears any open permission request. markIdle is this with "idle".
   */
  markState(host: HostRecord, paneId: string, state: "idle" | "working", event: string, expectSeq: number): Promise<boolean>;
  setBorder(host: HostRecord, paneId: string, label: string): Promise<BorderBackup>;
  /** Restores the pane's border; leaves the window option alone when another takeover still uses it. */
  restoreBorder(host: HostRecord, paneId: string, backup: BorderBackup, options?: { keepWindow?: boolean }): Promise<void>;
}


const SGR = /\u001b\[[0-9;]*m/gu;

/** Every visible run must be dim or grey. A reset can reveal a draft after a hint. */
function placeholderOnly(value: string): boolean {
  let dim = false;
  let grey = false;
  let offset = 0;
  for (const match of value.matchAll(SGR)) {
    if (!dim && !grey && value.slice(offset, match.index).trim()) return false;
    offset = match.index + match[0].length;
    const codes = match[0].slice(2, -1).split(";").map(Number);
    for (let i = 0; i < codes.length; i++) {
      const code = codes[i];
      if (code === 0) {
        dim = false;
        grey = false;
      } else if (code === 2 || code === 22) {
        dim = code === 2;
      } else if (code === 38 || code === 48 || code === 58) {
        // Consume the colour parameters together. The 2 in an RGB colour isn't dim.
        const mode = codes[++i];
        if (mode !== 2 && mode !== 5) return false;
        if (code === 38) grey = mode === 5 && codes[i + 1] >= 240 && codes[i + 1] <= 249;
        i += mode === 2 ? 3 : 1;
        if (i >= codes.length) return false;
      } else if ((code >= 30 && code <= 39) || (code >= 90 && code <= 97)) {
        grey = code === 90;
      }
    }
  }
  return dim || grey || !value.slice(offset).trim();
}

/** An empty input is positive evidence of an empty composer. A missing glyph returns undefined. */
export function parseComposerLine(raw: string): { spaced: boolean; input: string } | undefined {
  const marker = /^(?:\s|\u001b\[[0-9;]*m)*[›❯>]/u.exec(raw);
  if (!marker) return;
  const afterGlyph = raw.slice(marker[0].length);
  const plain = afterGlyph.replace(SGR, "").replace(/\u00a0/gu, " ");
  return { spaced: /^\s/u.test(plain), input: placeholderOnly(afterGlyph) ? "" : plain.trim() };
}

/**
 * Returns text typed into the Agent's input box but not submitted yet, or
 * undefined when the box is empty or only shows a (dimmed) placeholder.
 * Expects `capture-pane -e` output so placeholder styling is visible.
 */
export function pendingInput(screenWithEscapes: string): string | undefined {
  const lines = screenWithEscapes.split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    // Keep the screen-wide check conservative when an unspaced glyph follows a draft.
    const composer = parseComposerLine(lines[index]);
    if (composer?.spaced) return composer.input || undefined;
  }
  return undefined;
}

function tail(screen: string, lines: number): string {
  return screen.replace(SGR, "").split("\n").filter((line) => line.trim()).slice(-lines).join("\n");
}

export const choiceKeys = ["Up", "Down", "Space", "Enter"] as const;
export type ChoiceKey = typeof choiceKeys[number];
export type ChoicePaneState = "idle" | "working" | "waiting_permission";

export interface AgentChoiceMenu {
  prompt: string;
  options: AgentChoiceOption[];
  /** Zero-based position of the cursor within `options`. */
  highlightedIndex: number;
  multiple: boolean;
}

/**
 * Parses the numbered menu at the bottom of Codex/Claude's terminal. Requiring
 * both a highlighted row and an Enter hint keeps numbered prose and logs from
 * becoming clickable UI by mistake.
 */
export function parseChoiceMenu(screen: string, language?: Language): AgentChoiceMenu | undefined {
  const lines = screen.replace(SGR, "").replace(/\r/gu, "").split("\n");
  const nonEmpty = lines.map((text, index) => ({ text, index })).filter(({ text }) => text.trim()).slice(-30);
  const hint = [...nonEmpty].reverse().find(({ text }) => /\b(?:enter|return)\b.*\b(?:submit|confirm|select|continue)\b/iu.test(text));
  if (!hint) return undefined;
  const optionPattern = /^\s*(?:[│▌]\s*)?(?<cursor>[›❯>]\s*)?(?<number>\d+)[.)]\s+(?<label>.+?)\s*$/u;
  const parsed = nonEmpty.flatMap(({ text, index }) => {
    const match = optionPattern.exec(text);
    if (!match?.groups) return [];
    let label = match.groups.label.trim();
    const selected = /^(?:\[[x✓✔]\]|[☑✓✔●◉])\s*/iu.test(label);
    label = label.replace(/^(?:\[[ x✓✔]\]|[☐☑✓✔○●◉])\s*/iu, "").trim();
    return label ? [{ id: match.groups.number, label: label.slice(0, 300), selected, highlighted: Boolean(match.groups.cursor), line: index }] : [];
  });
  if (parsed.length < 2 || parsed.length > 20) return undefined;
  const highlightedIndex = parsed.findIndex((option) => option.highlighted);
  if (highlightedIndex < 0) return undefined;
  // Only accept one compact option block immediately before the key hint.
  if (parsed.at(-1)!.line >= hint.index || hint.index - parsed.at(-1)!.line > 6) return undefined;
  for (let index = 1; index < parsed.length; index += 1) {
    if (parsed[index].line - parsed[index - 1].line > 3) return undefined;
  }
  const first = parsed[0].line;
  const prompt = [...nonEmpty].reverse().find(({ index, text }) => index < first
    && !/^Field\s+\d+\/\d+$/iu.test(text.trim())
    && !/^(?:Queued follow-up inputs|\?\s*\d+\s*questions?)$/iu.test(text.trim()))?.text.trim() ?? (language === "en" ? "The agent needs your selection" : "Agent 需要你选择");
  const multiple = /\bspace\b|多选|multiple|select all/iu.test(hint.text)
    || parsed.some((option) => option.selected)
    || parsed.some((option) => /[☐☑]/u.test(nonEmpty.find(({ index }) => index === option.line)?.text ?? ""));
  return {
    prompt: prompt.slice(0, 500),
    options: parsed.map(({ id, label, selected }) => ({ id, label, ...(selected ? { selected: true } : {}) })),
    highlightedIndex,
    multiple,
  };
}

/** Keys that transform the visible menu's selection into `selectedIds` and submit it. */
export function keysForChoice(menu: AgentChoiceMenu, selectedIds: readonly string[]): ChoiceKey[] | undefined {
  const desired = new Set(selectedIds);
  if (desired.size !== selectedIds.length || selectedIds.some((id) => !menu.options.some((option) => option.id === id))) return undefined;
  if ((!menu.multiple && desired.size !== 1) || (menu.multiple && desired.size < 1)) return undefined;
  let cursor = menu.highlightedIndex;
  const keys: ChoiceKey[] = [];
  const move = (target: number): void => {
    const key: ChoiceKey = target >= cursor ? "Down" : "Up";
    for (let index = 0; index < Math.abs(target - cursor); index += 1) keys.push(key);
    cursor = target;
  };
  if (!menu.multiple) {
    move(menu.options.findIndex((option) => desired.has(option.id)));
  } else {
    menu.options.forEach((option, index) => {
      if (Boolean(option.selected) === desired.has(option.id)) return;
      move(index);
      keys.push("Space");
    });
  }
  keys.push("Enter");
  return keys;
}

/**
 * True when the Agent waits on a one-time setup question (trusting the
 * folder, reviewing new hooks) or any other highlighted choice menu. Pasting
 * an instruction there would press Enter on the default choice for the user.
 */
export function showsSetupMenu(screen: string): "trust" | "hooks" | "menu" | undefined {
  // An open menu ends with its key hint ("enter continue · esc quit", "Enter to confirm · Esc to cancel");
  // the same words in an earlier answer above an empty prompt do not count.
  if (!/\benter\b[^\n]*·[^\n]*\besc\b/iu.test(tail(screen, 1))) return undefined;
  const bottom = tail(screen, 20);
  if (/Hooks need review|hooks are new or changed/iu.test(bottom)) return "hooks";
  if (/Trust this folder\?|Do you trust the files in this folder|Yes, I trust this folder|Folder access/iu.test(bottom)) return "trust";
  return "menu";
}

/** True when the bottom of the screen shows an Agent permission prompt that a key press would answer. */
/** The terminal Agent kind behind an execution's agent id; prompt and key rules exist only for these two. */
export function terminalAgent(agent: string | undefined): "codex" | "claude" | undefined {
  return agent === "codex" || agent === "claude" ? agent : undefined;
}

/**
 * A catalog Agent without Moshi hooks running in front of a terminal (Gemini, Goose, Cursor, …), by
 * its process name. It reports no turns, permission requests or idle state, and the screen rules
 * here are Claude Code's and Codex's, so a takeover could only paste and then wait for nothing.
 */
export function hooklessTerminalAgent(command: string | undefined): TerminalAgentSpec | undefined {
  const spec = catalogAgent(agentOfProcess(command));
  return spec && !terminalAgent(spec.id) ? spec : undefined;
}

/** Why a Bot does not take over a terminal running `spec`, and what it can do instead. */
export function hooklessTakeoverReason(target: string, spec: TerminalAgentSpec, language?: Language): string {
  if (language === "en") {
    return `Session "${target}" is running ${spec.label}. Moshi receives hooks only from Claude Code and Codex, so it cannot take over this terminal agent.`
      + (spec.acp ? ` Select ${spec.label} in the bot's settings to use a native ACP session.` : "")
      + " You can also work with the agent directly in the terminal.";
  }
  return `会话“${target}”里运行的是 ${spec.label}。它不向 Moshi 报告状态（Moshi 的钩子只认识 Claude Code 和 Codex），Bot 接管不了终端里的它。`
    + (spec.acp ? `可以在 Bot 设置里把 Agent 设为 ${spec.label}，Bot 会在它自己的原生会话（ACP）里干活；` : "")
    + "也可以直接在终端里用它。";
}

export function showsApprovalPrompt(screen: string, agent: "codex" | "claude" | undefined): boolean {
  const bottom = tail(screen, 15);
  const codex = /Yes, proceed|Would you like to (?:run|make|apply|allow|grant|send|proceed)|approve network access|needs your approval/iu.test(bottom)
    || screenApprovalDescription(screen) !== undefined;
  // Claude's own replies often say "Do you want to…"; require a choice list too.
  const claude = /Do you want to|Would you like to proceed|Enter plan mode/iu.test(bottom) && /^\s*(?:│\s*)?(?:❯\s*)?(?:1\.\s*)?Yes/imu.test(bottom);
  if (agent === "codex") return codex;
  if (agent === "claude") return claude;
  return codex || claude;
}

/** A numbered menu with one highlighted choice at the bottom of the screen: an Agent waiting for a pick. */
export function showsChoiceMenu(screen: string): boolean {
  const bottom = screen.replace(/\u001b\[[0-9;]*m/gu, "").split("\n").filter((line) => line.trim()).slice(-15);
  const option = /^\s*(?:[│▌]\s*)?(?:[›❯>]\s*)?\d+\.\s+\S/u;
  const highlighted = /^\s*(?:[│▌]\s*)?[›❯>]\s*\d+\.\s+\S/u;
  return bottom.some((line) => highlighted.test(line)) && bottom.filter((line) => option.test(line)).length >= 2;
}

/**
 * True while anything on screen still waits for an answer: a permission prompt, a choice menu
 * (Claude's questions too), or a footer such as "Enter to select · Esc to cancel". False means
 * a request the hooks still call open was answered or cancelled where no hook fires.
 */
export function showsAnyPrompt(screen: string, agent: "codex" | "claude" | undefined): boolean {
  if (showsApprovalPrompt(screen, agent) || showsChoiceMenu(screen) || screenApprovalDescription(screen) !== undefined
    || queuedFollowUpCount(screen) !== undefined) return true;
  return /enter to (?:select|confirm|submit|continue)|esc to cancel|\(y\/n\)|\[y\/n\]|press enter/iu.test(tail(screen, 20));
}

/** True while the Agent shows it is busy: Claude's, Codex's, or Antigravity's working/thinking indicators. */
export function agentLooksWorking(screen: string): boolean {
  return /esc to (?:interrupt|cancel|stop)|Working \(|Thinking…|Thinking\.\.\.|Generating…|Running\b.*[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]|[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s*(?:Thinking|Working|Running|Generating|Planning|Executing)/iu.test(tail(screen, 40));
}

/**
 * True when the Agent sits at its input prompt with nothing running: no
 * "esc to interrupt" line, and an input line at the bottom. Used to notice a
 * turn that ended without a hook (Codex request errors, Claude/Antigravity interrupted).
 */
export function agentLooksIdle(screen: string): boolean {
  // Claude draws its todo list between the spinner and the input box, so look well above the prompt.
  if (/esc to (?:interrupt|cancel|stop)|Working \(|Thinking…|Thinking\.\.\.|Generating…|\(esc\)|[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s*(?:Thinking|Working|Running|Generating|Planning|Executing)/iu.test(tail(screen, 40))) return false;
  // Codex may draw its input box while an asynchronous question is still open. Treating this as
  // idle would make Moshi paste another prompt into Codex's own follow-up queue.
  if (queuedFollowUpCount(screen) !== undefined) return false;
  // A highlighted numbered choice is a menu waiting for an answer, not an empty prompt.
  if (/^\s*(?:│\s*)?(?:›|❯)\s*\d+\./mu.test(tail(screen, 15))) return false;
  return /^\s*(?:›|❯)(?:[\s ]|$)/mu.test(tail(screen, 12));
}

/** Number of questions Codex keeps in its native follow-up queue, if that UI is visible. */
export function queuedFollowUpCount(screen: string): number | undefined {
  const bottom = tail(screen, 20);
  if (!/Queued follow-up inputs/iu.test(bottom)) return undefined;
  const count = /\?\s*(\d+)\s*questions?/iu.exec(bottom)?.[1];
  return Math.max(1, Number(count) || 1);
}

/**
 * Best-effort recovery for a Codex answer that is visible in the terminal even though its Stop
 * hook was lost. Only prose bullets after the final tool/status block are accepted; raw command
 * output is deliberately not returned as the assistant answer.
 */
export function recoveredReplyFromScreen(screen: string): string | undefined {
  const lines = screen.replace(SGR, "").replace(/\r/gu, "").split("\n");
  const blocks: Array<{ technical: boolean; text: string }> = [];
  for (let index = 0; index < lines.length; index += 1) {
    const start = /^\s*[•●]\s+(.+)$/u.exec(lines[index]);
    if (!start) continue;
    const body = [start[1].trimEnd()];
    let cursor = index + 1;
    while (cursor < lines.length && !/^\s*[•●]\s+/u.test(lines[cursor]) && !/^\s*[›❯]\s/u.test(lines[cursor])) {
      body.push(lines[cursor].trimEnd());
      cursor += 1;
    }
    const first = start[1].trim();
    const technical = /^(?:Ran|Read|Added|Edited|Deleted|Searched|Explored|Called|Used|Viewed|Opened|Working\b|Queued follow-up inputs\b|Waiting for\b|You have\b)/iu.test(first);
    blocks.push({ technical, text: body.join("\n").trim() });
    index = cursor - 1;
  }
  const after = blocks.slice(blocks.map((block) => block.technical).lastIndexOf(true) + 1)
    .filter((block) => !block.technical && block.text);
  return after.length ? after.map((block) => block.text).join("\n\n") : undefined;
}

export const approvalKeys: Record<"codex" | "claude", { approve: string; deny: string }> = {
  codex: { approve: "y", deny: "Escape" },
  claude: { approve: "1", deny: "Escape" },
};

/**
 * The key that answers "yes" to the prompt on screen, when Moshi knows it for
 * sure (verified prompts only). Other prompts are shown to the user but have
 * to be answered in the terminal. Esc always declines.
 */
export function approveKeyFor(screen: string, agent: "codex" | "claude" | undefined): string | undefined {
  const bottom = tail(screen, 15);
  if (screenApprovalDescription(screen) !== undefined) return "Enter";
  if (agent !== "claude" && /Yes, proceed \(y\)/u.test(bottom)) return approvalKeys.codex.approve;
  if (agent !== "codex" && /^\s*(?:│\s*)?(?:❯\s*)?1\.\s*Yes/mu.test(bottom)) return approvalKeys.claude.approve;
  return undefined;
}

/**
 * A Codex tool may open its own choice sheet after PreToolUse without emitting
 * PermissionRequest. Return a bounded description only for the verified
 * Allow/Cancel layout; ordinary numbered Agent output must never qualify.
 */
export function screenApprovalDescription(screen: string): string | undefined {
  const bottom = tail(screen, 20);
  if (!/^\s*(?:›|❯|>)\s*1\.\s*Allow\b/imu.test(bottom)
    || !/^\s*4\.\s*Cancel\b/imu.test(bottom)
    || !/enter to submit\s*\|\s*esc to cancel/iu.test(bottom)) return undefined;
  const question = bottom.split("\n").map((line) => line.trim())
    .find((line) => /^Allow\s+.+\s+to use\s+["“].+["”]\?$/iu.test(line));
  return question?.slice(0, 300);
}

/** One choice of a permission prompt and the key that picks it straight away. */
export interface PermissionOption { id: string; label: string; key: string; deny: boolean }

/**
 * Every choice under a verified permission prompt, as the Agent printed them: Claude's
 * "2. Yes, and always allow access to …" or Codex's "Yes, and don't ask again (a)". Claude
 * picks a choice with its number; Codex with the letter in brackets. A choice whose key Moshi
 * cannot tell is left out. Wrapped labels are joined back into one line.
 */
export function permissionOptions(screen: string, agent: "codex" | "claude" | undefined): PermissionOption[] | undefined {
  if (!showsApprovalPrompt(screen, agent) || screenApprovalDescription(screen) !== undefined) return undefined;
  const raw = screen.replace(SGR, "").replace(/\r/gu, "").split("\n").map((line) => line.trimEnd());
  const lines = raw.filter((line) => line.trim()).slice(-20);
  const width = Math.max(...raw.map((line) => line.length));
  const question = lines.map((line) => /Do you want to|Would you like to/iu.test(line)).lastIndexOf(true);
  if (question < 0) return undefined;
  const optionPattern = /^\s*(?:│\s*)?(?:[›❯>]\s*)?(\d+)\.\s+(.+?)\s*$/u;
  const found: Array<{ id: string; label: string; previous: string }> = [];
  let highlighted = false;
  for (const line of lines.slice(question + 1)) {
    if (/esc to cancel|tab to amend|enter to (?:select|confirm|submit)/iu.test(line)) break;
    const match = optionPattern.exec(line);
    if (match) { highlighted ||= /^\s*(?:│\s*)?[›❯>]/u.test(line); found.push({ id: match[1], label: match[2], previous: line }); continue; }
    const last = found.at(-1);
    if (!last) continue;
    // A continuation of the choice above: Claude breaks long words at the edge with no space.
    last.label += (last.previous.length >= width - 1 ? "" : " ") + line.trim();
    last.previous = line;
  }
  // A live menu has its cursor on one row; a numbered list in an answer does not.
  if (!highlighted || found.length < 2 || found.length > 8 || found.some((option, index) => option.id !== String(index + 1))) return undefined;
  const options = found.flatMap(({ id, label }) => {
    const shortcut = /\s*\(([a-z]|esc)\)$/iu.exec(label);
    const text = (shortcut ? label.slice(0, shortcut.index) : label).trim().slice(0, 300);
    const key = agent === "claude" ? id : shortcut && shortcut[1].toLowerCase() !== "esc" ? shortcut[1] : undefined;
    const deny = /^No\b/iu.test(text) || shortcut?.[1].toLowerCase() === "esc";
    return key || deny ? [{ id, label: text, key: key ?? "Escape", deny }] : [];
  });
  return options.length >= 2 ? options : undefined;
}

/** One of Claude's AskUserQuestion questions, from its PermissionRequest payload. */
export interface AgentQuestion { question: string; header: string; multiSelect: boolean; options: Array<{ label: string; description: string }> }

export function agentQuestions(input: unknown): AgentQuestion[] | undefined {
  const questions = (input as { questions?: unknown } | undefined)?.questions;
  if (!Array.isArray(questions) || questions.length < 1 || questions.length > 4) return undefined;
  const parsed = questions.map((value): AgentQuestion | undefined => {
    const q = value as Record<string, unknown>;
    if (typeof q?.question !== "string" || !q.question.trim() || !Array.isArray(q.options) || q.options.length < 2 || q.options.length > 6) return undefined;
    const options = q.options.map((o) => ({ label: typeof o?.label === "string" ? o.label.trim() : "", description: typeof o?.description === "string" ? o.description.slice(0, 300) : "" }));
    if (options.some((o) => !o.label) || new Set(options.map((o) => o.label)).size !== options.length) return undefined;
    return { question: q.question.trim().slice(0, 500), header: typeof q.header === "string" ? q.header.slice(0, 60) : "", multiSelect: q.multiSelect === true, options };
  });
  return parsed.every(Boolean) ? parsed as AgentQuestion[] : undefined;
}

/** Normalizes Antigravity `ask_question` (or Claude/Codex question) tool arguments for display. */
export function parseAntigravityQuestions(input: unknown): AgentQuestion[] | undefined {
  const questions = (input as { questions?: unknown } | undefined)?.questions;
  if (!Array.isArray(questions) || questions.length < 1 || questions.length > 6) return undefined;
  const parsed = questions.map((value): AgentQuestion | undefined => {
    const q = value as Record<string, unknown>;
    if (typeof q?.question !== "string" || !q.question.trim() || !Array.isArray(q.options) || q.options.length < 2 || q.options.length > 12) return undefined;
    const options = q.options.map((o) => {
      if (typeof o === "string") return { label: o.trim().slice(0, 300), description: "" };
      const obj = o as Record<string, unknown> | null;
      return {
        label: typeof obj?.label === "string" ? obj.label.trim().slice(0, 300) : "",
        description: typeof obj?.description === "string" ? obj.description.slice(0, 300) : "",
      };
    });
    if (options.some((o) => !o.label) || new Set(options.map((o) => o.label)).size !== options.length) return undefined;
    const multiSelect = q.is_multi_select === true || q.multiSelect === true;
    return {
      question: q.question.trim().slice(0, 500),
      header: typeof q.header === "string" ? q.header.slice(0, 60) : "",
      multiSelect,
      options,
    };
  });
  return parsed.every(Boolean) ? parsed as AgentQuestion[] : undefined;
}

/**
 * The number keys of a question's choices, when the bottom of the screen shows exactly that
 * question waiting for a pick ("Enter to select"). A label the terminal wrapped matches by its
 * start. Returns undefined when any choice cannot be found.
 */
export function questionKeys(screen: string, question: AgentQuestion): Map<string, { key: string; checked: boolean }> | undefined {
  const lines = screen.replace(SGR, "").replace(/\r/gu, "").split("\n").map((line) => line.trim()).filter(Boolean).slice(-30);
  if (!/enter to select/iu.test(lines.at(-1) ?? "")) return undefined;
  const at = lines.lastIndexOf(question.question);
  if (at < 0) return undefined;
  const rows = lines.slice(at + 1).flatMap((line) => {
    const match = /^(?:[›❯>]\s*)?(\d)\.\s+(?:\[([ ✔✓x])\]\s*)?(.+)$/u.exec(line);
    return match ? [{ key: match[1], checked: Boolean(match[2]?.trim()), label: match[3].trim() }] : [];
  });
  const keys = new Map<string, { key: string; checked: boolean }>();
  for (const option of question.options) {
    const row = rows.find((r) => r.label === option.label || (r.label.length >= 8 && option.label.startsWith(r.label)));
    if (!row) return undefined;
    keys.set(option.label, { key: row.key, checked: row.checked });
  }
  return keys;
}

/** The key of "Submit answers" when Claude shows its review of the answers. */
export function submitAnswersKey(screen: string): string | undefined {
  const bottom = tail(screen, 30);
  // A short pane may cut "Ready to submit your answers?"; the review heading is always there.
  if (!/Review your answers|Ready to submit your answers\?/iu.test(bottom)) return undefined;
  return /^\s*(?:[›❯>]\s*)?(\d)\.\s+Submit answers\s*$/mu.exec(bottom)?.[1];
}
