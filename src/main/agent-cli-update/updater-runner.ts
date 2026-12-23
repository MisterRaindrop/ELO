import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { delimiter } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { AgentCliUpdateDiagnostic, AgentCliUpdateErrorCategory } from "../../shared/agent-cli-update";
import type { HostRecord } from "../../shared/contracts";
import { hasNamedSecret, redactSecrets } from "../../shared/secret-policy";
import { loginEnvironment } from "../login-environment";
import type { RemoteProcessSpawner } from "../providers/ccmux/ssh-runner";
import { remoteExecutablePath } from "../remote-environment";

const OUTPUT_BYTES = 64 * 1024;
const MAX_LINES = 60;
const LINE_LENGTH = 300;
const KILL_GRACE_MS = 2_000;
const HEARTBEAT_MS = 2_000;
const CONTROL_LEASE_MS = 15_000;
const READY_MARKER = "__MOSHI_CLI_UPDATE_READY__";
const RESULT_MARKER = "__MOSHI_CLI_UPDATE_RESULT__";
const DEFAULT_IDLE_MS = 3 * 60_000;
const DEFAULT_MAX_MS = 10 * 60_000;
const DEFAULT_AFTER_EXIT_MS = 5_000;

export interface AgentCliUpdaterOptions {
  host: HostRecord;
  isLocal: boolean;
  argv: readonly string[];
  remoteSpawner?: RemoteProcessSpawner;
  displayCommand?: string;
  /** Verified login + installer PATH resolved during probe so updater finds CLI runtimes. */
  extraPath?: string;
  /** Canonical installation target used for cross-alias remote advisory locking. */
  lockKey?: string;
  signal?: AbortSignal;
  idleMs?: number;
  maxMs?: number;
  afterExitMs?: number;
}

export interface AgentCliUpdaterResult {
  ok: boolean;
  exitCode: number | null;
  disconnected: boolean;
  /** Bounded raw output for main-process verification only. */
  output: string;
  diagnostic?: AgentCliUpdateDiagnostic;
}

export interface SafeDiagnosticInput {
  output?: string;
  category?: AgentCliUpdateErrorCategory;
  command?: string;
  disconnected?: boolean;
}

const SUMMARIES: Record<AgentCliUpdateErrorCategory, string> = {
  "not-found": "The Agent CLI installation could not be found.",
  "manual-only": "This Agent CLI installation requires a manual update.",
  "install-changed": "The Agent CLI installation changed. Check for updates again.",
  "timeout-idle": "The updater stopped producing output.",
  "timeout-max": "The updater exceeded its time limit.",
  "timeout-after-exit": "Updater processes remained after the main process exited.",
  disconnected: "The SSH connection was lost during the update.",
  "permission-denied": "The updater could not access a required file or command.",
  network: "The updater could not reach a required network service.",
  "still-outdated": "The installed version is still behind the latest release.",
  "command-failed": "The Agent CLI updater did not complete successfully.",
};

function safeLine(raw: string): string | undefined {
  const line = stripVTControlCharacters(raw).replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, "").trim();
  if (!line || line.includes(READY_MARKER) || line.includes(RESULT_MARKER)) return;
  if (hasNamedSecret(line)) return;
  if (/\b(?:[\w-]*(?:key|token|secret|password|passwd|passphrase|credential)["']?\s*(?:[:=]|is\b|was\b)|authorization\s*:|SSH_ASKPASS(?:_\w+)?\b)/iu.test(line)) return;
  if (/(?:密码|口令|密钥|私钥|秘钥|令牌|凭据)\s*(?:[:：=]|是|为)/u.test(line)) return;
  return redactSecrets(line).slice(0, LINE_LENGTH);
}

class DiagnosticOutput {
  private tail = Buffer.alloc(0);
  private readonly lines: string[] = [];

  get output(): string {
    return this.tail.toString("utf8");
  }

  // Assemble complete lines per stream. A clipped prefix can change whether redactSecrets
  // recognizes a credential, and interleaving stderr with stdout can split a credential name.
  stream(onLine?: (line: string) => boolean): (data: Buffer | string) => void {
    let pending = Buffer.alloc(0);
    let oversized = false;
    let inPrivateKey = false;
    return (data) => {
      const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
      this.tail = chunk.length >= OUTPUT_BYTES
        ? Buffer.from(chunk.subarray(-OUTPUT_BYTES))
        : Buffer.concat([this.tail.subarray(Math.max(0, this.tail.length + chunk.length - OUTPUT_BYTES)), chunk]);
      let start = 0;
      while (start < chunk.length) {
        const end = chunk.indexOf(10, start);
        const fragment = chunk.subarray(start, end < 0 ? chunk.length : end);
        oversized ||= pending.length + fragment.length > OUTPUT_BYTES;
        if (!oversized) pending = Buffer.concat([pending, fragment]);
        if (end < 0) break;
        if (!oversized) {
          const line = pending.toString("utf8");
          const visible = stripVTControlCharacters(line);
          inPrivateKey ||= /-----BEGIN [^-]*PRIVATE KEY-----/u.test(visible);
          if (!inPrivateKey && !onLine?.(line)) {
            const safe = safeLine(line);
            if (safe) {
              this.lines.push(safe);
              if (this.lines.length > MAX_LINES) this.lines.shift();
            }
          }
          if (/-----END [^-]*PRIVATE KEY-----/u.test(visible)) inPrivateKey = false;
        }
        pending = Buffer.alloc(0);
        oversized = false;
        start = end + 1;
      }
    };
  }

  diagnostic({ category, command, disconnected }: SafeDiagnosticInput = {}): AgentCliUpdateDiagnostic {
    const kind = category ?? (disconnected ? "disconnected" : classify(this.output));
    const safeCommand = command && safeLine(command);
    return {
      category: kind,
      summary: SUMMARIES[kind],
      lines: [...this.lines],
      ...(safeCommand ? { command: safeCommand } : {}),
    };
  }
}

function classify(output: string): AgentCliUpdateErrorCategory {
  if (/permission denied|operation not permitted|\b(?:EACCES|EPERM)\b/iu.test(output)) return "permission-denied";
  if (/\b(?:ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENETUNREACH)\b|could not resolve|network is unreachable|connection (?:refused|reset|timed out)|request timed out|failed to fetch\b|certificate (?:verify|verification) failed/iu.test(output)) {
    return "network";
  }
  return "command-failed";
}

export function buildSafeDiagnostic(input: SafeDiagnosticInput): AgentCliUpdateDiagnostic {
  const capture = new DiagnosticOutput();
  if (input.output) capture.stream()(input.output.endsWith("\n") ? input.output : input.output + "\n");
  return capture.diagnostic(input);
}

type Timeouts = { idleMs: number; maxMs: number; afterExitMs: number };
type ProcessFailure = "timeout-idle" | "timeout-max" | "timeout-after-exit" | "disconnected" | "command-failed";
type ProcessReceipt = { exitCode: number | null; category?: ProcessFailure };

function processResult(
  capture: DiagnosticOutput,
  options: AgentCliUpdaterOptions,
  receipt: ProcessReceipt,
): AgentCliUpdaterResult {
  const { exitCode, category } = receipt;
  const ok = exitCode === 0 && category === undefined;
  return {
    ok,
    exitCode,
    disconnected: category === "disconnected",
    output: capture.output,
    ...(!ok ? { diagnostic: capture.diagnostic({ category, command: options.displayCommand }) } : {}),
  };
}

export async function runAgentCliUpdaterProcess(options: AgentCliUpdaterOptions): Promise<AgentCliUpdaterResult> {
  const capture = new DiagnosticOutput();
  const fail = (category: ProcessFailure) => processResult(capture, options, { exitCode: null, category });
  if (options.signal?.aborted || !options.argv[0] || options.argv.some((part) => part.includes("\0"))
      || options.extraPath?.includes("\0")) {
    return fail("command-failed");
  }
  const timeouts: Timeouts = {
    idleMs: options.idleMs ?? DEFAULT_IDLE_MS,
    maxMs: options.maxMs ?? DEFAULT_MAX_MS,
    afterExitMs: options.afterExitMs ?? DEFAULT_AFTER_EXIT_MS,
  };
  if (Object.values(timeouts).some((ms) => !Number.isSafeInteger(ms) || ms <= 0 || ms > 2_000_000_000)) {
    return fail("command-failed");
  }
  if (!options.isLocal) {
    return options.remoteSpawner ? runRemote(options, options.remoteSpawner, timeouts, capture) : fail("command-failed");
  }
  return runLocal(options, timeouts, capture);
}

async function runLocal(options: AgentCliUpdaterOptions, timeouts: Timeouts, capture: DiagnosticOutput): Promise<AgentCliUpdaterResult> {
  const failed = () => processResult(capture, options, { exitCode: null, category: "command-failed" });
  const env = await loginEnvironment().catch(() => undefined);
  if (!env || options.signal?.aborted) return failed();
  const [program, ...args] = options.argv;
  const extraParts = options.extraPath ? options.extraPath.split(delimiter) : [];
  const path = [...new Set([...extraParts, ...(env.PATH ?? "").split(delimiter), ...remoteExecutablePath.split(":")])].filter(Boolean);
  const child = spawn(program, args, {
    cwd: homedir(),
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...env, PATH: path.join(delimiter) },
  });
  return new Promise((resolve) => {
    let idle: NodeJS.Timeout | undefined;
    let afterExit: NodeJS.Timeout | undefined;
    let groupPoll: NodeJS.Timeout | undefined;
    let forceKill: NodeJS.Timeout | undefined;
    let category: ProcessFailure | undefined;
    let exitCode: number | null = null;
    let closed = false;
    let exited = false;
    let finished = false;
    const signalGroup = (signal: NodeJS.Signals | 0): boolean => {
      if (!child.pid) return false;
      try {
        return process.kill(process.platform === "win32" ? child.pid : -child.pid, signal);
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "EPERM";
      }
    };
    const finish = (): void => {
      if (finished) return;
      finished = true;
      clearTimeout(idle);
      clearTimeout(max);
      clearTimeout(afterExit);
      clearTimeout(forceKill);
      clearInterval(groupPoll);
      options.signal?.removeEventListener("abort", cancel);
      child.stdout.destroy();
      child.stderr.destroy();
      resolve(processResult(capture, options, { exitCode, category }));
    };
    const finishIfReaped = (): void => {
      if (closed && !signalGroup(0)) finish();
    };
    const terminate = (reason: ProcessFailure): void => {
      if (finished || category) return;
      category = reason;
      signalGroup("SIGTERM");
      if (closed && !signalGroup(0)) {
        finish();
        return;
      }
      forceKill = setTimeout(() => {
        signalGroup("SIGKILL");
        finish();
      }, KILL_GRACE_MS);
    };
    const cancel = (): void => terminate("command-failed");
    const max = setTimeout(() => terminate("timeout-max"), timeouts.maxMs);
    const resetIdle = (): void => {
      clearTimeout(idle);
      if (!exited && !category) idle = setTimeout(() => terminate("timeout-idle"), timeouts.idleMs);
    };
    for (const stream of [child.stdout, child.stderr]) {
      const append = capture.stream();
      stream.on("data", (chunk: Buffer) => {
        append(chunk);
        resetIdle();
      });
      stream.on("end", () => append("\n"));
    }
    child.on("error", (error: NodeJS.ErrnoException) => {
      capture.stream()((error.code ?? "spawn failed") + "\n");
      if (!child.pid) finish();
      else terminate("command-failed");
    });
    child.once("exit", (code) => {
      exited = true;
      exitCode = code;
      clearTimeout(idle);
      afterExit = setTimeout(() => terminate("timeout-after-exit"), timeouts.afterExitMs);
      groupPoll = setInterval(finishIfReaped, 50);
    });
    child.once("close", () => {
      closed = true;
      finishIfReaped();
    });
    resetIdle();
    options.signal?.addEventListener("abort", cancel, { once: true });
    if (options.signal?.aborted) cancel();
  });
}

// The child only sees /dev/null on stdin. A separate lease also covers half-open
// SSH connections on which the server has not delivered EOF yet.
const REMOTE_UPDATE_SUPERVISOR = String.raw`
import json, os, select, signal, subprocess, sys, time

nonce = sys.argv[1]
idle, maximum, after_exit, lease, grace = (int(arg) / 1000 for arg in sys.argv[2:7])
lock_id = sys.argv[7]
command = sys.argv[8:]
control = 0
output = 1
last_ping = None
stopped = []
for sig in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT):
    signal.signal(sig, lambda *args: stopped.append(True))

def status_frame(line):
    frame = ("\n" + line + "\n").encode()
    try:
        os.set_blocking(2, False)
        deadline = time.monotonic() + 1
        while frame and select.select([], [2], [], max(0, deadline - time.monotonic()))[1]:
            try:
                frame = frame[os.write(2, frame):]
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    break
    except OSError:
        pass

def receipt(code, category=None):
    value = {"nonce": nonce, "exitCode": code}
    if category is not None:
        value["category"] = category
    status_frame("__MOSHI_CLI_UPDATE_RESULT__ " + json.dumps(value))

control_data = b""
def read_control():
    global control_data, last_ping
    data = os.read(control, 4096)
    if not data:
        return "disconnected"
    lines = (control_data + data).split(b"\n")
    control_data = lines.pop()
    if len(control_data) > 64:
        return "disconnected"
    for line in lines:
        if line == b"cancel":
            return "command-failed"
        if line == b"ping":
            last_ping = time.monotonic()
    return None

startup = time.monotonic()
status_frame("__MOSHI_CLI_UPDATE_READY__ " + nonce)
while last_ping is None:
    if stopped or time.monotonic() - startup >= lease:
        receipt(None, "disconnected")
        sys.exit()
    if select.select([control], [], [], 0.1)[0]:
        cause = read_control()
        if cause:
            receipt(None, cause)
            sys.exit()

lock_dir = None
if lock_id:
    lock_root = os.environ.get("TMPDIR") or "/tmp"
    candidate_lock = os.path.join(lock_root, "moshi-cli-update-%s-%s.lockdir" % (os.getuid(), lock_id))
    wait_start = time.monotonic()
    while True:
        try:
            os.mkdir(candidate_lock, 0o700)
            lock_dir = candidate_lock
            try:
                with open(os.path.join(lock_dir, "pid"), "w") as pid_file:
                    pid_file.write(str(os.getpid()))
            except OSError:
                pass
            break
        except FileExistsError:
            now = time.monotonic()
            if stopped or now - last_ping >= lease:
                receipt(None, "disconnected")
                sys.exit()
            if now - wait_start >= maximum:
                receipt(None, "timeout-max")
                sys.exit()
            if select.select([control], [], [], 0.1)[0]:
                cause = read_control()
                if cause:
                    receipt(None, cause)
                    sys.exit()
        except OSError:
            receipt(None, "command-failed")
            sys.exit()

def release_lock():
    if lock_dir is not None:
        try:
            os.unlink(os.path.join(lock_dir, "pid"))
        except OSError:
            pass
        try:
            os.rmdir(lock_dir)
        except OSError:
            pass

SHELL_ENV_KEYS = (
    "http_proxy", "https_proxy", "all_proxy", "no_proxy",
    "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
    "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
    "CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE",
    "CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR",
    "CODEX_HOME", "NPM_CONFIG_REGISTRY", "npm_config_registry",
)
ALLOWED_SHELLS = ("bash", "zsh", "sh", "ksh", "dash", "fish")

def load_shell_env(environment):
    if environment.get("MOSHI_READING_LOGIN_ENV") == "1":
        return None
    shell = environment.get("SHELL", "")
    if not shell or os.path.basename(shell) not in ALLOWED_SHELLS:
        return None
    if not (os.path.isfile(shell) and os.access(shell, os.X_OK)):
        return None
    py = sys.executable if (sys.executable and "'" not in sys.executable and "\\" not in sys.executable and "\n" not in sys.executable) else "python3"
    begin = "__MOSHI_SHELL_ENV_BEGIN_" + nonce + "__"
    end = "__MOSHI_SHELL_ENV_END_" + nonce + "__"
    probe_py = (
        "import json, os, sys; "
        "w = " + json.dumps(list(SHELL_ENV_KEYS)) + "; "
        "sys.stdout.write(sys.argv[1] + json.dumps({k: os.environ[k] for k in w if k in os.environ}) + sys.argv[2])"
    )
    shell_cmd = "'%s' -I -B -c '%s' '%s' '%s'" % (py, probe_py, begin, end)
    limit = min(5.0, max(0.15, lease / 3.0))
    probe_start = time.monotonic()

    def probe(flag, budget):
        probe_env = environment.copy()
        probe_env["MOSHI_READING_LOGIN_ENV"] = "1"
        try:
            p = subprocess.Popen(
                [shell, flag, shell_cmd],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                start_new_session=True,
                env=probe_env,
            )
        except OSError:
            return None, None, False
        fd = p.stdout.fileno()
        os.set_blocking(fd, False)
        buf = bytearray()
        deadline = time.monotonic() + budget
        probe_cause = None
        timed_out = False
        try:
            while True:
                now = time.monotonic()
                if stopped or now - last_ping >= lease:
                    probe_cause = "disconnected"
                    break
                if now >= deadline:
                    timed_out = True
                    break
                wait = min(0.1, max(0.0, deadline - now))
                readable, _, _ = select.select([control, fd], [], [], wait)
                if control in readable:
                    probe_cause = read_control()
                    if probe_cause:
                        break
                if fd in readable:
                    try:
                        chunk = os.read(fd, 4096)
                    except BlockingIOError:
                        chunk = b""
                    if not chunk:
                        break
                    if len(buf) < 131072:
                        buf.extend(chunk[:131072 - len(buf)])
                elif p.poll() is not None:
                    while True:
                        try:
                            chunk = os.read(fd, 4096)
                        except BlockingIOError:
                            break
                        if not chunk:
                            break
                        if len(buf) < 131072:
                            buf.extend(chunk[:131072 - len(buf)])
                    break
        finally:
            try:
                os.killpg(p.pid, signal.SIGKILL)
            except OSError:
                pass
            try:
                p.wait(timeout=0.5)
            except Exception:
                pass
            p.stdout.close()
        if probe_cause:
            return None, probe_cause, False
        text = buf.decode("utf-8", "ignore")
        end_idx = text.rfind(end)
        if end_idx < 0:
            return None, None, timed_out
        start_idx = text.rfind(begin, 0, end_idx)
        if start_idx < 0:
            return None, None, timed_out
        try:
            data = json.loads(text[start_idx + len(begin):end_idx])
        except Exception:
            return None, None, timed_out
        return (data if isinstance(data, dict) else None), None, timed_out

    data, probe_cause, timed_out = probe("-ilc", limit)
    if probe_cause:
        return probe_cause
    if data is None and not timed_out:
        remaining = limit - (time.monotonic() - probe_start)
        if remaining > 0.1:
            data, probe_cause, _ = probe("-lc", remaining)
            if probe_cause:
                return probe_cause
    if data:
        inherited_lower = {k.lower() for k, v in environment.items() if v}
        for key in SHELL_ENV_KEYS:
            val = data.get(key)
            if isinstance(val, str) and val and not environment.get(key) and key.lower() not in inherited_lower:
                environment[key] = val
    return None

environment = os.environ.copy()
if os.path.isabs(command[0]):
    environment["PATH"] = os.path.dirname(command[0]) + os.pathsep + environment.get("PATH", "")
env_cause = load_shell_env(environment)
if env_cause:
    release_lock()
    receipt(None, env_cause)
    sys.exit()

try:
    proc = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, start_new_session=True, env=environment)
except OSError as error:
    release_lock()
    os.write(output, (error.strerror + "\n").encode())
    receipt(127)
    sys.exit()

def group_signal(sig):
    try:
        os.killpg(proc.pid, sig)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True

started = last_output = time.monotonic()
exited = None
relay = {proc.stdout.fileno(): output, proc.stderr.fileno(): 2}
destination = None
pending = b""
cause = None
try:
    os.set_blocking(output, False)
    os.set_blocking(2, False)
    while not cause:
        now = time.monotonic()
        code = proc.poll()
        if code is not None:
            if not relay and not pending and not group_signal(0):
                break
            if exited is None:
                exited = now
        if stopped or now - last_ping >= lease:
            cause = "disconnected"
        elif now - started >= maximum:
            cause = "timeout-max"
        elif exited is not None and now - exited >= after_exit:
            cause = "timeout-after-exit"
        elif exited is None and now - last_output >= idle:
            cause = "timeout-idle"
        if cause:
            break

        inputs = [control] if pending else [control] + list(relay)
        readable, writable, _ = select.select(inputs, [destination] if pending else [], [], 0.1)
        if control in readable:
            cause = read_control()
        if writable:
            try:
                pending = pending[os.write(destination, pending):]
            except BlockingIOError:
                pass
        for pipe in readable:
            if pipe == control:
                continue
            pending = os.read(pipe, 4096)
            if not pending:
                del relay[pipe]
                continue
            destination = relay[pipe]
            last_output = time.monotonic()
            break
except OSError:
    cause = "disconnected"
except Exception:
    cause = "command-failed"
finally:
    if cause and group_signal(signal.SIGTERM):
        deadline = time.monotonic() + grace
        while time.monotonic() < deadline:
            proc.poll()
            if not group_signal(0):
                break
            time.sleep(0.05)
        group_signal(signal.SIGKILL)
    proc.stdout.close()
    proc.stderr.close()
    release_lock()
    receipt(proc.poll(), cause)
`;

// POSIX shell fallback for hosts without Python. Linux commonly has setsid;
// shells with working job control (including macOS sh) can also isolate a group.
// Require one of those mechanisms before starting an updater.
const REMOTE_UPDATE_SHELL_SUPERVISOR = String.raw`
nonce=$1
idle=$(( ($2 + 99) / 100 ))
maximum=$(( ($3 + 99) / 100 ))
after_exit=$(( ($4 + 99) / 100 ))
lease=$(( ($5 + 99) / 100 ))
grace=$(( ($6 + 99) / 100 ))
lock_id=$7
shift 7
receipt() {
    printf '\n__MOSHI_CLI_UPDATE_RESULT__ {"nonce":"%s","exitCode":%s%s}\n' "$nonce" "$1" "$2" >&2
}
scratch=$(mktemp -d) || { receipt null ',"category":"command-failed"'; exit; }
control_pid=
stdout_pid=
stderr_pid=
probe_pid=
pid=
lock_dir=
interrupted=
cleanup() {
    if [ -n "$probe_pid" ]; then /bin/kill -s KILL -- "-$probe_pid" 2>/dev/null || kill -9 "$probe_pid" 2>/dev/null; fi
    if [ -n "$control_pid" ]; then kill "$control_pid" 2>/dev/null; fi
    if [ -n "$stdout_pid" ]; then kill "$stdout_pid" 2>/dev/null; fi
    if [ -n "$stderr_pid" ]; then kill "$stderr_pid" 2>/dev/null; fi
    if [ -n "$lock_dir" ]; then rm -f "$lock_dir/pid" 2>/dev/null; rmdir "$lock_dir" 2>/dev/null; fi
    rm -rf "$scratch"
}
trap cleanup EXIT
trap 'interrupted=yes' HUP INT TERM
group_signal() {
    /bin/kill -s "$1" -- "-$pid" 2>/dev/null
}
mkfifo "$scratch/stdout" "$scratch/stderr" || { receipt null ',"category":"command-failed"'; exit; }
# An explicit redirect keeps stdin for a background POSIX shell command.
exec 3<&0
(
    while IFS= read -r line; do
        case "$line" in
            ping) : > "$scratch/pulse";;
            cancel) : > "$scratch/cancel"; exit;;
        esac
    done
    : > "$scratch/eof"
) <&3 3<&- >/dev/null &
control_pid=$!
exec 3<&-

control_cause() {
    if [ -f "$scratch/cancel" ]; then cause=command-failed
    elif [ -n "$interrupted" ] || [ -f "$scratch/eof" ] || [ "$silence" -ge "$lease" ]; then cause=disconnected
    fi
}
silence=0
cause=
printf '\n__MOSHI_CLI_UPDATE_READY__ %s\n' "$nonce" >&2
while [ ! -f "$scratch/pulse" ]; do
    control_cause
    if [ -n "$cause" ]; then receipt null ',"category":"'"$cause"'"'; exit; fi
    sleep 0.1
    silence=$((silence + 1))
done
control_cause
if [ -n "$cause" ]; then receipt null ',"category":"'"$cause"'"'; exit; fi

if [ -n "$lock_id" ]; then
    if [ -n "$TMPDIR" ]; then lock_root=$TMPDIR; else lock_root=/tmp; fi
    candidate_lock="$lock_root/moshi-cli-update-$(id -u)-$lock_id.lockdir"
    wait_total=0
    while ! mkdir "$candidate_lock" 2>/dev/null; do
        if [ ! -d "$candidate_lock" ]; then receipt null ',"category":"command-failed"'; exit; fi
        control_cause
        if [ -n "$cause" ]; then receipt null ',"category":"'"$cause"'"'; exit; fi
        if [ -f "$scratch/pulse" ]; then
            rm -f "$scratch/pulse"
            silence=0
        fi
        if [ "$wait_total" -ge "$maximum" ]; then receipt null ',"category":"timeout-max"'; exit; fi
        sleep 0.1
        wait_total=$((wait_total + 1))
        silence=$((silence + 1))
    done
    lock_dir="$candidate_lock"
    printf '%s' "$$" > "$lock_dir/pid" 2>/dev/null
fi

isolator=$(command -v setsid)
if [ -z "$isolator" ]; then
    set -m
    sleep 30 </dev/null &
    pid=$!
    if ! group_signal 0; then
        kill "$pid" 2>/dev/null
        wait "$pid" 2>/dev/null
        receipt null ',"category":"command-failed"'
        exit
    fi
    group_signal TERM
    wait "$pid" 2>/dev/null
else
    set +m
fi
shell_env_file="$scratch/shell_env"
case "$SHELL" in
    */bash|*/zsh|*/sh|*/ksh|*/dash|*/fish)
        if [ -x "$SHELL" ] && [ "$MOSHI_READING_LOGIN_ENV" != "1" ]; then
            cat > "$scratch/dump_env.sh" <<'MOSHI_DUMP_EOF'
#!/bin/sh
nonce=$1
printf '\n'
for k in http_proxy https_proxy all_proxy no_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY SSL_CERT_FILE SSL_CERT_DIR NODE_EXTRA_CA_CERTS CURL_CA_BUNDLE REQUESTS_CA_BUNDLE CLAUDE_CONFIG_DIR CLAUDE_SECURESTORAGE_CONFIG_DIR CODEX_HOME NPM_CONFIG_REGISTRY npm_config_registry; do
    eval "v=\${$k-}" 2>/dev/null
    if [ -n "$v" ] && [ "$(printf '%s\n' "$v" | wc -l)" -eq 1 ]; then
        printf '__MOSHI_ENV_%s__=%s=%s.\n' "$nonce" "$k" "$v"
    fi
done
printf '__MOSHI_ENV_DONE_%s__\n' "$nonce"
MOSHI_DUMP_EOF
            probe_limit=50
            if [ "$((lease / 3))" -lt "$probe_limit" ]; then probe_limit=$((lease / 3)); fi
            [ "$probe_limit" -ge 2 ] || probe_limit=2
            probe_elapsed=0
            run_shell_probe() {
                probe_flag=$1
                : > "$shell_env_file"
                (
                    trap '' TTIN TTOU TSTP
                    MOSHI_READING_LOGIN_ENV=1
                    MOSHI_DUMP_SH="$scratch/dump_env.sh"
                    MOSHI_DUMP_NONCE="$nonce"
                    export MOSHI_READING_LOGIN_ENV MOSHI_DUMP_SH MOSHI_DUMP_NONCE
                    if [ -n "$isolator" ]; then exec "$isolator" "$SHELL" "$probe_flag" '/bin/sh "$MOSHI_DUMP_SH" "$MOSHI_DUMP_NONCE"'; fi
                    exec "$SHELL" "$probe_flag" '/bin/sh "$MOSHI_DUMP_SH" "$MOSHI_DUMP_NONCE"'
                ) </dev/null >"$shell_env_file" 2>/dev/null &
                probe_pid=$!
                probe_timed_out=
                while kill -0 "$probe_pid" 2>/dev/null; do
                    control_cause
                    if [ -n "$cause" ]; then
                        /bin/kill -s KILL -- "-$probe_pid" 2>/dev/null || kill -9 "$probe_pid" 2>/dev/null
                        wait "$probe_pid" 2>/dev/null
                        probe_pid=
                        receipt null ',"category":"'"$cause"'"'
                        exit
                    fi
                    if [ -f "$scratch/pulse" ]; then
                        rm -f "$scratch/pulse"
                        silence=0
                    fi
                    if [ "$probe_elapsed" -ge "$probe_limit" ]; then
                        probe_timed_out=1
                        /bin/kill -s KILL -- "-$probe_pid" 2>/dev/null || kill -9 "$probe_pid" 2>/dev/null
                        break
                    fi
                    sleep 0.1
                    probe_elapsed=$((probe_elapsed + 1))
                    silence=$((silence + 1))
                done
                wait "$probe_pid" 2>/dev/null
                /bin/kill -s KILL -- "-$probe_pid" 2>/dev/null
                probe_pid=
            }
            run_shell_probe -ilc
            if [ -z "$probe_timed_out" ] && ! grep -Fqx "__MOSHI_ENV_DONE_"$nonce"__" "$shell_env_file" 2>/dev/null && [ "$probe_elapsed" -lt "$probe_limit" ]; then
                run_shell_probe -lc
            fi
        fi
        ;;
esac
relay() {
    trap 'exit' HUP INT TERM
    while dd bs=4096 count=1 of="$scratch/$1.chunk" 2>/dev/null && [ -s "$scratch/$1.chunk" ]; do
        : > "$scratch/activity"
        cat "$scratch/$1.chunk" || break
    done < "$scratch/$1"
    : > "$scratch/$1.done"
}
relay stdout </dev/null &
stdout_pid=$!
relay stderr </dev/null >&2 &
stderr_pid=$!
(
    if [ -f "$shell_env_file" ]; then
        inherited_http_proxy=
        if [ -n "$http_proxy" ] || [ -n "$HTTP_PROXY" ]; then inherited_http_proxy=1; fi
        inherited_https_proxy=
        if [ -n "$https_proxy" ] || [ -n "$HTTPS_PROXY" ]; then inherited_https_proxy=1; fi
        inherited_all_proxy=
        if [ -n "$all_proxy" ] || [ -n "$ALL_PROXY" ]; then inherited_all_proxy=1; fi
        inherited_no_proxy=
        if [ -n "$no_proxy" ] || [ -n "$NO_PROXY" ]; then inherited_no_proxy=1; fi
        inherited_npm_registry=
        if [ -n "$npm_config_registry" ] || [ -n "$NPM_CONFIG_REGISTRY" ]; then inherited_npm_registry=1; fi
        prefix="__MOSHI_ENV_"$nonce"__"
        while IFS="=" read -r tag k v_dot; do
            if [ "$tag" = "$prefix" ]; then
                case "$k" in
                    http_proxy|https_proxy|all_proxy|no_proxy|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS|CURL_CA_BUNDLE|REQUESTS_CA_BUNDLE|CLAUDE_CONFIG_DIR|CLAUDE_SECURESTORAGE_CONFIG_DIR|CODEX_HOME|NPM_CONFIG_REGISTRY|npm_config_registry)
                        skip=
                        case "$k" in
                            http_proxy|HTTP_PROXY) [ -n "$inherited_http_proxy" ] && skip=1 ;;
                            https_proxy|HTTPS_PROXY) [ -n "$inherited_https_proxy" ] && skip=1 ;;
                            all_proxy|ALL_PROXY) [ -n "$inherited_all_proxy" ] && skip=1 ;;
                            no_proxy|NO_PROXY) [ -n "$inherited_no_proxy" ] && skip=1 ;;
                            npm_config_registry|NPM_CONFIG_REGISTRY) [ -n "$inherited_npm_registry" ] && skip=1 ;;
                        esac
                        if [ -z "$skip" ]; then
                            eval "cur=\${$k-}"
                            v=$(printf '%s\n' "$v_dot" | sed 's/\.$//')
                            if [ -z "$cur" ] && [ -n "$v" ]; then
                                export "$k=$v"
                            fi
                        fi
                        ;;
                esac
            fi
        done < "$shell_env_file"
    fi
    case "$1" in
        /*) PATH="$(dirname "$1"):$PATH"; export PATH;;
    esac
    if [ -n "$isolator" ]; then exec "$isolator" "$@"; fi
    exec "$@"
) </dev/null > "$scratch/stdout" 2> "$scratch/stderr" &
pid=$!
total=0
quiet=0
after=0
silence=0
code=
while :; do
    control_cause
    [ -z "$cause" ] || break
    if [ -f "$scratch/pulse" ]; then
        rm -f "$scratch/pulse"
        silence=0
    fi
    if [ -f "$scratch/activity" ]; then
        rm -f "$scratch/activity"
        quiet=0
    fi
    if [ -z "$code" ] && ! kill -0 "$pid" 2>/dev/null; then
        wait "$pid" 2>/dev/null
        code=$?
    fi
    if [ -n "$code" ] && [ -f "$scratch/stdout.done" ] && [ -f "$scratch/stderr.done" ] && ! group_signal 0; then break; fi
    if [ "$total" -ge "$maximum" ]; then cause=timeout-max
    elif [ -n "$code" ] && [ "$after" -ge "$after_exit" ]; then cause=timeout-after-exit
    elif [ -z "$code" ] && [ "$quiet" -ge "$idle" ]; then cause=timeout-idle
    fi
    [ -z "$cause" ] || break
    sleep 0.1
    total=$((total + 1))
    quiet=$((quiet + 1))
    silence=$((silence + 1))
    if [ -n "$code" ]; then after=$((after + 1)); fi
done
if [ -n "$cause" ]; then
    if group_signal TERM; then
        while [ "$grace" -gt 0 ] && group_signal 0; do
            sleep 0.1
            grace=$((grace - 1))
        done
        group_signal KILL
    fi
    [ -n "$code" ] || code=null
    receipt "$code" ',"category":"'"$cause"'"'
else
    receipt "$code"
fi
`;

const REMOTE_SUPERVISOR_BOOTSTRAP = String.raw`
if [ -n "$1" ]; then
    PATH="$1:$PATH"
fi
export PATH
[ -n "$HOME" ] || HOME=/
cd "$HOME" || exit 1
python=$2
fallback=$3
shift 3
if command -v python3 >/dev/null 2>&1 &&
    python3 -I -B -c 'import os, subprocess; assert hasattr(os, "set_blocking")' </dev/null >/dev/null 2>&1; then
    exec python3 -I -B -c "$python" "$@"
fi
exec sh -c "$fallback" moshi-cli-update "$@"
`;

function parseReceipt(line: string, nonce: string): ProcessReceipt | undefined {
  if (!line.startsWith(RESULT_MARKER + " ")) return;
  try {
    const value = JSON.parse(line.slice(RESULT_MARKER.length)) as { nonce?: unknown; exitCode?: unknown; category?: unknown } | null;
    if (!value || value.nonce !== nonce) return;
    const { exitCode, category } = value;
    if (exitCode !== null && (typeof exitCode !== "number" || !Number.isInteger(exitCode))) return;
    if (category !== undefined && category !== "disconnected" && category !== "command-failed" &&
        category !== "timeout-idle" && category !== "timeout-max" && category !== "timeout-after-exit") return;
    return { exitCode, category };
  } catch {
    return;
  }
}

function runRemote(
  options: AgentCliUpdaterOptions,
  spawner: RemoteProcessSpawner,
  timeouts: Timeouts,
  capture: DiagnosticOutput,
): Promise<AgentCliUpdaterResult> {
  const nonce = randomUUID();
  const effectivePath = options.extraPath ? `${options.extraPath}:${remoteExecutablePath}` : remoteExecutablePath;
  const lockId = options.lockKey ? createHash("sha256").update(options.lockKey).digest("hex").slice(0, 24) : "";
  const argv = [
    "sh", "-c", REMOTE_SUPERVISOR_BOOTSTRAP, "moshi-cli-update", effectivePath,
    REMOTE_UPDATE_SUPERVISOR, REMOTE_UPDATE_SHELL_SUPERVISOR, nonce,
    ...[timeouts.idleMs, timeouts.maxMs, timeouts.afterExitMs, CONTROL_LEASE_MS, KILL_GRACE_MS].map(String),
    lockId,
    ...options.argv,
  ];
  return new Promise((resolve) => {
    let child: Awaited<ReturnType<RemoteProcessSpawner["spawnStream"]>> | undefined;
    let receipt: ProcessReceipt | undefined;
    let heartbeat: NodeJS.Timeout | undefined;
    let closeDeadline: NodeJS.Timeout | undefined;
    let remoteReaping: NodeJS.Timeout | undefined;
    let leaseGranted = false;
    let done = false;
    let cancelling = false;
    const finish = (result: ProcessReceipt): void => {
      if (done) return;
      done = true;
      clearInterval(heartbeat);
      clearTimeout(deadline);
      clearTimeout(closeDeadline);
      clearTimeout(remoteReaping);
      options.signal?.removeEventListener("abort", cancel);
      resolve(processResult(capture, options, result));
    };
    const finishDisconnected = (): void => {
      if (done) return;
      if (receipt) {
        finish(receipt);
        return;
      }
      const disconnected: ProcessReceipt = { exitCode: null, category: "disconnected" };
      if (!leaseGranted) {
        finish(disconnected);
        return;
      }
      // A half-open connection can leave the remote group alive until its
      // heartbeat lease expires. Keep the caller's target lock until cleanup.
      clearInterval(heartbeat);
      clearTimeout(deadline);
      clearTimeout(closeDeadline);
      remoteReaping ??= setTimeout(() => finish(disconnected), CONTROL_LEASE_MS + KILL_GRACE_MS);
    };
    const stopSsh = (): void => {
      child?.kill("SIGKILL");
      finishDisconnected();
    };
    const cancel = (): void => {
      if (done || cancelling || remoteReaping) return;
      cancelling = true;
      clearInterval(heartbeat);
      if (!child) {
        // No lease was granted. A late SSH spawn cannot launch the updater.
        finish({ exitCode: null, category: "command-failed" });
        return;
      }
      child.stdin.end("cancel\n");
      closeDeadline ??= setTimeout(stopSsh, KILL_GRACE_MS + 5_000);
    };
    const deadline = setTimeout(cancel, timeouts.maxMs + CONTROL_LEASE_MS + KILL_GRACE_MS);
    options.signal?.addEventListener("abort", cancel, { once: true });
    if (options.signal?.aborted) {
      cancel();
      return;
    }

    void spawner.spawnStream(options.host, argv).then((stream) => {
      stream.stdin.on("error", () => {
        // The server may close its control pipe after emitting a valid result.
        // Wait for close so the final stderr frame can still be delivered.
      });
      stream.on("error", () => {
        if (!done) closeDeadline ??= setTimeout(stopSsh, KILL_GRACE_MS + 5_000);
      });
      if (done) {
        stream.stdin.end();
        stream.kill();
        return;
      }
      child = stream;
      const stdout = capture.stream();
      const ping = (): void => {
        if (!stream.stdin.destroyed && !stream.stdin.writableEnded && !stream.stdin.writableNeedDrain) {
          leaseGranted = true;
          stream.stdin.write("ping\n");
        }
      };
      const stderr = capture.stream((line) => {
        if (line === READY_MARKER + " " + nonce) {
          if (!cancelling && !receipt && !heartbeat) {
            heartbeat = setInterval(ping, HEARTBEAT_MS);
            ping();
          }
          return true;
        }
        const result = parseReceipt(line, nonce);
        if (!result || receipt) return false;
        receipt = result;
        clearInterval(heartbeat);
        closeDeadline ??= setTimeout(stopSsh, KILL_GRACE_MS + 5_000);
        return true;
      });
      stream.stdout.on("data", stdout);
      stream.stderr.on("data", stderr);
      stream.stdout.once("end", () => stdout("\n"));
      stream.stderr.once("end", () => stderr("\n"));
      stream.once("close", finishDisconnected);
    }, finishDisconnected);
  });
}
