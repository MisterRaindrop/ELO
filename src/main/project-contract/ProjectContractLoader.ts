import { constants } from "node:fs";
import { lstat, mkdtemp, open, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  PROJECT_CONTRACT_FILENAME,
  projectContractSchema,
  type ProjectContract,
} from "../../shared/project-contract";

const MAX_CONTRACT_BYTES = 256 * 1024;
const MAX_DEPTH = 12;

export class ProjectContractError extends Error {
  constructor(readonly filePath: string, readonly issues: readonly string[]) {
    super(issues.map((issue) => `${filePath}:${issue}`).join("\n"));
    this.name = "ProjectContractError";
  }
}

async function statIfPresent(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Find the closest contract, stopping at the current Git checkout's root. */
export async function findProjectContract(dir: string): Promise<string | undefined> {
  for (let current = resolve(dir); ; current = dirname(current)) {
    const candidate = join(current, PROJECT_CONTRACT_FILENAME);
    if (await statIfPresent(candidate)) return candidate;
    if (dirname(current) === current || await statIfPresent(join(current, ".git"))) return undefined;
  }
}

export async function initProjectContract(dir: string, force = false): Promise<string> {
  let root = resolve(dir);
  for (let current = root; ; current = dirname(current)) {
    if (await statIfPresent(join(current, ".git"))) {
      root = current;
      break;
    }
    if (dirname(current) === current) break;
  }
  const path = join(root, PROJECT_CONTRACT_FILENAME);
  const source = formatDefaultContract(basename(root) || "My project");
  if (force) {
    const staging = await mkdtemp(join(root, ".elo-init-"));
    try {
      const temporary = join(staging, PROJECT_CONTRACT_FILENAME);
      await writeFile(temporary, source, { flag: "wx" });
      await rename(temporary, path);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  } else {
    try {
      await writeFile(path, source, { flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      throw new Error(`${path} already exists. Use 'elo init --force' to replace it.`);
    }
  }
  return path;
}

type FieldPath = readonly (string | number)[];
type YamlLine = { number: number; indent: number; text: string };

function fieldName(path: FieldPath): string {
  return path.map((part, index) => typeof part === "number" ? `[${part}]` : `${index ? "." : ""}${part}`).join("") || "(document)";
}

function stripComment(text: string): string {
  const match = /"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|(?<comment>(?:^|\s)#.*$)/gu;
  for (const item of text.matchAll(match)) {
    if (item.groups?.comment !== undefined) return text.slice(0, item.index).trimEnd();
  }
  return text.trimEnd();
}

function flowItems(raw: string): string[] {
  if (!raw.trim()) return [];
  const items: string[] = [];
  let start = 0;
  for (const match of raw.matchAll(/"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|,/gu)) {
    if (match[0] !== ",") continue;
    items.push(raw.slice(start, match.index).trim());
    start = match.index + 1;
  }
  const last = raw.slice(start).trim();
  if (last) items.push(last);
  return items;
}

/** The contract's YAML subset consists of mappings, lists and single-line scalars. */
export function parseProjectContract(source: string, filePath = PROJECT_CONTRACT_FILENAME): ProjectContract {
  const fail = (line: number, message: string): never => {
    throw new ProjectContractError(filePath, [`${line}: ${message}`]);
  };
  const lines: YamlLine[] = [];
  source.replace(/^\uFEFF/u, "").split(/\r?\n/u).forEach((raw, index) => {
    const text = stripComment(raw);
    if (!text.trim()) return;
    if (/^ *\t/u.test(text)) fail(index + 1, "Indent with spaces instead of tabs.");
    const indent = text.length - text.trimStart().length;
    lines.push({ number: index + 1, indent, text: text.slice(indent) });
  });

  const locations = new Map<string, number>();
  const locate = (path: FieldPath, line: number) => locations.set(JSON.stringify(path), line);
  const isItem = (text: string) => /^-(?:\s|$)/u.test(text);
  const mappingEntry = /^(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[A-Za-z0-9_.-]+):(?=\s|$)/u;

  function scalar(raw: string, line: number, path: FieldPath, allowCollection = true): unknown {
    if (raw.startsWith('"')) {
      try {
        const value: unknown = JSON.parse(raw);
        if (typeof value === "string") return value;
      } catch {
        // Fall through to the source location below.
      }
      return fail(line, "Use a valid JSON-style double-quoted string.");
    }
    if (raw.startsWith("'")) {
      if (!/^'(?:[^']|'')*'$/u.test(raw)) return fail(line, "Close the single-quoted string and double any embedded apostrophes.");
      return raw.slice(1, -1).replaceAll("''", "'");
    }
    if (allowCollection && raw === "{}") return Object.create(null) as object;
    if (allowCollection && raw.startsWith("[") && raw.endsWith("]")) {
      return flowItems(raw.slice(1, -1)).map((item, index) => scalar(item, line, [...path, index], false));
    }
    if (/^[!&*[\]{}|>@%]/u.test(raw) || /^-{3}(?:\s|$)|^\.{3}(?:\s|$)|:\s|:$/u.test(raw)) {
      return fail(line, `${fieldName(path)}: unsupported YAML syntax. Quote the value to use it as text.`);
    }
    if (/^[+-]?\d+(?:\.\d+)?$/u.test(raw)) return Number(raw);
    if (/^(?:true|false)$/iu.test(raw)) return raw.toLowerCase() === "true";
    if (!raw || /^(?:null|~)$/iu.test(raw)) return null;
    return raw;
  }

  let index = 0;
  function block(indent: number, path: FieldPath): unknown {
    const first = lines[index];
    if (path.length > MAX_DEPTH) return fail(first.number, "The contract is nested too deeply.");
    locate(path, first.number);
    const sequence = isItem(first.text);
    const list: unknown[] = [];
    const record: Record<string, unknown> = Object.create(null);
    while (index < lines.length && lines[index].indent === indent) {
      const line = lines[index++];
      if (isItem(line.text) !== sequence) return fail(line.number, "Keep list items and mapping keys in separate blocks.");
      if (sequence) {
        const itemPath = [...path, list.length];
        locate(itemPath, line.number);
        list.push(scalar(line.text.slice(1).trim(), line.number, itemPath, false));
        continue;
      }
      const entry = mappingEntry.exec(line.text)?.[0];
      if (!entry) return fail(line.number, "Expected a mapping entry such as name: My project.");
      const rawKey = entry.slice(0, -1);
      const key = /^['"]/u.test(rawKey) ? String(scalar(rawKey, line.number, path)) : rawKey;
      const field = [...path, key];
      if (Object.hasOwn(record, key)) return fail(line.number, `Duplicate field ${fieldName(field)}.`);
      const raw = line.text.slice(entry.length).trim();
      locate(field, line.number);
      record[key] = !raw && lines[index]?.indent > indent
        ? block(lines[index].indent, field)
        : scalar(raw, line.number, field);
    }
    if (lines[index]?.indent > indent) return fail(lines[index].number, "Unexpected indentation. Align entries in the same block.");
    return sequence ? list : record;
  }

  if (lines[0]?.indent) fail(lines[0].number, "Start top-level fields at the beginning of the line.");
  const parsed = projectContractSchema.safeParse(lines.length ? block(0, []) : {});
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues.flatMap((issue) => {
    const path = issue.path.map((part) => typeof part === "number" ? part : String(part));
    const fields = issue.code === "unrecognized_keys" ? issue.keys.map((key) => [...path, key]) : [path];
    return fields.map((field) => {
      let prefix = field;
      while (prefix.length && !locations.has(JSON.stringify(prefix))) prefix = prefix.slice(0, -1);
      const line = locations.get(JSON.stringify(prefix)) ?? 1;
      const message = issue.code === "unrecognized_keys" ? "Unknown field." : issue.message;
      return `${line}: ${fieldName(field)}: ${message}`;
    });
  });
  throw new ProjectContractError(filePath, issues);
}

export async function loadProjectContract(filePath: string): Promise<ProjectContract> {
  let source: string;
  try {
    const file = await open(filePath, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) throw new Error("Expected a regular file.");
      const buffer = Buffer.alloc(MAX_CONTRACT_BYTES + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length, null);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (length > MAX_CONTRACT_BYTES) throw new Error("The contract exceeds 256 KiB.");
      source = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length));
    } finally {
      await file.close();
    }
  } catch (error) {
    const message = (error as NodeJS.ErrnoException).code === "ENOENT"
      ? "File not found. Run 'elo init' to create a contract."
      : (error as Error).message;
    throw new ProjectContractError(filePath, [`1: ${message}`]);
  }
  return parseProjectContract(source, filePath);
}

export function formatDefaultContract(name: string): string {
  const candidate = projectContractSchema.shape.name.safeParse(name);
  return [
    "# Commit this file to share project settings across checkouts.",
    "version: 1",
    `name: ${JSON.stringify(candidate.success ? candidate.data : "My project")}`,
    "# description: A short description of the project",
    "",
    "workspace:",
    "  # defaultBranch: main",
    "  setupCommands: []",
    "  worktreeCopyFiles: []",
    "",
    "agents:",
    "  # default: codex",
    "  # allowed: [codex, claude, gemini, opencode]",
    "  custom: []",
    "",
    "verify:",
    "  # Add your typecheck, test or lint commands to this list.",
    "  commands: []",
    "  timeoutSeconds: 600",
    "",
    "# Headless checks use the host environment.",
    "sandbox:",
    "  mode: off",
    "  network: full",
    "",
    "mcp:",
    "  # Use ${ENV_VAR} for all stdio env and HTTP header values.",
    "  servers: {}",
    "",
  ].join("\n");
}
