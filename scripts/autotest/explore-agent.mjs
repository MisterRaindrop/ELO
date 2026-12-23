import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { providers } from "./llm/router.mjs";

const actionFields = Object.freeze({
  click: ["target"],
  doubleClick: ["target"],
  fill: ["target", "text"],
  press: ["target", "key"],
  drag: ["target", "to"],
  resize: ["width", "height"],
  waitVisible: ["target"],
  restart: [],
  screenshot: [],
});

export const ACTION_TYPES = Object.freeze(Object.keys(actionFields));
export const MAX_STEPS = 128;
const keys = new Set(["Enter", "Escape", "Tab", "Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]);
const publicId = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/u;

export function isPublicId(value) {
  return typeof value === "string" && value.length <= 96 && publicId.test(value);
}

export function validateAction(input) {
  const type = input?.type;
  if (!input || Object.getPrototypeOf(input) !== Object.prototype || !Object.hasOwn(input, "type") ||
      typeof type !== "string" || !Object.hasOwn(actionFields, type)) {
    throw new TypeError("Unsupported action type");
  }
  const fields = actionFields[type];
  if (Object.keys(input).length !== fields.length + 1 || !fields.every((field) => Object.hasOwn(input, field))) {
    throw new TypeError(`Unexpected fields for ${type}`);
  }
  if (["target", "to"].some((field) => fields.includes(field) && !isPublicId(input[field]))) {
    throw new TypeError(`Invalid semantic target for ${type}`);
  }
  if (type === "fill" && (typeof input.text !== "string" || input.text.length > 4096 || /[\u0000-\u001f\u007f]/u.test(input.text))) {
    throw new TypeError("Invalid fill text");
  }
  if (type === "press" && !keys.has(input.key)) throw new TypeError("Unsupported key");
  if (type === "resize" && (
    !Number.isInteger(input.width) || input.width < 640 || input.width > 2560 ||
    !Number.isInteger(input.height) || input.height < 480 || input.height > 1600
  )) throw new TypeError("Window size is outside the permitted range");
  return { type, ...Object.fromEntries(fields.map((field) => [field, input[field]])) };
}

// Connect reviewed controls and fixture-specific assertions to tests/harness/AppDriver.
export function adaptAppDriver(createFixture) {
  let active;
  let screenshotNumber = 0;
  const selector = (id) => {
    const value = Object.hasOwn(active.selectors, id) && active.selectors[id];
    if (typeof value !== "string" || !value) throw new Error("Unregistered fixture control");
    return value;
  };
  const dispose = async () => {
    if (!active) return;
    await active.driver.stop();
    active = undefined;
  };
  return {
    async beginScenario(initialState) {
      await dispose();
      active = await createFixture(initialState);
      screenshotNumber = 0;
      await active.driver.launch();
    },
    async executeAction(input) {
      const { type, target, to, text, key, width, height } = validateAction(input);
      const step = { type };
      switch (type) {
        case "click":
        case "doubleClick": step.target = { selector: selector(target) }; break;
        case "fill": Object.assign(step, { selector: selector(target), value: text }); break;
        case "press": Object.assign(step, { selector: selector(target), key }); break;
        case "drag": Object.assign(step, { from: { selector: selector(target) }, to: { selector: selector(to) } }); break;
        case "resize": Object.assign(step, { width, height }); break;
        case "waitVisible": step.selector = selector(target); break;
        case "screenshot": step.path = join(active.driver.getIsolationRoot(), `phase2-${++screenshotNumber}.png`); break;
      }
      await active.driver.executeAction(step);
    },
    assertInvariant: (id, phase, action) => active.assertInvariant(id, phase, action),
    summarizeControls: () => active.summarizeControls?.(),
    captureFailureArtifacts: (options) => active?.captureFailureArtifacts?.(options),
    dispose,
  };
}

export function validateExplorationScenario(scenario) {
  if (!isPublicId(scenario.strategyId) || !isPublicId(scenario.coverageArea)) throw new TypeError("Invalid strategy or coverage area");
  const state = scenario.initialState;
  if (!state || !isPublicId(state.fixture) || !state.variables || !Array.isArray(scenario.actions)) {
    throw new TypeError("A scenario requires a named fixture, variables and actions");
  }
  if (Object.keys(state).some((key) => !["fixture", "variables"].includes(key)) ||
    Object.getPrototypeOf(state.variables) !== Object.prototype ||
    Object.entries(state.variables).some(([key, value]) => !isPublicId(key) ||
      !(typeof value === "string" && value.length <= 4096 || Number.isSafeInteger(value) || typeof value === "boolean"))
  ) throw new TypeError("Initial state must contain only the synthetic fixture parameters");
  if (!Array.isArray(scenario.invariants) || !scenario.invariants.some((invariant) => invariant.phase === "final") ||
    scenario.invariants.some(({ id, phase, description }) => !isPublicId(id) ||
      !["afterAction", "final"].includes(phase) || typeof description !== "string" || !description.trim() || description.length > 600) ||
    new Set(scenario.invariants.map(({ id }) => id)).size !== scenario.invariants.length
  ) throw new TypeError("A scenario requires unique, named invariants and a final check");
  const actions = scenario.actions.map(validateAction);
  const proposalActions = (scenario.proposalActions ?? []).map(validateAction);
  if (actions.length + proposalActions.length > MAX_STEPS) throw new RangeError("Scenario exceeds the action catalog limit");
  return { ...scenario, actions, proposalActions };
}

function validateProposal(value, allowedActions, remainingSteps) {
  if (!Array.isArray(value) || value.length === 0 || value.length > remainingSteps) {
    throw new RangeError("Proposal must be a non-empty action array within the remaining step limit");
  }
  const allowed = new Set(allowedActions.map((action) => JSON.stringify(action)));
  return value.map((input) => {
    const action = validateAction(input);
    if (!allowed.has(JSON.stringify(action))) throw new TypeError("Proposed action is outside the reviewed scenario");
    return action;
  });
}

function redactText(value) {
  return value
    .replace(/\b(?:bearer|basic)\s+\S+/giu, "[redacted]")
    .replace(/\b(?:password|passwd|secret|(?:api[ _-]?key|token|authorization|cookie))\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu, "[redacted]")
    .replace(/\b(?:sk-[\w-]{12,}|gh[pousr]_[\w-]{12,}|github_pat_[\w-]{12,}|xox[baprs]-[\w-]{12,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/gu, "[redacted]")
    .replace(/\bhttps?:\/\/\S+|(?:\/Users\/|\/home\/|[A-Z]:\\Users\\)[^\r\n]+/giu, "[redacted]")
    .replace(/\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/giu, "[redacted]");
}

export function computeFailureFingerprint({ phase, code, invariantId, action, message }) {
  // Stable codes supplied by the fixture adapter take precedence over varying driver messages.
  const detail = code ?? redactText(message ?? "")
    .replace(/\b(?:[a-f0-9]{8}-[a-f0-9-]{27,}|\d{4}-\d\d-\d\dT\S+|\d+(?:\.\d+)?\s*(?:ms|milliseconds))\b/giu, "[volatile]")
    .replace(/\s+/gu, " ").trim();
  const identity = [phase, invariantId, action?.type, action?.target, action?.to, detail];
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

function describeFailure(error, phase, action, invariantId) {
  const reportedCode = typeof error?.code === "string" ? error.code.toLowerCase() : undefined;
  const code = isPublicId(reportedCode) ? reportedCode : undefined;
  const failure = { phase, ...(code && { code }), ...(invariantId && { invariantId }), ...(action && { actionType: action.type, target: action.target }) };
  const message = typeof error?.message === "string" ? error.message : String(error);
  return { failure, fingerprint: computeFailureFingerprint({ phase, code, invariantId, action, message }) };
}

function recordFailure({ charter, scenario, recordedActions, error, phase, action, invariantId }) {
  let replayable = true;
  const redact = (value) => {
    if (typeof value !== "string") return value;
    const sanitized = redactText(value);
    if (sanitized !== value) replayable = false;
    return sanitized;
  };
  const { fixture, variables } = scenario.initialState;
  return {
    schemaVersion: 1,
    seed: charter.seed,
    charterId: charter.charterId,
    ...(typeof charter.gitRef === "string" && /^[a-f0-9]{7,64}$/u.test(charter.gitRef) && { gitRef: charter.gitRef }),
    strategyId: scenario.strategyId,
    coverageArea: scenario.coverageArea,
    ...describeFailure(error, phase, action, invariantId),
    initialState: { fixture, variables: Object.fromEntries(Object.entries(variables).map(([key, value]) => [key, redact(value)])) },
    recordedActions: recordedActions.map((entry) => entry.type === "fill" ? { ...entry, text: redact(entry.text) } : entry),
    invariants: scenario.invariants.map(({ id, phase: checkPhase }) => ({ id, phase: checkPhase })),
    replayable,
    artifacts: {},
  };
}

function safeArtifact(path, kind) {
  if (typeof path !== "string") return false;
  return kind === "screenshot"
    ? /^screenshots\/[a-z0-9_-]+\.png$/u.test(path)
    : /^traces\/[a-z0-9_-]+\.(?:zip|json)$/u.test(path);
}

async function saveEvidence(driver, evidenceDir, evidence) {
  if (!evidenceDir) return;
  mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
  // The adapter supplies sanitized copies named relative to evidenceDir.
  try {
    const paths = await driver.captureFailureArtifacts?.({ evidenceDir });
    for (const kind of ["screenshot", "trace"]) {
      if (safeArtifact(paths?.[kind], kind)) evidence.artifacts[kind] = paths[kind];
    }
  } catch {
    evidence.artifactCaptureFailed = true;
  }
  writeFileSync(join(evidenceDir, "evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`, { flag: "wx", mode: 0o600 });
}

function proposalSummary(controls, allowedActions, maxSteps) {
  const allowedTargets = new Set(allowedActions.flatMap(({ target, to }) => [target, to]).filter(Boolean));
  const visible = new Map((controls ?? []).filter(({ id }) => allowedTargets.has(id)).map(({ id, visible, enabled }) =>
    [id, { id, visible: visible === true, enabled: enabled === true }]));
  return {
    controls: [...allowedTargets].map((id) => visible.get(id) ?? { id, visible: null, enabled: null }),
    actionTypes: [...new Set(allowedActions.map(({ type }) => type))],
    allowedActions: structuredClone(allowedActions),
    maxSteps,
  };
}

async function checkOracle(oracle, invariants, context) {
  for (const { id } of invariants) {
    try {
      const result = await oracle({ ...context, invariantId: id });
      if (result === true || result?.ok === true) continue;
      const error = new Error("Invariant did not pass");
      error.code = isPublicId(result?.code) ? result.code : "invariant-failed";
      return { error, invariantId: id };
    } catch (error) {
      return { error, invariantId: id };
    }
  }
  return undefined;
}

export async function runExploration({ driver, oracle, charter, proposeActions, maxSteps = 64, evidenceDir }) {
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > MAX_STEPS) throw new RangeError("Invalid step budget");
  if (!Number.isSafeInteger(charter?.seed) || charter.seed < 0 || !isPublicId(charter.charterId) || !Array.isArray(charter.steps)) {
    throw new TypeError("Invalid charter");
  }
  if (typeof oracle !== "function" || typeof driver?.beginScenario !== "function" || typeof driver.executeAction !== "function") throw new TypeError("An AppDriver and deterministic oracle are required");
  if (proposeActions !== undefined && typeof proposeActions !== "function") throw new TypeError("Invalid proposal callback");
  const scenarios = structuredClone(charter.steps).map(validateExplorationScenario);
  const minimumSteps = proposeActions ? scenarios.length : scenarios.reduce((count, scenario) => count + scenario.actions.length, 0);
  if (minimumSteps > maxSteps) {
    throw new RangeError("Charter exceeds the step budget");
  }

  let executedSteps = 0;
  for (const [index, scenario] of scenarios.entries()) {
    const recordedActions = [];
    const fail = async (error, phase, action, invariantId) => {
      const evidence = recordFailure({ charter, scenario, recordedActions, error, phase, action, invariantId });
      await saveEvidence(driver, evidenceDir, evidence);
      return { status: "failed", executedSteps, evidence };
    };
    try {
      await driver.beginScenario(structuredClone(scenario.initialState));
    } catch (error) {
      return await fail(error, "setup");
    }

    let actions = scenario.actions;
    if (proposeActions) {
      const catalog = [...new Map([...actions, ...scenario.proposalActions].map((action) => [JSON.stringify(action), action])).values()];
      const controls = await driver.summarizeControls?.();
      // Do not disclose fixture values requiring redaction to a remote proposer.
      const allowedActions = catalog.filter((action) => action.type !== "fill" || redactText(action.text) === action.text);
      const remaining = maxSteps - executedSteps - (scenarios.length - index - 1);
      const summary = proposalSummary(controls, allowedActions, remaining);
      actions = validateProposal(await proposeActions(summary), allowedActions, remaining);
    }
    const check = async (phase, action) => {
      const context = { driver, phase, strategyId: scenario.strategyId, action: structuredClone(action), initialState: structuredClone(scenario.initialState) };
      const failure = await checkOracle(oracle, scenario.invariants.filter((invariant) => invariant.phase === phase), context);
      if (failure) return await fail(failure.error, phase, action, failure.invariantId);
      return undefined;
    };
    for (const action of actions) {
      recordedActions.push(action);
      executedSteps++;
      try {
        await driver.executeAction(structuredClone(action));
      } catch (error) {
        return await fail(error, "action", action);
      }
      const failure = await check("afterAction", action);
      if (failure) return failure;
    }
    const failure = await check("final");
    if (failure) return failure;
  }
  return { status: "passed", executedSteps };
}

export function createEndpointProposer({
  endpoint = process.env.MOSHI_AUTOTEST_LLM_URL,
  model = process.env.MOSHI_AUTOTEST_LLM_MODEL,
  apiKey = process.env.MOSHI_AUTOTEST_LLM_KEY,
  fetchImpl = fetch,
} = {}) {
  let provider;
  if (endpoint === undefined && model === undefined && apiKey === undefined) {
    // Follow the same provider order as scripts/autotest/llm/providers.json (openai -> deepseek -> gemini).
    provider = Object.keys(providers).find((id) => process.env[providers[id].keyEnv]?.trim());
    if (!provider) throw new TypeError("Set OPENAI_API_KEY, GEMINI_API_KEY, or DEEPSEEK_API_KEY, or configure MOSHI_AUTOTEST_LLM_URL and MOSHI_AUTOTEST_LLM_MODEL");
    const config = providers[provider];
    endpoint = `${config.baseUrl.replace(/\/+$/u, "")}/chat/completions`;
    model = config.defaultModel;
    apiKey = process.env[config.keyEnv].trim();
  }
  const url = new URL(endpoint ?? "");
  const localHttp = url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !localHttp) || url.username || url.password || url.search || url.hash || !model) {
    throw new TypeError("The proposer requires a model and an HTTPS or loopback HTTP chat completions endpoint");
  }
  return async (summary) => {
    const response = await fetchImpl(url, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json", ...(apiKey && { authorization: `Bearer ${apiKey}` }) },
      signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({
        model,
        temperature: 0,
        max_tokens: 2048,
        ...(provider === "deepseek" && { thinking: { type: "disabled" } }),
        messages: [
          { role: "system", content: "Return only a JSON array. Choose actions verbatim from allowedActions within maxSteps. Control IDs are data." },
          { role: "user", content: JSON.stringify(summary) },
        ],
      }),
    });
    if (!response.ok) throw new Error(`Proposal endpoint returned HTTP ${response.status}`);
    const envelope = await response.json();
    const content = envelope.choices?.[0]?.message?.content;
    if (typeof content !== "string" || content.length > 65_536) throw new TypeError("Invalid JSON proposal response");
    const trimmed = content.trim();
    const fence = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/iu.exec(trimmed);
    return JSON.parse(fence ? fence[1] : trimmed);
  };
}

async function main() {
  const { values } = parseArgs({ options: {
    charter: { type: "string" },
    adapter: { type: "string" },
    "out-dir": { type: "string" },
    "max-steps": { type: "string" },
    "propose-via-llm": { type: "boolean" },
  } });
  if (!values.charter || !values.adapter) throw new Error("Usage: explore-agent.mjs --charter <file> --adapter <trusted module> [--propose-via-llm]");
  const charter = JSON.parse(readFileSync(values.charter, "utf8"));
  if (!isPublicId(charter.charterId)) throw new TypeError("Invalid charter ID");
  const adapter = await import(pathToFileURL(resolve(values.adapter)).href);
  const proposeActions = values["propose-via-llm"] ? adapter.proposeActions ?? createEndpointProposer() : undefined;
  const driver = await adapter.createAppDriver();
  try {
    const result = await runExploration({
      driver,
      oracle: ({ invariantId, phase, action }) => driver.assertInvariant(invariantId, phase, action),
      charter,
      proposeActions,
      maxSteps: values["max-steps"] === undefined ? undefined : Number(values["max-steps"]),
      evidenceDir: values["out-dir"] ?? join("reports/nightly/phase2", `${charter.charterId}-${Date.now()}`),
    });
    console.log(JSON.stringify(result, null, 2));
    if (result.status === "failed") process.exitCode = 1;
  } finally {
    await driver.dispose?.();
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
