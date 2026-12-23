import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const require = createRequire(import.meta.url);
const pathPattern = /^[a-z0-9_@.+/-]+$/i;
const isTest = /\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const forbidden = /^(?:\.github\/|package(?:-lock)?\.json$|vitest[^/]*\.config\.ts$|tests\/nightly\/severity\.yml$|scripts\/autotest\/|tests\/fixtures\/db\/)|(?:^|\/)__snapshots__(?:\/|$)/i;
const disabledTest = /(?:\.\s*|\[\s*['"`])(?:skip(?:If)?|only|todo|fails)\b|\bskipIf\b|\btestTimeout\b|--retry/;
const emptyCatch = /\bcatch\s*(?:\([^{}]*\)\s*)?\{\s*;*\s*\}/g;

export function validRepoPath(path) {
  return typeof path === "string" && path === path.trim() && pathPattern.test(path) &&
    path.split("/").every((part) => part !== "" && part !== "." && part !== ".." && part.toLowerCase() !== ".git");
}

function readHeader(line, prefix, side) {
  if (!line?.startsWith(prefix)) throw new Error("Missing unified diff file header");
  const value = line.slice(prefix.length);
  if (value === "/dev/null") return null;
  const path = value.startsWith(side) ? value.slice(side.length) : value;
  if (!validRepoPath(path)) throw new Error("Unsupported diff path");
  return path;
}

// Parse hunk counts before interpreting any line as a file boundary.
export function parseDiff(diff) {
  if (typeof diff !== "string" || !diff || diff.includes("\0")) throw new Error("Expected a nonempty text patch");
  const lines = diff.replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  const files = [];
  const paths = new Set();
  let cursor = 0;
  while (cursor < lines.length) {
    const header = /^diff --git a\/([^ ]+) b\/([^ ]+)$/.exec(lines[cursor]);
    let mode;
    if (header) {
      cursor += 1;
      if (/^(?:new file|deleted file) mode 100644$/.test(lines[cursor])) mode = lines[cursor++];
      if (/^index [\da-f]+\.\.[\da-f]+(?: 100644)?$/.test(lines[cursor])) cursor += 1;
    }
    const before = readHeader(lines[cursor++], "--- ", "a/");
    const after = readHeader(lines[cursor++], "+++ ", "b/");
    const path = after ?? before;
    if (!path || (before && after && before !== after) || paths.has(path.toLowerCase()) ||
        (header && (header[1] !== path || header[2] !== path)) ||
        (mode && (mode.startsWith("new") ? before !== null : after !== null)) ||
        (header && (!before || !after) && !mode)) {
      throw new Error("Inconsistent files, rename, or duplicate path in patch");
    }
    paths.add(path.toLowerCase());
    const hunks = [];
    while (lines[cursor]?.startsWith("@@ ")) {
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/.exec(lines[cursor++]);
      if (!match) throw new Error("Invalid hunk header");
      let oldLines = Number(match[2] ?? 1);
      let newLines = Number(match[4] ?? 1);
      const hunk = [];
      while (oldLines > 0 || newLines > 0) {
        const line = lines[cursor++];
        if (!/^[ +\-]/.test(line ?? "")) throw new Error("Invalid hunk length or body");
        if (line[0] !== "+") oldLines -= 1;
        if (line[0] !== "-") newLines -= 1;
        if (oldLines < 0 || newLines < 0) throw new Error("Invalid hunk line count");
        hunk.push(line);
        if (lines[cursor] === "\\ No newline at end of file") cursor += 1;
      }
      hunks.push(hunk);
    }
    if (!hunks.length || !hunks.flat().some((line) => line[0] !== " ")) throw new Error("Missing text changes");
    files.push({ path, before, after, hunks });
  }
  return files;
}

function isStandaloneTestBlock(text) {
  // TypeScript is already a repository dependency. Parse the additions in isolation so
  // they cannot close a surrounding scope or alter a neighboring statement.
  const ts = require("typescript");
  const source = ts.createSourceFile("addition.tsx", text, ts.ScriptTarget.Latest, true);
  return !source.parseDiagnostics.length && source.statements.length > 0 && source.statements.every((statement) => {
    if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return false;
    const { expression, arguments: args } = statement.expression;
    const [name, callback] = args;
    return ts.isIdentifier(expression) && ["it", "test"].includes(expression.text) &&
      args.length === 2 && ts.isStringLiteralLike(name) &&
      (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) && ts.isBlock(callback.body);
  });
}

function addedBlocks(hunk) {
  return hunk.join("\n").split(/\n(?=[ -])/).map((block) => block.split("\n")
    .filter((line) => line.startsWith("+")).map((line) => line.slice(1)).join("\n")).filter((block) => block.trim());
}

function emptyCatches(text) {
  const code = text.replace(
    /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    (part) => part.startsWith("/") ? " " : '"literal"',
  );
  return [...code.matchAll(emptyCatch)].length;
}

export function guardDiff(diff, { maxLines = 300, maxFiles = 8, maxBotSupervisorLines = 80 } = {}) {
  const violations = [];
  const warnings = [];
  const stats = { files: 0, added: 0, deleted: 0, changedLines: 0, botSupervisorLines: 0 };
  let securitySensitive = false;
  let files;
  try {
    files = parseDiff(diff);
  } catch (error) {
    return { passed: false, violations: [error.message], warnings, securitySensitive, stats };
  }
  stats.files = files.length;
  for (const file of files) {
    const { path, before, after, hunks } = file;
    const lines = hunks.flat();
    const added = lines.filter((line) => line[0] === "+");
    const deleted = lines.filter((line) => line[0] === "-");
    stats.added += added.length;
    stats.deleted += deleted.length;
    if (path.endsWith("/BotSupervisor.ts") || path === "BotSupervisor.ts") {
      stats.botSupervisorLines += added.length + deleted.length;
    }
    if (forbidden.test(path)) violations.push(`Forbidden path: ${path}`);
    if (isTest.test(path)) {
      if (!before && !path.startsWith("tests/nightly/regressions/")) violations.push(`New test outside regressions: ${path}`);
      if (before && (!after || deleted.length)) violations.push(`Existing tests allow only added test blocks: ${path}`);
      if (disabledTest.test(added.map((line) => line.slice(1)).join("\n"))) {
        violations.push(`Test disabling or retry directive: ${path}`);
      }
      if (before && added.length && !hunks.flatMap(addedBlocks).every(isStandaloneTestBlock)) {
        violations.push(`Expected standalone added test blocks: ${path}`);
      }
    }
    if (/(?:^|\/)(?:risk|read-only)\.ts$/.test(path) && deleted.some((line) => line.slice(1).trim())) {
      securitySensitive = true;
      warnings.push(`Rule deletion requires a separate security review conclusion: ${path}`);
    }
    const hasNewEmptyCatch = hunks.some((hunk) => {
      const side = (excluded) => hunk.filter((line) => line[0] !== excluded).map((line) => line.slice(1)).join("\n");
      return emptyCatches(side("-")) > emptyCatches(side("+")) ||
        emptyCatches(hunk.filter((line) => line[0] === "+").map((line) => line.slice(1)).join("\n")) > 0;
    });
    if (hasNewEmptyCatch) violations.push(`Empty catch block: ${path}`);
  }
  stats.changedLines = stats.added + stats.deleted;
  if (stats.files > maxFiles) violations.push(`Patch exceeds ${maxFiles} files`);
  if (stats.changedLines > maxLines) violations.push(`Patch exceeds ${maxLines} changed lines`);
  if (stats.botSupervisorLines > maxBotSupervisorLines) violations.push(`BotSupervisor.ts exceeds ${maxBotSupervisorLines} changed lines`);
  return { passed: violations.length === 0, violations, warnings, securitySensitive, stats };
}

function cli() {
  const { values } = parseArgs({ options: { help: { type: "boolean" }, diff: { type: "string" } } });
  if (values.help) {
    console.log("Usage: node scripts/autotest/guard-diff.mjs [--diff PATCH|-]\nDefaults to the staged and unstaged git diff against HEAD.");
    return;
  }
  const result = values.diff ? undefined : spawnSync("git", ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "HEAD", "--"], {
    encoding: "utf8", maxBuffer: 4 * 1024 * 1024,
  });
  if (result && result.status !== 0) throw new Error("Could not read git diff");
  const diff = result ? result.stdout : readFileSync(values.diff === "-" ? 0 : values.diff, "utf8");
  const report = guardDiff(diff);
  console.log(JSON.stringify(report, null, 2));
  if (!report.passed) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    cli();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
