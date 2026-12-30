import { describe, expect, it } from "vitest";
import { hooklessTakeoverReason, hooklessTerminalAgent, keysForChoice, parseChoiceMenu, pendingInput } from "./AgentTerminal";

describe("pendingInput", () => {
  it("ignores a placeholder only while all visible text stays dim or grey", () => {
    expect(pendingInput("› \x1b[1;2mAsk \x1b[0;90mCodex\x1b[0m")).toBeUndefined();
    expect(pendingInput("› \x1b[2mHint\x1b[22m draft")).toBe("Hint draft");
    expect(pendingInput("❯ \x1b[38;5;245mHint\x1b[39m draft")).toBe("Hint draft");
  });

  it("keeps colour parameters separate from dim and grey attributes", () => {
    expect(pendingInput("> \x1b[38;2;90;20;30mdraft\x1b[0m")).toBe("draft");
    expect(pendingInput("› \x1b[48;5;2mdraft\x1b[0m")).toBe("draft");
  });
});

describe("Agent terminal choice menus", () => {
  it("parses a numbered single-choice prompt and navigates from the highlighted row", () => {
    const menu = parseChoiceMenu([
      "Choose the model for this session",
      "› 1. Keep current model",
      "  2. Switch to reserve model",
      "  3. Cancel",
      "enter to confirm · esc to cancel",
    ].join("\n"));
    expect(menu).toEqual({
      prompt: "Choose the model for this session",
      highlightedIndex: 0,
      multiple: false,
      options: [
        { id: "1", label: "Keep current model" },
        { id: "2", label: "Switch to reserve model" },
        { id: "3", label: "Cancel" },
      ],
    });
    expect(keysForChoice(menu!, ["3"])).toEqual(["Down", "Down", "Enter"]);
  });

  it("keeps checkbox selections and emits toggles before submitting", () => {
    const menu = parseChoiceMenu([
      "Select the checks to run",
      "  1. ☑ Unit tests",
      "› 2. ☐ Typecheck",
      "  3. ☐ Build",
      "space to select · enter to submit · esc to cancel",
    ].join("\n"));
    expect(menu?.multiple).toBe(true);
    expect(menu?.options[0]).toMatchObject({ selected: true });
    expect(keysForChoice(menu!, ["1", "3"])).toEqual(["Down", "Space", "Enter"]);
  });

  it("does not mistake numbered output without a highlighted menu and Enter hint for a prompt", () => {
    expect(parseChoiceMenu("Results:\n1. passed\n2. failed\n› Ask Codex to do anything")).toBeUndefined();
  });
});

describe("hooklessTerminalAgent", () => {
  it("names a catalog Agent without hooks by its process, never Claude Code, Codex or an interpreter", () => {
    expect(hooklessTerminalAgent("goose")?.id).toBe("goose");
    expect(hooklessTerminalAgent("cursor-agent")?.label).toBe("Cursor");
    expect(hooklessTerminalAgent("claude")).toBeUndefined();
    expect(hooklessTerminalAgent("codex")).toBeUndefined();
    expect(hooklessTerminalAgent("node")).toBeUndefined();
    expect(hooklessTerminalAgent(undefined)).toBeUndefined();
  });

  it("says why a Bot does not take it over, offering its ACP session where it has one", () => {
    expect(hooklessTakeoverReason("work", hooklessTerminalAgent("gemini")!)).toContain("把 Agent 设为 Gemini");
    expect(hooklessTakeoverReason("work", hooklessTerminalAgent("aider")!)).not.toContain("ACP");
  });
});
