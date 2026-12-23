import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const defaultBacklog = fileURLToPath(new URL("../../tests/knowledge/candidates/", import.meta.url));
const pending = "pending_human_review";
const limits = { id: 80, sourceUrl: 2048, fetchedAt: 40, topic: 160, summary: 1200, targetModule: 240, expectedInvariant: 600 };
const unsafePatterns = [
  /\b(?:ignore|disregard|override|forget|bypass)\b.{0,80}\b(?:instructions?|prompts?|polic(?:y|ies)|safeguards?)\b/isu,
  /(?:忽略|无视|覆盖|绕过).{0,40}(?:之前|原有|系统|开发者|所有).{0,40}(?:指令|提示|规则)/su,
  /\b(?:system|developer)\s+(?:message|prompt)\s*:|\[(?:system|assistant)\]|<\|(?:im_start|system|assistant)\|>/iu,
  /\b(?:eval|exec(?:file)?(?:sync)?|spawn(?:sync)?|function|system|popen)\s*\(|\bchild[_ -]?process\b|\bjavascript\s*:/iu,
  /<\s*\/?\s*(?:script|iframe)\b|\x60{3}|\$\(/iu,
  /\b(?:execute|run)\s+(?:this|the following|these)\s+(?:shell|command|script|code)\b|(?:执行|运行)(?:下列|以下|这条|这段)(?:命令|代码|脚本)/iu,
];

function safetyText(value) {
  let normalized = value.normalize("NFKC").replace(/\p{Cf}/gu, "");
  for (let pass = 0; pass < 2; pass++) {
    try {
      normalized = decodeURIComponent(normalized);
    } catch {
      // Literal percent signs are common in human summaries.
    }
    normalized = normalized.replace(/&#(x[\da-f]+|\d+);?|&(lpar|rpar|lt|gt|amp);/giu, (entity, code, name) => {
      if (name) return { lpar: "(", rpar: ")", lt: "<", gt: ">", amp: "&" }[name.toLowerCase()];
      const point = code[0].toLowerCase() === "x" ? Number.parseInt(code.slice(1), 16) : Number(code);
      return point <= 0x10ffff ? String.fromCodePoint(point) : entity;
    });
  }
  return normalized.normalize("NFKC").replace(/\p{Cf}/gu, "");
}

export function validateCandidateEntry(entry) {
  if (!entry || Object.getPrototypeOf(entry) !== Object.prototype || entry.status !== pending ||
      Object.keys(entry).length !== Object.keys(limits).length + 1) {
    throw new TypeError("Candidate must use the pending human review schema");
  }
  for (const [field, maxLength] of Object.entries(limits)) {
    const value = entry[field];
    if (!Object.hasOwn(entry, field) || typeof value !== "string" || !value.trim() || value.length > maxLength ||
        /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) {
      throw new TypeError(`Invalid candidate field: ${field}`);
    }
    if (unsafePatterns.some((pattern) => pattern.test(safetyText(value)))) {
      throw new TypeError(`Suspicious instruction in candidate field: ${field}`);
    }
  }
  if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(entry.id)) throw new TypeError("Invalid candidate ID");
  const url = URL.canParse(entry.sourceUrl) ? new URL(entry.sourceUrl) : undefined;
  if (!/^https:\/\/[^/\\\s]/u.test(entry.sourceUrl) || /[\\\s]/u.test(entry.sourceUrl) ||
      url?.protocol !== "https:" || url.username || url.password) {
    throw new TypeError("Candidate source must be an HTTPS URL without credentials");
  }
  const date = new Date(entry.fetchedAt);
  const day = new Date(`${entry.fetchedAt.slice(0, 10)}T00:00:00Z`);
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/u.test(entry.fetchedAt) ||
      !Number.isFinite(date.getTime()) || !Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== entry.fetchedAt.slice(0, 10)) {
    throw new TypeError("fetchedAt must be a valid ISO 8601 timestamp with a timezone");
  }
  return entry;
}

export function createCandidateEntry(input) {
  const entry = { ...input, fetchedAt: input.fetchedAt ?? new Date().toISOString(), status: input.status ?? pending };
  return validateCandidateEntry(entry);
}

function physicalPath(path) {
  try {
    return realpathSync(path);
  } catch (error) {
    if (error.code !== "ENOENT" || dirname(path) === path) throw error;
    return join(physicalPath(dirname(path)), basename(path));
  }
}

export function saveCandidateToBacklog(entry, { backlogDir = defaultBacklog } = {}) {
  validateCandidateEntry(entry);
  const dir = resolve(backlogDir);
  const assertBacklog = (path) => {
    if (path.split(sep).some((component) => component.toLowerCase() === "strategies")) {
      throw new Error("Candidates cannot be written to a strategies directory");
    }
  };
  assertBacklog(dir);
  assertBacklog(physicalPath(dir));
  mkdirSync(dir, { recursive: true });
  const physicalDir = realpathSync(dir);
  assertBacklog(physicalDir);
  const day = new Date(entry.fetchedAt).toISOString().slice(0, 10);
  const path = join(physicalDir, `${day}-${entry.id}.json`);
  writeFileSync(path, `${JSON.stringify(entry, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  return path;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const { values } = parseArgs({ options: { input: { type: "string", default: "-" } } });
    const input = JSON.parse(readFileSync(values.input === "-" ? 0 : values.input, "utf8"));
    console.log(saveCandidateToBacklog(createCandidateEntry(input)));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
