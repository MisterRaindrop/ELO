import type { HostRecord, Language } from "../../shared/contracts";
import { SHELL_MOSHI_HOME } from "../../shared/moshi-paths";
import { remotePathPreamble } from "../remote-environment";
import type { RemoteCommandRunner } from "../remote";

const EXIT_MARKER = "__MOSHI_CHECK_EXIT__";

export interface HostCheckResult { exitCode: number; output: string }

/**
 * Runs an acceptance command in a shell of its own on a host. It does not depend on how the
 * session is kept (tmux or otherwise): the check never runs inside the Agent's terminal.
 */
export interface HostCheckRunner {
  /** Runs an acceptance command; throws only when the host could not be reached. */
  runCheck(host: HostRecord, cwd: string, command: string, timeoutMs: number, language?: Language): Promise<HostCheckResult>;
}

export class RemoteHostCheckRunner implements HostCheckRunner {
  constructor(private readonly runner: RemoteCommandRunner) {}

  async runCheck(host: HostRecord, cwd: string, command: string, timeoutMs: number, language?: Language): Promise<HostCheckResult> {
    // A separate shell on the session host, in the session's directory (B-15).
    // `timeout` stops the command on the host too (killing ssh alone would
    // leave it running); output goes through a file so only its tail is kept.
    // The script always exits 0 and reports the status after a marker.
    const seconds = Math.max(5, Math.floor(timeoutMs / 1000));
    const script = `${remotePathPreamble}; cd "$1" || { echo "${language === "en" ? "Could not enter directory" : "无法进入目录"} $1"; printf '\\n${EXIT_MARKER}97\\n'; exit 0; };`
      + ` out=$(mktemp 2>/dev/null) || { mkdir -p "${SHELL_MOSHI_HOME}" && out="${SHELL_MOSHI_HOME}/check.$$" && : > "$out"; };`
      + ` checkshell=$(command -v bash 2>/dev/null || command -v zsh 2>/dev/null);`
      + ` if [ -z "$checkshell" ]; then echo "${language === "en" ? "No acceptance-check shell with pipefail was found." : "找不到支持 pipefail 的验收 shell"}" >"$out"; code=98;`
      // Without a `timeout` that takes -k (macOS has none; busybox lacks -k), fall back step by step.
      + ` elif timeout -k 1 5 true >/dev/null 2>&1; then timeout -k 10 "$3" "$checkshell" -o pipefail -c "$2" </dev/null >"$out" 2>&1; code=$?;`
      + ` elif command -v timeout >/dev/null 2>&1; then timeout "$3" "$checkshell" -o pipefail -c "$2" </dev/null >"$out" 2>&1; code=$?;`
      + ` elif command -v perl >/dev/null 2>&1; then perl -e 'my $t = shift; my $p = fork; if (!$p) { setpgrp(0, 0); exec @ARGV; exit 127 } $SIG{ALRM} = sub { kill "TERM", -$p; for (1 .. 20) { last unless kill 0, -$p; select(undef, undef, undef, 0.1) } kill "KILL", -$p; exit 124 }; alarm $t; waitpid($p, 0); exit($? & 127 ? 128 + ($? & 127) : $? >> 8)' "$3" "$checkshell" -o pipefail -c "$2" </dev/null >"$out" 2>&1; code=$?;`
      + ` else "$checkshell" -o pipefail -c "$2" </dev/null >"$out" 2>&1; code=$?; fi;`
      + ` tail -c 20000 "$out"; rm -f "$out"; printf '\\n${EXIT_MARKER}%s\\n' "$code"`;
    const result = await this.runner.run(host, ["sh", "-c", script, "sh", cwd, command, String(seconds)], { timeoutMs: timeoutMs + 30_000 });
    const at = result.stdout.lastIndexOf(EXIT_MARKER);
    if (at < 0) throw new Error(language === "en" ? "The acceptance check returned an incomplete result." : "验收命令的结果没有完整返回");
    const exitCode = Number(result.stdout.slice(at + EXIT_MARKER.length).trim());
    const output = result.stdout.slice(0, at).trim();
    return { exitCode, output: exitCode === 124 ? `${output}\n${language === "en" ? `(Stopped after ${seconds} seconds)` : `（超过 ${seconds} 秒，已停止）`}` : output };
  }}
