import { createHash } from "node:crypto";
import { posix, win32 } from "node:path";
import { terminalAgent } from "../../shared/agent-catalog";
import type { AgentCliInstallChannel, AgentCliUpdateAgent } from "../../shared/agent-cli-update";
import type { AgentCliReleaseSource, AgentCliUpdatePlan, AgentCliUpdateRegistryEntry } from "./types";

const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-([\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*))?(?:\+[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?$/u;
const VERSION_IN_OUTPUT = /(?<![\w.-])v?(\d+\.\d+\.\d+(?:-[\da-zA-Z.-]+)?(?:\+[\da-zA-Z.-]+)?)(?![\w+-]|\.\w)/giu;
const NUMERIC = /^\d+$/u;
const LEADING_ZERO = /^0\d/u;

function semverParts(version: string, allowPaddedCore: boolean): string[][] | undefined {
  const match = VERSION.exec(version);
  if (!match) return undefined;
  const core = match.slice(1, 4);
  const prerelease = match[4]?.split(".") ?? [];
  if (!allowPaddedCore && core.some((id) => LEADING_ZERO.test(id))) return undefined;
  if (prerelease.some((id) => NUMERIC.test(id) && LEADING_ZERO.test(id))) return undefined;
  return [core, prerelease];
}

/** Checks a whole version field, including the optional v prefix used by some release sources. */
export function normalizeReleaseVersion(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const version = value.trim().replace(/^v/iu, "");
  return semverParts(version, false) ? version : null;
}

function versionFromOutput(output: string, normalize: (value: string) => string | null): string | null {
  const plain = output.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/gu, "");
  for (const match of plain.matchAll(VERSION_IN_OUTPUT)) {
    const version = normalize(match[1]);
    if (version !== null) return version;
  }
  return null;
}

export function parseCliVersion(output: string): string | null {
  return versionFromOutput(output, normalizeReleaseVersion);
}

export function normalizeCursorVersion(value: string): string | null {
  const version = value.trim().replace(/^v/iu, "").replace(/-(?:\d{2}-\d{2}-\d{2}-)?[\da-f]{7,40}$/iu, "");
  // Cursor uses date versions, including zero-padded months and days.
  return semverParts(version, true) ? version : null;
}

function parseCursorVersion(output: string): string | null {
  return versionFromOutput(output, normalizeCursorVersion);
}

function compareIdentifiers(a: string, b: string): number {
  const numericA = NUMERIC.test(a);
  const numericB = NUMERIC.test(b);
  if (numericA && numericB) {
    const left = a.replace(/^0+(?=\d)/u, "");
    const right = b.replace(/^0+(?=\d)/u, "");
    if (left.length !== right.length) return left.length < right.length ? -1 : 1;
    return left === right ? 0 : left < right ? -1 : 1;
  }
  if (numericA !== numericB) return numericA ? -1 : 1;
  return a === b ? 0 : a < b ? -1 : 1;
}

export function compareSemver(a: string, b: string): number {
  const left = semverParts(a.trim().replace(/^v/iu, ""), true);
  const right = semverParts(b.trim().replace(/^v/iu, ""), true);
  if (!left || !right) return Number(Boolean(left)) - Number(Boolean(right));
  const [leftCore, leftPre] = left;
  const [rightCore, rightPre] = right;
  for (let i = 0; i < leftCore.length; i++) {
    const comparison = compareIdentifiers(leftCore[i], rightCore[i]);
    if (comparison) return comparison;
  }
  if (leftPre.length === 0 || rightPre.length === 0) {
    return Number(rightPre.length > 0) - Number(leftPre.length > 0);
  }
  for (let i = 0; i < Math.min(leftPre.length, rightPre.length); i++) {
    const comparison = compareIdentifiers(leftPre[i], rightPre[i]);
    if (comparison) return comparison;
  }
  return Math.sign(leftPre.length - rightPre.length);
}

function normalizePath(path: string): string {
  if (/^(?:[a-z]:[/\\]|\\\\)/iu.test(path)) {
    return win32.normalize(path).replaceAll("\\", "/").toLowerCase();
  }
  return posix.normalize(path);
}

function homebrewPackage(path: string): { target: string; name: string; cask: boolean } | undefined {
  const match = /^([\s\S]*?\/(Cellar|Caskroom)\/([a-z0-9][\w@.+-]*))(?:\/|$)/iu.exec(path);
  if (match) return { target: match[1], name: match[3], cask: match[2].toLowerCase() === "caskroom" };
}

function nodePackage(path: string): { target: string; name: string } | undefined {
  const packages = [...path.matchAll(/\/node_modules\/((?:@[\w.-]+\/)?[\w+-][\w.+-]*)(?=\/|$)/gu)];
  const pkg = packages.at(-1);
  if (pkg) return { target: path.slice(0, pkg.index + pkg[0].length), name: pkg[1] };
}

export function canonicalInstallTarget(programPath: string, realPath: string | null): string {
  const path = normalizePath(realPath ?? programPath);
  return homebrewPackage(path)?.target ?? nodePackage(path)?.target ?? path;
}

export function computeInstallId(programPath: string, realPath: string | null, canonicalTarget: string): string {
  return createHash("sha256")
    .update(JSON.stringify([programPath, realPath, canonicalTarget]))
    .digest("hex")
    .slice(0, 24);
}

type PlanInput = Parameters<AgentCliUpdateRegistryEntry["planUpdate"]>[0];

function manual(command: string, channel: AgentCliInstallChannel = "unknown"): AgentCliUpdatePlan {
  return { runnable: false, channel, command };
}

function runUpdate(
  command: string,
  args: readonly string[],
  channel: AgentCliInstallChannel,
  deferredRestart?: true,
): AgentCliUpdatePlan {
  return {
    runnable: true,
    args,
    channel,
    displayCommand: [command, ...args].join(" "),
    ...(deferredRestart && { deferredRestart }),
  };
}

function brewCommand({ name, cask }: NonNullable<ReturnType<typeof homebrewPackage>>): string {
  return `brew upgrade ${cask ? "--cask " : ""}${name}`;
}

function channelFor(path: string): "npm" | "native" {
  return nodePackage(path) ? "npm" : "native";
}

function npmSource(packageName: string): AgentCliReleaseSource {
  return { kind: "npm", package: packageName };
}

function npmUpdate(packageName: string): string {
  return `npm install -g ${packageName}@latest`;
}

function onVerifiedPath(
  input: PlanInput,
  fallback: string,
  plan: (realPath: string) => AgentCliUpdatePlan,
): AgentCliUpdatePlan {
  if (input.realPath === null) return manual(fallback);
  const path = normalizePath(input.realPath);
  const result = plan(path);
  if (input.platform !== "win32") return result;
  return manual(!result.runnable && result.channel !== "native" ? result.command : fallback);
}

function homebrewOrCli(
  agent: AgentCliUpdateAgent,
  packageName: string,
  options: {
    command?: string;
    args?: readonly string[];
    minVersion?: string;
    manualHomebrew?: boolean;
    deferredRestart?: true;
    updatesOutsideLauncher?: true;
  } = {},
): AgentCliUpdateRegistryEntry {
  const command = options.command ?? agent;
  const args = options.args ?? ["update"];
  return {
    agent,
    command,
    latestSource: () => npmSource(packageName),
    ...(options.deferredRestart && { deferredRestart: true }),
    ...(options.updatesOutsideLauncher && { updatesOutsideLauncher: true }),
    planUpdate: (input) => {
      const manualCommand = options.minVersion ? npmUpdate(packageName) : [command, ...args].join(" ");
      return onVerifiedPath(input, manualCommand, (path) => {
        const brew = homebrewPackage(path);
        if (brew && options.manualHomebrew) return manual(brewCommand(brew), "homebrew");
        const channel = brew ? "homebrew" : channelFor(path);
        if (options.minVersion && compareSemver(input.installedVersion, options.minVersion) < 0) {
          if (brew) return manual(brewCommand(brew), "homebrew");
          const install = terminalAgent(agent).install ?? manualCommand;
          return manual(channel === "npm" ? manualCommand : install, channel);
        }
        return runUpdate(command, args, channel, options.deferredRestart);
      });
    },
  };
}

function openCodePackage(version: string): string {
  return compareSemver(version, "2.0.0") >= 0 ? "@opencode/cli" : "opencode-ai";
}

const registry: Record<AgentCliUpdateAgent, AgentCliUpdateRegistryEntry> = {
  claude: {
    agent: "claude",
    command: "claude",
    latestSource: () => ({ kind: "claude" }),
    planUpdate: (input) => onVerifiedPath(input, "claude update", (path) => {
      const brew = homebrewPackage(path);
      if (brew) return manual(brewCommand(brew), "homebrew");
      if (/\/winget\/(?:packages\/anthropic\.claudecode(?:[\/_.-]|$)|links\/claude(?:\.exe)?$)/iu.test(path)) {
        return manual("winget upgrade Anthropic.ClaudeCode", "winget");
      }
      if (nodePackage(path)?.name === "@anthropic-ai/claude-code") {
        return manual(npmUpdate("@anthropic-ai/claude-code"), "npm");
      }
      if (/\/\.local\/(?:share\/claude\/versions\/[^/]+(?:\/claude)?|bin\/claude)$|^\/(?:usr\/local|(?:Users|home)\/[^/]+)\/bin\/claude$/u.test(path)) {
        return runUpdate("claude", ["update"], "native");
      }
      return manual("claude update");
    }),
  },
  codex: {
    agent: "codex",
    command: "codex",
    latestSource: () => ({ kind: "github", repo: "openai/codex", tagPrefix: "rust-v" }),
    planUpdate: (input) => {
      const hasUpdateCommand = compareSemver(input.installedVersion, "0.126.0") >= 0;
      const npmCommand = npmUpdate("@openai/codex");
      const fallback = hasUpdateCommand ? "codex update" : npmCommand;
      return onVerifiedPath(input, fallback, (path) => {
        const brew = homebrewPackage(path);
        if (brew) {
          return hasUpdateCommand
            ? runUpdate("codex", ["update"], "homebrew")
            : manual(brewCommand(brew), "homebrew");
        }
        const pkg = nodePackage(path);
        if ((pkg && pkg.name !== "@openai/codex") || /^\/(?:nix\/store|opt\/local|snap)\//u.test(path)) {
          return manual(fallback);
        }
        const channel = pkg ? "npm" : "native";
        if (hasUpdateCommand) return runUpdate("codex", ["update"], channel);
        return manual(pkg ? npmCommand : terminalAgent("codex").install ?? npmCommand, channel);
      });
    },
  },
  opencode: {
    ...homebrewOrCli("opencode", "opencode-ai", { args: ["upgrade"] }),
    latestSource: (version) => npmSource(openCodePackage(version)),
    planUpdate: (input) => {
      const base = homebrewOrCli("opencode", "opencode-ai", { args: ["upgrade"] });
      if (input.realPath !== null) {
        const brew = homebrewPackage(normalizePath(input.realPath));
        // On Homebrew, opencode 1.x metadata tracks npm opencode-ai while brew formula can cross major lines.
        if (brew && compareSemver(input.installedVersion, "2.0.0") < 0) {
          return manual(brewCommand(brew), "homebrew");
        }
      }
      return base.planUpdate(input);
    },
  },
  opencode2: homebrewOrCli("opencode2", "@opencode/cli", { args: ["upgrade"] }),
  gemini: {
    agent: "gemini",
    command: "gemini",
    latestSource: () => npmSource("@google/gemini-cli"),
    planUpdate: (input) => onVerifiedPath(input, npmUpdate("@google/gemini-cli"), (path) => {
      if (homebrewPackage(path)?.name === "gemini-cli") return manual("brew upgrade gemini-cli", "homebrew");
      return manual(npmUpdate("@google/gemini-cli"), nodePackage(path)?.name === "@google/gemini-cli" ? "npm" : "unknown");
    }),
  },
  cursor: {
    agent: "cursor",
    command: "cursor-agent",
    parseVersion: parseCursorVersion,
    latestSource: () => ({ kind: "acp-registry", id: "cursor" }),
    planUpdate: (input) => onVerifiedPath(input, "cursor-agent update", (path) =>
      runUpdate("cursor-agent", ["update"], homebrewPackage(path) ? "homebrew" : channelFor(path))),
  },
  kimi: homebrewOrCli("kimi", "@moonshot-ai/kimi-code", {
    minVersion: "2.0.0",
    manualHomebrew: true,
    args: ["update", "--yes"],
    deferredRestart: true,
  }),
  "qwen-code": homebrewOrCli("qwen-code", "@qwen-code/qwen-code", {
    command: "qwen",
    minVersion: "0.20.0",
    manualHomebrew: true,
    updatesOutsideLauncher: true,
  }),
  copilot: homebrewOrCli("copilot", "@github/copilot", { updatesOutsideLauncher: true }),
  grok: homebrewOrCli("grok", "@xai-official/grok"),
  codebuddy: homebrewOrCli("codebuddy", "@tencent-ai/codebuddy-code"),
};

export function agentCliUpdateEntry(agent: AgentCliUpdateAgent): AgentCliUpdateRegistryEntry {
  return registry[agent];
}
