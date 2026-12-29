import { describe, expect, it } from "vitest";
import { terminalAgent } from "../../../shared/agent-catalog";
import { launchModelEfforts, launchModelOptions } from "./agent-launch-models";

describe("Agent launch model choices", () => {
  it("prefers discovered metadata when the local catalog also supplies the same fallback alias", () => {
    const options = launchModelOptions(terminalAgent("claude"), [
      { provider: "claude", id: "opus", label: "Discovered", supportedEfforts: ["high"] },
      { provider: "claude", id: "opus", label: "Fallback", supportedEfforts: ["low", "medium", "high", "max"], catalogSource: "fallback" },
    ]);
    expect(options.map((option) => option.id)).toEqual(["opus"]);
    expect(launchModelEfforts(terminalAgent("claude"), "opus", options)).toEqual(["high"]);
  });
  it("filters effort by selected model, keeps explicit no-effort metadata, and falls back for custom models", () => {
    const agent = terminalAgent("codex");
    const options = launchModelOptions(agent, [
      { provider: "codex", id: "small", label: "Small", supportedEfforts: ["auto", "low", "medium"] },
      { provider: "codex", id: "plain", label: "Plain", supportedEfforts: [] },
    ]);
    expect(launchModelEfforts(agent, "small", options)).toEqual(["low", "medium"]);
    expect(launchModelEfforts(agent, "plain", options)).toEqual([]);
    expect(launchModelEfforts(agent, "custom", options)).toEqual(agent.efforts);
  });
  it("uses the shipped serializable seeds for other Agents and marks them as fallback", () => {
    const options = launchModelOptions(terminalAgent("gemini"), []);
    expect(options.some((option) => option.id === "gemini-2.5-pro")).toBe(true);
    expect(options.every((option) => option.fallback)).toBe(true);
    expect(launchModelEfforts(terminalAgent("gemini"), "gemini-2.5-pro", options)).toEqual([]);
  });
});

it("resolves embedded effort IDs and honors explicit empty family metadata", () => {
  const agent = terminalAgent("antigravity");
  const options = launchModelOptions(agent, [
    { provider: "antigravity", id: "neon", label: "Neon", supportedEfforts: ["high", "xhigh"], variants: { xhigh: "neon-xhigh" } },
    { provider: "antigravity", id: "", label: "Default", supportedEfforts: [] },
  ]);
  expect(launchModelEfforts(agent, "neon-xhigh", options)).toEqual(["high", "xhigh"]);
  expect(launchModelEfforts(agent, "", options)).toEqual([]);
  expect(launchModelEfforts(agent, "orchestrator", options)).toEqual([]);
});
