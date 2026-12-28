// The Agent CLIs Moshi can start in a terminal: how each one is found on a host, launched, given
// its first message, model, thinking depth and permission flags, installed, and (for Bots) reached
// over the Agent Client Protocol.
//
// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// From src/shared/agent-launch/catalog (tui-agent.ts, tui-agent-config.ts, tui-agent-display-names.ts,
// tui-agent-detection-commands.ts), src/shared/agent-launch/permissions/tui-agent-permissions.ts and
// tui-agent-permission-choice.ts, src/shared/agent-session/options/catalog-providers (model and
// effort flags and seeds), src/shared/agent-session/lifecycle/launch/agent-session-setup-commands.ts
// (install commands), src/renderer/src/lib/agent-catalog (homepages) and src/main/*/*-acp-launch-spec.ts
// (ACP server arguments). Orca's own wrapper (Claude Agent Teams) is left out; the glyphs are plain
// letters, not the agents' logos.
import type { NewSessionEffort, NewSessionPermission } from "./contracts";

export const terminalAgentIds = [
  "claude", "codex", "gemini", "qwen-code", "kimi", "opencode", "opencode2", "cursor", "copilot",
  "goose", "aider", "amp", "kiro", "aug", "droid", "grok", "antigravity", "crush", "cline",
  "continue", "codebuff", "freebuff", "command-code", "mistral-vibe", "rovo", "hermes", "openclaw",
  "devin", "codebuddy", "openclaude", "qoder", "qoder-cn", "pi", "omp", "prime-agent", "mimo-code",
  "kilo", "autohand", "ante", "trae", "muse", "zcode", "dsh", "jcode",
] as const;

/** A catalog Agent; the stored id (`aug`, `kiro`, `qwen-code`) is Orca's, not always its command. */
export type TerminalAgentId = typeof terminalAgentIds[number];
/** Permission levels a launch flag can set; "default" adds no flag and is always offered. */
export type LaunchPermission = Exclude<NewSessionPermission, "default">;

/**
 * How the first message reaches the Agent: as its prompt argument (`argv`), after `--prompt`
 * (`flag-prompt`), after `--prompt-interactive` (`prompt-interactive`), after `-i` (`interactive`),
 * or pasted into its input once it is up (`after-start`, for CLIs whose prompt flag would run one
 * turn and exit).
 */
export type AgentPromptDelivery = "argv" | "flag-prompt" | "prompt-interactive" | "interactive" | "after-start";

export interface TerminalAgentModel {
  id: string;
  label: string;
}

export interface TerminalAgentSpec {
  id: TerminalAgentId;
  /** Product name, as the Agent calls itself. */
  label: string;
  /** One or two letters for its tile; never a logo. */
  glyph: string;
  homepage: string;
  /**
   * Names it runs under, its launch command first, then aliases (`cbc`, `kimi-code`); they name it
   * as a running process. Only `launch[0]` makes it count as installed: that is what Moshi types.
   */
  detect: readonly string[];
  /** Other executables it needs to count as installed. */
  requires?: readonly string[];
  /** The words that start its interactive TUI. */
  launch: readonly string[];
  /** Its process name, as `ps` or tmux shows it while it runs. */
  process: string;
  /** Other programs run under the same name (Atlassian's acli, the dsh remote shell): it never names the Agent. */
  sharedProcess?: true;
  prompt: AgentPromptDelivery;
  /** Ends the options before a prompt argument that could look like a subcommand or flag. */
  promptSeparator?: "--";
  /** The flag that picks a model; absent: Moshi offers no model for it. */
  modelFlag?: string;
  /** Models known to the catalog; a model id typed by the user is passed as it is. */
  models?: readonly TerminalAgentModel[];
  effortFlag?: string;
  efforts?: readonly NewSessionEffort[];
  /** Launch flags per permission level, as the Agent's CLI documents them. */
  permissions: Partial<Record<LaunchPermission, readonly string[]>>;
  /** Environment per permission level (Goose's full access is an environment variable). */
  permissionEnv?: Partial<Record<LaunchPermission, Readonly<Record<string, string>>>>;
  /** A POSIX shell line that installs it; absent: the homepage says how. */
  install?: string;
  /** Arguments of `launch[0]` that start its Agent Client Protocol server, for Bots. */
  acp?: readonly string[];
  /** Moshi's hooks report its state (working, waiting, idle). Only Claude Code and Codex. */
  hooks?: true;
}

const ALL_EFFORTS: readonly NewSessionEffort[] = ["low", "medium", "high", "xhigh", "max"];

const specs: Record<TerminalAgentId, Omit<TerminalAgentSpec, "id">> = {
  claude: {
    label: "Claude Code", glyph: "✳", homepage: "https://code.claude.com/docs",
    detect: ["claude"], launch: ["claude"], process: "claude", prompt: "argv",
    modelFlag: "--model", effortFlag: "--effort", efforts: ALL_EFFORTS,
    permissions: { "read-only": ["--permission-mode", "plan"], auto: ["--permission-mode", "auto"], full: ["--dangerously-skip-permissions"] },
    install: "curl -fsSL https://claude.ai/install.sh | bash", hooks: true,
  },
  codex: {
    label: "Codex", glyph: "◎", homepage: "https://github.com/openai/codex",
    detect: ["codex"], launch: ["codex"], process: "codex", prompt: "argv",
    modelFlag: "--model", efforts: ["low", "medium", "high", "xhigh"],
    permissions: {
      "read-only": ["--sandbox", "read-only", "--ask-for-approval", "on-request"],
      auto: ["--sandbox", "workspace-write", "--ask-for-approval", "on-request"],
      full: ["--sandbox", "danger-full-access", "--ask-for-approval", "never"],
    },
    install: "curl -fsSL https://chatgpt.com/codex/install.sh | sh", hooks: true,
  },
  gemini: {
    label: "Gemini", glyph: "G", homepage: "https://github.com/google-gemini/gemini-cli",
    detect: ["gemini"], launch: ["gemini"], process: "gemini", prompt: "prompt-interactive",
    modelFlag: "-m",
    models: [
      { id: "gemini-3-pro-preview", label: "Gemini 3 Pro Preview" },
      { id: "gemini-3-flash-preview", label: "Gemini 3 Flash Preview" },
      { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro" },
      { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash" },
    ],
    permissions: { full: ["--yolo"] },
    // Not in Orca's list: the CLI's documented npm package.
    install: "npm install -g @google/gemini-cli",
    acp: ["--acp", "--approval-mode", "default"],
  },
  "qwen-code": {
    label: "Qwen Code", glyph: "Q", homepage: "https://github.com/QwenLM/qwen-code",
    detect: ["qwen"], launch: ["qwen"], process: "qwen", prompt: "after-start",
    permissions: { full: ["--approval-mode", "yolo"] },
    install: "curl -fsSL https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.sh | bash",
    acp: ["--acp"],
  },
  kimi: {
    label: "Kimi", glyph: "K", homepage: "https://www.kimi.com/code/docs/en/kimi-code-cli/getting-started.html",
    detect: ["kimi", "kimi-code"], launch: ["kimi"], process: "kimi", prompt: "after-start",
    // Kimi Code's --yolo still asks when needed; --auto never asks.
    permissions: { full: ["--auto"] },
    install: "curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash",
    acp: ["acp"],
  },
  opencode: {
    label: "OpenCode", glyph: "OC", homepage: "https://opencode.ai/docs/cli/",
    detect: ["opencode"], launch: ["opencode"], process: "opencode", prompt: "flag-prompt",
    modelFlag: "--model", models: [],
    // Its TUI dropped --dangerously-skip-permissions; no permission flag is passed.
    permissions: {},
    install: "curl -fsSL https://opencode.ai/install | bash",
    acp: ["acp"],
  },
  opencode2: {
    label: "OpenCode 2", glyph: "O2", homepage: "https://opencode.ai/v2/docs/",
    detect: ["opencode2"], launch: ["opencode2", "--standalone"], process: "opencode2", prompt: "flag-prompt",
    permissions: {},
    install: "curl -fsSL https://opencode.ai/install | bash",
    acp: ["acp"],
  },
  cursor: {
    label: "Cursor", glyph: "Cu", homepage: "https://cursor.com/cli",
    detect: ["cursor-agent"], launch: ["cursor-agent"], process: "cursor-agent", prompt: "argv",
    modelFlag: "--model",
    models: [
      { id: "auto", label: "Auto" },
      { id: "gpt-5.3-codex", label: "GPT-5.3 Codex" },
      { id: "claude-opus-4-8", label: "Claude Opus 4.8" },
    ],
    // Its server classifier runs safe tool calls and asks for the rest.
    permissions: { auto: ["--auto-review"], full: ["--yolo"] },
    install: "curl https://cursor.com/install -fsS | bash",
    acp: ["--disable-auto-update", "acp"],
  },
  copilot: {
    label: "GitHub Copilot", glyph: "Co", homepage: "https://docs.github.com/en/copilot/how-tos/set-up/install-copilot-cli",
    // --prompt exits when done; -i keeps the session interactive.
    detect: ["copilot"], launch: ["copilot"], process: "copilot", prompt: "interactive",
    permissions: { full: ["--yolo"] },
    install: "curl -fsSL https://gh.io/copilot-install | bash",
    acp: ["--acp"],
  },
  goose: {
    label: "Goose", glyph: "Go", homepage: "https://goose-docs.ai/docs/quickstart/",
    detect: ["goose"], launch: ["goose"], process: "goose", prompt: "after-start",
    permissions: {}, permissionEnv: { full: { GOOSE_MODE: "auto" } },
    install: "curl -fsSL https://github.com/aaif-goose/goose/releases/download/stable/download_cli.sh | bash",
    acp: ["acp"],
  },
  aider: {
    label: "Aider", glyph: "Ai", homepage: "https://aider.chat/docs/",
    detect: ["aider"], launch: ["aider"], process: "aider", prompt: "after-start",
    permissions: { full: ["--yes-always"] },
  },
  amp: {
    label: "Amp", glyph: "Am", homepage: "https://ampcode.com/manual#install",
    detect: ["amp"], launch: ["amp"], process: "amp", prompt: "after-start",
    permissions: { full: ["--dangerously-allow-all"] },
    // Not in Orca's list: Amp's documented npm package.
    install: "npm install -g @sourcegraph/amp",
  },
  kiro: {
    label: "Kiro", glyph: "Kr", homepage: "https://kiro.dev/docs/cli/",
    // The installer ships kiro-cli; trust flags belong to its chat subcommand.
    detect: ["kiro-cli"], launch: ["kiro-cli", "chat", "--tui"], process: "kiro-cli", prompt: "after-start",
    permissions: { full: ["--trust-all-tools"] },
    install: "curl -fsSL https://cli.kiro.dev/install | bash",
    acp: ["acp", "--agent-engine", "v3", "--auth-method", "cli"],
  },
  aug: {
    label: "Auggie", glyph: "Au", homepage: "https://docs.augmentcode.com/cli/overview",
    detect: ["auggie"], launch: ["auggie"], process: "auggie", prompt: "after-start",
    permissions: {},
    install: "npm install -g @augmentcode/auggie",
    acp: ["--acp"],
  },
  droid: {
    label: "Droid", glyph: "Dr", homepage: "https://docs.factory.ai/cli/getting-started/quickstart",
    detect: ["droid"], launch: ["droid"], process: "droid", prompt: "argv",
    permissions: { full: ["--auto", "high"] },
    install: "curl -fsSL https://app.factory.ai/cli | sh",
    acp: ["exec", "--output-format", "acp"],
  },
  grok: {
    label: "Grok", glyph: "Gr", homepage: "https://x.ai/cli",
    detect: ["grok"], launch: ["grok"], process: "grok", prompt: "argv", promptSeparator: "--",
    modelFlag: "-m",
    models: [
      { id: "grok-4.7", label: "Grok 4.7" },
      { id: "grok-4.6", label: "Grok 4.6" },
      { id: "grok-4.5", label: "Grok 4.5" },
    ],
    effortFlag: "--reasoning-effort", efforts: ["low", "medium", "high", "xhigh"],
    permissions: { full: ["--permission-mode", "bypassPermissions"] },
    install: "curl -fsSL https://x.ai/install.sh | bash",
    acp: ["agent", "stdio"],
  },
  antigravity: {
    label: "Antigravity", glyph: "Ag", homepage: "https://antigravity.google/docs/cli-overview",
    detect: ["agy"], launch: ["agy"], process: "agy", prompt: "prompt-interactive",
    modelFlag: "--model", models: [], effortFlag: "--effort", efforts: ["low", "medium", "high", "xhigh", "max"],
    permissions: { "read-only": ["--mode", "plan", "--sandbox"], auto: ["--mode", "auto"], full: ["--dangerously-skip-permissions"] },
    hooks: true,
    acp: ["acp"],
  },
  crush: {
    label: "Charm", glyph: "Ch", homepage: "https://github.com/charmbracelet/crush",
    detect: ["crush"], launch: ["crush"], process: "crush", prompt: "after-start",
    permissions: { full: ["--yolo"] },
  },
  cline: {
    label: "Cline", glyph: "Cl", homepage: "https://docs.cline.bot/cline-cli/overview",
    detect: ["cline"], launch: ["cline"], process: "cline", prompt: "after-start",
    permissions: { full: ["--auto-approve", "true"] },
    install: "npm install -g cline",
    acp: ["--acp"],
  },
  continue: {
    label: "Continue", glyph: "Cn", homepage: "https://docs.continue.dev/cli/quickstart",
    // `continue` is a shell keyword; its CLI is `cn`.
    detect: ["cn"], launch: ["cn"], process: "cn", prompt: "after-start",
    permissions: { full: ["--allow", "*"] },
  },
  codebuff: {
    label: "Codebuff", glyph: "Cb", homepage: "https://www.codebuff.com/docs/help/quick-start",
    detect: ["codebuff"], launch: ["codebuff"], process: "codebuff", prompt: "after-start", permissions: {},
  },
  freebuff: {
    label: "Freebuff", glyph: "Fb", homepage: "https://freebuff.com/cli",
    detect: ["freebuff"], launch: ["freebuff"], process: "freebuff", prompt: "after-start", permissions: {},
  },
  "command-code": {
    label: "Command Code", glyph: "CC", homepage: "https://commandcode.ai/docs/quickstart",
    // --trust skips the first-run trust question, which would swallow the first message.
    detect: ["command-code"], launch: ["command-code", "--trust"], process: "command-code", prompt: "argv",
    permissions: { full: ["--yolo"] },
  },
  "mistral-vibe": {
    label: "Mistral Vibe", glyph: "MV", homepage: "https://github.com/mistralai/mistral-vibe",
    detect: ["vibe", "mistral-vibe"], launch: ["vibe"], process: "vibe", prompt: "after-start",
    permissions: { full: ["--agent", "auto-approve"] },
  },
  rovo: {
    label: "Rovo Dev", glyph: "Rv", homepage: "https://support.atlassian.com/rovo/docs/install-and-run-rovo-dev-cli-on-your-device/",
    // A subcommand of Atlassian's acli; an instruction on its command line would run one turn only.
    detect: ["acli"], launch: ["acli", "rovodev", "run"], process: "acli", sharedProcess: true, prompt: "after-start",
    permissions: { full: ["--yolo"] },
  },
  hermes: {
    label: "Hermes", glyph: "He", homepage: "https://hermes-agent.nousresearch.com/docs/",
    // Bare hermes opens the classic REPL; --tui is the full-screen one.
    detect: ["hermes"], launch: ["hermes", "--tui"], process: "hermes", prompt: "after-start",
    permissions: { full: ["--yolo"] },
    install: "curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash",
    acp: ["acp"],
  },
  openclaw: {
    label: "OpenClaw", glyph: "Ow", homepage: "https://github.com/openclaw/openclaw",
    detect: ["openclaw"], launch: ["openclaw"], process: "openclaw", prompt: "after-start", permissions: {},
  },
  devin: {
    label: "Devin", glyph: "Dv", homepage: "https://devin.ai/cli",
    detect: ["devin"], launch: ["devin"], process: "devin", prompt: "argv", promptSeparator: "--",
    permissions: { full: ["--permission-mode", "bypass", "--respect-workspace-trust", "false"] },
    install: "curl -fsSL https://cli.devin.ai/install.sh | bash",
    acp: ["acp", "--process-model", "in-process"],
  },
  codebuddy: {
    label: "CodeBuddy", glyph: "CB", homepage: "https://www.codebuddy.ai/cli",
    detect: ["codebuddy", "cbc"], launch: ["codebuddy"], process: "codebuddy", prompt: "argv",
    modelFlag: "--model",
    models: [
      { id: "default-model", label: "Default" },
      { id: "fast-model", label: "Fast" },
      { id: "balanced-model", label: "Balanced" },
      { id: "primary-model", label: "Primary" },
      { id: "deep-model", label: "Deep" },
    ],
    effortFlag: "--effort", efforts: ALL_EFFORTS,
    permissions: { full: ["--dangerously-skip-permissions"] },
    install: "npm install -g @tencent-ai/codebuddy-code",
    acp: ["--acp"],
  },
  openclaude: {
    label: "OpenClaude", glyph: "OC", homepage: "https://openclaude.gitlawb.com/",
    detect: ["openclaude"], launch: ["openclaude"], process: "openclaude", prompt: "argv",
    permissions: { full: ["--dangerously-skip-permissions"] },
  },
  qoder: {
    label: "Qoder CLI", glyph: "Qd", homepage: "https://docs.qoder.com/cli/overview",
    detect: ["qodercli", "qoder"], launch: ["qodercli"], process: "qodercli", prompt: "prompt-interactive",
    permissions: { full: ["--dangerously-skip-permissions"] },
  },
  "qoder-cn": {
    label: "Qoder CLI China", glyph: "Qc", homepage: "https://docs.qoder.cn/cli/overview",
    detect: ["qoderclicn", "qodercn"], launch: ["qoderclicn"], process: "qoderclicn", prompt: "prompt-interactive",
    permissions: { full: ["--dangerously-skip-permissions"] },
  },
  pi: {
    label: "Pi", glyph: "Pi", homepage: "https://pi.dev",
    detect: ["pi"], launch: ["pi"], process: "pi", prompt: "argv", permissions: {},
    install: "npm install -g @mariozechner/pi-coding-agent",
    acp: ["acp"],
  },
  omp: {
    label: "OMP", glyph: "Om", homepage: "https://omp.sh",
    detect: ["omp"], launch: ["omp"], process: "omp", prompt: "argv", permissions: {},
    install: "npm install -g oh-my-pi",
    acp: ["acp"],
  },
  "prime-agent": {
    label: "Prime Agent", glyph: "PA", homepage: "https://github.com/PrimeIntellect-ai/prime-agent",
    detect: ["prime-agent"], launch: ["prime-agent"], process: "prime-agent", prompt: "argv", promptSeparator: "--", permissions: {},
  },
  "mimo-code": {
    label: "MiMo Code", glyph: "Mi", homepage: "https://mimo.xiaomi.com/coder",
    detect: ["mimo"], launch: ["mimo"], process: "mimo", prompt: "flag-prompt", permissions: {},
    install: "curl -fsSL https://mimo.xiaomi.com/install | bash",
    acp: ["acp"],
  },
  kilo: {
    label: "Kilocode", glyph: "Kl", homepage: "https://kilo.ai/docs/cli",
    // Its TUI dropped --dangerously-skip-permissions; no permission flag is passed.
    detect: ["kilo"], launch: ["kilo"], process: "kilo", prompt: "after-start", permissions: {},
    install: "curl -fsSL https://kilo.ai/cli/install | bash",
    acp: ["acp"],
  },
  autohand: {
    label: "Autohand Code", glyph: "Ah", homepage: "https://github.com/autohandai/code-cli",
    detect: ["autohand"], launch: ["autohand"], process: "autohand", prompt: "after-start",
    permissions: { full: ["--unrestricted"] },
  },
  ante: {
    label: "Ante", glyph: "An", homepage: "https://github.com/AntigmaLabs/ante-preview",
    // `ante --prompt` runs once and exits.
    detect: ["ante"], launch: ["ante"], process: "ante", prompt: "after-start", permissions: { full: ["--yolo"] },
  },
  trae: {
    label: "Trae", glyph: "Tr", homepage: "https://docs.trae.cn/cli_get-started-with-trae-cli",
    // traecli is TRAE's own alias; trae-cli is also installed by an unrelated project.
    detect: ["traecli"], launch: ["traecli"], process: "traecli", prompt: "argv", promptSeparator: "--",
    permissions: { full: ["--yolo"] },
  },
  muse: {
    label: "Muse", glyph: "Mu", homepage: "https://dev.meta.ai/docs/muse-code",
    detect: ["muse"], launch: ["muse", "--trust-workspace"], process: "muse", prompt: "after-start",
    permissions: { full: ["--yolo"] },
  },
  zcode: {
    label: "ZCode", glyph: "Z", homepage: "https://zcode.z.ai/en/docs",
    detect: ["zcode"], launch: ["zcode"], process: "zcode-cli", prompt: "after-start",
    permissions: { full: ["--mode", "yolo"] },
  },
  dsh: {
    label: "DeepSeek Harness", glyph: "DH", homepage: "https://github.com/ccch1mneyyy/dsh-TUI#quick-start",
    // A bare first launch opens its session browser, not the composer.
    detect: ["dsh-tui", "dst"], requires: ["dsh"], launch: ["dsh-tui", "."], process: "dsh", sharedProcess: true, prompt: "after-start", permissions: {},
  },
  jcode: {
    label: "Jcode", glyph: "J", homepage: "https://github.com/1jehuang/jcode",
    detect: ["jcode"], launch: ["jcode"], process: "jcode", prompt: "after-start", permissions: {},
  },
};

export const terminalAgents: readonly TerminalAgentSpec[] = terminalAgentIds.map((id) => ({ id, ...specs[id] }));

export function isTerminalAgentId(value: unknown): value is TerminalAgentId {
  return typeof value === "string" && Object.hasOwn(specs, value);
}

export function terminalAgent(id: TerminalAgentId): TerminalAgentSpec;
export function terminalAgent(id: string | undefined): TerminalAgentSpec | undefined;
export function terminalAgent(id: string | undefined): TerminalAgentSpec | undefined {
  return isTerminalAgentId(id) ? { id, ...specs[id] } : undefined;
}

/** The display name of a catalog Agent, or undefined for any other id. */
export function terminalAgentLabel(id: string | undefined): string | undefined {
  return isTerminalAgentId(id) ? specs[id].label : undefined;
}

/** Claude Code and Codex: Moshi's hooks, structured chats and model catalog know them. */
export function isBuiltinAgent(id: string | undefined): id is "claude" | "codex" {
  return id === "claude" || id === "codex";
}

/** The permission levels this Agent offers: "default" always, others where it has a flag for them. */
export function agentPermissions(id: TerminalAgentId): NewSessionPermission[] {
  const spec = specs[id];
  return ["default", ...(["read-only", "auto", "full"] as const).filter((level) => spec.permissions[level]?.length || spec.permissionEnv?.[level])];
}

/**
 * Permission levels supported in Moshi's structured chat UI.
 * Builtin Claude/Codex use their native flags; ACP agents route every `session/request_permission`
 * callback through Moshi (`AcpChat`), so all four levels can be enforced even when the CLI has no
 * dedicated flag for `auto` or `read-only`.
 */
export function structuredChatPermissions(id: StructuredChatAgentId): NewSessionPermission[] {
  if (isBuiltinAgent(id)) return agentPermissions(id);
  return ["default", "read-only", "auto", "full"];
}

/** Executable names a detection run looks for, each once: each Agent's launch command and what it requires. */
export function detectionCommands(): string[] {
  return [...new Set(terminalAgents.flatMap((agent) => [agent.launch[0], ...(agent.requires ?? [])]))];
}

/**
 * Catalog Agents installed where `found` executables were seen: the one its launch line starts
 * with, and every one it requires. An alias alone (`cbc` without `codebuddy`) does not count, since
 * the launch would type a command the host does not have.
 */
export function agentsFromCommands(found: Iterable<string>): TerminalAgentId[] {
  const seen = new Set(found);
  return terminalAgents
    .filter((agent) => seen.has(agent.launch[0]) && (agent.requires ?? []).every((command) => seen.has(command)))
    .map((agent) => agent.id);
}

/**
 * The catalog Agent a terminal's foreground process is (tmux's pane_current_command, the daemon's
 * foreground name), when its name says so; a CLI run by node or python shows only the interpreter.
 */
export function agentOfProcess(command: string | undefined): TerminalAgentId | undefined {
  const name = (command ?? "").trim().split("/").pop() ?? "";
  if (!name) return undefined;
  const exact = terminalAgents.find((agent) => !agent.sharedProcess && (agent.process === name || agent.detect.includes(name)));
  if (exact) return exact.id;
  // Claude's native executable is ~/.local/share/claude/versions/<semver> (also tmux's comm).
  const version = /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/u;
  if (name === "claude-code" || /(?:^|\/)claude\/versions\/\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/u.test(command ?? "")) return "claude";
  // Match known platform triples or versions, never arbitrary helper programs (codex-helper).
  return terminalAgents.find((agent) => !agent.sharedProcess && agent.detect.some((binary) => {
    if (!name.startsWith(`${binary}-`)) return false;
    const suffix = name.slice(binary.length + 1);
    return version.test(suffix) || /^(?:aarch64|arm64|x86_64|amd64|i686)-(?:apple-darwin|unknown-linux-(?:gnu|musl)|pc-windows-msvc)(?:\.exe)?$/u.test(suffix);
  }))?.id;
}

const sessionNameAgentIds = [...terminalAgentIds].sort((a, b) => b.length - a.length);

/** A legacy kept session's generated name is the last resort for its Agent identity. */
export function inferAgentFromSessionName(name: string | undefined, currentCommand?: string): TerminalAgentId | undefined {
  // A known shell/editor is stronger evidence than an arbitrary user-chosen suffix.
  const process = currentCommand?.trim().split("/").at(-1);
  if (process && !/^(?:node|nodejs|bun|deno|npm|npx|python[23]?)$/u.test(process)) return undefined;
  const sessionName = (name ?? "").replace(/:\d+(?:\.\d+)?$/u, "");
  return sessionNameAgentIds.find((id) => sessionName.length > id.length + 1 && sessionName.endsWith(`-${id}`));
}

/**
 * Catalog Agents a Bot can run on through their Agent Client Protocol server (as Orca's Bots run
 * on native-chat agents). Claude Code and Codex keep Moshi's own native backends.
 */
export function acpAgents(): TerminalAgentSpec[] {
  return terminalAgents.filter((agent) => agent.acp?.length && !isBuiltinAgent(agent.id));
}

/**
 * All Agents supported in Moshi's Chat UI (native Claude Code / Codex + Orca's full ACP roster),
 * ordered to match Orca's Chat UI settings list.
 */
export const structuredChatAgentIds = [
  "claude",
  "codex",
  "grok",
  "copilot",
  "opencode2",
  "opencode",
  "mimo-code",
  "pi",
  "omp",
  "gemini",
  "antigravity",
  "goose",
  "kilo",
  "kiro",
  "aug",
  "cline",
  "cursor",
  "kimi",
  "qwen-code",
  "droid",
  "hermes",
  "devin",
  "codebuddy",
] as const satisfies readonly TerminalAgentId[];

export type StructuredChatAgentId = (typeof structuredChatAgentIds)[number];

const structuredChatAgentSet = new Set<string>(structuredChatAgentIds);

export function isStructuredChatAgentId(value: unknown): value is StructuredChatAgentId {
  return typeof value === "string" && structuredChatAgentSet.has(value);
}
