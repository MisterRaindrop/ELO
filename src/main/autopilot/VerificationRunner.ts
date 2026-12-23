import type {
  RunCrossReviewRecord,
  RunVerificationRecord,
  VerificationCheckOutput,
} from "../../shared/autopilot-contracts";
import type { Language } from "../../shared/contracts";
import type { AgentBackendId } from "../../shared/execution-contracts";
import type {
  AgentBackend,
  AgentBackendRegistry,
  AgentEvent,
  AgentLocation,
} from "../agents/agent-backend";
import { reviewChanges } from "../executions/CrossReviewer";
import { runLocalCheck } from "../executions/LocalCheckRunner";
import { RemoteCommandError, type RemoteCommandRunner } from "../remote";

export const DEFAULT_VERIFICATION_TIMEOUT_MS = 10 * 60 * 1_000;
export const MAX_VERIFICATION_OUTPUT_CHARS = 120_000;

const REMOTE_EXIT_MARKER = "__MOSHI_VERIFY_EXIT__:";
const REMOTE_EXIT_PATTERN = new RegExp(`(?:^|\\r?\\n)${REMOTE_EXIT_MARKER}(\\d+)\\s*$`, "u");

export interface RunVerificationSuiteOptions {
  attempt?: number;
  timeoutMs?: number;
  stopOnFailure?: boolean;
  ssh?: RemoteCommandRunner;
  signal?: AbortSignal;
  onCheckFinished?: (check: VerificationCheckOutput, index: number) => void;
}

export interface CrossModelReviewRequest {
  language?: Language;
  authorBackend: AgentBackendId;
  preferredReviewer?: AgentBackendId;
  location: AgentLocation;
  cwd: string;
  goal: string;
  summary: string;
  baseCommit?: string;
  spec?: string;
  attempt: number;
  signal: AbortSignal;
  sessionId?: string;
  onSession?: (sessionId: string) => void;
  onEvent?: (key: string, event: AgentEvent) => void;
}

/** Keeps the tail of command output within a bounded character budget. */
export function boundVerificationOutput(
  output: string,
  maxChars: number = MAX_VERIFICATION_OUTPUT_CHARS,
): string {
  const trimmed = output.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const notice = `... [truncated ${trimmed.length - maxChars} chars]\n`;
  const keep = Math.max(0, maxChars - notice.length);
  return `${notice}${trimmed.slice(-keep)}`;
}

/**
 * Runs a single verification command locally (via `/bin/zsh -lc` with `pipefail`)
 * or on a remote SSH host (via `bash -lc` with `pipefail` and bounded output).
 */
export async function runCommandCheck(
  location: AgentLocation,
  cwd: string,
  command: string,
  timeoutMs: number = DEFAULT_VERIFICATION_TIMEOUT_MS,
  ssh?: RemoteCommandRunner,
  signal?: AbortSignal,
): Promise<VerificationCheckOutput> {
  const startedAt = Date.now();
  const normalizedCommand = command.trim();
  if (!normalizedCommand) {
    return { command, exitCode: 0, output: "", durationMs: 0 };
  }
  if (signal?.aborted) {
    return { command, exitCode: 130, output: "Verification aborted.", durationMs: 0 };
  }

  if (location.kind === "local") {
    return runLocalCommandCheck(cwd, normalizedCommand, timeoutMs, startedAt, signal);
  }

  if (!ssh) {
    throw new Error(`SSH RemoteCommandRunner is required to run verification on host ${location.host.id}`);
  }
  return runRemoteCommandCheck(location.host, cwd, normalizedCommand, timeoutMs, ssh, startedAt, signal);
}

async function runLocalCommandCheck(
  cwd: string,
  command: string,
  timeoutMs: number,
  startedAt: number,
  signal?: AbortSignal,
): Promise<VerificationCheckOutput> {
  const script = `set -o pipefail\n${command}`;
  try {
    const result = await runLocalCheck(cwd, script, timeoutMs, signal);
    return {
      command,
      exitCode: result.exitCode,
      output: boundVerificationOutput(result.output),
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  } catch (error) {
    if (signal?.aborted) {
      return {
        command,
        exitCode: 130,
        output: "Verification aborted.",
        durationMs: Math.max(0, Date.now() - startedAt),
      };
    }
    const message = error instanceof Error ? error.message : String(error);
    return {
      command,
      exitCode: 1,
      output: boundVerificationOutput(message),
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  }
}

async function runRemoteCommandCheck(
  host: Extract<AgentLocation, { kind: "ssh" }>["host"],
  cwd: string,
  command: string,
  timeoutMs: number,
  ssh: RemoteCommandRunner,
  startedAt: number,
  signal?: AbortSignal,
): Promise<VerificationCheckOutput> {
  // Pass cwd ($1) and command ($2) as positional parameters to avoid shell interpolation of cwd.
  // Wrap execution and emit an exit-code sentinel so OpenSSH non-zero exit never discards stdout/stderr.
  const remoteScript = [
    'cd -- "$1" || { __rc=$?; printf "\\n' + REMOTE_EXIT_MARKER + '%d\\n" "$__rc"; exit 0; }',
    '( set -o pipefail; eval "$2" ) 2>&1',
    "__rc=$?",
    `printf "\\n${REMOTE_EXIT_MARKER}%d\\n" "$__rc"`,
    "exit 0",
  ].join("\n");

  try {
    const result = await ssh.run(
      host,
      ["bash", "-lc", remoteScript, "moshi-verify", cwd, command],
      { timeoutMs, ...(signal ? { signal } : {}) },
    );
    const combined = [result.stdout, result.stderr].filter((part) => part.length > 0).join("\n");
    const markerMatch = REMOTE_EXIT_PATTERN.exec(combined);
    const exitCode = markerMatch ? Number(markerMatch[1]) : result.exitCode;
    const cleanedOutput = markerMatch
      ? combined.slice(0, markerMatch.index)
      : combined;

    return {
      command,
      exitCode,
      output: boundVerificationOutput(cleanedOutput),
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  } catch (error) {
    const durationMs = Math.max(0, Date.now() - startedAt);
    if (signal?.aborted) {
      return { command, exitCode: 130, output: "Verification aborted.", durationMs };
    }
    if (error instanceof RemoteCommandError) {
      const timedOut = /timed?\s*out/iu.test(error.message);
      return {
        command,
        exitCode: error.exitCode ?? (timedOut ? 124 : 1),
        output: boundVerificationOutput(error.message),
        durationMs,
      };
    }
    const message = error instanceof Error ? error.message : String(error);
    const timedOut = /timed?\s*out|ETIMEDOUT/iu.test(message);
    return {
      command,
      exitCode: timedOut ? 124 : 1,
      output: boundVerificationOutput(message),
      durationMs,
    };
  }
}

/**
 * Runs a sequence of verification commands in order, stopping on first failure by default.
 */
export async function runVerificationSuite(
  location: AgentLocation,
  cwd: string,
  commands: readonly string[],
  opts: RunVerificationSuiteOptions = {},
): Promise<RunVerificationRecord> {
  const stopOnFailure = opts.stopOnFailure ?? true;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_VERIFICATION_TIMEOUT_MS;
  const attempt = opts.attempt ?? 1;
  const checks: VerificationCheckOutput[] = [];
  let passed = true;

  const runnable = commands.map((cmd) => cmd.trim()).filter(Boolean);
  for (let index = 0; index < runnable.length; index += 1) {
    if (opts.signal?.aborted) {
      passed = false;
      break;
    }
    const check = await runCommandCheck(
      location,
      cwd,
      runnable[index],
      timeoutMs,
      opts.ssh,
      opts.signal,
    );
    checks.push(check);
    opts.onCheckFinished?.(check, index);
    if (check.exitCode !== 0) {
      passed = false;
      if (stopOnFailure) break;
    }
  }

  return {
    passed,
    attempt,
    at: new Date().toISOString(),
    checks,
  };
}

/**
 * Picks an available, read-only-enforced backend from a different vendor than `authorBackend`
 * that supports `location.kind`. Returns `undefined` if none is available.
 */
export async function selectCrossReviewer(
  backends: AgentBackendRegistry,
  authorBackend: AgentBackendId,
  location: AgentLocation,
  preferredReviewer?: AgentBackendId,
): Promise<AgentBackend | undefined> {
  const eligible: AgentBackend[] = [];
  for (const info of backends.list()) {
    const backend = backends.get(info.id);
    if (!backend) continue;
    if (backend.id === authorBackend) continue;
    if (!backend.capabilities.enforcesReadOnly) continue;
    if (!backend.capabilities.locations.includes(location.kind)) continue;
    eligible.push(backend);
  }

  if (eligible.length === 0) return undefined;

  const ordered = preferredReviewer
    ? [
        ...eligible.filter((backend) => backend.id === preferredReviewer),
        ...eligible.filter((backend) => backend.id !== preferredReviewer),
      ]
    : eligible;

  for (const candidate of ordered) {
    try {
      const availability = await candidate.availability();
      if (availability.ok) return candidate;
    } catch {
      // Try next candidate
    }
  }
  return undefined;
}

/**
 * Runs an independent, read-only cross-model review using a different vendor backend.
 * Returns `undefined` gracefully when no alternate read-only backend is available.
 */
export async function runCrossModelReview(
  backends: AgentBackendRegistry,
  request: CrossModelReviewRequest,
): Promise<RunCrossReviewRecord | undefined> {
  const reviewer = await selectCrossReviewer(
    backends,
    request.authorBackend,
    request.location,
    request.preferredReviewer,
  );
  if (!reviewer) return undefined;

  if (request.language === "en") {
    const result = await reviewer.run({
      location: request.location,
      cwd: request.cwd,
      sessionId: request.sessionId,
      prompt: englishReviewPrompt(request),
      readOnly: true,
      signal: request.signal,
      approve: async () => true,
      ask: async () => ({}),
      onSession: request.onSession,
      onEvent: request.onEvent,
    });
    return {
      backend: reviewer.id,
      ...parseEnglishReview(result.text),
      attempt: request.attempt,
      at: new Date().toISOString(),
    };
  }

  const review = await reviewChanges(reviewer, {
    location: request.location,
    cwd: request.cwd,
    ...(request.sessionId ? { sessionId: request.sessionId } : {}),
    goal: request.goal,
    claim: request.summary,
    author: request.authorBackend,
    ...(request.baseCommit ? { base: request.baseCommit } : {}),
    ...(request.spec ? { spec: request.spec } : {}),
    signal: request.signal,
    ...(request.onSession ? { onSession: request.onSession } : {}),
    ...(request.onEvent ? { onEvent: request.onEvent } : {}),
  });

  return {
    backend: review.backend,
    verdict: review.verdict,
    findings: review.findings,
    attempt: request.attempt,
    at: new Date().toISOString(),
  };
}

function englishReviewPrompt(request: CrossModelReviewRequest): string {
  return [
    `Independently review the changes made by ${request.authorBackend}. Your workspace is read-only.`,
    `Goal: ${request.goal}`,
    `Author's summary:\n${request.summary}`,
    request.baseCommit
      ? `Start with \`git diff ${request.baseCommit}\` and \`git status\`, then inspect the changed files, including untracked files.`
      : "Start with `git diff` and `git status`, then inspect the changed files, including untracked files.",
    "Check whether the changes meet the goal and scope. Look for bugs, missing edge cases or error handling, and gaps in test coverage. Report findings based on code evidence and skip style preferences.",
    ...(request.spec ? [`Apply the user's review criteria when grading findings and deciding what must be fixed:\n${request.spec}`] : []),
    "Use simple read-only commands. File writes, installs, and changes to Git or container state are blocked.",
    "Respond in English. End with one JSON object on a line by itself, outside any code block.",
    '{"verdict":"approve|changes_requested|unsure","findings":"Give the severity, file, and location for each issue, or summarize what you reviewed if there are no issues."}',
    "Use approve when nothing must change, changes_requested for required fixes, and unsure when the available evidence is insufficient.",
  ].join("\n\n");
}

function parseEnglishReview(text: string): Pick<RunCrossReviewRecord, "verdict" | "findings"> {
  for (const line of text.trim().split("\n").reverse()) {
    const start = line.indexOf("{");
    const end = line.lastIndexOf("}");
    if (start < 0 || end <= start) continue;
    try {
      const value = JSON.parse(line.slice(start, end + 1)) as Record<string, unknown>;
      if (value.verdict === "approve" || value.verdict === "changes_requested" || value.verdict === "unsure") {
        return {
          verdict: value.verdict,
          findings: typeof value.findings === "string" && value.findings.trim()
            ? value.findings.trim().slice(0, 4_000)
            : "The reviewer provided no explanation.",
        };
      }
    } catch {
      // Continue looking for the verdict line.
    }
  }
  return { verdict: "unsure", findings: `The reviewer did not give a readable verdict: ${text.trim().slice(-500) || "(empty response)"}` };
}

/** Convenience adapter combining `runVerificationSuite` and `runCrossModelReview`. */
export class AutopilotVerificationRunner {
  constructor(
    private readonly backends: AgentBackendRegistry,
    private readonly ssh?: RemoteCommandRunner,
  ) {}

  runSuite(
    location: AgentLocation,
    cwd: string,
    commands: readonly string[],
    opts: RunVerificationSuiteOptions = {},
  ): Promise<RunVerificationRecord> {
    return runVerificationSuite(location, cwd, commands, {
      ...opts,
      ssh: opts.ssh ?? this.ssh,
    });
  }

  runCrossReview(request: CrossModelReviewRequest): Promise<RunCrossReviewRecord | undefined> {
    return runCrossModelReview(this.backends, request);
  }
}
