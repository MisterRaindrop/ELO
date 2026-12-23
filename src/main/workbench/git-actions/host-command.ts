import type { HostRecord } from "../../../shared/contracts";
import type { RemoteCommandRunner } from "../../remote";
import { isAbsoluteGitPath } from "../git-path";

/** A failure to show as it is: its message is already plain Chinese for the user. */
export class GitActionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitActionError";
  }
}

/**
 * Runs one argv in a directory on the host and reports how it ended. The ssh runner rejects a
 * non-zero exit without the command's output, but a refused push, a failing hook or an Agent that
 * is not logged in must be explained, so the command runs inside this script, which always exits 0
 * and prints the exit status and both outputs (base64, bounded) after a marker. A login profile
 * may print before the marker; only the last marker counts.
 *
 * The argv arrives as words after the script (the runner quotes each one for the remote shell);
 * nothing the user typed is ever spliced into the script. stdout is cut at its limit on the host
 * (head, or tail for logs) and stderr is piped through tail (its stdout goes out on fd 3), so
 * neither a huge diff or log nor a chatty CLI ever fills the host's disk or crosses the network in
 * full; the head cut makes the command see SIGPIPE, which is reported as truncation, not failure.
 */
const RUN_SCRIPT = String.raw`cwd=$1; mode=$2; outlimit=$3; errlimit=$4; input=$5; shift 5
PATH="$PATH:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin"; export PATH
if ! cd -- "$cwd" 2>/dev/null; then printf '\nMOSHI_RESULT\tNO_DIR\n'; exit 0; fi
tmp=$(mktemp -d 2>/dev/null || mktemp -d -t moshi-git) || { printf '\nMOSHI_RESULT\tNO_TMP\n'; exit 0; }
trap 'rm -rf "$tmp"' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
cap=$((outlimit + 1))
if [ "$mode" = tail ]; then keep() { tail -c "$cap"; }; else keep() { head -c "$cap"; }; fi
if [ "$input" = stdin ]; then
  { { "$@" 2>&1 1>&3 3>&-; printf '%s' "$?" >"$tmp/code"; } | tail -c "$errlimit" >"$tmp/err"; } 3>&1 | keep >"$tmp/out"
else
  { { "$@" 2>&1 1>&3 3>&- </dev/null; printf '%s' "$?" >"$tmp/code"; } | tail -c "$errlimit" >"$tmp/err"; } 3>&1 | keep >"$tmp/out"
fi
code=$(cat "$tmp/code" 2>/dev/null)
[ -n "$code" ] || code=255
printf '\nMOSHI_RESULT\t%s\t%s\t' "$code" "$(wc -c <"$tmp/out" | tr -d ' ')"
if [ "$mode" = tail ]; then tail -c "$outlimit" "$tmp/out"; else head -c "$outlimit" "$tmp/out"; fi | base64 | tr -d '\r\n'
printf '\t'
tail -c "$errlimit" "$tmp/err" | base64 | tr -d '\r\n'
printf '\n'
`;

export interface HostCommandOptions {
  /** Absolute directory on the host the command runs in. */
  cwd: string;
  argv: readonly string[];
  /** Given to the command's stdin; without it the command reads /dev/null. */
  stdin?: string;
  /** Through the user's login shell (bash -l): Agent CLIs and gh live where only that PATH finds them. */
  login?: boolean;
  /** stdout bytes kept (default 1 MiB): the first ones, or the last ones with tail. */
  outputLimitBytes?: number;
  tail?: boolean;
  /** stderr bytes kept, the last ones (default 16 KiB). */
  errorLimitBytes?: number;
  timeoutMs?: number;
}

export interface HostCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** stdout was longer than its limit and was cut. */
  truncated: boolean;
}

export interface HostShells {
  /** Runs a script given as the next word: `sh -c` by default. */
  plain: readonly string[];
  /** The same through the login shell: `bash -lc` by default, as Moshi starts remote Agents. */
  login: readonly string[];
}

const defaultShells: HostShells = { plain: ["sh", "-c"], login: ["bash", "-lc"] };

export class HostCommandRunner {
  constructor(private readonly runner: RemoteCommandRunner, private readonly shells: HostShells = defaultShells) {}

  async run(host: HostRecord, options: HostCommandOptions): Promise<HostCommandResult> {
    if (!isAbsoluteGitPath(options.cwd) || /[\0\r\n]/u.test(options.cwd)) throw new GitActionError("仓库路径无效。");
    if (!options.argv.length || options.argv.some((part) => part.includes("\0"))) throw new GitActionError("命令参数无效。");
    const outputLimit = options.outputLimitBytes ?? 1024 * 1024;
    const errorLimit = options.errorLimitBytes ?? 16 * 1024;
    const timeoutMs = options.timeoutMs ?? 60_000;
    const shell = options.login ? this.shells.login : this.shells.plain;
    let stdout: string;
    try {
      ({ stdout } = await this.runner.run(host, [
        ...shell, RUN_SCRIPT, "moshi-git-action",
        options.cwd, options.tail ? "tail" : "head", String(outputLimit), String(errorLimit),
        options.stdin === undefined ? "none" : "stdin",
        ...options.argv,
      ], { timeoutMs, ...(options.stdin === undefined ? {} : { stdin: options.stdin }) }));
    } catch (error) {
      throw new GitActionError(describeRunnerFailure(error, timeoutMs));
    }
    return parseHostCommandOutput(stdout, outputLimit);
  }
}

export function parseHostCommandOutput(stdout: string, outputLimit: number): HostCommandResult {
  const marker = stdout.lastIndexOf("\nMOSHI_RESULT\t");
  if (marker === -1) throw new GitActionError("主机没有返回命令结果。");
  const fields = stdout.slice(marker + "\nMOSHI_RESULT\t".length).replace(/\n$/u, "").split("\t");
  if (fields[0] === "NO_DIR") throw new GitActionError("仓库目录在主机上不存在或无法进入，请刷新 Git 侧栏。");
  if (fields[0] === "NO_TMP") throw new GitActionError("主机上无法创建临时目录。");
  const exitCode = Number(fields[0]);
  const size = Number(fields[1]);
  if (!Number.isInteger(exitCode) || !Number.isInteger(size) || fields.length < 4) throw new GitActionError("主机返回的命令结果无法识别。");
  return {
    exitCode,
    stdout: decodeBase64(fields[2] ?? ""),
    stderr: decodeBase64(fields[3] ?? ""),
    truncated: size > outputLimit,
  };
}

function decodeBase64(value: string): string {
  if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(value)) throw new GitActionError("主机返回的命令结果无法识别。");
  // Not fatal on a broken sequence: a cut at the byte limit may split a character.
  return Buffer.from(value, "base64").toString("utf8");
}

/** The ssh runner's failure (English, from describeSshFailure) said in plain Chinese. */
export function describeRunnerFailure(error: unknown, timeoutMs: number): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/timed out/iu.test(message)) return `主机上的命令在 ${Math.ceil(timeoutMs / 1000)} 秒内没有完成。`;
  if (/authentication failed/iu.test(message)) return "SSH 登录主机失败，请检查主机的登录方式。";
  if (/refused|unreachable|could not be resolved|host key/iu.test(message)) return `连不上主机（${message}）。`;
  return `无法在主机上运行命令（${message}）。`;
}

/** SIGPIPE from the host-side cut: the command was stopped because enough was read, not because it failed. */
export function succeededOrCut(result: HostCommandResult): boolean {
  return result.exitCode === 0 || (result.truncated && result.exitCode === 141);
}

const TOKEN_PATTERNS: readonly RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/gu,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/gu,
  /\bglpat-[A-Za-z0-9_-]{16,}\b/gu,
  /\bsk-[A-Za-z0-9_-]{16,}\b/gu,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/gu,
  /\bxapp-[A-Za-z0-9-]{10,}\b/gu,
  /\blin_(?:api|oauth)_[A-Za-z0-9]{20,}\b/gu,
  /\b[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{6,7}\.[A-Za-z0-9_-]{27,}\b/gu,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/gu,
  /\bAIza[0-9A-Za-z_-]{30,}\b/gu,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gu,
  /\b(?:Bearer|Basic|token)\s+[A-Za-z0-9._~+/-]{16,}=*/giu,
];

/**
 * Output shown to the user or put in a session's input never carries a credential Moshi can
 * recognise, whatever a CLI or a CI log printed: known token shapes, private key blocks, passwords
 * in URLs, and the value of anything named like a secret (FOO_TOKEN=…, "password": "…"). Best
 * effort: a secret in no known shape and under an innocent name is not recognisable.
 */
export function redactSecrets(text: string): string {
  return TOKEN_PATTERNS.reduce((current, pattern) => current.replace(pattern, "***"), text)
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gu, "***")
    .replace(/(\/\/[^/\s:@]+:)[^@\s/]+@/gu, "$1***@")
    .replace(/(\b[A-Za-z0-9_.-]*(?:SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIALS?)[A-Za-z0-9_.-]*["']?\s*[:=]\s*["']?)([^\s"',;]{4,})/giu, "$1***");
}

/** The last meaningful lines of a command's output for an error message, without tokens, at most 600 characters. */
export function outputExcerpt(result: Pick<HostCommandResult, "stdout" | "stderr">, maxChars = 600): string {
  const source = /\S/u.test(result.stderr) ? result.stderr : result.stdout;
  const lines = redactSecrets(source)
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, "")
    .split(/\r\n|\r|\n/u)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() && !/^(?:hint|remote):\s*$/iu.test(line));
  let text = "";
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const next = text ? `${lines[index]}\n${text}` : lines[index];
    if (next.length > maxChars) break;
    text = next;
  }
  return text || (lines.at(-1) ?? "").slice(-maxChars);
}
