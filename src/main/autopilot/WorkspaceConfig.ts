import { readFile } from "node:fs/promises";
import { join, posix } from "node:path";

import type { AutopilotLocation, IsolationMode, WorkspaceYamlConfig } from "../../shared/autopilot-contracts";
import type { HostRecord } from "../../shared/contracts";
import { isAgentBackendId } from "../../shared/execution-contracts";
import type { RemoteCommandRunner } from "../remote";

type ArrayKey = "symlinks" | "copyIgnored" | "setupCommands" | "verifyCommands";
type ScalarKey = "isolation" | "baseBranch" | "previewUrl";

const ARRAY_KEYS = new Set<string>(["symlinks", "copyIgnored", "setupCommands", "verifyCommands"]);
const SCALAR_KEYS = new Set<string>(["isolation", "baseBranch", "previewUrl"]);

export interface LoadWorkspaceConfigOptions {
  resolveHost?: (hostId: string) => HostRecord | undefined;
  ssh?: RemoteCommandRunner;
}

/**
 * Strips inline YAML comments (`# ...`) while preserving `#` inside single or double quotes.
 * Per YAML rules, `#` starts a comment only at line start or when preceded by whitespace.
 */
function stripInlineComment(raw: string): string {
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inDouble) {
      if (ch === "\\" && i + 1 < raw.length) {
        i += 1;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        if (raw[i + 1] === "'") {
          i += 1;
          continue;
        }
        inSingle = false;
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === "#" && (i === 0 || raw[i - 1] === " " || raw[i - 1] === "\t")) {
      return raw.slice(0, i);
    }
  }
  return raw;
}

/** Decodes a YAML scalar value (unquoted, single-quoted, or double-quoted). */
function parseYamlScalar(raw: string): string {
  const trimmed = stripInlineComment(raw).trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    let out = "";
    for (let i = 1; i < trimmed.length - 1; i += 1) {
      const ch = trimmed[i];
      if (ch === "\\" && i + 1 < trimmed.length - 1) {
        const next = trimmed[i + 1];
        i += 1;
        switch (next) {
          case "n":
            out += "\n";
            break;
          case "r":
            out += "\r";
            break;
          case "t":
            out += "\t";
            break;
          case '"':
            out += '"';
            break;
          case "\\":
            out += "\\";
            break;
          default:
            out += `\\${next}`;
            break;
        }
      } else {
        out += ch;
      }
    }
    return out;
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replaceAll("''", "'");
  }
  return trimmed;
}

/** Parses an inline YAML flow sequence such as `[node_modules, ".venv"]` or `[]`. */
function parseFlowArray(raw: string): string[] | undefined {
  const trimmed = stripInlineComment(raw).trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return undefined;
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return [];

  const items: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (inDouble) {
      current += ch;
      if (ch === "\\" && i + 1 < inner.length) {
        i += 1;
        current += inner[i];
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      current += ch;
      if (ch === "'") {
        if (inner[i + 1] === "'") {
          i += 1;
          current += inner[i];
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      current += ch;
    } else if (ch === "'") {
      inSingle = true;
      current += ch;
    } else if (ch === ",") {
      const value = parseYamlScalar(current);
      if (value) items.push(value);
      current = "";
    } else {
      current += ch;
    }
  }
  const tail = parseYamlScalar(current);
  if (tail) items.push(tail);
  return items;
}

function parseBoolean(raw: string): boolean | undefined {
  const lower = parseYamlScalar(raw).toLowerCase();
  if (lower === "true" || lower === "yes" || lower === "on") return true;
  if (lower === "false" || lower === "no" || lower === "off") return false;
  return undefined;
}

function parseIsolation(raw: string): IsolationMode | undefined {
  const value = parseYamlScalar(raw);
  if (value === "worktree" || value === "direct_lock") return value;
  return undefined;
}

function leadingSpaces(line: string): number {
  let count = 0;
  while (count < line.length && line[count] === " ") count += 1;
  return count;
}

function splitKeyValue(trimmed: string): { key: string; value: string } | undefined {
  const colonIndex = trimmed.indexOf(":");
  if (colonIndex <= 0) return undefined;
  const key = trimmed.slice(0, colonIndex).trim();
  const rest = trimmed.slice(colonIndex + 1);
  if (!key || (rest.length > 0 && rest[0] !== " " && rest[0] !== "\t")) {
    return undefined;
  }
  return { key, value: rest.trim() };
}

/**
 * Parses `.moshi/workspace.yaml` with zero external dependencies.
 *
 * Supports:
 * - Comments (`# ...` full-line and inline outside quotes)
 * - Top-level scalars (`isolation`, `baseBranch`, `previewUrl`)
 * - Top-level string arrays (`symlinks`, `copyIgnored`, `setupCommands`, `verifyCommands`) in block or inline `[...]` syntax
 * - Nested `crossReview` object (`enabled`, `reviewerBackend`, `spec` including multi-line `|` / `>` block scalars)
 */
export function parseWorkspaceYaml(content: string): WorkspaceYamlConfig {
  const config: WorkspaceYamlConfig = {};
  const normalized = content.replace(/^\uFEFF/u, "").replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
  const lines = normalized.split("\n");

  let activeArrayKey: ArrayKey | undefined;
  let activeArrayIndent = -1;
  let inCrossReview = false;
  let crossReviewIndent = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed === "---" || trimmed === "...") {
      continue;
    }

    const indent = leadingSpaces(rawLine);

    // Handle active top-level array items (`- item`)
    if (activeArrayKey !== undefined) {
      if (indent > activeArrayIndent || (indent === activeArrayIndent && trimmed.startsWith("-"))) {
        if (trimmed === "-" || trimmed.startsWith("- ") || trimmed.startsWith("-\t")) {
          const itemValue = parseYamlScalar(trimmed.slice(1));
          if (itemValue) {
            const list = config[activeArrayKey] ?? [];
            list.push(itemValue);
            config[activeArrayKey] = list;
          }
          continue;
        }
      }
      activeArrayKey = undefined;
      activeArrayIndent = -1;
    }

    // Handle nested `crossReview` properties
    if (inCrossReview) {
      if (indent > crossReviewIndent) {
        const pair = splitKeyValue(trimmed);
        if (!pair) continue;
        const crossReview = (config.crossReview ??= {});

        if (pair.key === "enabled") {
          const parsed = parseBoolean(pair.value);
          if (parsed !== undefined) crossReview.enabled = parsed;
          continue;
        }

        if (pair.key === "reviewerBackend") {
          const backend = parseYamlScalar(pair.value);
          if (isAgentBackendId(backend)) crossReview.reviewerBackend = backend;
          continue;
        }

        if (pair.key === "spec") {
          const valueNoComment = stripInlineComment(pair.value).trim();
          if (valueNoComment === "|" || valueNoComment === "|-" || valueNoComment === ">" || valueNoComment === ">-") {
            const folded = valueNoComment.startsWith(">");
            const stripTrailing = valueNoComment.endsWith("-");
            const blockLines: string[] = [];
            let blockIndent: number | undefined;

            while (i + 1 < lines.length) {
              const nextLine = lines[i + 1];
              if (nextLine.trim() === "") {
                blockLines.push("");
                i += 1;
                continue;
              }
              const nextIndent = leadingSpaces(nextLine);
              if (nextIndent <= indent) break;
              if (blockIndent === undefined) blockIndent = nextIndent;
              blockLines.push(nextLine.slice(Math.min(blockIndent, nextIndent)));
              i += 1;
            }

            while (blockLines.length > 0 && blockLines[blockLines.length - 1] === "") {
              blockLines.pop();
            }

            const joined = folded ? blockLines.join(" ").trim() : blockLines.join("\n");
            crossReview.spec = stripTrailing ? joined.replace(/\n+$/u, "") : joined;
          } else {
            const spec = parseYamlScalar(pair.value);
            if (spec) crossReview.spec = spec;
          }
          continue;
        }
        continue;
      }
      inCrossReview = false;
      crossReviewIndent = -1;
    }

    // Only parse top-level keys at indent 0 (ignore unknown nested blocks)
    if (indent > 0) continue;

    const pair = splitKeyValue(trimmed);
    if (!pair) continue;

    const { key, value } = pair;
    const cleanedValue = stripInlineComment(value).trim();

    if (key === "crossReview") {
      if (!cleanedValue) {
        inCrossReview = true;
        crossReviewIndent = indent;
        config.crossReview ??= {};
      }
      continue;
    }

    if (ARRAY_KEYS.has(key)) {
      const arrayKey = key as ArrayKey;
      if (!cleanedValue) {
        config[arrayKey] = [];
        activeArrayKey = arrayKey;
        activeArrayIndent = indent;
      } else {
        const flow = parseFlowArray(value);
        if (flow !== undefined) {
          config[arrayKey] = flow;
        }
      }
      continue;
    }

    if (SCALAR_KEYS.has(key)) {
      const scalarKey = key as ScalarKey;
      if (!cleanedValue) continue;
      if (scalarKey === "isolation") {
        const mode = parseIsolation(value);
        if (mode) config.isolation = mode;
      } else if (scalarKey === "baseBranch") {
        const branch = parseYamlScalar(value);
        if (branch) config.baseBranch = branch;
      } else if (scalarKey === "previewUrl") {
        const url = parseYamlScalar(value);
        if (url) config.previewUrl = url;
      }
    }
  }

  return config;
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

/**
 * Loads and parses `<projectPath>/.moshi/workspace.yaml` from either a local directory
 * or a remote SSH host. Returns `undefined` when the file does not exist or cannot be read.
 */
export async function loadWorkspaceConfig(
  location: AutopilotLocation,
  projectPath: string,
  opts?: LoadWorkspaceConfigOptions,
): Promise<WorkspaceYamlConfig | undefined> {
  if (location.kind === "local") {
    const filePath = join(projectPath, ".moshi", "workspace.yaml");
    try {
      const content = await readFile(filePath, "utf8");
      return parseWorkspaceYaml(content);
    } catch (error) {
      if (isEnoent(error)) return undefined;
      throw error;
    }
  }

  const host = opts?.resolveHost?.(location.hostId);
  const ssh = opts?.ssh;
  if (!host || !ssh) return undefined;

  const remotePath = posix.join(projectPath, ".moshi", "workspace.yaml");
  try {
    const result = await ssh.run(host, ["cat", remotePath], { timeoutMs: 15_000 });
    if (result.exitCode !== 0) return undefined;
    return parseWorkspaceYaml(result.stdout);
  } catch {
    return undefined;
  }
}
