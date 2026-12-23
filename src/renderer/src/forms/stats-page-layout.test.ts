import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./stats-page.css", import.meta.url), "utf8");

describe("usage grid layout contracts", () => {
  it("wraps the shared counter/usage grid at narrow widths", () => {
    expect(css).toMatch(/@container \(max-width: 640px\)\s*\{\s*\.stats-grid--responsive\s*\{\s*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/u);
    expect(css).toMatch(/@container \(max-width: 400px\)\s*\{\s*\.stats-grid--responsive\s*\{\s*grid-template-columns: minmax\(0, 1fr\)/u);
  });

  it("keeps long all-time intensity grids scrollable inside their panel", () => {
    const shell = css.match(/\.stats-heatmap-shell\s*\{([^}]+)\}/u)![1];
    expect(shell).toMatch(/min-width: 0/u);
    const body = css.match(/\.stats-heatmap__body\s*\{([^}]+)\}/u)![1];
    expect(body).toMatch(/min-width: 0/u);
    const grid = css.match(/\.stats-heatmap\s*\{([^}]+)\}/u)![1];
    expect(grid).toMatch(/overflow-x: auto/u);
    expect(grid).toMatch(/min-width: 0/u);
    const week = css.match(/\.stats-heatmap__week\s*\{([^}]+)\}/u)![1];
    expect(week).toMatch(/min-width: 10px/u);
  });
});
