import type { Language } from "../../shared/contracts";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { readOnlyCommandVerdict } from "./read-only";
import { classifyRisk, pathsOutside } from "./risk";

/**
 * Auto mode as Claude Code runs it, for Agents that have no auto mode of their own (Codex, ACP,
 * hosted tmux sessions). A Claude Agent started by Moshi uses Claude Code's own auto mode instead.
 */

/** 3 refusals in a row or 20 in a session hand the next request to the user, as in Claude Code. */
export const AUTO_CONSECUTIVE_LIMIT = 3;
export const AUTO_TOTAL_LIMIT = 20;

const readTools = new Set(["Read", "Grep", "Glob", "LS", "NotebookRead", "read", "search"]);
const editTools = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit", "edit"]);
// Claude Code's protected paths: a write here is never approved without the classifier.
const protectedDirectories = new Set([".git", ".vscode", ".idea", ".husky", ".devcontainer", ".claude"]);
const protectedFiles = new Set([".gitconfig", ".gitmodules", ".bashrc", ".bash_profile", ".zshrc", ".zprofile", ".profile", ".npmrc", ".mcp.json", ".claude.json"]);

export function autoModePaths(input: Record<string, unknown> | undefined): string[] {
  if (!input) return [];
  const direct = ["file_path", "notebook_path", "path"].map((key) => input[key]).filter((value): value is string => typeof value === "string" && value !== "");
  // ACP tool calls list what they touch under `locations`.
  const located = Array.isArray(input.locations) ? input.locations.map((location: any) => location?.path).filter((value): value is string => typeof value === "string") : [];
  return [...direct, ...located];
}

function inside(path: string, cwd: string): boolean {
  const from = relative(resolve(cwd), resolve(cwd, path));
  return from === "" || (!from.startsWith("..") && !isAbsolute(from));
}

function protectedPath(path: string, cwd: string): boolean {
  const parts = relative(resolve(cwd), resolve(cwd, path)).split(/[\\/]/u);
  // `.claude/worktrees/` is Claude Code's own exception.
  if (parts[0] === ".claude" && parts[1] === "worktrees") return false;
  return parts.slice(0, -1).some((part) => protectedDirectories.has(part)) || protectedDirectories.has(parts[0]) || protectedFiles.has(basename(path));
}

export function isPathInsideWorkspace(path: string, cwd: string): boolean {
  return inside(path, cwd);
}

/**
 * The steps before the classifier: reads, read-only commands and edits inside the working directory
 * pass. The classifier checks other actions, including out-of-scope reads and protected writes.
 */
export function autoModeShortcut(
  tool: string | undefined,
  input: Record<string, unknown> | undefined,
  cwd: string,
  shellCommand?: string,
  options?: { requestCwd?: string; hasExtraPermissions?: boolean },
): "allow" | "classify" {
  if (options?.hasExtraPermissions) return "classify";
  if (options?.requestCwd && !inside(options.requestCwd, cwd)) return "classify";
  const effectiveCwd = options?.requestCwd ?? cwd;
  if (shellCommand !== undefined) {
    const command = unwrapShell(shellCommand);
    if (!isAutoReadOnlyCommand(command)) return "classify";
    // The general risk policy tolerates /tmp. Auto still checks the user's scope there.
    const outside = (text: string) => pathsOutside(text, effectiveCwd, { allowTemp: false }) || pathsOutside(text, cwd, { allowTemp: false });
    if (outside(command)) {
      // Codex reads its own memory when it starts on a task; the user allows that read (2026-10-29).
      const withoutMemory = withoutCodexMemory(command, effectiveCwd);
      if (withoutMemory !== command && !outside(withoutMemory) && classifyRisk(withoutMemory, effectiveCwd) === "low") return "allow";
      // Listing names upward (`find .. -name AGENTS.md`); the user allows that too (2026-10-29).
      const withoutFindRoots = withoutAncestorFindRoots(command, effectiveCwd);
      return withoutFindRoots !== undefined && !outside(withoutFindRoots) && classifyRisk(withoutFindRoots, effectiveCwd) === "low" ? "allow" : "classify";
    }
    // Read-only by its words but reaching the network (gh, curl -I) is the classifier's call.
    return classifyRisk(command, effectiveCwd) === "low" ? "allow" : "classify";
  }
  if (!tool) return "classify";
  const touched = autoModePaths(input);
  if (readTools.has(tool)) {
    // A search can default to cwd. A file read needs a known path to qualify for the shortcut.
    if (!touched.length && (tool === "Read" || tool === "read" || tool === "NotebookRead")) return "classify";
    const allowed = touched.every((path) => {
      if (path.startsWith("~")) return path.startsWith("~/") && inside(resolve(homedir(), path.slice(2)), codexMemoryDirectory());
      return inside(path, cwd) || inside(resolve(cwd, path), codexMemoryDirectory());
    });
    return allowed ? "allow" : "classify";
  }
  if (editTools.has(tool) && touched.length) return touched.every((path) => inside(path, cwd) && !protectedPath(path, cwd)) ? "allow" : "classify";
  return "classify";
}

/** Where Codex keeps its own memory: `$CODEX_HOME/memories`, by default `~/.codex/memories`. */
export function codexMemoryDirectory(): string {
  return join(process.env.CODEX_HOME || join(homedir(), ".codex"), "memories");
}

/**
 * The command with every path into Codex's memory directory moved into the working directory, so
 * the usual outside-the-directory check sees whether anything else outside is read. A path that
 * climbs out of the memory directory (`memories/../config.toml`) still counts as outside.
 */
function withoutCodexMemory(command: string, cwd: string): string {
  const memory = codexMemoryDirectory();
  const spellings = [memory, ...(memory === join(homedir(), ".codex", "memories") ? ["~/.codex/memories", "$HOME/.codex/memories", "${HOME}/.codex/memories"] : [])];
  let result = command;
  for (const spelling of spellings) {
    const escaped = spelling.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    result = result.replace(new RegExp(`${escaped}(?=/|$|[\\s'";|&)<>])`, "gu"), resolve(cwd));
  }
  return result;
}

/**
 * For a `find` (optionally piped on) whose starting points are the working directory or up to two
 * directories above it, never the home directory or anything above that, the command with those
 * starting points moved into the working directory; undefined for any other command. Only names are
 * listed: `-exec`, `-delete` and the like are not read-only and never reach this check.
 */
function withoutAncestorFindRoots(command: string, cwd: string): string | undefined {
  const [first, ...rest] = command.split("|");
  const words = first.trim().split(/\s+/u);
  if (words[0] !== "find") return undefined;
  let end = 1;
  while (end < words.length && !/^[-(!]/u.test(words[end])) end += 1;
  const roots = words.slice(1, end).map((word) => word.replace(/^(['"])(.*)\1$/u, "$2"));
  const here = resolve(cwd);
  const home = homedir();
  const above = (path: string): boolean => {
    const target = resolve(here, path);
    if (target === here) return true;
    const levels = relative(target, here).split("/").length;
    const homeOrAbove = target === home || home.startsWith(target === "/" ? "/" : `${target}/`);
    return here.startsWith(`${target}/`) && levels <= 2 && !homeOrAbove;
  };
  // `~`, `$HOME` and globs are expanded by the shell, so only plain paths count as starting points.
  if (roots.length === 0 || !roots.every((root) => !/[~$*?`{]/u.test(root) && root !== "/" && above(root))) return undefined;
  return [["find", here, ...words.slice(end)].join(" "), ...rest].join("|");
}

/**
 * Auto shortcut allows simple sequences of read-only commands separated by `\n`, `;`, `&&`, or `||`
 * (e.g. Codex bundling `pwd\nrg --files ...` or multiple `sed -n` reads) when every subcommand
 * independently satisfies `readOnlyCommandVerdict`. Anything containing shell expansions, subshells,
 * control structures, or unbalanced quotes fails closed to the classifier.
 */
function isAutoReadOnlyCommand(command: string): boolean {
  if (readOnlyCommandVerdict(command).allowed) return true;
  const parts = splitTopLevelCommands(command);
  if (!parts || parts.length === 0) return false;
  return parts.every((part) => readOnlyCommandVerdict(part).allowed);
}

function splitTopLevelCommands(text: string): string[] | undefined {
  const parts: string[] = [];
  let current = "";
  let quote: "" | "'" | '"' = "";
  let expectingNext = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (quote === "'") {
      current += ch;
      if (ch === "'") quote = "";
      continue;
    }
    if (quote === '"') {
      current += ch;
      if (ch === "\\" && next !== undefined) {
        current += next;
        i += 1;
        continue;
      }
      if (ch === '"') quote = "";
      continue;
    }
    if (ch === "\\" && next !== undefined) {
      current += ch + next;
      expectingNext = false;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      expectingNext = false;
      continue;
    }
    if (ch === "(" || ch === ")" || ch === "`" || ch === "$") return undefined;
    if (ch === ";") {
      const trimmed = current.trim();
      if (!trimmed) return undefined;
      parts.push(trimmed);
      current = "";
      expectingNext = false;
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      if (expectingNext && !current.trim()) return undefined;
      const trimmed = current.trim();
      if (trimmed) parts.push(trimmed);
      current = "";
      expectingNext = false;
      continue;
    }
    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
      const trimmed = current.trim();
      if (!trimmed) return undefined;
      parts.push(trimmed);
      current = "";
      expectingNext = true;
      i += 1;
      continue;
    }
    if (!/\s/u.test(ch)) expectingNext = false;
    current += ch;
  }
  if (quote || expectingNext) return undefined;
  const tail = current.trim();
  if (tail) parts.push(tail);
  return parts.length ? parts : undefined;
}

/**
 * Unwraps `/bin/zsh -lc <single-shell-word>` (including Codex's shlex-concatenated single/double
 * quotes and POSIX double-quote escapes like `\.` or `\"`). Refuses to unwrap if the outer shell
 * would perform parameter/command expansion (`$var`, `$(...)`, backticks) so expansions are never
 * hidden from risk checks.
 */
export function unwrapShell(command: string): string {
  // Only unwrap verified standard POSIX shell binaries, never arbitrary custom paths.
  const match = /^\s*(?:(?:\/usr)?\/bin\/)?(?:ba|z)?sh\s+-l?c\s+(.+?)\s*$/su.exec(command);
  if (!match) return command;
  const unwrapped = parseSingleShellWord(match[1]);
  return unwrapped !== undefined ? unwrapped : command;
}

function parseSingleShellWord(body: string): string | undefined {
  if (!body) return undefined;
  let value = "";
  let i = 0;
  while (i < body.length) {
    const ch = body[i]!;
    if (ch === "'") {
      const end = body.indexOf("'", i + 1);
      if (end < 0) return undefined;
      value += body.slice(i + 1, end);
      i = end + 1;
      continue;
    }
    if (ch === '"') {
      i += 1;
      let closed = false;
      while (i < body.length) {
        const c = body[i]!;
        if (c === '"') {
          i += 1;
          closed = true;
          break;
        }
        if (c === "\\") {
          const next = body[i + 1];
          if (next === undefined) return undefined;
          // In POSIX double quotes, `\` escapes `"`, `\`, `$`, `` ` ``, and newline; any other `\x` stays literal.
          if (next === "\n") {
            i += 2;
            continue;
          }
          if (next === '"' || next === "\\" || next === "$" || next === "`") {
            value += next;
          } else {
            value += `\\${next}`;
          }
          i += 2;
          continue;
        }
        if (c === "`") return undefined;
        // Unescaped `$` in double quotes expands variables/commands unless followed by `"`, `|`, `)`, or whitespace.
        if (c === "$" && !(i + 1 < body.length && /^["|)\s]$/u.test(body[i + 1]!))) return undefined;
        value += c;
        i += 1;
      }
      if (!closed) return undefined;
      continue;
    }
    if (ch === "\\") {
      const next = body[i + 1];
      if (next === undefined) return undefined;
      if (next !== "\n") value += next;
      i += 2;
      continue;
    }
    // Unquoted whitespace or shell metacharacters mean this is not a single shell word.
    if (/[\s$`;&|<>()]/u.test(ch)) return undefined;
    value += ch;
    i += 1;
  }
  return value;
}

/** Commands that could throw away uncommitted work; Claude Code shows the classifier `git status` first. */
export function discardsWork(shellCommand: string): boolean {
  const command = unwrapShell(shellCommand);
  return /\bgit\s+(?:reset\s+--hard|checkout\s+(?:--\s|\.(?:\s|$))|clean\s+-\w*f|stash\s+(?:drop|clear)|restore\b)|\brm\s+(?:-\w*[rR]\w*|--recursive)\b/u.test(command);
}

export function gitStatus(cwd: string): Promise<string | undefined> {
  return new Promise((resolveStatus) => {
    execFile("git", ["-c", "status.showUntrackedFiles=all", "status", "--short"], { cwd, timeout: 10_000 }, (error, stdout) => resolveStatus(error ? undefined : stdout.trim()));
  });
}

/** The working directory's CLAUDE.md and the user's own, which Claude Code's classifier also reads. */
export async function claudeMd(cwd: string, language?: Language): Promise<string | undefined> {
  const read = (path: string) => readFile(path, "utf8").catch(() => "");
  const [project, user] = await Promise.all([read(join(cwd, "CLAUDE.md")), read(join(homedir(), ".claude", "CLAUDE.md"))]);
  const text = [user && `${language === "en" ? "(User CLAUDE.md)" : "（用户的 CLAUDE.md）"}\n${user}`, project && `${language === "en" ? "(Project CLAUDE.md)" : "（项目的 CLAUDE.md）"}\n${project}`].filter(Boolean).join("\n\n");
  return text || undefined;
}
