#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { homedir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export interface DesktopControlEndpoint {
  socketPath?: string;
  url?: string;
  token?: string;
  discoveryPath?: string;
}

export interface MoshiCliIo {
  stdout(chunk: string): void;
  stderr(chunk: string): void;
  fetch?: typeof globalThis.fetch;
  skillFilePath?: string;
  cwd?: string;
  platform?: NodeJS.Platform;
  homeDir?: string;
}

export interface ApiEnvelope<T = unknown> {
  ok: boolean;
  result?: T;
  error?: string;
}

class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

interface FlagSpec {
  booleans?: readonly string[];
  strings?: readonly string[];
  multiStrings?: readonly string[];
  requireExplicitFlagValues?: boolean;
}

interface ParsedArgs {
  booleans: Record<string, boolean>;
  strings: Record<string, string | undefined>;
  multiStrings: Record<string, string[]>;
  positionals: string[];
}

const VALID_SEVERITIES = new Set(["high", "medium", "low"]);
const standaloneFlags = {
  init: { booleans: ["force"] },
  validate: {},
  doctor: {},
  diagnose: { strings: ["out"], requireExplicitFlagValues: true },
  run: { booleans: ["headless"] },
} satisfies Record<string, FlagSpec>;

function isStandaloneCommand(command: string): command is keyof typeof standaloneFlags {
  return Object.hasOwn(standaloneFlags, command);
}

export function formatHelp(): string {
  return [
    "ELO Autopilot CLI",
    "",
    "Usage:",
    "  elo [--json] <command> [options]",
    "  moshi [--json] <command> [options]",
    "",
    "Standalone project commands:",
    "  init [--force]                 Create elo.yaml in the current repository.",
    "  validate [path] [--json]       Validate the nearest contract, a file or a directory.",
    "  doctor [--json]                Check the runtime, Git, agent CLIs, sandbox and contract.",
    "  diagnose [--out <file>]        Print or save a redacted report (.md or .json).",
    "  run --headless [path] [--json] Run the contract's verification commands.",
    "",
    "Desktop control commands (connects to running ELO desktop app):",
    "  worktree list [--host <id>] [--repo <path>] [--json]",
    "  worktree create --repo <path> --branch <name> [--base <ref>] [--target <path>] [--host <id>] [--json]",
    "  worktree remove --repo <path> <worktreePath> [--force] [--host <id>] [--json]",
    "      List, create, or remove Git worktrees.",
    "",
    "  session list [--host <id>] [--json]",
    "  session start --cwd <path> [--host <id>] [--agent <id>] [--name <name>] [--model <id>]",
    "                [--prompt <text>] [--worktree] [--branch <name>] [--json]",
    "  session stop <sessionId> [--json]",
    "  session delete <sessionId> [--json]",
    "      Manage desktop agent and terminal sessions.",
    "",
    "  terminal list [--host <id>] [--json]",
    "  terminal read <sessionId> [--lines <n>] [--json]",
    "  terminal send <sessionId> --text <text> [--no-submit] [--json]",
    "      Inspect and send input to terminal sessions.",
    "",
    "  browser list [--json]",
    "  browser open <url> [--id <tabId>] [--json]",
    "  browser inspect [--id <tabId>] [--json]",
    "  browser screenshot [--id <tabId>] [--json]",
    "  browser diagnostics [--id <tabId>] [--json]",
    "      Inspect or control the Embedded Browser (uses Autopilot when MOSHI_API_URL + MOSHI_RUN_TOKEN are set).",
    "",
    "  inbox list [--bucket <inbox|active|archive>] [--unread] [--json]",
    "  inbox read [<threadKey>] [--all] [--host <id>] [--event <id>] [--json]",
    "  inbox unread <threadKey> [--host <id>] [--event <id>] [--json]",
    "  inbox settle [<threadKey>] [--all] [--host <id>] [--event <id>] [--json]",
    "  inbox unsettle <threadKey> [--host <id>] [--event <id>] [--json]",
    "  inbox archive [<threadKey>] [--all] [--host <id>] [--event <id>] [--json]",
    "      List and act on Activity Inbox items.",
    "",
    "  chat list [--daily] [--json]",
    "  chat read <chatId> [--daily] [--limit <n>] [--json]",
    "  chat send [<chatId>] --message <text> [--daily] [--model <id>] [--json]",
    "  chat stop <chatId> [--daily] [--json]",
    "      Interact with workspace structured chats or Daily Chats (--daily).",
    "",
    "Autopilot run commands:",
    "  status [--json]",
    "      Inspect current Autopilot run, project, worktree, budgets, and sub-workers.",
    "",
    "  worker spawn --prompt <text> [--backend <id>] [--read-only] [--worktree] [--json]",
    "      Spawn a governed sub-worker under the active run.",
    "",
    "  worker wait <workerId> [--timeout <sec>] [--json]",
    "      Wait for a sub-worker to finish and return its structured result.",
    "",
    "  ask --title <text> --question <text> [--option <opt>]... [--no-custom] [--json]",
    "      Raise a blocking Decision Gate (Desktop + iPhone) and wait for an answer.",
    "",
    "  verify [--command <cmd>]... [--json]",
    "      Run Core's independent verification runner and return structured results.",
    "",
    "  finding add --title <text> --severity <high|medium|low> --evidence <text>",
    "              [--file <path>] [--line <n>] [--reproduced] [--json]",
    "      Record an evidence-backed audit finding on the active run.",
    "",
    "  skills get moshi-cli [--json]",
    "      Print the bundled moshi-cli Agent Skill guide (SKILL.md).",
    "",
    "Global Options:",
    "  --json          Output strict JSON envelope ({ ok: true, result } | { ok: false, error })",
    "  -h, --help      Show this help message",
    "",
    "Environment:",
    "  ELO_CONTROL_SOCKET  Explicit Unix domain socket path for Desktop Control Server",
    "  ELO_CONTROL_URL     Explicit loopback URL for Desktop Control Server (Windows/TCP)",
    "  ELO_CONTROL_TOKEN   Bearer token for explicit ELO_CONTROL_SOCKET / ELO_CONTROL_URL",
    "  ELO_PROFILE         Target profile name (e.g. moshi-hub, moshi-hub-dev, dev, dev2)",
    "  MOSHI_HUB_DEV_SLOT  Development slot selector (2, 5, 6, focus)",
    "  MOSHI_API_URL       Local or SSH-forwarded ELO Autopilot ControlServer base URL",
    "  MOSHI_RUN_TOKEN     Per-run scoped Autopilot bearer token",
    "  MOSHI_RUN_ID        Active Autopilot run ID (informational)",
    "",
  ].join("\n");
}

function defaultIo(): MoshiCliIo {
  return {
    stdout: (chunk: string) => {
      process.stdout.write(chunk);
    },
    stderr: (chunk: string) => {
      process.stderr.write(chunk);
    },
    fetch: globalThis.fetch,
  };
}

function detectJsonIntent(argv: readonly string[]): boolean {
  const valueFlags = new Set([
    "--prompt",
    "--backend",
    "--timeout",
    "--title",
    "--question",
    "--option",
    "--command",
    "--severity",
    "--evidence",
    "--file",
    "--line",
    "--out",
    "--host",
    "--repo",
    "--branch",
    "--base",
    "--target",
    "--path",
    "--cwd",
    "--agent",
    "--name",
    "--model",
    "--task",
    "--lines",
    "--text",
    "--id",
    "--bucket",
    "--event",
    "--limit",
    "--message",
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--") break;
    if (token === "--json") return true;
    if (valueFlags.has(token)) {
      i += 1;
    }
  }
  return false;
}

function parseFlags(tokens: readonly string[], spec: FlagSpec): ParsedArgs {
  const boolSet = new Set([...(spec.booleans ?? []), "json", "help"]);
  const stringSet = new Set(spec.strings ?? []);
  const multiSet = new Set(spec.multiStrings ?? []);

  const booleans: Record<string, boolean> = {};
  const strings: Record<string, string | undefined> = {};
  const multiStrings: Record<string, string[]> = {};
  for (const name of multiSet) {
    multiStrings[name] = [];
  }
  const positionals: string[] = [];

  let afterDoubleDash = false;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (afterDoubleDash) {
      positionals.push(token);
      continue;
    }
    if (token === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (token === "-h") {
      booleans.help = true;
      continue;
    }
    if (!token.startsWith("--")) {
      if (token.startsWith("-") && token.length > 1) {
        throw new CliUsageError(`Unknown option: ${token}`);
      }
      positionals.push(token);
      continue;
    }

    const eqIdx = token.indexOf("=");
    const rawName = eqIdx === -1 ? token.slice(2) : token.slice(2, eqIdx);
    const inlineValue = eqIdx === -1 ? undefined : token.slice(eqIdx + 1);

    if (boolSet.has(rawName)) {
      if (inlineValue !== undefined) {
        throw new CliUsageError(`Flag --${rawName} does not take a value.`);
      }
      booleans[rawName] = true;
      continue;
    }

    if (stringSet.has(rawName) || multiSet.has(rawName)) {
      let value: string;
      if (inlineValue !== undefined) {
        value = inlineValue;
      } else {
        if (i + 1 >= tokens.length || (spec.requireExplicitFlagValues && tokens[i + 1].startsWith("-"))) {
          throw new CliUsageError(`Missing value for option --${rawName}.`);
        }
        value = tokens[i + 1];
        i += 1;
      }
      if (multiSet.has(rawName)) {
        multiStrings[rawName].push(value);
      } else {
        strings[rawName] = value;
      }
      continue;
    }

    throw new CliUsageError(`Unknown option: --${rawName}`);
  }

  return { booleans, strings, multiStrings, positionals };
}

function requireOption(parsed: ParsedArgs, name: string): string {
  const value = parsed.strings[name];
  if (typeof value !== "string" || value.trim() === "") {
    throw new CliUsageError(`Missing required option: --${name} <value>`);
  }
  return value.trim();
}

function assertNoExtraPositionals(positionals: readonly string[], expectedCount: number): void {
  if (positionals.length > expectedCount) {
    throw new CliUsageError(`Unexpected argument: ${positionals[expectedCount]}`);
  }
}

async function resolveBundledSkill(
  env: Readonly<Record<string, string | undefined>>,
  io: MoshiCliIo,
): Promise<string> {
  const candidates: string[] = [];
  if (io.skillFilePath) candidates.push(io.skillFilePath);
  if (env.MOSHI_SKILL_PATH) candidates.push(env.MOSHI_SKILL_PATH);

  const here = dirname(fileURLToPath(import.meta.url));
  candidates.push(
    resolve(here, "../../resources/skills/moshi-cli/SKILL.md"),
    resolve(here, "../resources/skills/moshi-cli/SKILL.md"),
    resolve(here, "./skills/moshi-cli/SKILL.md"),
    resolve(process.cwd(), "resources/skills/moshi-cli/SKILL.md"),
  );

  for (const candidate of candidates) {
    try {
      return await readFile(candidate, "utf8");
    } catch {
      // Try next candidate path.
    }
  }
  throw new Error(
    `Could not locate bundled moshi-cli SKILL.md (checked: ${candidates.join(", ")})`,
  );
}

async function callControlApi(
  env: Readonly<Record<string, string | undefined>>,
  io: MoshiCliIo,
  method: "GET" | "POST",
  path: string,
  body?: Record<string, unknown>,
): Promise<unknown> {
  const rawBaseUrl = env.MOSHI_API_URL?.trim();
  if (!rawBaseUrl) {
    throw new Error("MOSHI_API_URL is not set. Run this CLI inside an ELO Autopilot session.");
  }
  const token = env.MOSHI_RUN_TOKEN?.trim();
  if (!token) {
    throw new Error("MOSHI_RUN_TOKEN is not set. Run this CLI inside an ELO Autopilot session.");
  }

  const baseUrl = rawBaseUrl.replace(/\/+$/u, "");
  const targetUrl = `${baseUrl}${path}`;
  const fetchFn = io.fetch ?? globalThis.fetch;

  let response: Response;
  try {
    response = await fetchFn(targetUrl, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
        ...(body !== undefined ? { "content-type": "application/json; charset=utf-8" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to reach ELO ControlServer at ${targetUrl}: ${message}`);
  }

  const rawText = await response.text();
  let parsed: ApiEnvelope | undefined;
  if (rawText.trim() !== "") {
    try {
      const candidate = JSON.parse(rawText) as unknown;
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
        parsed = candidate as ApiEnvelope;
      }
    } catch {
      // Fall through to status handling.
    }
  }

  if (!response.ok) {
    const detail =
      typeof parsed?.error === "string" && parsed.error.trim() !== ""
        ? parsed.error
        : rawText.trim() || `HTTP ${response.status} ${response.statusText}`;
    throw new Error(detail);
  }

  if (parsed && parsed.ok === false) {
    throw new Error(parsed.error ?? "ControlServer returned ok: false.");
  }

  if (parsed && "result" in parsed) {
    return parsed.result;
  }

  return parsed ?? rawText;
}

function profileDirectoryCandidates(env: Readonly<Record<string, string | undefined>>): string[] {
  const explicitProfile = env.ELO_PROFILE?.trim();
  if (explicitProfile) {
    const aliases: Record<string, string> = {
      prod: "moshi-hub",
      production: "moshi-hub",
      default: "moshi-hub",
      dev: "moshi-hub-dev",
      dev2: "moshi-hub-dev2",
      v5: "moshi-hub-v5",
      "local-voice": "moshi-hub-local-voice",
      "focus-dev": "moshi-hub-focus-dev",
      focus: "moshi-hub-focus-dev",
      preview: "moshi-hub-preview",
      "voice-test": "moshi-hub-voice-test",
    };
    const mapped = aliases[explicitProfile.toLowerCase()] ?? explicitProfile;
    return [mapped];
  }

  const devSlot = env.MOSHI_HUB_DEV_SLOT?.trim();
  if (devSlot) {
    if (devSlot === "2") return ["moshi-hub-dev2"];
    if (devSlot === "5") return ["moshi-hub-v5"];
    if (devSlot === "6") return ["moshi-hub-local-voice"];
    if (devSlot === "focus") return ["moshi-hub-focus-dev"];
    return ["moshi-hub-dev"];
  }

  return ["moshi-hub", "moshi-hub-dev"];
}

function userDataDirForProfile(
  profileDirName: string,
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  home: string,
): string {
  if (platform === "darwin") {
    return join(home, "Library", "Application Support", profileDirName);
  }
  if (platform === "win32") {
    const appData = env.APPDATA?.trim() || join(home, "AppData", "Roaming");
    return join(appData, profileDirName);
  }
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
  return join(xdgConfig, profileDirName);
}

function readDiscoveryFile(filePath: string): DesktopControlEndpoint | undefined {
  if (!existsSync(filePath)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"));
  } catch (error) {
    throw new Error(
      `Invalid desktop control discovery file at ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid desktop control discovery file at ${filePath}.`);
  }
  const record = parsed as Record<string, unknown>;
  const socketPath = typeof record.socketPath === "string" && record.socketPath.trim() ? record.socketPath.trim() : undefined;
  const url = typeof record.url === "string" && record.url.trim() ? record.url.trim() : undefined;
  const token = typeof record.token === "string" && record.token.trim() ? record.token.trim() : undefined;
  if (!socketPath && !url) {
    throw new Error(`Discovery file ${filePath} is missing both socketPath and url.`);
  }
  return {
    ...(socketPath ? { socketPath } : {}),
    ...(url ? { url } : {}),
    ...(token ? { token } : {}),
    discoveryPath: filePath,
  };
}

/**
 * Discovers the running ELO Desktop Control Server endpoint using only Node stdlib.
 * Order: ELO_CONTROL_SOCKET / ELO_CONTROL_URL (+ ELO_CONTROL_TOKEN) -> `<userData>/cli-control.json`.
 */
export function resolveDesktopControlEndpoint(
  env: Readonly<Record<string, string | undefined>>,
  options?: { platform?: NodeJS.Platform; homeDir?: string },
): DesktopControlEndpoint {
  const envToken = env.ELO_CONTROL_TOKEN?.trim() || undefined;
  const envSocket = env.ELO_CONTROL_SOCKET?.trim();
  const envUrl = env.ELO_CONTROL_URL?.trim();

  const platform = options?.platform ?? process.platform;
  const home = options?.homeDir ?? env.HOME ?? homedir();

  const discoveryCandidates: string[] = [];
  if (env.ELO_DATA_DIR?.trim()) {
    discoveryCandidates.push(join(env.ELO_DATA_DIR.trim(), "cli-control.json"));
  } else {
    for (const profileName of profileDirectoryCandidates(env)) {
      discoveryCandidates.push(join(userDataDirForProfile(profileName, env, platform, home), "cli-control.json"));
    }
  }

  const findDiscovered = (): DesktopControlEndpoint | undefined => {
    for (const candidate of discoveryCandidates) {
      const found = readDiscoveryFile(candidate);
      if (found) return found;
    }
    return undefined;
  };

  if (envSocket) {
    const token = envToken ?? findDiscovered()?.token;
    return { socketPath: envSocket, ...(token ? { token } : {}) };
  }

  if (envUrl) {
    const token = envToken ?? findDiscovered()?.token;
    return { url: envUrl.replace(/\/+$/u, ""), ...(token ? { token } : {}) };
  }

  const discovered = findDiscovered();
  if (discovered) {
    return {
      ...discovered,
      ...(envToken ? { token: envToken } : {}),
    };
  }

  throw new Error(
    `ELO desktop control server is not running (checked ${discoveryCandidates.join(", ")}). ` +
      "Start the ELO desktop app or set ELO_CONTROL_SOCKET / ELO_CONTROL_URL.",
  );
}

function requestOverUnixSocket(
  socketPath: string,
  method: "GET" | "POST",
  path: string,
  headers: Record<string, string>,
  payload?: string,
): Promise<{ status: number; statusText: string; body: string }> {
  return new Promise((resolveResponse, reject) => {
    const req = httpRequest(
      {
        socketPath,
        path,
        method,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolveResponse({
            status: res.statusCode ?? 0,
            statusText: res.statusMessage ?? "",
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    if (payload !== undefined) {
      req.write(payload);
    }
    req.end();
  });
}

function parseEnvelopeResponse(status: number, statusText: string, rawText: string): unknown {
  let parsed: ApiEnvelope | undefined;
  if (rawText.trim() !== "") {
    try {
      const candidate = JSON.parse(rawText) as unknown;
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
        parsed = candidate as ApiEnvelope;
      }
    } catch {
      // Fall through to status handling.
    }
  }

  if (status < 200 || status >= 300) {
    const detail =
      typeof parsed?.error === "string" && parsed.error.trim() !== ""
        ? parsed.error
        : rawText.trim() || `HTTP ${status} ${statusText}`;
    throw new Error(detail);
  }

  if (parsed && parsed.ok === false) {
    throw new Error(parsed.error ?? "DesktopControlServer returned ok: false.");
  }

  if (parsed && "result" in parsed) {
    return parsed.result;
  }

  return parsed ?? rawText;
}

async function callDesktopApi(
  env: Readonly<Record<string, string | undefined>>,
  io: MoshiCliIo,
  method: "GET" | "POST",
  path: string,
  body?: Record<string, unknown>,
): Promise<unknown> {
  const endpoint = resolveDesktopControlEndpoint(env, {
    platform: io.platform,
    homeDir: io.homeDir,
  });
  const payload = body !== undefined ? JSON.stringify(body) : undefined;
  const headers: Record<string, string> = {
    accept: "application/json",
    ...(endpoint.token ? { authorization: `Bearer ${endpoint.token}` } : {}),
    ...(payload !== undefined
      ? {
          "content-type": "application/json; charset=utf-8",
          "content-length": String(Buffer.byteLength(payload, "utf8")),
        }
      : {}),
  };

  if (endpoint.socketPath) {
    try {
      const response = await requestOverUnixSocket(endpoint.socketPath, method, path, headers, payload);
      return parseEnvelopeResponse(response.status, response.statusText, response.body);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to reach ELO DesktopControlServer at ${endpoint.socketPath}: ${message}`);
    }
  }

  const baseUrl = (endpoint.url ?? "").replace(/\/+$/u, "");
  const targetUrl = `${baseUrl}${path}`;
  const fetchFn = io.fetch ?? globalThis.fetch;
  let response: Response;
  try {
    response = await fetchFn(targetUrl, {
      method,
      headers,
      ...(payload !== undefined ? { body: payload } : {}),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to reach ELO DesktopControlServer at ${targetUrl}: ${message}`);
  }
  const rawText = await response.text();
  return parseEnvelopeResponse(response.status, response.statusText, rawText);
}

function hasAutopilotEnv(env: Readonly<Record<string, string | undefined>>): boolean {
  return Boolean(env.MOSHI_API_URL?.trim() && env.MOSHI_RUN_TOKEN?.trim());
}

function buildQueryPath(basePath: string, params: Record<string, string | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== "") search.set(key, value);
  }
  const encoded = search.toString();
  return encoded ? `${basePath}?${encoded}` : basePath;
}

function parsePositiveIntOption(raw: string, flagName: string, max: number): number {
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) {
    throw new CliUsageError(`--${flagName} must be an integer between 1 and ${max}.`);
  }
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new CliUsageError(`--${flagName} must be an integer between 1 and ${max}.`);
  }
  return value;
}

function formatHumanResult(command: string, result: unknown): string {
  if (typeof result === "string") {
    return result.endsWith("\n") ? result : `${result}\n`;
  }
  if (!result || typeof result !== "object") {
    return `${String(result)}\n`;
  }

  const record = result as Record<string, unknown>;

  if (command === "status") {
    const lines: string[] = ["ELO Autopilot Status:"];
    for (const [key, value] of Object.entries(record)) {
      if (value === undefined) continue;
      const rendered = typeof value === "object" && value !== null ? JSON.stringify(value) : String(value);
      lines.push(`  ${key}: ${rendered}`);
    }
    return `${lines.join("\n")}\n`;
  }

  if (command === "worker:spawn") {
    const lines = [
      `Spawned worker ${String(record.id ?? "")}`,
      `  backend: ${String(record.backend ?? "default")}`,
      `  state: ${String(record.state ?? "running")}`,
      `  readOnly: ${String(record.readOnly ?? false)}`,
      ...(record.cwd ? [`  cwd: ${String(record.cwd)}`] : []),
    ];
    return `${lines.join("\n")}\n`;
  }

  if (command === "worker:wait") {
    const lines = [
      `Worker ${String(record.id ?? "")} finished (${String(record.state ?? "unknown")})`,
      ...(record.result !== undefined ? [`Result:\n${String(record.result)}`] : []),
      ...(record.error !== undefined ? [`Error: ${String(record.error)}`] : []),
    ];
    return `${lines.join("\n")}\n`;
  }

  if (command === "ask") {
    return [
      `Decision ${String(record.decisionId ?? "")} answered:`,
      String(record.answer ?? ""),
      "",
    ].join("\n");
  }

  if (command === "verify") {
    const passed = Boolean(record.passed);
    const attempt = record.attempt !== undefined ? ` (attempt #${String(record.attempt)})` : "";
    const lines = [`Verification ${passed ? "PASSED" : "FAILED"}${attempt}`];
    if (Array.isArray(record.checks)) {
      for (const item of record.checks) {
        if (!item || typeof item !== "object") continue;
        const check = item as Record<string, unknown>;
        const status = check.exitCode === 0 ? "PASS" : `FAIL (exit ${String(check.exitCode ?? "?")})`;
        const dur = check.durationMs !== undefined ? ` ${String(check.durationMs)}ms` : "";
        lines.push(`  [${status}] ${String(check.command ?? "")}${dur}`);
        if (check.exitCode !== 0 && typeof check.output === "string" && check.output.trim() !== "") {
          lines.push(`    ${check.output.trim().replace(/\n/g, "\n    ")}`);
        }
      }
    }
    return `${lines.join("\n")}\n`;
  }

  if (command === "finding:add") {
    const sev = String(record.severity ?? "medium").toUpperCase();
    const loc =
      record.file !== undefined
        ? ` (${String(record.file)}${record.line !== undefined ? `:${String(record.line)}` : ""})`
        : "";
    const repro = record.reproduced ? " [reproduced]" : "";
    return `Recorded finding ${String(record.id ?? "")}: [${sev}] ${String(record.title ?? "")}${loc}${repro}\n`;
  }

  if (command === "worktree:list" && Array.isArray(record.worktrees)) {
    const items = record.worktrees as Array<Record<string, unknown>>;
    if (items.length === 0) return "No worktrees found.\n";
    return `${items
      .map((wt) => `${String(wt.path ?? "")}  [${String(wt.branch ?? "detached")}]${wt.isMain ? " (main)" : ""}`)
      .join("\n")}\n`;
  }

  if (command === "session:list" && Array.isArray(record.sessions)) {
    const items = record.sessions as Array<Record<string, unknown>>;
    if (items.length === 0) return "No sessions found.\n";
    return `${items
      .map((s) => `${String(s.id ?? "")}  [${String(s.state ?? "unknown")}]  ${String(s.name ?? "")}  ${String(s.cwd ?? "")}`)
      .join("\n")}\n`;
  }

  if (command === "terminal:list" && Array.isArray(record.terminals)) {
    const items = record.terminals as Array<Record<string, unknown>>;
    if (items.length === 0) return "No terminals found.\n";
    return `${items
      .map((t) => `${String(t.sessionId ?? "")}  [${String(t.state ?? "unknown")}]  ${String(t.name ?? "")}  ${String(t.cwd ?? "")}`)
      .join("\n")}\n`;
  }

  if (command === "terminal:read" && typeof record.output === "string") {
    return record.output.endsWith("\n") ? record.output : `${record.output}\n`;
  }

  if (command === "browser:list" && Array.isArray(record.tabs)) {
    const tabs = record.tabs as Array<Record<string, unknown>>;
    if (tabs.length === 0) return "No open browser tabs.\n";
    return `${tabs
      .map((tab) => `${String(tab.id ?? "")}  ${String(tab.url ?? "")}${tab.title ? `  (${String(tab.title)})` : ""}`)
      .join("\n")}\n`;
  }

  if (command === "inbox:list" && Array.isArray(record.items)) {
    const items = record.items as Array<Record<string, unknown>>;
    if (items.length === 0) return "Inbox is empty.\n";
    return `${items
      .map((item) => `[${String(item.bucket ?? "")}] ${String(item.threadKey ?? "")}  ${String(item.title ?? "")}${item.unread ? " (unread)" : ""}`)
      .join("\n")}\n`;
  }

  if (command === "chat:list" && Array.isArray(record.chats)) {
    const chats = record.chats as Array<Record<string, unknown>>;
    if (chats.length === 0) return "No chats found.\n";
    return `${chats
      .map((chat) => `${String(chat.id ?? "")}  ${String(chat.title ?? chat.name ?? "")}`)
      .join("\n")}\n`;
  }

  return `${JSON.stringify(result, null, 2)}\n`;
}

function emitSuccess(io: MoshiCliIo, jsonMode: boolean, command: string, result: unknown): number {
  if (jsonMode) {
    io.stdout(`${JSON.stringify({ ok: true, result })}\n`);
  } else {
    io.stdout(formatHumanResult(command, result));
  }
  return 0;
}

function emitError(io: MoshiCliIo, jsonMode: boolean, error: unknown): number {
  const message = error instanceof Error ? error.message : String(error);
  if (jsonMode) {
    io.stdout(`${JSON.stringify({ ok: false, error: message })}\n`);
  } else {
    io.stderr(`Error: ${message}\n`);
  }
  return 1;
}

async function runStandaloneCommand(
  command: keyof typeof standaloneFlags,
  parsed: ParsedArgs,
  env: Readonly<NodeJS.ProcessEnv>,
  io: MoshiCliIo,
  jsonMode: boolean,
): Promise<number> {
  assertNoExtraPositionals(parsed.positionals, command === "validate" || command === "run" ? 1 : 0);
  const cwd = resolve(io.cwd ?? process.cwd());
  if (command === "doctor" || command === "diagnose") {
    const diagnostics = await import("../main/diagnostics/DiagnosticBundleService");
    if (command === "doctor") {
      const result = await diagnostics.checkDiagnosticPrerequisites({ cwd, env });
      const healthy = result.node.supported && result.git && result.projectContract !== "invalid";
      if (jsonMode) {
        emitSuccess(io, true, command, { healthy, ...result });
      } else {
        const available = (present: boolean) => present ? "available" : "missing";
        io.stdout([
          `Node ${result.node.version} (${result.node.supported ? "supported" : "Node 24+ required"})`,
          `Git ${available(result.git)}`,
          ...Object.entries(result.agents).map(([agent, present]) => `${agent} ${available(present)}`),
          `Sandbox ${result.sandbox.status}${result.sandbox.tool ? ` (${result.sandbox.tool})` : ""}`,
          `elo.yaml ${result.projectContract}${result.projectContract === "invalid" ? ". Run 'elo validate' for details." : ""}`,
          "",
        ].join("\n"));
      }
      return healthy ? 0 : 1;
    }
    const reportPath = parsed.strings.out === undefined ? undefined : resolve(cwd, requireOption(parsed, "out"));
    const bundle = await diagnostics.collectDiagnosticBundle({ cwd, env });
    if (reportPath) {
      await diagnostics.exportDiagnosticBundle(bundle, reportPath);
      return emitSuccess(io, jsonMode, command, jsonMode ? { path: reportPath } : `Saved ELO diagnostics to ${reportPath}`);
    }
    if (jsonMode) return emitSuccess(io, true, command, bundle);
    io.stdout(diagnostics.formatDiagnosticBundle(bundle, "markdown"));
    return 0;
  }

  if (command === "run" && !parsed.booleans.headless) {
    throw new CliUsageError("Use 'elo run --headless' to run the project verification commands.");
  }
  const loader = await import("../main/project-contract/ProjectContractLoader");
  if (command === "init") {
    const path = await loader.initProjectContract(cwd, parsed.booleans.force);
    return emitSuccess(io, jsonMode, command, jsonMode ? { path } : `Created ${path}`);
  }

  const requested = parsed.positionals[0];
  let filePath: string | undefined;
  if (requested !== undefined) {
    const path = resolve(cwd, requested);
    const info = await stat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    filePath = info?.isDirectory() ? join(path, "elo.yaml") : path;
  } else {
    filePath = await loader.findProjectContract(cwd);
  }
  if (!filePath) throw new Error("No elo.yaml found. Run 'elo init' or specify a contract path.");
  if (command === "validate") {
    const contract = await loader.loadProjectContract(filePath);
    const { canonicalSandboxPath } = await import("../main/sandbox/SandboxProfile");
    for (const field of ["additionalReadPaths", "additionalWritePaths"] as const) {
      for (const [index, grant] of (contract.sandbox?.[field] ?? []).entries()) {
        const path = canonicalSandboxPath(grant, dirname(filePath));
        if (path === parse(path).root) {
          throw new Error(`${filePath}: sandbox.${field}[${index}]: Sandbox grants cannot use the filesystem root.`);
        }
      }
    }
    return emitSuccess(io, jsonMode, command, jsonMode ? { valid: true, path: filePath, version: contract.version } : `Valid project contract: ${filePath}`);
  }

  const { runHeadlessVerification } = await import("../main/project-contract/HeadlessVerification");
  const childEnv = { ...env };
  if (process.versions.electron) delete childEnv.ELECTRON_RUN_AS_NODE;
  const result = await runHeadlessVerification(filePath, childEnv);
  emitSuccess(io, jsonMode, "verify", result);
  return result.exitCode;
}

function packagedCliEntry(): string | undefined {
  if (!process.versions.electron) return undefined;
  const entry = fileURLToPath(import.meta.url).replace(
    /([\\/])app\.asar\.unpacked([\\/])/u, "$1app.asar$2",
  );
  return entry !== fileURLToPath(import.meta.url) && existsSync(entry) ? pathToFileURL(entry).href : undefined;
}

export async function runMoshiCli(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
  io: MoshiCliIo = defaultIo(),
): Promise<number> {
  let jsonMode = detectJsonIntent(argv);

  try {
    // Strip leading global flags before the command name (e.g. `moshi --json status`).
    let idx = 0;
    let leadingJson = false;
    let leadingHelp = false;
    while (idx < argv.length) {
      const token = argv[idx];
      if (token === "--json") {
        leadingJson = true;
        idx += 1;
        continue;
      }
      if (token === "--help" || token === "-h") {
        leadingHelp = true;
        idx += 1;
        continue;
      }
      break;
    }

    if (leadingHelp || idx >= argv.length) {
      io.stdout(formatHelp());
      return 0;
    }

    const command = argv[idx];
    const rest = argv.slice(idx + 1);

    if (command === "help") {
      io.stdout(formatHelp());
      return 0;
    }

    if (isStandaloneCommand(command)) {
      const parsed = parseFlags(rest, standaloneFlags[command]);
      jsonMode = leadingJson || parsed.booleans.json === true;
      if (parsed.booleans.help) {
        io.stdout(formatHelp());
        return 0;
      }
      // The existing app launcher starts the unpacked entry, while its Vite chunks
      // and dependencies live in the ASAR. ControlServer commands also run as a
      // single-file copy on SSH hosts, so keep their imports independent.
      const packagedEntry = packagedCliEntry();
      if (packagedEntry) {
        const packaged: { runMoshiCli: typeof runMoshiCli } = await import(/* @vite-ignore */ packagedEntry);
        return packaged.runMoshiCli(argv, env, io);
      }
      return await runStandaloneCommand(command, parsed, env, io, jsonMode);
    }

    if (command === "status") {
      const parsed = parseFlags(rest, {});
      jsonMode = leadingJson || Boolean(parsed.booleans.json);
      if (parsed.booleans.help) {
        io.stdout(formatHelp());
        return 0;
      }
      assertNoExtraPositionals(parsed.positionals, 0);
      const result = await callControlApi(env, io, "GET", "/v1/status");
      return emitSuccess(io, jsonMode, "status", result);
    }

    if (command === "worker") {
      const subcommand = rest[0];
      if (!subcommand || subcommand === "--help" || subcommand === "-h") {
        io.stdout(formatHelp());
        return 0;
      }
      const subArgs = rest.slice(1);

      if (subcommand === "spawn") {
        const parsed = parseFlags(subArgs, {
          strings: ["prompt", "backend"],
          booleans: ["read-only", "worktree"],
        });
        jsonMode = leadingJson || Boolean(parsed.booleans.json);
        if (parsed.booleans.help) {
          io.stdout(formatHelp());
          return 0;
        }
        assertNoExtraPositionals(parsed.positionals, 0);
        const prompt = requireOption(parsed, "prompt");
        const backend = parsed.strings.backend?.trim();
        const body: Record<string, unknown> = {
          prompt,
          ...(backend ? { backend } : {}),
          ...(parsed.booleans["read-only"] ? { readOnly: true } : {}),
          ...(parsed.booleans.worktree ? { worktree: true } : {}),
        };
        const result = await callControlApi(env, io, "POST", "/v1/worker/spawn", body);
        return emitSuccess(io, jsonMode, "worker:spawn", result);
      }

      if (subcommand === "wait") {
        const parsed = parseFlags(subArgs, {
          strings: ["timeout"],
        });
        jsonMode = leadingJson || Boolean(parsed.booleans.json);
        if (parsed.booleans.help) {
          io.stdout(formatHelp());
          return 0;
        }
        const workerId = parsed.positionals[0]?.trim();
        if (!workerId) {
          throw new CliUsageError("Missing required <workerId> argument for `moshi worker wait`.");
        }
        assertNoExtraPositionals(parsed.positionals, 1);

        let timeoutMs: number | undefined;
        if (parsed.strings.timeout !== undefined) {
          const seconds = Number(parsed.strings.timeout);
          if (!Number.isFinite(seconds) || seconds <= 0) {
            throw new CliUsageError("--timeout must be a positive number of seconds.");
          }
          timeoutMs = Math.round(seconds * 1000);
        }

        const body: Record<string, unknown> = {
          workerId,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        };
        const result = await callControlApi(env, io, "POST", "/v1/worker/wait", body);
        return emitSuccess(io, jsonMode, "worker:wait", result);
      }

      throw new CliUsageError(`Unknown worker subcommand: ${subcommand}. Expected "spawn" or "wait".`);
    }

    if (command === "ask") {
      const parsed = parseFlags(rest, {
        strings: ["title", "question"],
        multiStrings: ["option"],
        booleans: ["no-custom"],
      });
      jsonMode = leadingJson || Boolean(parsed.booleans.json);
      if (parsed.booleans.help) {
        io.stdout(formatHelp());
        return 0;
      }
      assertNoExtraPositionals(parsed.positionals, 0);
      const title = requireOption(parsed, "title");
      const question = requireOption(parsed, "question");
      const options = parsed.multiStrings.option
        .map((opt) => opt.trim())
        .filter((opt) => opt.length > 0);
      const body: Record<string, unknown> = {
        title,
        question,
        ...(options.length > 0 ? { options } : {}),
        allowCustom: !parsed.booleans["no-custom"],
      };
      const result = await callControlApi(env, io, "POST", "/v1/ask", body);
      return emitSuccess(io, jsonMode, "ask", result);
    }

    if (command === "verify") {
      const parsed = parseFlags(rest, {
        multiStrings: ["command"],
      });
      jsonMode = leadingJson || Boolean(parsed.booleans.json);
      if (parsed.booleans.help) {
        io.stdout(formatHelp());
        return 0;
      }
      assertNoExtraPositionals(parsed.positionals, 0);
      const commands = parsed.multiStrings.command
        .map((cmd) => cmd.trim())
        .filter((cmd) => cmd.length > 0);
      const body: Record<string, unknown> = commands.length > 0 ? { commands } : {};
      const result = await callControlApi(env, io, "POST", "/v1/verify", body);
      return emitSuccess(io, jsonMode, "verify", result);
    }

    if (command === "finding") {
      const subcommand = rest[0];
      if (!subcommand || subcommand === "--help" || subcommand === "-h") {
        io.stdout(formatHelp());
        return 0;
      }
      if (subcommand !== "add") {
        throw new CliUsageError(`Unknown finding subcommand: ${subcommand}. Expected "add".`);
      }
      const parsed = parseFlags(rest.slice(1), {
        strings: ["title", "severity", "evidence", "file", "line"],
        booleans: ["reproduced"],
      });
      jsonMode = leadingJson || Boolean(parsed.booleans.json);
      if (parsed.booleans.help) {
        io.stdout(formatHelp());
        return 0;
      }
      assertNoExtraPositionals(parsed.positionals, 0);

      const title = requireOption(parsed, "title");
      const severity = requireOption(parsed, "severity").toLowerCase();
      if (!VALID_SEVERITIES.has(severity)) {
        throw new CliUsageError('--severity must be one of "high", "medium", or "low".');
      }
      const evidence = requireOption(parsed, "evidence");
      const file = parsed.strings.file?.trim();

      let line: number | undefined;
      if (parsed.strings.line !== undefined) {
        if (!/^\d+$/u.test(parsed.strings.line.trim())) {
          throw new CliUsageError("--line must be a positive integer.");
        }
        line = Number.parseInt(parsed.strings.line.trim(), 10);
        if (!Number.isInteger(line) || line < 1) {
          throw new CliUsageError("--line must be a positive integer.");
        }
      }

      const body: Record<string, unknown> = {
        title,
        severity,
        evidence,
        ...(file ? { file } : {}),
        ...(line !== undefined ? { line } : {}),
        reproduced: Boolean(parsed.booleans.reproduced),
      };
      const result = await callControlApi(env, io, "POST", "/v1/finding/add", body);
      return emitSuccess(io, jsonMode, "finding:add", result);
    }

    if (command === "worktree") {
      const subcommand = rest[0];
      if (!subcommand || subcommand === "--help" || subcommand === "-h") {
        io.stdout(formatHelp());
        return 0;
      }
      const subArgs = rest.slice(1);
      if (subcommand === "list") {
        const parsed = parseFlags(subArgs, { strings: ["host", "repo"] });
        jsonMode = leadingJson || Boolean(parsed.booleans.json);
        if (parsed.booleans.help) {
          io.stdout(formatHelp());
          return 0;
        }
        assertNoExtraPositionals(parsed.positionals, 0);
        const path = buildQueryPath("/v1/desktop/worktree/list", {
          hostId: parsed.strings.host?.trim(),
          repoPath: parsed.strings.repo?.trim(),
        });
        const result = await callDesktopApi(env, io, "GET", path);
        return emitSuccess(io, jsonMode, "worktree:list", result);
      }
      if (subcommand === "create") {
        const parsed = parseFlags(subArgs, {
          strings: ["host", "repo", "branch", "base", "target"],
        });
        jsonMode = leadingJson || Boolean(parsed.booleans.json);
        if (parsed.booleans.help) {
          io.stdout(formatHelp());
          return 0;
        }
        assertNoExtraPositionals(parsed.positionals, 0);
        const repoPath = requireOption(parsed, "repo");
        const branchName = requireOption(parsed, "branch");
        const hostId = parsed.strings.host?.trim();
        const baseRef = parsed.strings.base?.trim();
        const targetPath = parsed.strings.target?.trim();
        const result = await callDesktopApi(env, io, "POST", "/v1/desktop/worktree/create", {
          repoPath,
          branchName,
          ...(hostId ? { hostId } : {}),
          ...(baseRef ? { baseRef } : {}),
          ...(targetPath ? { targetPath } : {}),
        });
        return emitSuccess(io, jsonMode, "worktree:create", result);
      }
      if (subcommand === "remove") {
        const parsed = parseFlags(subArgs, {
          strings: ["host", "repo", "path"],
          booleans: ["force"],
        });
        jsonMode = leadingJson || Boolean(parsed.booleans.json);
        if (parsed.booleans.help) {
          io.stdout(formatHelp());
          return 0;
        }
        const repoPath = requireOption(parsed, "repo");
        const worktreePath = (parsed.strings.path ?? parsed.positionals[0])?.trim();
        if (!worktreePath) {
          throw new CliUsageError("Missing required <worktreePath> argument for `elo worktree remove`.");
        }
        assertNoExtraPositionals(parsed.positionals, parsed.strings.path ? 0 : 1);
        const hostId = parsed.strings.host?.trim();
        const result = await callDesktopApi(env, io, "POST", "/v1/desktop/worktree/remove", {
          repoPath,
          worktreePath,
          ...(hostId ? { hostId } : {}),
          ...(parsed.booleans.force ? { force: true } : {}),
        });
        return emitSuccess(io, jsonMode, "worktree:remove", result);
      }
      throw new CliUsageError(`Unknown worktree subcommand: ${subcommand}. Expected "list", "create", or "remove".`);
    }

    if (command === "session") {
      const subcommand = rest[0];
      if (!subcommand || subcommand === "--help" || subcommand === "-h") {
        io.stdout(formatHelp());
        return 0;
      }
      const subArgs = rest.slice(1);
      if (subcommand === "list") {
        const parsed = parseFlags(subArgs, { strings: ["host"] });
        jsonMode = leadingJson || Boolean(parsed.booleans.json);
        if (parsed.booleans.help) {
          io.stdout(formatHelp());
          return 0;
        }
        assertNoExtraPositionals(parsed.positionals, 0);
        const path = buildQueryPath("/v1/desktop/session/list", {
          hostId: parsed.strings.host?.trim(),
        });
        const result = await callDesktopApi(env, io, "GET", path);
        return emitSuccess(io, jsonMode, "session:list", result);
      }
      if (subcommand === "start") {
        const parsed = parseFlags(subArgs, {
          strings: ["host", "cwd", "agent", "name", "model", "prompt", "branch", "task"],
          booleans: ["worktree"],
        });
        jsonMode = leadingJson || Boolean(parsed.booleans.json);
        if (parsed.booleans.help) {
          io.stdout(formatHelp());
          return 0;
        }
        assertNoExtraPositionals(parsed.positionals, 0);
        const cwd = requireOption(parsed, "cwd");
        const hostId = parsed.strings.host?.trim();
        const agent = parsed.strings.agent?.trim();
        const name = parsed.strings.name?.trim();
        const model = parsed.strings.model?.trim();
        const prompt = parsed.strings.prompt?.trim();
        const branchName = parsed.strings.branch?.trim();
        const taskName = parsed.strings.task?.trim();
        const result = await callDesktopApi(env, io, "POST", "/v1/desktop/session/start", {
          cwd,
          ...(hostId ? { hostId } : {}),
          ...(agent ? { agent } : {}),
          ...(name ? { name } : {}),
          ...(model ? { model } : {}),
          ...(prompt ? { prompt } : {}),
          ...(parsed.booleans.worktree ? { checkout: "worktree" } : {}),
          ...(branchName ? { branchName } : {}),
          ...(taskName ? { taskName } : {}),
        });
        return emitSuccess(io, jsonMode, "session:start", result);
      }
      if (subcommand === "stop" || subcommand === "delete") {
        const parsed = parseFlags(subArgs, {});
        jsonMode = leadingJson || Boolean(parsed.booleans.json);
        if (parsed.booleans.help) {
          io.stdout(formatHelp());
          return 0;
        }
        const sessionId = parsed.positionals[0]?.trim();
        if (!sessionId) {
          throw new CliUsageError(`Missing required <sessionId> argument for \`elo session ${subcommand}\`.`);
        }
        assertNoExtraPositionals(parsed.positionals, 1);
        const result = await callDesktopApi(env, io, "POST", `/v1/desktop/session/${subcommand}`, {
          sessionId,
        });
        return emitSuccess(io, jsonMode, `session:${subcommand}`, result);
      }
      throw new CliUsageError(
        `Unknown session subcommand: ${subcommand}. Expected "list", "start", "stop", or "delete".`,
      );
    }

    if (command === "terminal") {
      const subcommand = rest[0];
      if (!subcommand || subcommand === "--help" || subcommand === "-h") {
        io.stdout(formatHelp());
        return 0;
      }
      const subArgs = rest.slice(1);
      if (subcommand === "list") {
        const parsed = parseFlags(subArgs, { strings: ["host"] });
        jsonMode = leadingJson || Boolean(parsed.booleans.json);
        if (parsed.booleans.help) {
          io.stdout(formatHelp());
          return 0;
        }
        assertNoExtraPositionals(parsed.positionals, 0);
        const path = buildQueryPath("/v1/desktop/terminal/list", {
          hostId: parsed.strings.host?.trim(),
        });
        const result = await callDesktopApi(env, io, "GET", path);
        return emitSuccess(io, jsonMode, "terminal:list", result);
      }
      if (subcommand === "read") {
        const parsed = parseFlags(subArgs, { strings: ["lines"] });
        jsonMode = leadingJson || Boolean(parsed.booleans.json);
        if (parsed.booleans.help) {
          io.stdout(formatHelp());
          return 0;
        }
        const sessionId = parsed.positionals[0]?.trim();
        if (!sessionId) {
          throw new CliUsageError("Missing required <sessionId> argument for `elo terminal read`.");
        }
        assertNoExtraPositionals(parsed.positionals, 1);
        const lines =
          parsed.strings.lines !== undefined ? parsePositiveIntOption(parsed.strings.lines, "lines", 2_000) : undefined;
        const result = await callDesktopApi(env, io, "POST", "/v1/desktop/terminal/read", {
          sessionId,
          ...(lines !== undefined ? { lines } : {}),
        });
        return emitSuccess(io, jsonMode, "terminal:read", result);
      }
      if (subcommand === "send") {
        const parsed = parseFlags(subArgs, {
          strings: ["text"],
          booleans: ["no-submit"],
        });
        jsonMode = leadingJson || Boolean(parsed.booleans.json);
        if (parsed.booleans.help) {
          io.stdout(formatHelp());
          return 0;
        }
        const sessionId = parsed.positionals[0]?.trim();
        if (!sessionId) {
          throw new CliUsageError("Missing required <sessionId> argument for `elo terminal send`.");
        }
        const text = parsed.strings.text ?? parsed.positionals[1];
        if (typeof text !== "string" || text.length === 0) {
          throw new CliUsageError("Missing required --text <text> option for `elo terminal send`.");
        }
        assertNoExtraPositionals(parsed.positionals, parsed.strings.text !== undefined ? 1 : 2);
        const result = await callDesktopApi(env, io, "POST", "/v1/desktop/terminal/send", {
          sessionId,
          text,
          submit: !parsed.booleans["no-submit"],
        });
        return emitSuccess(io, jsonMode, "terminal:send", result);
      }
      throw new CliUsageError(`Unknown terminal subcommand: ${subcommand}. Expected "list", "read", or "send".`);
    }

    if (command === "inbox") {
      const subcommand = rest[0];
      if (!subcommand || subcommand === "--help" || subcommand === "-h") {
        io.stdout(formatHelp());
        return 0;
      }
      const subArgs = rest.slice(1);
      if (subcommand === "list") {
        const parsed = parseFlags(subArgs, {
          strings: ["bucket"],
          booleans: ["unread"],
        });
        jsonMode = leadingJson || Boolean(parsed.booleans.json);
        if (parsed.booleans.help) {
          io.stdout(formatHelp());
          return 0;
        }
        assertNoExtraPositionals(parsed.positionals, 0);
        const path = buildQueryPath("/v1/desktop/inbox/list", {
          bucket: parsed.strings.bucket?.trim(),
          ...(parsed.booleans.unread ? { unreadOnly: "true" } : {}),
        });
        const result = await callDesktopApi(env, io, "GET", path);
        return emitSuccess(io, jsonMode, "inbox:list", result);
      }
      if (
        subcommand === "read" ||
        subcommand === "unread" ||
        subcommand === "settle" ||
        subcommand === "unsettle" ||
        subcommand === "archive"
      ) {
        const parsed = parseFlags(subArgs, {
          strings: ["host", "event"],
          booleans: ["all"],
        });
        jsonMode = leadingJson || Boolean(parsed.booleans.json);
        if (parsed.booleans.help) {
          io.stdout(formatHelp());
          return 0;
        }
        const threadKey = parsed.positionals[0]?.trim();
        const all = Boolean(parsed.booleans.all);
        if (!all && !threadKey) {
          throw new CliUsageError(`Missing required <threadKey> argument (or --all) for \`elo inbox ${subcommand}\`.`);
        }
        assertNoExtraPositionals(parsed.positionals, threadKey ? 1 : 0);
        const hostId = parsed.strings.host?.trim();
        const eventId = parsed.strings.event?.trim();
        const result = await callDesktopApi(env, io, "POST", "/v1/desktop/inbox/action", {
          action: subcommand,
          ...(threadKey ? { threadKey } : {}),
          ...(eventId ? { eventId } : {}),
          ...(hostId ? { hostId } : {}),
          ...(all ? { all: true } : {}),
        });
        return emitSuccess(io, jsonMode, `inbox:${subcommand}`, result);
      }
      throw new CliUsageError(
        `Unknown inbox subcommand: ${subcommand}. Expected "list", "read", "unread", "settle", "unsettle", or "archive".`,
      );
    }

    if (command === "chat") {
      const subcommand = rest[0];
      if (!subcommand || subcommand === "--help" || subcommand === "-h") {
        io.stdout(formatHelp());
        return 0;
      }
      const subArgs = rest.slice(1);
      if (subcommand === "list") {
        const parsed = parseFlags(subArgs, { booleans: ["daily"] });
        jsonMode = leadingJson || Boolean(parsed.booleans.json);
        if (parsed.booleans.help) {
          io.stdout(formatHelp());
          return 0;
        }
        assertNoExtraPositionals(parsed.positionals, 0);
        const path = buildQueryPath("/v1/desktop/chat/list", {
          ...(parsed.booleans.daily ? { daily: "true" } : {}),
        });
        const result = await callDesktopApi(env, io, "GET", path);
        return emitSuccess(io, jsonMode, "chat:list", result);
      }
      if (subcommand === "read") {
        const parsed = parseFlags(subArgs, {
          strings: ["limit"],
          booleans: ["daily"],
        });
        jsonMode = leadingJson || Boolean(parsed.booleans.json);
        if (parsed.booleans.help) {
          io.stdout(formatHelp());
          return 0;
        }
        const chatId = parsed.positionals[0]?.trim();
        if (!chatId) {
          throw new CliUsageError("Missing required <chatId> argument for `elo chat read`.");
        }
        assertNoExtraPositionals(parsed.positionals, 1);
        const limit =
          parsed.strings.limit !== undefined ? parsePositiveIntOption(parsed.strings.limit, "limit", 500) : undefined;
        const result = await callDesktopApi(env, io, "POST", "/v1/desktop/chat/read", {
          chatId,
          ...(parsed.booleans.daily ? { daily: true } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        return emitSuccess(io, jsonMode, "chat:read", result);
      }
      if (subcommand === "send") {
        const parsed = parseFlags(subArgs, {
          strings: ["message", "prompt", "model"],
          booleans: ["daily"],
        });
        jsonMode = leadingJson || Boolean(parsed.booleans.json);
        if (parsed.booleans.help) {
          io.stdout(formatHelp());
          return 0;
        }
        const daily = Boolean(parsed.booleans.daily);
        const chatId = parsed.positionals[0]?.trim();
        const message = (parsed.strings.message ?? parsed.strings.prompt ?? parsed.positionals[1])?.trim();
        if (!daily && !chatId) {
          throw new CliUsageError("Missing required <chatId> argument for `elo chat send` (or pass --daily).");
        }
        if (!message) {
          throw new CliUsageError("Missing required --message <text> option for `elo chat send`.");
        }
        const expectedPositionals =
          parsed.strings.message !== undefined || parsed.strings.prompt !== undefined ? (chatId ? 1 : 0) : 2;
        assertNoExtraPositionals(parsed.positionals, expectedPositionals);
        const model = parsed.strings.model?.trim();
        const result = await callDesktopApi(env, io, "POST", "/v1/desktop/chat/send", {
          message,
          ...(chatId ? { chatId } : {}),
          ...(daily ? { daily: true } : {}),
          ...(model ? { model } : {}),
        });
        return emitSuccess(io, jsonMode, "chat:send", result);
      }
      if (subcommand === "stop") {
        const parsed = parseFlags(subArgs, { booleans: ["daily"] });
        jsonMode = leadingJson || Boolean(parsed.booleans.json);
        if (parsed.booleans.help) {
          io.stdout(formatHelp());
          return 0;
        }
        const chatId = parsed.positionals[0]?.trim();
        if (!chatId) {
          throw new CliUsageError("Missing required <chatId> argument for `elo chat stop`.");
        }
        assertNoExtraPositionals(parsed.positionals, 1);
        const result = await callDesktopApi(env, io, "POST", "/v1/desktop/chat/stop", {
          chatId,
          ...(parsed.booleans.daily ? { daily: true } : {}),
        });
        return emitSuccess(io, jsonMode, "chat:stop", result);
      }
      throw new CliUsageError(`Unknown chat subcommand: ${subcommand}. Expected "list", "read", "send", or "stop".`);
    }

    if (command === "browser") {
      const action = rest[0];
      if (!action || action === "--help" || action === "-h") {
        io.stdout(formatHelp());
        return 0;
      }
      const subArgs = rest.slice(1);

      if (action === "list") {
        const parsed = parseFlags(subArgs, {});
        jsonMode = leadingJson || Boolean(parsed.booleans.json);
        if (parsed.booleans.help) {
          io.stdout(formatHelp());
          return 0;
        }
        assertNoExtraPositionals(parsed.positionals, 0);
        const result = await callDesktopApi(env, io, "GET", "/v1/desktop/browser/list");
        return emitSuccess(io, jsonMode, "browser:list", result);
      }

      if (action === "open") {
        const parsed = parseFlags(subArgs, { strings: ["id"] });
        jsonMode = leadingJson || Boolean(parsed.booleans.json);
        if (parsed.booleans.help) {
          io.stdout(formatHelp());
          return 0;
        }
        const url = parsed.positionals[0]?.trim();
        if (!url) {
          throw new CliUsageError("Missing required <url> argument for `moshi browser open`.");
        }
        assertNoExtraPositionals(parsed.positionals, 1);
        const id = parsed.strings.id?.trim();
        const result = hasAutopilotEnv(env)
          ? await callControlApi(env, io, "POST", "/v1/browser", { action: "open", url })
          : await callDesktopApi(env, io, "POST", "/v1/desktop/browser/open", {
              url,
              ...(id ? { id } : {}),
            });
        return emitSuccess(io, jsonMode, "browser:open", result);
      }

      if (action === "inspect" || action === "screenshot") {
        const parsed = parseFlags(subArgs, { strings: ["id"] });
        jsonMode = leadingJson || Boolean(parsed.booleans.json);
        if (parsed.booleans.help) {
          io.stdout(formatHelp());
          return 0;
        }
        assertNoExtraPositionals(parsed.positionals, 0);
        const id = parsed.strings.id?.trim();
        const result = hasAutopilotEnv(env)
          ? await callControlApi(env, io, "POST", "/v1/browser", { action })
          : await callDesktopApi(env, io, "POST", `/v1/desktop/browser/${action}`, {
              ...(id ? { id } : {}),
            });
        return emitSuccess(io, jsonMode, `browser:${action}`, result);
      }

      if (action === "diagnostics") {
        const parsed = parseFlags(subArgs, { strings: ["id"] });
        jsonMode = leadingJson || Boolean(parsed.booleans.json);
        if (parsed.booleans.help) {
          io.stdout(formatHelp());
          return 0;
        }
        assertNoExtraPositionals(parsed.positionals, 0);
        const id = parsed.strings.id?.trim();
        const result = await callDesktopApi(env, io, "POST", "/v1/desktop/browser/diagnostics", {
          ...(id ? { id } : {}),
        });
        return emitSuccess(io, jsonMode, "browser:diagnostics", result);
      }

      throw new CliUsageError(
        `Unknown browser subcommand: ${action}. Expected "list", "open", "inspect", "screenshot", or "diagnostics".`,
      );
    }

    if (command === "skills") {
      const subcommand = rest[0];
      if (!subcommand || subcommand === "--help" || subcommand === "-h") {
        io.stdout(formatHelp());
        return 0;
      }
      if (subcommand !== "get") {
        throw new CliUsageError(`Unknown skills subcommand: ${subcommand}. Expected "get".`);
      }
      const parsed = parseFlags(rest.slice(1), {});
      jsonMode = leadingJson || Boolean(parsed.booleans.json);
      if (parsed.booleans.help) {
        io.stdout(formatHelp());
        return 0;
      }
      const skillName = parsed.positionals[0]?.trim();
      if (!skillName) {
        throw new CliUsageError("Missing skill name. Example: `moshi skills get moshi-cli`.");
      }
      assertNoExtraPositionals(parsed.positionals, 1);
      if (skillName !== "moshi-cli") {
        throw new CliUsageError(`Unknown skill "${skillName}". Available skills: moshi-cli`);
      }
      const content = await resolveBundledSkill(env, io);
      if (jsonMode) {
        return emitSuccess(io, true, "skills:get", { name: "moshi-cli", content });
      }
      io.stdout(content.endsWith("\n") ? content : `${content}\n`);
      return 0;
    }

    throw new CliUsageError(`Unknown command: ${command}. Run \`moshi --help\` for usage.`);
  } catch (error) {
    return emitError(io, jsonMode, error);
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entry);
  } catch {
    try {
      return pathToFileURL(resolve(entry)).href === import.meta.url;
    } catch {
      return false;
    }
  }
}

if (isMainModule()) {
  void runMoshiCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
