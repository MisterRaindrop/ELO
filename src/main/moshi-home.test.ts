import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  MOSHI_HOME_DIR_NAME,
  MOSHI_HOME_RELATIVE,
  PYTHON_MOSHI_HOME,
  resolveMoshiHomeDir,
  resolveMoshiPath,
  SHELL_MOSHI_HOME,
} from "./moshi-home";
import { isolatedTestEnvironment } from "./runtime-profile";

const REPO_ROOT = resolve(import.meta.dirname, "../..");

/**
 * Modules intentionally keeping remote-SSH `$HOME/.moshi/...` or repo-local `.moshi/`
 * protocol strings (not local desktop home state). Every other non-test module under
 * `src/main/` and `src/daemon/` must go through `src/shared/moshi-paths.ts` / `src/main/moshi-home.ts`.
 */
const ALLOWED_RAW_DOT_MOSHI_FILES = new Set([
  "src/main/agent-hub/remote-mcp-installer.ts",
  "src/main/agent-hub/remote-skill-installer.ts",
  "src/main/autopilot/AutopilotRuntime.ts",
  "src/main/autopilot/WorkspaceConfig.ts",
  "src/main/autopilot/WorktreeRuntime.ts",
  "src/main/bootstrap/mobile-bootstrap.ts",
  "src/main/bootstrap/uplink-bootstrap.ts",
  "src/main/bots/bot-computers.ts",
  "src/main/hosts/host-session-meta-sync.ts",
  "src/main/hosts/host-task-projection.ts",
  "src/main/hosts/pending-up-tickets.ts",
  "src/main/hosts/uplink-core-deployer.ts",
  "src/main/mobile/mobile-project-scripts.ts",
  "src/main/remote-daemon/remote-daemon-hosts.ts",
  "src/main/remote-daemon/remote-daemon-installer.ts",
  "src/main/remote-daemon/remote-daemon-scripts.ts",
]);

function walkTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const info = statSync(full);
    if (info.isDirectory()) {
      walkTsFiles(full, out);
    } else if (full.endsWith(".ts") && !full.endsWith(".test.ts")) {
      out.push(full);
    }
  }
  return out;
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//gu, "")
    .replace(/^\s*\/\/.*$/gmu, "");
}

describe("moshi-home isolation and single source of truth", () => {
  it("resolves precedence: explicit homeDir > MOSHI_HOME > MOSHI_TEST_PROFILE_DIR > HOME", () => {
    expect(
      resolveMoshiHomeDir({
        homeDir: "/tmp/custom-home",
        env: { MOSHI_HOME: "/tmp/override", MOSHI_TEST_PROFILE_DIR: "/tmp/test-root", HOME: "/tmp/env-home" },
      }),
    ).toBe(resolve("/tmp/custom-home", MOSHI_HOME_DIR_NAME));

    expect(
      resolveMoshiHomeDir({
        env: { MOSHI_HOME: "/tmp/override", MOSHI_TEST_PROFILE_DIR: "/tmp/test-root", HOME: "/tmp/env-home" },
      }),
    ).toBe(resolve("/tmp/override"));

    expect(
      resolveMoshiHomeDir({
        env: { MOSHI_TEST_PROFILE_DIR: "/tmp/test-root", HOME: "/tmp/env-home" },
      }),
    ).toBe(resolve("/tmp/test-root", "home", MOSHI_HOME_DIR_NAME));

    expect(resolveMoshiHomeDir({ env: { HOME: "/tmp/env-home" } })).toBe(
      resolve("/tmp/env-home", MOSHI_HOME_DIR_NAME),
    );
    expect(resolveMoshiPath(["state", "pane-1.json"], { env: { MOSHI_HOME: "/tmp/qa-moshi" } })).toBe(
      join(resolve("/tmp/qa-moshi"), "state", "pane-1.json"),
    );
  });

  it("exports MOSHI_HOME inside isolatedTestEnvironment", () => {
    const env = isolatedTestEnvironment("/tmp/elo-qa-profile", {});
    expect(env.HOME).toBe("/tmp/elo-qa-profile/home");
    expect(env.MOSHI_HOME).toBe(`/tmp/elo-qa-profile/home/${MOSHI_HOME_DIR_NAME}`);
    expect(MOSHI_HOME_RELATIVE.state).toBe(".moshi/state");
  });

  it("SHELL_MOSHI_HOME honors MOSHI_HOME override and falls back to $HOME/.moshi", () => {
    const fallback = execFileSync("/bin/sh", ["-c", `printf '%s' "${SHELL_MOSHI_HOME}"`], {
      env: { HOME: "/tmp/default-home", PATH: "/usr/bin:/bin" },
      encoding: "utf8",
    });
    expect(fallback).toBe("/tmp/default-home/.moshi");

    const overridden = execFileSync("/bin/sh", ["-c", `printf '%s' "${SHELL_MOSHI_HOME}"`], {
      env: { HOME: "/tmp/default-home", MOSHI_HOME: "/tmp/qa-moshi", PATH: "/usr/bin:/bin" },
      encoding: "utf8",
    });
    expect(overridden).toBe("/tmp/qa-moshi");
  });

  it("PYTHON_MOSHI_HOME honors MOSHI_HOME override and falls back to ~/.moshi", () => {
    const fallback = execFileSync("python3", ["-c", `import os,sys; sys.stdout.write(${PYTHON_MOSHI_HOME})`], {
      env: { HOME: "/tmp/default-home", PATH: "/usr/bin:/bin" },
      encoding: "utf8",
    });
    expect(fallback).toBe("/tmp/default-home/.moshi");

    const overridden = execFileSync("python3", ["-c", `import os,sys; sys.stdout.write(${PYTHON_MOSHI_HOME})`], {
      env: { HOME: "/tmp/default-home", MOSHI_HOME: "/tmp/qa-moshi", PATH: "/usr/bin:/bin" },
      encoding: "utf8",
    });
    expect(overridden).toBe("/tmp/qa-moshi");
  });

  it("prevents new hardcoded ~/.moshi home paths outside src/shared/moshi-paths.ts and explicit remote/repo allowlist", () => {
    const offenders: string[] = [];
    const rawDotMoshiPath = /(?:\$HOME\/|~\/|["'])\.moshi(?:\/|["'])/u;
    for (const root of [join(REPO_ROOT, "src/main"), join(REPO_ROOT, "src/daemon")]) {
      for (const file of walkTsFiles(root)) {
        const rel = relative(REPO_ROOT, file).replaceAll("\\", "/");
        if (ALLOWED_RAW_DOT_MOSHI_FILES.has(rel)) continue;
        const code = stripComments(readFileSync(file, "utf8"));
        if (rawDotMoshiPath.test(code)) {
          offenders.push(rel);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
