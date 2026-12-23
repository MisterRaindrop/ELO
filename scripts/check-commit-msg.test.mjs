import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { validateCommitMessage } from "./check-commit-msg.mjs";

const script = fileURLToPath(new URL("./check-commit-msg.mjs", import.meta.url));

describe("commit message policy", () => {
  it.each(["feat", "fix", "docs", "style", "refactor", "perf", "test", "build", "ci", "chore", "revert"])(
    "accepts the %s type",
    (type) => expect(validateCommitMessage(`${type}(mac-updater)!: Update behavior\r\n\r\nEnglish details.`)).toBeNull(),
  );

  it.each(["Merge branch 'main'", 'Revert "fix: update provider"'])(
    "allows a Git-generated title in commits only",
    (title) => {
      expect(validateCommitMessage(title)).toBeNull();
      expect(validateCommitMessage(title, { allowGitTitle: false })).toContain("Conventional Commit");
    },
  );

  it.each(["", "Update the release", "feature: add option", "feat: ", "feat:missing space", "feat(): add option"])(
    "rejects malformed title %j",
    (title) => expect(validateCommitMessage(title)).toContain("Conventional Commit"),
  );

  it("enforces the length limit on the title only", () => {
    const title = `fix: ${"x".repeat(95)}`;
    expect(validateCommitMessage(`${title}\n\n${"x".repeat(200)}`)).toBeNull();
    expect(validateCommitMessage(`${title}x`)).toContain("100 characters");
  });

  it.each(["fix: \u4e2d", "fix: update\n\n\u3400", "Merge branch '\uF900'"])(
    "checks both title and body for CJK",
    (message) => expect(validateCommitMessage(message)).toContain("must be in English"),
  );

  it("takes a message file, literal text, or standard input", () => {
    const root = mkdtempSync(join(tmpdir(), "moshi-commit-msg-"));
    try {
      const file = join(root, "COMMIT EDITMSG");
      writeFileSync(file, "fix: update\n\n\u4e2d");
      const fileResult = spawnSync(process.execPath, [script, file], { encoding: "utf8" });
      expect(fileResult.status).toBe(1);
      expect(fileResult.stderr).toContain("must be in English");
      expect(spawnSync(process.execPath, [script, "--text", "feat: add an option"]).status).toBe(0);
      expect(spawnSync(process.execPath, [script, "--stdin"], { input: "docs: clarify setup" }).status).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
