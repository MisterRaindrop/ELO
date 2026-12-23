/*
 * Adapted from Orca (https://github.com/stablyai/orca) 0f25432f:
 * src/shared/source-control/ai/generation/commit-message-prompt.ts (tokenizeCustomCommandTemplate,
 * planCustomCommand) and src/shared/shell/launch/command-environment.ts (leading VAR=value words).
 * The template is only grouped into words, never given to a shell: no variables, substitutions,
 * globs or home paths are expanded, so what the user typed is the exact argv that runs.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */

export const CUSTOM_PROMPT_PLACEHOLDER = "{prompt}";

export type TokenizeCustomCommandResult = { ok: true; tokens: string[] } | { ok: false; error: string };

/** Group POSIX-style quotes and backslash escapes into words. */
export function tokenizeCustomCommandTemplate(template: string): TokenizeCustomCommandResult {
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "\"" | "'" | null = null;
  let index = 0;
  while (index < template.length) {
    const ch = template[index];
    if (quote) {
      if (ch === "\\" && quote === "\"" && index + 1 < template.length) {
        current += template[index + 1];
        index += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
        index++;
        // Adjacent quoted/unquoted pieces form one token (a"b"c becomes abc).
        inToken = true;
        continue;
      }
      current += ch;
      index++;
      continue;
    }
    if (ch === "\"" || ch === "'") {
      quote = ch;
      inToken = true;
      index++;
      continue;
    }
    if (ch === "\\" && index + 1 < template.length) {
      current += template[index + 1];
      inToken = true;
      index += 2;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      index++;
      continue;
    }
    current += ch;
    inToken = true;
    index++;
  }
  if (quote) return { ok: false, error: "unclosed-quote" };
  if (inToken) tokens.push(current);
  return { ok: true, tokens };
}

export type CustomCommandPlan =
  | { ok: true; binary: string; args: string[]; env: Record<string, string>; stdinPayload: string | null }
  | { ok: false; error: "unclosed-quote" | "empty" | "no-binary" | "prompt-to-interpreter" };

// Programs that run their arguments as code. The prompt carries the diff, which is not the user's
// to vouch for (a branch under review, a vendored file): as an argument of one of these, a `$(…)`
// in a staged file would run on the host. They may still read the prompt on stdin.
const INTERPRETERS = /^(?:sh|bash|zsh|dash|ksh|mksh|ash|fish|csh|tcsh|busybox|python[0-9.]*|pypy[0-9.]*|node|nodejs|deno|bun|perl[0-9.]*|ruby|php|lua[0-9.]*|tclsh|osascript|pwsh|powershell|awk|gawk|mawk|nawk|eval|xargs|ssh|su|sudo|doas)$/u;
// Programs that run the next word as the command; the interpreter may hide behind them.
const LAUNCHERS = /^(?:env|command|exec|nice|nohup|timeout|stdbuf|time|caffeinate|unbuffer)$/u;

function basename(path: string): string {
  return path.split("/").at(-1) ?? path;
}

/** Whether the command (or what a launcher like env starts) is a shell or another interpreter. */
function runsInterpreter(words: readonly string[]): boolean {
  for (const word of words) {
    const name = basename(word);
    if (INTERPRETERS.test(name)) return true;
    // Options and assignments of a launcher, and a launcher itself, lead to the real command.
    if (LAUNCHERS.test(name) || word.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/u.test(word) || /^\d+[smhd]?$/u.test(word)) continue;
    return false;
  }
  return false;
}

/**
 * The prompt goes in as one argv value wherever `{prompt}` appears (quoted or not); without the
 * placeholder it goes to the command's stdin.
 */
export function planCustomCommand(template: string, prompt: string): CustomCommandPlan {
  const tokenized = tokenizeCustomCommandTemplate(template);
  if (!tokenized.ok) return { ok: false, error: "unclosed-quote" };
  if (tokenized.tokens.length === 0) return { ok: false, error: "empty" };
  const env: Record<string, string> = {};
  let start = 0;
  for (const token of tokenized.tokens) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) break;
    const equals = token.indexOf("=");
    env[token.slice(0, equals)] = token.slice(equals + 1);
    start++;
  }
  const [binary, ...rest] = tokenized.tokens.slice(start);
  if (!binary) return { ok: false, error: "no-binary" };
  const usesPlaceholder = [binary, ...rest].some((token) => token.includes(CUSTOM_PROMPT_PLACEHOLDER));
  if (!usesPlaceholder) return { ok: true, binary, args: rest, env, stdinPayload: prompt };
  if (runsInterpreter([binary, ...rest])) return { ok: false, error: "prompt-to-interpreter" };
  const substitute = (token: string): string => token.split(CUSTOM_PROMPT_PLACEHOLDER).join(prompt);
  return { ok: true, binary: substitute(binary), args: rest.map(substitute), env, stdinPayload: null };
}

/** Whether the template passes the prompt as an argument (and so must fit a command line). */
export function customCommandUsesPlaceholder(template: string): boolean {
  return template.includes(CUSTOM_PROMPT_PLACEHOLDER);
}
