import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

let python = false;
try { execFileSync("python3", ["-c", "pass"], { stdio: "ignore" }); python = true; } catch { /* No Python on this machine. */ }

describe("Qwen service process handling (Python, standard library only)", () => {
  it.skipIf(!python)("passes its own tests", () => {
    const result = spawnSync("python3", ["-m", "unittest", "discover", "-s", join(__dirname, "../../../services/qwen-voice"), "-p", "test_*.py"], { encoding: "utf8", timeout: 60_000 });
    expect(result.status, result.stderr).toBe(0);
  }, 70_000);
});
