import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { isPublicId, validateAction, validateExplorationScenario } from "./explore-agent.mjs";

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
const categories = new Set(["security", "worktree", "upgrade", "gui", "scheduler"]);
const variables = {
  timezone: ["Asia/Shanghai", "UTC", "America/New_York"],
  window: ["1500x960", "1280x800", "820x600"],
  text: ["fixture-alpha", "中文 任务", "合并 café 🧪", "边".repeat(256)],
  path: ["fixtures/alpha", "fixtures/中文 项目", "fixtures/café 🧪", `fixtures/${"x".repeat(256)}`],
  rhythm: ["normal", "rapid-double-click", "restart-mid-flow"],
};

function hash(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest();
}

export function seedForUtcDate(date = new Date()) {
  return hash(new Date(date).toISOString().slice(0, 10)).readUInt32BE();
}

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function pathMatcher(pattern) {
  if (typeof pattern !== "string" || !pattern || pattern.startsWith("/") || pattern.includes("\\") ||
      pattern.split("/").some((part) => part === "." || part === ".." || !part)) {
    throw new TypeError("Invalid target path pattern");
  }
  const glob = pattern.replace(/[.*+?^${}()|[\]\\]/gu, (character) => character === "*" || character === "?" ? character : `\\${character}`)
    .replace(/\*\*\/|\*\*|\*|\?/gu, (token) => ({ "**/": "(?:.*/)?", "**": ".*", "*": "[^/]*", "?": "[^/]" })[token]);
  return new RegExp(`^${glob}$`, "u");
}

function isScalar(value) {
  return typeof value === "string" && value.length <= 4096 || Number.isSafeInteger(value) || typeof value === "boolean";
}

function poolsFor(strategy) {
  return Object.fromEntries(Object.entries(strategy.variables).map(([name, pool]) => {
    const entries = pool === "default" && Object.hasOwn(variables, name) ? variables[name] : pool;
    if (!isPublicId(name) || ["window-width", "window-height"].includes(name) ||
        !Array.isArray(entries) || !entries.length || entries.some((value) => !isScalar(value))) {
      throw new TypeError(`Invalid variable pool for ${strategy.id}`);
    }
    if (name === "window" && entries.some((value) => typeof value !== "string" || !/^\d+x\d+$/u.test(value))) {
      throw new TypeError(`Invalid window pool for ${strategy.id}`);
    }
    return [name, entries];
  }));
}

function templateValues(values) {
  if (!Object.hasOwn(values, "window")) return values;
  const [width, height] = values.window.split("x").map(Number);
  return { ...values, "window-width": width, "window-height": height };
}

function expandAction({ when, ...template }, values) {
  return validateAction(Object.fromEntries(Object.entries(template).map(([key, value]) => {
    const reference = typeof value === "string" && value.match(/^\{\{([a-z0-9._-]+)\}\}$/u);
    if (!reference) return [key, value];
    if (!Object.hasOwn(values, reference[1])) throw new TypeError(`Unknown template variable ${reference[1]}`);
    return [key, values[reference[1]]];
  })));
}

function validateTemplates(templates, pools, defaults) {
  for (const template of templates) {
    const condition = template.when;
    if (condition !== undefined && (!condition || Object.getPrototypeOf(condition) !== Object.prototype ||
        Object.keys(condition).length !== 1 || !Object.entries(condition).every(([key, value]) =>
          Object.hasOwn(pools, key) && pools[key].includes(value)))) {
      throw new TypeError("Action condition must select a reviewed variable value");
    }
    expandAction(template, templateValues(defaults));
    for (const [key, pool] of Object.entries(pools)) {
      for (const value of pool) expandAction(template, templateValues({ ...defaults, [key]: value }));
    }
  }
}

export function validateStrategies(document) {
  if (document?.schemaVersion !== 1 || !Array.isArray(document.strategies) || document.strategies.length === 0) {
    throw new TypeError("Expected a non-empty strategy document with schemaVersion 1");
  }
  const seen = new Set();
  for (const strategy of document.strategies) {
    if (!isPublicId(strategy.id) || seen.has(strategy.id) || typeof strategy.title !== "string" || !strategy.title.trim() ||
        !categories.has(strategy.category) || !Array.isArray(strategy.targetPaths) || !strategy.targetPaths.length ||
        !strategy.variables || Object.getPrototypeOf(strategy.variables) !== Object.prototype ||
        !Array.isArray(strategy.actionTemplate) || !strategy.actionTemplate.some((action) => action.when === undefined) ||
        (strategy.proposalTemplate !== undefined && !Array.isArray(strategy.proposalTemplate)) ||
        typeof strategy.reviewedBy !== "string" || !strategy.reviewedBy.trim() || typeof strategy.enabled !== "boolean") {
      throw new TypeError("Invalid or duplicate strategy card");
    }
    seen.add(strategy.id);
    strategy.targetPaths.forEach(pathMatcher);
    const pools = poolsFor(strategy);
    const defaults = Object.fromEntries(Object.entries(pools).map(([key, pool]) => [key, pool[0]]));
    validateTemplates([...strategy.actionTemplate, ...(strategy.proposalTemplate ?? [])], pools, defaults);
    validateExplorationScenario({
      strategyId: strategy.id,
      coverageArea: strategy.coverageArea ?? strategy.category,
      initialState: { fixture: strategy.fixture ?? strategy.id, variables: defaults },
      invariants: strategy.invariants,
      actions: strategy.actionTemplate.map((template) => expandAction(template, templateValues(defaults))),
      proposalActions: (strategy.proposalTemplate ?? []).map((template) => expandAction(template, templateValues(defaults))),
    });
  }
  return document.strategies;
}

function indexRuns(records) {
  const byStrategy = new Map();
  const byArea = new Map();
  for (const record of records) {
    const time = Date.parse(record?.lastRunAt);
    if (!isPublicId(record?.strategyId) || !isPublicId(record?.coverageArea) ||
        typeof record.lastRunAt !== "string" || !Number.isFinite(time) ||
        !Array.isArray(record.fingerprints) || record.fingerprints.some((value) => typeof value !== "string")) {
      throw new TypeError("Invalid history entry in run ledger");
    }
    byStrategy.set(record.strategyId, Math.max(byStrategy.get(record.strategyId) ?? -Infinity, time));
    byArea.set(record.coverageArea, Math.max(byArea.get(record.coverageArea) ?? -Infinity, time));
  }
  return { byStrategy, byArea };
}

export function parseChangedFiles(output) {
  return [...new Set(output.split("\0").filter(Boolean))].sort(compareText);
}

export function buildCharter({
  strategies, changedFiles = [], ledger = [], seed, gitRef = "unknown",
  hotspotQuota = 3, rotationQuota = 3, categoryFilter,
}) {
  if (![seed, hotspotQuota, rotationQuota].every((number) => Number.isSafeInteger(number) && number >= 0)) {
    throw new RangeError("Seed and quotas must be non-negative safe integers");
  }
  const selectedCategories = categoryFilter === undefined ? categories : new Set(categoryFilter.split(",").map((value) => value.trim()));
  for (const category of selectedCategories) {
    if (!categories.has(category)) throw new RangeError(`Invalid --category value ${JSON.stringify(category)}. Choose from ${[...categories].join(", ")}`);
  }
  const cards = validateStrategies(strategies).filter((strategy) => strategy.enabled && selectedCategories.has(strategy.category));
  const files = [...new Set(changedFiles)].sort(compareText);
  const { byStrategy, byArea } = indexRuns(ledger);
  const entries = cards.map((card) => {
    const coverageArea = card.coverageArea ?? card.category;
    const patterns = card.targetPaths.map(pathMatcher);
    return {
      card,
      strategyId: card.id,
      coverageArea,
      matchedFiles: files.filter((file) => patterns.some((pattern) => pattern.test(file))),
      lastRunAt: byStrategy.get(card.id),
      lastAreaRunAt: byArea.get(coverageArea),
    };
  });
  const oldestFirst = (left, right) => {
    const neverCovered = Number(left.lastAreaRunAt !== undefined) - Number(right.lastAreaRunAt !== undefined);
    return neverCovered ||
      (left.lastRunAt ?? -Infinity) - (right.lastRunAt ?? -Infinity) ||
      (left.lastAreaRunAt ?? -Infinity) - (right.lastAreaRunAt ?? -Infinity) ||
      compareText(left.strategyId, right.strategyId);
  };

  const rankedHotspots = entries.filter(({ matchedFiles }) => matchedFiles.length > 0)
    .sort((left, right) => right.matchedFiles.length - left.matchedFiles.length || oldestFirst(left, right));
  const hot = rankedHotspots.slice(0, hotspotQuota);
  const selected = new Set(hot.map(({ strategyId }) => strategyId));
  const rotation = entries.filter(({ strategyId }) => !selected.has(strategyId)).sort(oldestFirst).slice(0, rotationQuota);

  const variableMatrix = {};
  const steps = [...hot, ...rotation].map(({ card, strategyId, coverageArea }) => {
    const pools = poolsFor(card);
    const values = Object.fromEntries(Object.entries({ ...variables, ...pools }).map(([key, pool]) => {
      const index = hash([seed, strategyId, key]).readUInt32BE() % pool.length;
      return [key, pool[index]];
    }));
    variableMatrix[strategyId] = values;
    const fixtureVariables = Object.fromEntries(Object.keys(pools).map((key) => [key, values[key]]));
    const expand = (templates) => templates
      .filter(({ when }) => !when || Object.entries(when).every(([key, value]) => fixtureVariables[key] === value))
      .map((template) => expandAction(template, templateValues(fixtureVariables)));
    return {
      strategyId, coverageArea,
      initialState: { fixture: card.fixture ?? card.id, variables: fixtureVariables },
      actions: expand(card.actionTemplate),
      proposalActions: expand(card.proposalTemplate ?? []),
      invariants: card.invariants.map(({ id, phase, description }) => ({ id, phase, description })),
    };
  });
  return {
    schemaVersion: 1,
    charterId: `charter-${hash([seed, gitRef, steps]).toString("hex").slice(0, 16)}`,
    seed, gitRef,
    hotspots: hot.map(({ strategyId, matchedFiles }) => ({ strategyId, matchedFiles })),
    rotationPicks: rotation.map(({ strategyId, coverageArea, lastRunAt, lastAreaRunAt }) => ({
      strategyId, coverageArea,
      lastRunAt: lastRunAt === undefined ? null : new Date(lastRunAt).toISOString(),
      lastAreaRunAt: lastAreaRunAt === undefined ? null : new Date(lastAreaRunAt).toISOString(),
    })),
    variableMatrix, steps,
  };
}

export function readRunLedger(path, { optional = false } = {}) {
  let stat;
  try {
    stat = statSync(path);
  } catch (error) {
    if (optional && error.code === "ENOENT") return [];
    throw error;
  }
  if (stat.isDirectory()) {
    return readdirSync(path, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.jsonl?$/u.test(entry.name))
      .sort((left, right) => compareText(left.name, right.name))
      .flatMap((entry) => readRunLedger(join(path, entry.name)));
  }
  const content = readFileSync(path, "utf8").trim();
  if (path.endsWith(".jsonl")) return content.split(/\r?\n/u).filter((line) => line.trim()).map((line) => JSON.parse(line));
  const data = JSON.parse(content);
  return Array.isArray(data) ? data : Array.isArray(data?.runs) ? data.runs : [data];
}

function main() {
  const { values } = parseArgs({ options: {
    base: { type: "string", default: "HEAD~1" },
    ledger: { type: "string" },
    category: { type: "string" },
    strategies: { type: "string", default: join(repositoryRoot, "tests/knowledge/strategies/default-strategies.json") },
    seed: { type: "string" },
    out: { type: "string" },
    "dry-run": { type: "boolean" },
  } });
  const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  const resolveCommit = (ref) => git("rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`).trim();
  const base = resolveCommit(values.base);
  const gitRef = resolveCommit("HEAD");
  const changedFiles = parseChangedFiles(git("diff", "--name-only", "--no-ext-diff", "--no-renames", "-z", base, "--"));
  if (values.seed !== undefined && !/^\d+$/u.test(values.seed)) throw new RangeError("Seed must be a non-negative integer");
  const charter = buildCharter({
    strategies: JSON.parse(readFileSync(values.strategies, "utf8")),
    changedFiles,
    ledger: readRunLedger(values.ledger ?? join(repositoryRoot, "tests/knowledge/runs"), { optional: values.ledger === undefined }),
    seed: values.seed === undefined ? seedForUtcDate() : Number(values.seed),
    gitRef,
    categoryFilter: values.category,
  });
  const output = `${JSON.stringify({ ...charter, baseRef: base }, null, 2)}\n`;
  if (values.out && !values["dry-run"]) {
    mkdirSync(dirname(values.out), { recursive: true });
    writeFileSync(values.out, output);
  } else {
    process.stdout.write(output);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
