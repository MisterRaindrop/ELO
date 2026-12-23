// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { paneStyle, TerminalSplitDividers } from "./TerminalSplitDividers";
afterEach(cleanup);
it("reserves half the chosen divider on each adjacent pane and sizes the visible rule", () => {
  expect(paneStyle({ left: 0.5, top: 0, width: 0.5, height: 1 }, 8).left).toBe("calc(50.0000% + 4px)");
  const root = { type: "split" as const, direction: "vertical" as const, ratio: 0.5, first: { type: "leaf" as const, leafId: "a" }, second: { type: "leaf" as const, leafId: "b" } };
  const view = render(<TerminalSplitDividers root={root} thickness={8} onChange={vi.fn()} />);
  expect((view.container.firstElementChild as HTMLElement).style.getPropertyValue("--mh-terminal-divider-thickness")).toBe("8px");
});
