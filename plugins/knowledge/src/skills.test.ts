import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseFrontMatter } from "./knowledge/entries";
import { KB_TOOL_NAMES } from "./mcp/tools";

const skillsDir = join(__dirname, "..", "skills");

describe("agent-side skills", () => {
  const names = readdirSync(skillsDir);

  it("ships the five commands", () => {
    expect(names.sort()).toEqual(["kb-distill", "kb-handover", "kb-lookup", "kb-make-skill", "kb-summary"].sort());
  });

  it.each(names)("%s has a name, a description and only uses tools that exist", (name) => {
    const text = readFileSync(join(skillsDir, name, "SKILL.md"), "utf8");
    const { meta, body } = parseFrontMatter(text);
    expect(meta.name).toBe(name);
    expect(typeof meta.description === "string" && meta.description.length > 10).toBe(true);
    expect(body).not.toMatch(/\p{Script=Han}/u);
    const used = body.match(/kb_[a-z_]+/g) ?? [];
    expect(used.length).toBeGreaterThan(0);
    for (const tool of used) expect(KB_TOOL_NAMES).toContain(tool);
  });
});
