// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { terminalAgent, terminalAgentIds } from "../../../shared/agent-catalog";
import { renderAgentBrandIcon } from "./agent-brand-icons";
import { isValidElement } from "react";
import { AgentGlyph } from "./icons";

afterEach(() => cleanup());

describe("AgentGlyph", () => {
  it("draws Orca brand marks for Claude, Codex, Gemini and catalog Agents, and a terminal fallback", () => {
    const { container } = render(<>
      <AgentGlyph agent="claude" />
      <AgentGlyph agent="codex" />
      <AgentGlyph agent="terminal" />
      <AgentGlyph agent="gemini" size="md" />
      <AgentGlyph agent="unknown-thing" />
    </>);
    const glyphs = [...container.querySelectorAll(".agent-glyph")];
    expect(glyphs.map((glyph) => glyph.className)).toEqual([
      "agent-glyph agent-glyph--claude agent-glyph--brand agent-glyph--sm",
      "agent-glyph agent-glyph--codex agent-glyph--brand agent-glyph--sm",
      "agent-glyph agent-glyph--terminal agent-glyph--sm",
      "agent-glyph agent-glyph--agent agent-glyph--gemini agent-glyph--brand agent-glyph--md",
      "agent-glyph agent-glyph--terminal agent-glyph--sm",
    ]);
    expect(glyphs[3]?.querySelector("svg")).not.toBeNull();
    expect(glyphs[3]).toHaveAttribute("title", "Gemini");
    expect(glyphs.every((glyph) => glyph.getAttribute("aria-hidden") === "true")).toBe(true);
  });
});


it("renders real brand artwork and consistent optional tooltips for all 44 catalog Agents", () => {
  expect(terminalAgentIds).toHaveLength(44);
  for (const id of terminalAgentIds) {
    const brand = renderAgentBrandIcon(id);
    expect(isValidElement(brand), id).toBe(true);
    const { container, unmount } = render(<><AgentGlyph agent={id} /><AgentGlyph agent={id} showTitle={false} /></>);
    const glyphs = container.querySelectorAll(".agent-glyph");
    expect(glyphs[0], id).toHaveClass("agent-glyph--brand");
    expect(glyphs[0].querySelector("svg, img"), id).not.toBeNull();
    expect(glyphs[0].querySelector(".agent-glyph__letters"), id).toBeNull();
    expect(glyphs[0], id).toHaveAttribute("title", terminalAgent(id).label);
    expect(glyphs[1], id).not.toHaveAttribute("title");
    unmount();
  }
});
