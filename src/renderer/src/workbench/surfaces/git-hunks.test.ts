import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { buildContextualHunkPatch, originalLineForModifiedLine } from "./git-hunks";

it("unstages the selected indexed hunk after large unstaged insertions shift the working cursor", () => {
  const repo = mkdtempSync(join(tmpdir(), "moshi-partial-hunk-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  try {
    git("init", "-q");
    const original = Array.from({ length: 80 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
    const staged = original.replace("line 10\n", "staged ten\n").replace("line 60\n", "staged sixty\n");
    const working = Array.from({ length: 60 }, (_, i) => `unstaged ${i}\n`).join("") + staged;
    writeFileSync(join(repo, "a.ts"), original);
    git("add", "a.ts");
    git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "initial");
    writeFileSync(join(repo, "a.ts"), staged);
    git("add", "a.ts");
    writeFileSync(join(repo, "a.ts"), working);
    const indexLine = originalLineForModifiedLine(staged, working, 70);
    expect(indexLine).toBe(10);
    const patch = buildContextualHunkPatch("a.ts", original, staged, indexLine)!;
    execFileSync("git", ["-C", repo, "apply", "--cached", "-R", "-"], { input: patch });
    expect(git("show", ":a.ts")).toBe(original.replace("line 60\n", "staged sixty\n"));
    expect(readFileSync(join(repo, "a.ts"), "utf8")).toBe(working);
    // Staging the independent leading hunk uses index -> working tree and preserves the remaining staged edit.
    const index = git("show", ":a.ts");
    const stagePatch = buildContextualHunkPatch("a.ts", index, working, 1)!;
    execFileSync("git", ["-C", repo, "apply", "--cached", "-"], { input: stagePatch });
    expect(git("show", ":a.ts")).toBe(working.replace("staged ten\n", "line 10\n"));
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

it("maps deletions and lines inside an insertion without producing zero-based Git coordinates", () => {
  expect(originalLineForModifiedLine("a\nb\nc\nd", "a\nd", 2)).toBe(4);
  expect(originalLineForModifiedLine("a\nb", "new\na\nb", 1)).toBe(1);
  expect(originalLineForModifiedLine("a\nb", "new\r\na\r\nb", 3)).toBe(2);
  expect(buildContextualHunkPatch("a.ts", "same", "same", 1)).toBeNull();
});
