import { describe, expect, it } from "vitest";
import { findModelOption, fixedEffortForModel, resolveLaunchSelection } from "./agent-launch-selection";
import type { BrainModelOption } from "./bot-contracts";

// Flat agy 1.6.4 models output. The raw IDs are also persisted bindings.
const tsv = `gemini-4-neon-high\tGemini Neon (High)
gemini-4-neon-xhigh\tGemini Neon (XHigh)
gemini-4-neon-medium\tGemini Neon (Medium)
gemini-4-neon-low\tGemini Neon (Low)
gemini-4-carbon-medium\tGemini Carbon (Medium)
gemini-4-carbon-high\tGemini Carbon (High)
gemini-4-carbon-low\tGemini Carbon (Low)
gemini-helium-high\tGemini Helium (High)
gemini-helium-xhigh\tGemini Helium (XHigh)
gemini-helium-medium\tGemini Helium (Medium)
gemini-helium-low\tGemini Helium (Low)
gemini-4-hydrogen-high\tGemini Hydrogen (High)
gemini-4-hydrogen-xhigh\tGemini Hydrogen (XHigh)
gemini-4-hydrogen-medium\tGemini Hydrogen (Medium)
gemini-4-hydrogen-low\tGemini Hydrogen (Low)
gemini-pro-orchestrator-neon\tOrchestrator (Neon)
gemini-pro-orchestrator\tOrchestrator (Carbon)
claude-opus-5-5-low\tClaude Opus 5.5 (Low)
claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)
claude-opus-5-5-high\tClaude Opus 5.5 (High)
claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)
claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)
claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)`;
const neon = "gemini-4-neon";
const variant = "gemini-4-neon-xhigh";
const option: BrainModelOption = {
  provider: "antigravity", id: neon, label: "Gemini Neon", supportedEfforts: ["high", "xhigh"], variants: { xhigh: variant },
};

describe("Antigravity CLI selection", () => {
  const rows = tsv.split("\n").map((row) => row.split("\t"));
  it("covers all 23 raw IDs", () => {
    expect(new Set(rows.map(([id]) => id)).size).toBe(23);
  });

  it.each(rows)("keeps %s as a single fixed CLI argument", (model, label) => {
    const fixed = label.startsWith("Orchestrator") ? "none" : label.match(/\((\w+)\)$/u)?.[1].toLowerCase();
    expect(fixedEffortForModel("antigravity", model)).toBe(fixed);
    expect(resolveLaunchSelection("antigravity", { model, effort: "max" })).toMatchObject({
      ok: true, model, effort: undefined, canonicalEffort: fixed === "none" ? undefined : fixed,
    });
  });

  it.each(["model-20260101", "model-high-speed", "model-high-20260101", "family"])("leaves %s selectable", (model) => {
    expect(fixedEffortForModel("antigravity", model)).toBeUndefined();
  });

  it("uses suffixes only for AGY and gives Orchestrator priority", () => {
    expect(fixedEffortForModel("claude", "opus-high")).toBeUndefined();
    expect(fixedEffortForModel("antigravity", "future-max")).toBe("max");
    expect(fixedEffortForModel("antigravity", "Orchestrator-high")).toBe("none");
  });

  it("keeps the legacy level and reports conflicting intent", () => {
    const input = { model: variant, effort: "high" } as const;
    expect(resolveLaunchSelection("antigravity", input)).toMatchObject({
      ok: true, model: variant, effort: undefined, canonicalModel: neon, canonicalEffort: "xhigh",
      notices: [{ code: "LEGACY_VARIANT_PRECEDENCE" }],
    });
    expect(resolveLaunchSelection("antigravity", { ...input, mode: "strict" })).toMatchObject({ ok: false, code: "MODEL_EFFORT_CONFLICT" });
    expect(resolveLaunchSelection("antigravity", { model: variant, effort: "xhigh", mode: "strict" }))
      .toMatchObject({ ok: true, effort: undefined, notices: [] });
  });

  it("uses a supplied family for an opaque variant ID", () => {
    const family = { ...option, variants: { high: "opaque" } };
    expect(resolveLaunchSelection("antigravity", { model: "opaque", option: family, effort: "low" }))
      .toMatchObject({ model: "opaque", effort: undefined, canonicalModel: neon, canonicalEffort: "high" });
  });

  it("maps an explicit family only with a known variant", () => {
    const input = { model: neon, effort: "xhigh" } as const;
    expect(resolveLaunchSelection("antigravity", { ...input, option })).toMatchObject({
      ok: true, model: variant, effort: undefined, canonicalModel: neon, canonicalEffort: "xhigh",
    });
    expect(resolveLaunchSelection("antigravity", input)).toMatchObject(input);
    expect(resolveLaunchSelection("antigravity", { model: neon, effort: "high", option })).toMatchObject({ model: neon, effort: "high" });
    expect(resolveLaunchSelection("antigravity", { model: neon, effort: "auto", option })).toMatchObject({ model: neon, effort: undefined });
  });

  it.each(["auto", "", undefined] as const)("clears default input %j", (effort) => {
    expect(resolveLaunchSelection("antigravity", { model: "", effort })).toMatchObject({ model: undefined, effort: undefined });
  });

  it("forwards effort without a model even with the default catalog row", () => {
    expect(resolveLaunchSelection("antigravity", { model: "", effort: "low", option: { id: "", supportedEfforts: [] } }))
      .toMatchObject({ model: undefined, effort: "low" });
  });

  it.each([
    ["antigravity", "gemini-pro-orchestrator-neon", undefined],
    ["antigravity", neon, { id: neon, supportedEfforts: [] as BrainModelOption["supportedEfforts"] }],
    ["antigravity", neon, option],
    ["gemini", "gemini", undefined],
    ["opencode", undefined, undefined],
  ] as const)("drops unsupported effort on %s %s or rejects it in strict mode", (agent, model, entry) => {
    const input = { model, effort: "low", option: entry } as const;
    expect(resolveLaunchSelection(agent, input)).toMatchObject({ ok: true, effort: undefined, notices: [{ code: "EFFORT_UNSUPPORTED_FOR_MODEL" }] });
    expect(resolveLaunchSelection(agent, { ...input, mode: "strict" })).toMatchObject({ ok: false, code: "EFFORT_UNSUPPORTED_FOR_MODEL" });
  });
});

it("looks up exact IDs before variants and never crosses providers", () => {
  const other = { ...option, provider: "claude" as const };
  const raw = { ...option, id: variant, variants: undefined };
  expect(findModelOption([other, option], "antigravity", variant)).toEqual({ option, embeddedEffort: "xhigh" });
  expect(findModelOption([option, raw], "antigravity", variant)).toEqual({ option: raw });
  expect(findModelOption([other], "antigravity", neon)).toBeUndefined();
  expect(findModelOption([other], "antigravity", variant)).toBeUndefined();
});

it.each([
  ["-c", "model_reasoning_effort=low"], ["--config=model_reasoning_effort=high"], ["--effort", "medium"],
])("respects configured Codex %s", (...configuredArgs) => {
  expect(resolveLaunchSelection("codex", { effort: "high", configuredArgs })).toMatchObject({
    effort: undefined, notices: [{ code: "EFFORT_ALREADY_CONFIGURED" }],
  });
});

it("avoids injecting a fixed model that conflicts with a configured effort", () => {
  const input = { model: variant, configuredArgs: ["--effort=high"] };
  expect(resolveLaunchSelection("antigravity", input)).toMatchObject({ model: undefined, effort: undefined });
  expect(resolveLaunchSelection("antigravity", { ...input, configuredArgs: ["--effort=xhigh"] })).toMatchObject({ model: variant });
});

it("checks the configured model and stops parsing at --", () => {
  for (const configuredArgs of [["-m", variant], ["--model=" + variant]]) {
    expect(resolveLaunchSelection("antigravity", { model: neon, effort: "low", configuredArgs }))
      .toMatchObject({ model: undefined, effort: undefined, canonicalEffort: "xhigh" });
  }
  expect(resolveLaunchSelection("codex", { model: "gpt", effort: "low", configuredArgs: ["-c", "other=1", "--", "-m", "--effort"] }))
    .toMatchObject({ model: "gpt", effort: "low", notices: [] });
});
