import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const styles = readFileSync(new URL("./bot-workspace.css", import.meta.url), "utf8");

describe("Bot workspace styles", () => {
  it("skips layout and paint for history rows off screen, keeping each row's height once seen", () => {
    // Headless Chrome, 1000 rows: first layout 110 → 15 ms, a scroll step at most 16 → 0.9 ms.
    const rule = styles.match(/\.bot-messages > \.bot-message,[^{]*\{([^}]*)}/s)?.[1] ?? "";
    expect(rule).toContain("content-visibility: auto");
    expect(rule).toContain("contain-intrinsic-block-size: auto");
  });

  it("provides Bot palette tokens on modal backdrops and constrains schedule dialog layout", () => {
    const paletteRule = styles.match(/\.bot-workspace,\s*\.bot-modal-backdrop,[^{]*\{([^}]*)}/s)?.[1] ?? "";
    expect(paletteRule).toContain("--bot-elevated:");
    expect(paletteRule).toContain("--bot-backdrop:");
    expect(paletteRule).toContain("--bot-field-border:");

    const scheduleDialog = styles.match(/\.bot-schedule-dialog\s*\{([^}]*)}/s)?.[1] ?? "";
    expect(scheduleDialog).toContain("grid-template-rows: auto minmax(0, 1fr)");

    const scheduleFooterButtons = styles.match(/\.bot-schedule-form footer button,\s*\.bot-schedule-list footer button\s*\{([^}]*)}/s)?.[1] ?? "";
    expect(scheduleFooterButtons).toContain("flex: 0 0 auto");
  });
});
