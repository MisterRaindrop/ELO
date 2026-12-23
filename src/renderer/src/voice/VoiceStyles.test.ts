import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const styles = readFileSync(new URL("./VoiceSidebar.css", import.meta.url), "utf8");

describe("Voice settings styles", () => {
  it("keeps a checkbox next to its words instead of drawing it as a full-width text field", () => {
    expect(styles).toMatch(/\.local-voice-settings label > input:not\(\[type="checkbox"\]\)/);
    expect(styles).not.toMatch(/\.local-voice-settings label > input[ ,{]/);
    expect(styles.match(/\.local-voice-settings label\.local-voice-stack__option \{([^}]*)}/)?.[1]).toContain("display: flex");
  });
});
