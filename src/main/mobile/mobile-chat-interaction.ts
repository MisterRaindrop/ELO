import { createHash } from "node:crypto";
import type {
  ChatApprovalDiff, ChatDecision, ChatInteraction, ChatPermissionInteraction, ChatQuestion,
} from "../../shared/chat-interaction";
import type { MobileSessionPrompt } from "./mobile-session-chat";

type OpenPrompt = Extract<MobileSessionPrompt, { open: true }>;
type Fields = Record<string, unknown>;
const object = (value: unknown): Fields => value && typeof value === "object" && !Array.isArray(value) ? value as Fields : {};
const string = (value: unknown) => typeof value === "string" ? value : undefined;
const invalid = () => new Error("回答无效或需要在终端中选择，未发送按键。");
const recommended = (label: string) => /(?:\(Recommended\)|\[Recommended\]|（推荐）)/iu.test(label) || undefined;

function approvalPreview(tool: string, raw: string): Partial<ChatPermissionInteraction> {
  let input: Fields = {};
  try { input = object(JSON.parse(raw)); } catch { /* Plain shell command or patch. */ }
  const mcp = /^mcp__(.+?)__(.+)$/u.exec(tool);
  if (mcp || tool === "mcpToolCall") return {
    category: "mcpTool", mcpServer: mcp?.[1] ?? string(input.server), mcpTool: mcp?.[2] ?? string(input.tool ?? input.name),
  };
  if (/^(?:bash|bashoutput|shell|local_shell|exec_command|exec|commandExecution|execute|run_command|write_stdin|终端)$/iu.test(tool)) {
    const command = input.command ?? input.cmd ?? input.CommandLine;
    const display = Array.isArray(command) && command.every((part) => typeof part === "string")
      ? command.join(" ") : string(command) ?? raw;
    return { category: "command", ...(display ? { command: {
      display, cwd: string(input.cwd ?? input.workdir ?? input.Cwd),
      reason: string(input.reason ?? input.justification ?? input.description ?? input.Description),
    } } : {}) };
  }
  const patch = string(input.patch ?? input.unifiedDiff ?? (tool === "apply_patch" ? input.input ?? raw : undefined));
  const path = string(input.file_path ?? input.filePath ?? input.path ?? input.Path ?? input.TargetFile ?? input.notebook_path);
  if (patch) {
    const sections = patch.split(/(?=^\*\*\* (?:Update|Add|Delete) File: |^diff --git )/gmu);
    const diffs = sections.flatMap((section): ChatApprovalDiff[] => {
      const match = /^\*\*\* (Update|Add|Delete) File: (.+)$/mu.exec(section);
      const file = match?.[2] ?? /^diff --git a\/.+? b\/(.+)$/mu.exec(section)?.[1];
      if (!file) return [];
      return [{ path: file, kind: match?.[1] === "Add" ? "create" : match?.[1] === "Delete" ? "delete" : "modify", unifiedDiff: section }];
    });
    return { category: "fileChange", diffs: diffs.length ? diffs : [{ path: path ?? /^\+\+\+ (?:b\/)?(.+)$/mu.exec(patch)?.[1] ?? "", unifiedDiff: patch }] };
  }
  if (/^(?:edit|multiedit|notebookedit|edit_file|(?:multi_)?replace_file_content|write|write_file|write_to_file|filechange|delete|move|apply_patch)$/iu.test(tool)) {
    if (!path) return { category: "fileChange" };
    const edits = input.edits ?? input.ReplacementChunks;
    const diffs = (Array.isArray(edits) ? edits.map(object) : [input]).map((edit): ChatApprovalDiff => ({
      path, kind: tool === "delete" ? "delete" : tool === "move" ? "rename"
        : /^write/iu.test(tool) && input.file_exists === false ? "create" : "modify",
      newPath: string(edit.newPath ?? edit.new_path),
      oldText: string(edit.old_string ?? edit.old_str ?? edit.TargetContent),
      newText: string(edit.new_string ?? edit.new_str ?? edit.ReplacementContent ?? edit.content ?? edit.CodeContent ?? edit.new_source),
    }));
    return { category: "fileChange", diffs };
  }
  return { category: "generic" };
}

// Permission sequences can outlive a screen redraw. Bind extra grants to the
// exact label shown to the phone, even when the terminal reuses a shortcut.
function grantId(option: { id: string; label: string }): string {
  return "option:" + option.id + ":" + createHash("sha256").update(option.label).digest("hex").slice(0, 16);
}

function decisions(prompt: OpenPrompt): ChatDecision[] {
  const options = prompt.options ?? [];
  const first = options.find((option) => option.id === "1" && !option.deny);
  const extra = options.filter((option) => !option.deny && option.id !== "1");
  return [
    { id: "approve", label: first?.label ?? "Allow", effect: "allow", scope: "once", comment: "none" },
    ...extra.map((option): ChatDecision => ({
      id: grantId(option), label: option.label, effect: "allow", comment: "none",
      scope: /session|会话/iu.test(option.label) ? "session"
        : /always|persist|don't ask again|永久|始终|不再询问/iu.test(option.label) ? "persistent" : undefined,
    })),
    { id: "deny", label: options.find((option) => option.deny)?.label ?? "Deny", effect: "deny", comment: "none" },
  ];
}

export function mobileInteraction(prompt: OpenPrompt): ChatInteraction {
  const title = prompt.title || prompt.tool || prompt.questions?.[0]?.question || prompt.prompt || "Agent";
  const detail = prompt.input || prompt.prompt || prompt.screen;
  const base = {
    id: prompt.id, revision: 1, title, ...(detail ? { detail } : {}),
    source: { agent: prompt.agent || "agent", transport: "terminal" as const },
  };
  if (!prompt.canAnswer && !prompt.questions?.length && !prompt.options?.length) {
    return { ...base, kind: "handoff", target: "terminal", reason: prompt.screen || detail || title };
  }
  if (prompt.kind === "question") {
    const questions: ChatQuestion[] = prompt.questions?.length ? prompt.questions.map((question, index): ChatQuestion => ({
      id: "q-" + index, header: question.header || undefined, question: question.question,
      options: question.options.map((option, at) => ({
        id: "option-" + at, label: option.label, description: option.description || undefined,
        recommended: recommended(option.label),
      })),
      selection: !question.options.length ? "text" : question.multiSelect ? "multiple" : "single",
      allowOther: false, isSecret: false, required: true,
    })) : [{
      id: prompt.id, question: title,
      options: (prompt.options ?? []).map(({ id, label }) => ({ id, label, recommended: recommended(label) })),
      selection: !prompt.options?.length ? "text" : prompt.multiple ? "multiple" : "single",
      allowOther: false, isSecret: false, required: true,
    }];
    return { ...base, kind: "question", questions, submission: "batch", canSkip: false };
  }
  return {
    ...base, kind: "permission", ...approvalPreview(prompt.tool ?? "", prompt.input ?? ""),
    ...(prompt.input?.endsWith("…") ? { truncated: true } : {}),
    decisions: decisions(prompt), allowApproveShortcut: false,
  };
}

/** Translate a Dock answer only into actions the terminal already verifies.
 * Free text can identify a displayed choice, never become arbitrary keystrokes. */
export function terminalAnswer(prompt: OpenPrompt, interaction: ChatInteraction, input: Fields): Fields {
  const answer = object(input.structured);
  const text = string(input.text)?.trim();
  if (input.text !== undefined && (typeof input.text !== "string" || input.text.length > 32_768)) throw invalid();
  if (input.structured === undefined) {
    if (!text) return input;
    if (interaction.kind !== "question" || interaction.questions.length !== 1) throw invalid();
    const question = interaction.questions[0];
    const matches = question.options.filter((option) => option.label === text);
    if (matches.length !== 1) throw invalid();
    return prompt.questions ? { answers: [[text]] } : { optionIds: [matches[0].id] };
  }
  if (interaction.kind === "permission" && answer.kind === "permission") {
    const decision = interaction.decisions.find((item) => item.id === answer.decisionId);
    if (!decision || answer.comment) throw invalid();
    if (decision.id === "approve" || decision.id === "deny") return { optionIds: [decision.id] };
    const option = prompt.options?.find((item) => !item.deny && grantId(item) === decision.id);
    if (!option) throw invalid();
    return { approve: true, option: option.id, label: option.label };
  }
  if (interaction.kind !== "question" || answer.kind !== "question" ||
      (answer.action !== undefined && answer.action !== "accept") || !Array.isArray(answer.answers)
      || answer.answers.length !== interaction.questions.length) throw invalid();
  const answers = answer.answers.map(object);
  const selected = interaction.questions.map((question) => {
    const item = answers.find((entry) => entry.questionId === question.id);
    if (!item || item.skipped || item.otherText || !Array.isArray(item.optionIds) || !item.optionIds.length
      || item.optionIds.length > question.options.length || new Set(item.optionIds).size !== item.optionIds.length
      || (question.selection === "single" && item.optionIds.length !== 1)) throw invalid();
    return item.optionIds.map((id) => {
      const option = question.options.find((entry) => entry.id === id);
      if (!option) throw invalid();
      return option;
    });
  });
  return prompt.questions ? { answers: selected.map((choices) => choices.map((option) => option.label)) }
    : { optionIds: selected[0].map((option) => option.id) };
}
