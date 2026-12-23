// Suppresses interactive CLI startup update prompts/auto-updaters when launched by Moshi Hub,
// so first-turn prompts are never hijacked by an "Update available?" screen.
// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.

import type { TerminalAgentId } from "./agent-catalog";

export const STARTUP_UPDATE_PROMPT_SUPPRESSION_ARGS: Partial<
  Record<TerminalAgentId, readonly string[]>
> = {
  codex: ["-c", "check_for_update_on_startup=false"],
  cursor: ["--disable-auto-update"],
  copilot: ["--no-auto-update"],
  aider: ["--no-check-update", "--no-show-release-notes"],
};

export const STARTUP_UPDATE_PROMPT_SUPPRESSION_ENV: Partial<
  Record<TerminalAgentId, Readonly<Record<string, string>>>
> = {
  claude: { DISABLE_AUTOUPDATER: "1" },
  opencode: { OPENCODE_DISABLE_AUTOUPDATE: "true" },
  opencode2: { OPENCODE_DISABLE_AUTOUPDATE: "true" },
  antigravity: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
  grok: { GROK_DISABLE_AUTOUPDATER: "1" },
  kimi: { KIMI_CODE_NO_AUTO_UPDATE: "1", KIMI_CLI_NO_AUTO_UPDATE: "1" },
  pi: { PI_SKIP_VERSION_CHECK: "1" },
  codebuddy: { DISABLE_AUTOUPDATER: "1" },
};

/**
 * Returns suppression env vars that do not overwrite explicit user-configured env keys.
 */
export function startupUpdateSuppressionEnv(
  agent: TerminalAgentId,
  existingEnv?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const defaults = STARTUP_UPDATE_PROMPT_SUPPRESSION_ENV[agent];
  if (!defaults) return {};
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(defaults)) {
    if (existingEnv && Object.prototype.hasOwnProperty.call(existingEnv, key) && existingEnv[key] !== undefined) {
      continue;
    }
    result[key] = value;
  }
  return result;
}

/**
 * Returns suppression CLI arguments unless the user's extraArgs already configure the same flag/key.
 */
export function startupUpdateSuppressionArgs(
  agent: TerminalAgentId,
  existingArgs: readonly string[] = [],
): string[] {
  const defaults = STARTUP_UPDATE_PROMPT_SUPPRESSION_ARGS[agent];
  if (!defaults || defaults.length === 0) return [];
  if (agent === "codex") {
    const alreadyConfigured = existingArgs.some((arg) =>
      arg.includes("check_for_update_on_startup"),
    );
    return alreadyConfigured ? [] : [...defaults];
  }
  const normalized = new Set(existingArgs.map((arg) => (arg.startsWith("--") ? arg.split("=", 1)[0] : arg)));
  if (agent === "cursor") {
    return normalized.has("--disable-auto-update") || normalized.has("--auto-update") || normalized.has("--no-disable-auto-update")
      ? []
      : [...defaults];
  }
  if (agent === "copilot") {
    return normalized.has("--no-auto-update") || normalized.has("--auto-update") ? [] : [...defaults];
  }
  if (agent === "aider") {
    return defaults.filter((flag) => {
      if (flag === "--no-check-update") return !normalized.has("--no-check-update") && !normalized.has("--check-update");
      if (flag === "--no-show-release-notes") return !normalized.has("--no-show-release-notes") && !normalized.has("--show-release-notes");
      return !normalized.has(flag);
    });
  }
  return defaults.filter((flag) => !normalized.has(flag));
}
