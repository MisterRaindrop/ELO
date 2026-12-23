import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

describe("wiki build", () => {
  it("bundles the panel into one self-contained script with no network references", () => {
    const out = mkdtempSync(join(tmpdir(), "moshi-wiki-build-"));
    try {
      execFileSync(process.execPath, [join(__dirname, "build.mjs"), out], { stdio: "pipe" });
      const app = readFileSync(join(out, "app.js"), "utf8");
      const html = readFileSync(join(out, "index.html"), "utf8");
      expect(app).not.toMatch(/\bimport\s*[({"']/);
      expect(app).not.toMatch(/\bfetch\(|XMLHttpRequest|WebSocket|EventSource/);
      expect(html).toContain('src="./app.js"');
      expect(html).not.toMatch(/src="https?:/);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});
