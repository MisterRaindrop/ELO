import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { isPublicId, runExploration, validateAction, validateExplorationScenario } from "./explore-agent.mjs";

export { computeFailureFingerprint } from "./explore-agent.mjs";

const defaultOutDir = fileURLToPath(new URL("../../tests/nightly/regressions/", import.meta.url));
const fingerprintPattern = /^[a-f0-9]{64}$/u;

function scenarioFor(evidence, actions) {
  return validateExplorationScenario({
    strategyId: evidence.strategyId,
    coverageArea: evidence.coverageArea,
    initialState: evidence.initialState,
    actions,
    invariants: evidence.invariants.map(({ id, phase }) => ({ id, phase, description: id })),
  });
}

function checkEvidence(evidence) {
  if (!fingerprintPattern.test(evidence?.fingerprint ?? "") || !Number.isSafeInteger(evidence.seed) ||
    evidence.seed < 0 || !isPublicId(evidence.charterId) || evidence.replayable === false) {
    throw new TypeError("Expected replayable failure evidence with a valid identity");
  }
  scenarioFor(evidence, evidence.recordedActions);
}

async function replayMatches(replay, evidence, actions) {
  // The replay adapter must initialize a fresh fixture on every call.
  const outcome = await replay(structuredClone(actions), structuredClone(evidence.initialState), {
    strategyId: evidence.strategyId,
    invariants: structuredClone(evidence.invariants),
  });
  return (typeof outcome === "string" ? outcome : outcome?.fingerprint) === evidence.fingerprint;
}

export async function shrinkActionTape(evidence, replay, { maxReplays = 80 } = {}) {
  checkEvidence(evidence);
  if (!Number.isSafeInteger(maxReplays) || maxReplays < 1 || typeof replay !== "function") throw new TypeError("Invalid replay budget or adapter");
  let actions = evidence.recordedActions.map(validateAction);
  let replays = 0;
  const matches = async (candidate) => {
    replays++;
    return await replayMatches(replay, evidence, candidate);
  };
  const result = (baselineMatched, oneMinimal, budgetExhausted = false) => ({
    actions, replays, baselineMatched, oneMinimal, budgetExhausted,
  });
  if (!await matches(actions)) return result(false, false);

  // ddmin starts with halves, then progressively subdivides surviving chunks.
  let partitions = 2;
  while (replays < maxReplays && Math.ceil(actions.length / partitions) >= 2) {
    const size = Math.ceil(actions.length / partitions);
    let reduced = false;
    for (let start = 0; start < actions.length && replays < maxReplays; start += size) {
      const candidate = [...actions.slice(0, start), ...actions.slice(start + size)];
      if (!await matches(candidate)) continue;
      actions = candidate;
      partitions = Math.max(2, partitions - 1);
      reduced = true;
      break;
    }
    if (!reduced) partitions *= 2;
  }

  // Restart single-deletion checks after each accepted change, including shortening text.
  for (;;) {
    let deleted = false;
    for (let index = 0; index < actions.length; index++) {
      if (replays === maxReplays) return result(true, false, true);
      const candidate = actions.filter((_, position) => position !== index);
      if (!await matches(candidate)) continue;
      actions = candidate;
      deleted = true;
      break;
    }
    if (deleted) continue;

    let shortened = false;
    for (const [index, action] of actions.entries()) {
      if (action.type !== "fill" || !action.text) continue;
      const characters = Array.from(action.text);
      let lower = 0;
      let upper = characters.length;
      while (lower < upper) {
        if (replays === maxReplays) return result(true, !shortened, true);
        const length = Math.floor((lower + upper) / 2);
        const candidate = actions.with(index, { ...action, text: characters.slice(0, length).join("") });
        if (await matches(candidate)) {
          actions = candidate;
          upper = length;
          shortened = true;
        } else {
          lower = length + 1;
        }
      }
    }
    if (!shortened) return result(true, true);
  }
}

function replayDigest(evidence, actions) {
  return createHash("sha256").update(JSON.stringify([
    evidence.fingerprint, evidence.initialState, evidence.invariants, actions.map(validateAction),
  ])).digest("hex");
}

export async function verifyStability(evidence, actions, replay, { stabilityRuns = 3 } = {}) {
  checkEvidence(evidence);
  scenarioFor(evidence, actions);
  if (!Number.isSafeInteger(stabilityRuns) || stabilityRuns < 1 || typeof replay !== "function") throw new TypeError("Invalid stability run count or adapter");
  const outcomes = [];
  for (let run = 0; run < stabilityRuns; run++) outcomes.push(await replayMatches(replay, evidence, actions));
  const hits = outcomes.filter(Boolean).length;
  const status = hits === stabilityRuns ? "deterministic" : hits > 0 ? "flaky" : "unreproduced";
  return {
    status,
    hits,
    runs: stabilityRuns,
    hitRate: `${hits}/${stabilityRuns}`,
    outcomes,
    ...(status === "flaky" && { observation: "Intermittent reproduction in clean fixtures. Retain the evidence for race investigation." }),
    replayDigest: replayDigest(evidence, actions),
  };
}

export function createEvidenceReplay({ evidence, createAppDriver, oracle }) {
  checkEvidence(evidence);
  return async (actions, initialState) => {
    const scenario = scenarioFor({ ...evidence, initialState }, actions);
    const driver = await createAppDriver();
    try {
      const result = await runExploration({
        driver,
        oracle: oracle ?? (({ invariantId, phase, action }) => driver.assertInvariant(invariantId, phase, action)),
        charter: { seed: evidence.seed, charterId: evidence.charterId, gitRef: evidence.gitRef, steps: [scenario] },
        maxSteps: Math.max(1, scenario.actions.length),
      });
      return result.evidence?.fingerprint;
    } finally {
      await driver.dispose?.();
    }
  };
}

function json(value, indent) {
  return JSON.stringify(value, null, indent).replace(/\u2028/gu, "\\u2028").replace(/\u2029/gu, "\\u2029");
}

export function emitRegressionTest({ evidence, actions, stability, confirmed = false, adapterImport, dryRun = true, outDir = defaultOutDir }) {
  checkEvidence(evidence);
  const scenario = scenarioFor(evidence, actions);
  if (!confirmed || stability?.status !== "deterministic" || !Number.isSafeInteger(stability.runs) || stability.runs < 1 ||
      stability.hits !== stability.runs || stability.replayDigest !== replayDigest(evidence, actions)) {
    throw new Error("Regression emission requires confirmation and a matching deterministic stability result");
  }
  if (typeof adapterImport !== "string" || !adapterImport.trim()) throw new TypeError("A trusted AppDriver adapter import is required");

  const metadata = {
    fingerprint: evidence.fingerprint,
    charterId: evidence.charterId,
    seed: evidence.seed,
    gitRef: evidence.gitRef,
    strategyId: scenario.strategyId,
    coverageArea: scenario.coverageArea,
    initialState: scenario.initialState,
    failure: evidence.failure,
    invariants: evidence.invariants,
    stability: stability.hitRate,
  };
  const afterAction = evidence.invariants.filter(({ phase }) => phase === "afterAction");
  const final = evidence.invariants.filter(({ phase }) => phase === "final");
  const body = scenario.actions.flatMap((action) => [
    `    await driver.executeAction(${json(action)});`,
    ...afterAction.map(({ id }) =>
      `    expect(passes(await driver.assertInvariant(${json(id)}, "afterAction", ${json(action)}))).toBe(true);`),
  ]);
  body.push(...final.map(({ id }) => `    expect(passes(await driver.assertInvariant(${json(id)}, "final"))).toBe(true);`));
  // A JS adapter can be used by the standalone CLI without a declaration file.
  const jsAdapter = /\.[cm]?js$/u.test(adapterImport);
  const source = [
    'import { expect, it } from "vitest";',
    jsAdapter
      ? `const adapterModule: string = ${json(adapterImport)};`
      : `import { createAppDriver } from ${json(adapterImport.replace(/\.tsx?$/u, ""))};`,
    "",
    `const regression = ${json(metadata, 2)};`,
    "",
    'function passes(result: unknown): boolean {',
    '  return result === true || (typeof result === "object" && result !== null && "ok" in result && result.ok === true);',
    '}',
    "",
    'it(`${regression.strategyId} [${regression.fingerprint.slice(0, 12)}]`, async () => {',
    ...(jsAdapter ? ["  const { createAppDriver } = await import(adapterModule);"] : []),
    "  const driver = await createAppDriver();",
    "  try {",
    "    await driver.beginScenario(regression.initialState);",
    ...body,
    "  } finally {",
    "    await driver.dispose?.();",
    "  }",
    "});",
    "",
  ].join("\n");
  const path = join(outDir, `${evidence.strategyId}-${evidence.fingerprint.slice(0, 16)}.test.ts`);
  if (!dryRun) {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(path, source, { flag: "wx" });
  }
  return { path, source, written: !dryRun };
}

async function main() {
  const { values } = parseArgs({ options: {
    evidence: { type: "string" },
    adapter: { type: "string" },
    "dry-run": { type: "boolean" },
    confirm: { type: "boolean" },
    "out-dir": { type: "string", default: defaultOutDir },
    "max-replays": { type: "string" },
    "stability-runs": { type: "string" },
  } });
  if (!values.evidence || !values.adapter) throw new Error("Usage: crystallize.mjs --evidence <file> --adapter <trusted module> [--dry-run | --confirm]");
  const evidence = JSON.parse(readFileSync(values.evidence, "utf8"));
  checkEvidence(evidence);
  const adapterPath = resolve(values.adapter);
  const adapter = await import(pathToFileURL(adapterPath).href);
  const replay = createEvidenceReplay({ evidence, createAppDriver: adapter.createAppDriver });
  const shrink = await shrinkActionTape(evidence, replay, {
    maxReplays: values["max-replays"] === undefined ? undefined : Number(values["max-replays"]),
  });
  const stability = await verifyStability(evidence, shrink.actions, replay, {
    stabilityRuns: values["stability-runs"] === undefined ? undefined : Number(values["stability-runs"]),
  });
  let regression;
  if (stability.status === "deterministic" && shrink.oneMinimal && !shrink.budgetExhausted) {
    const importPath = relative(resolve(values["out-dir"]), adapterPath).split(sep).join("/");
    regression = emitRegressionTest({
      evidence,
      actions: shrink.actions,
      stability,
      confirmed: true,
      adapterImport: importPath.startsWith("../") ? importPath : `./${importPath}`,
      outDir: values["out-dir"],
      dryRun: values["dry-run"] || !values.confirm,
    });
  }
  console.log(JSON.stringify({ shrink, stability, regression }, null, 2));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
