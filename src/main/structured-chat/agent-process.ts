// The Agent's process for a structured chat: started on this Mac directly, or on a host over the
// same ssh as Moshi's other remote commands (KeychainSshRunner.spawnStream: its argv quoting,
// ControlMaster, askpass and keepalives). Its stdout is read as JSON lines (json-lines.ts).
//
// No orphans:
// - On this Mac the Agent leads its own process group; closing ends its stdin, then signals the
//   whole group (the commands it started go too).
// - On a host a small python3 watchdog (REMOTE_AGENT_WATCHDOG) runs the Agent in its own session.
//   It ends the Agent's group when its stdin ends (Moshi closed the chat, quit, or ssh dropped) or
//   when Moshi's keepalive lines stop arriving (a network that went away without closing the
//   connection), and filters those keepalives out of what the Agent reads. Without python3 the
//   Agent is exec'd directly and ends on stdin EOF, as Moshi's Bot runs remote Agents.
import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from "node:child_process";
import { EventEmitter } from "node:events";
import { Writable } from "node:stream";
import type { HostRecord } from "../../shared/contracts";
import type { RemoteProcessSpawner } from "../providers/ccmux/ssh-runner";
import { JsonLineFramer, type FramedLine } from "./json-lines";

export type AgentLaunch =
  | {
      where: "local";
      cwd: string;
      /** An absolute path. */
      command: string;
      args: readonly string[];
      /** The whole environment. */
      env: NodeJS.ProcessEnv;
    }
  | {
      where: "remote";
      host: HostRecord;
      cwd: string;
      /** Found on the host's login PATH. */
      command: string;
      args: readonly string[];
      /** Variables set for the Agent on the host (its own environment is the login shell's). */
      env: Record<string, string>;
    };

export interface AgentExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** The process could not be started (or ssh could not be run). */
  error?: Error;
  /** The end of what it wrote to stderr. */
  stderr: string;
}

export interface AgentProcessOptions {
  remote?: RemoteProcessSpawner;
  spawnLocal?: (command: string, args: readonly string[], options: SpawnOptionsWithoutStdio) => ChildProcessWithoutNullStreams;
  /** How often a keepalive line goes to a remote watchdog. */
  keepaliveMs?: number;
  /** How long the remote watchdog waits without a line before it ends the Agent. */
  idleSeconds?: number;
}

/** The first line a remote watchdog prints; Moshi then sends it keepalives. */
export const WATCHDOG_READY_TYPE = "moshi_chat_watchdog";
export const KEEPALIVE_LINE = '{"type":"moshi_keepalive"}';
const STDERR_TAIL = 4_096;
const DEFAULT_KEEPALIVE_MS = 15_000;
const DEFAULT_IDLE_SECONDS = 90;
/** After the Agent exits, how long its stdout may stay open (a leftover child holding it). */
const CLOSE_AFTER_EXIT_MS = 2_000;
/** After the Agent exits on this Mac, how long what it left running gets before SIGKILL. */
const GROUP_KILL_AFTER_EXIT_MS = 2_000;
const WATCHDOG_READY_LINE = '{"type":"moshi_chat_watchdog","version":1}';

/**
 * Runs on the host as `python3 -I -B -c <this> <idle seconds> <argv…>` from the directory the Agent
 * works in (-I: nothing of that project is imported; -B: no bytecode is written there). Python 3.6
 * or later. Exit status is the Agent's (127 when it cannot be found).
 */
export const REMOTE_AGENT_WATCHDOG = String.raw`
import os,queue,shlex,signal,subprocess,sys,threading,time
idle=float(sys.argv[1]); argv=sys.argv[2:]
KEEPALIVE=b'{"type":"moshi_keepalive"}\n'
# On a line of its own, whatever the login shell printed before it.
sys.stdout.buffer.write(b'\n{"type":"moshi_chat_watchdog","version":1}\n'); sys.stdout.flush()
def _probe_rc_env():
    env=dict(os.environ)
    if env.get("MOSHI_SKIP_RC_PROBE")=="1": return env
    shell=env.get("SHELL") or "/bin/bash"
    if os.path.basename(shell) not in ("bash","zsh"):
        shell="/bin/bash" if os.path.exists("/bin/bash") else shell
    if os.path.basename(shell) not in ("bash","zsh"): return env
    marker="__MOSHI_RC_ENV_BOUNDARY__"
    probe_py='import os,sys;m=sys.argv[1].encode();sys.stdout.buffer.write(m+b"\\0".join((k+"="+v).encode("utf-8","surrogateescape") for k,v in os.environ.items())+m)'
    shell_cmd="%s -I -B -c %s %s"%(shlex.quote(sys.executable),shlex.quote(probe_py),shlex.quote(marker))
    pe=dict(env); pe.setdefault("PS1","$ ")
    skip={"SHLVL","PWD","OLDPWD","_","PS1","PS2","PS3","PS4","PROMPT_COMMAND","TERM","TERMCAP","TMUX","TMUX_PANE","HISTFILE","HISTSIZE","LINENO","RANDOM","SECONDS","BASH_EXECUTION_STRING","FUNCNAME","PIPESTATUS","IFS","CLAUDECODE","CLAUDE_CODE_ENTRYPOINT","CLAUDE_CODE_SESSION_ID","CLAUDE_CODE_CHILD_SESSION","CLAUDE_CODE_SESSION_ATTENDED","CLAUDE_CODE_MESSAGING_SOCKET","CLAUDE_CODE_MESSAGING_TOKEN","CLAUDE_CODE_EXECPATH","CLAUDE_CODE_SSE_PORT","CLAUDE_PID","CLAUDE_EFFORT","CLAUDE_AGENT_SDK_VERSION","CLAUDE_CODE_SDK_READS_SESSION_STATE"}
    try:
        home=os.path.expanduser("~")
        p=subprocess.run([shell,"-lic",shell_cmd],env=pe,cwd=home if os.path.isdir(home) else "/",stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=2.5)
        mb=marker.encode(); out=p.stdout; a=out.find(mb); b=out.rfind(mb)
        if a!=-1 and b>a:
            for item in out[a+len(mb):b].split(b"\0"):
                if b"=" not in item: continue
                kb,vb=item.split(b"=",1)
                k=kb.decode("utf-8","surrogateescape"); v=vb.decode("utf-8","surrogateescape")
                if not k or k in skip or k.startswith("MOSHI_"): continue
                if k=="PATH":
                    cur=[x for x in env.get("PATH","").split(os.pathsep) if x]
                    seen=set(cur)
                    for part in v.split(os.pathsep):
                        if part and part not in seen: cur.append(part); seen.add(part)
                    env["PATH"]=os.pathsep.join(cur)
                elif not env.get(k):
                    env[k]=v
    except Exception:
        pass
    return env
try: agent=subprocess.Popen(argv,stdin=subprocess.PIPE,env=_probe_rc_env(),start_new_session=True)
except OSError as error:
    sys.stderr.write("moshi: cannot start %s: %s\n"%(argv[0] if argv else "",error)); sys.exit(127)
heard=[time.time()]; lines=queue.Queue(); lock=threading.Lock(); stopping=[False]
def say(text):
    # stderr is gone with the ssh session; nothing said may keep the Agent from being stopped.
    try: sys.stderr.write(text); sys.stderr.flush()
    except (OSError,ValueError): pass
def group(sig):
    try: os.killpg(agent.pid,sig); return True
    except OSError: return False
def stop():
    with lock:
        if stopping[0]: return
        stopping[0]=True
    lines.put(None)
    end=time.time()+3
    while agent.poll() is None and time.time()<end: time.sleep(0.05)
    group(signal.SIGTERM)
    end=time.time()+3
    while group(0) and agent.poll() is None and time.time()<end: time.sleep(0.05)
    group(signal.SIGKILL)
def read():
    while True:
        line=sys.stdin.buffer.readline()
        if not line: break
        heard[0]=time.time()
        if line!=KEEPALIVE: lines.put(line)
    threading.Thread(target=stop,daemon=True).start()
def write():
    while True:
        line=lines.get()
        if line is None: break
        try: agent.stdin.write(line); agent.stdin.flush()
        except (OSError,ValueError): break
    try: agent.stdin.close()
    except (OSError,ValueError): pass
def on_signal(*_):
    stop(); os._exit(143)
for s in (signal.SIGHUP,signal.SIGTERM,signal.SIGINT): signal.signal(s,on_signal)
threading.Thread(target=read,daemon=True).start()
threading.Thread(target=write,daemon=True).start()
while agent.poll() is None:
    if idle>0 and time.time()-heard[0]>idle:
        say("moshi: nothing from Moshi for %d seconds; stopping the Agent\n"%idle)
        stop(); break
    time.sleep(0.5)
code=agent.wait()
# What it started and left running goes too, by force if it does not stop.
group(signal.SIGTERM)
end=time.time()+3
while group(0) and time.time()<end: time.sleep(0.05)
group(signal.SIGKILL)
# Not sys.exit: the reader thread may be inside a read of stdin, which interpreter shutdown cannot take over.
os._exit(code if code>=0 else 128-code)
`;

/**
 * `bash -lc` on the host, as Moshi's Bot starts remote Agents: the login shell's PATH (plus the
 * usual install directories), the chosen directory, then the watchdog. Without a usable python3
 * (on a Mac, /usr/bin/python3 is only a stub until the command line tools are installed) nothing
 * could end what the Agent starts when Moshi goes away, so it is not started (exit 69).
 */
const REMOTE_AGENT_LAUNCH = String.raw`cwd=$1; idle=$2; watchdog=$3; shift 3
PATH="$PATH:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin"; export PATH
cd -- "$cwd" 2>/dev/null || { printf 'moshi: no such directory: %s\n' "$cwd" >&2; exit 66; }
py=$(command -v python3 2>/dev/null) || py=
if [ -n "$py" ] && { [ "$(uname -s)" != Darwin ] || [ "$py" != /usr/bin/python3 ] || xcode-select -p >/dev/null 2>&1; }; then
  exec "$py" -I -B -c "$watchdog" "$idle" "$@"
fi
printf 'moshi: python3 is needed to run a chat on this host\n' >&2
exit 69`;

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;

/**
 * The argv for KeychainSshRunner.spawnStream. Every value is its own word (the runner quotes each
 * one for the remote shell); none is ever spliced into the script.
 */
export function remoteAgentArgv(cwd: string, command: string, args: readonly string[], env: Record<string, string> = {}, idleSeconds = DEFAULT_IDLE_SECONDS): string[] {
  if (!cwd.startsWith("/") || /[\0\r\n]/u.test(cwd)) throw new Error("目录要写成主机上的绝对路径");
  if (!/^[A-Za-z0-9._/-]+$/u.test(command)) throw new Error("无效的 Agent 命令");
  const assignments = Object.entries(env).map(([name, value]) => {
    if (!ENV_NAME.test(name) || value.includes("\0")) throw new Error("无效的环境变量");
    return `${name}=${value}`;
  });
  return ["bash", "-lc", REMOTE_AGENT_LAUNCH, "moshi-agent", cwd, String(idleSeconds), REMOTE_AGENT_WATCHDOG,
    "env", ...assignments, command, ...args];
}

/**
 * One Agent process. Events: "line" (FramedLine) for each line of its stdout, then "exit"
 * (AgentExit) once, after the last line.
 */
export class AgentProcess extends EventEmitter {
  private child?: ChildProcessWithoutNullStreams;
  private readonly queued: string[] = [];
  private stdinEnded = false;
  private atLineStart = true;
  private watchdog = false;
  private keepalive?: ReturnType<typeof setInterval>;
  private framed = false;
  private stderrText = "";
  private exitInfo?: AgentExit;
  private killTimers: Array<ReturnType<typeof setTimeout>> = [];
  private readonly framer: JsonLineFramer;

  private constructor(private readonly launch: AgentLaunch, private readonly options: AgentProcessOptions) {
    super();
    this.framer = new JsonLineFramer((line) => this.onLine(line));
  }

  /** Returns at once; starting a remote process (its ssh credentials) continues in the background. */
  static start(launch: AgentLaunch, options: AgentProcessOptions = {}): AgentProcess {
    const process = new AgentProcess(launch, options);
    // After the caller has attached its listeners, even for a launch that fails at once.
    queueMicrotask(() => process.begin());
    return process;
  }

  get exited(): AgentExit | undefined {
    return this.exitInfo;
  }

  get remote(): boolean {
    return this.launch.where === "remote";
  }

  stderrTail(): string {
    return this.stderrText;
  }

  /** Bytes written for the Agent that it has not read yet: queued before it started, or in its stdin pipe. */
  get bufferedBytes(): number {
    const queued = this.queued.reduce((sum, text) => sum + Buffer.byteLength(text, "utf8"), 0);
    return queued + (this.child?.stdin.writableLength ?? 0);
  }

  /** Writes text to the Agent's stdin (queued until it has started). */
  write(text: string): boolean {
    if (this.stdinEnded || this.exitInfo || !text) return false;
    this.atLineStart = text.endsWith("\n");
    if (!this.child) {
      this.queued.push(text);
      return true;
    }
    if (!this.child.stdin.writable) return false;
    this.child.stdin.write(text);
    return true;
  }

  /** A Writable over the Agent's stdin, for the Agent SDK. */
  stdinStream(): Writable {
    return new Writable({
      decodeStrings: false,
      write: (chunk: Buffer | string, _encoding, callback) => {
        this.write(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
        callback();
      },
      final: (callback) => {
        this.end();
        callback();
      },
    });
  }

  /** Ends the Agent's stdin: it finishes and exits on its own. */
  end(): void {
    if (this.stdinEnded) return;
    this.stdinEnded = true;
    this.stopKeepalive();
    if (this.child) this.child.stdin.end();
  }

  /**
   * Closes the chat's process: stdin EOF first, then SIGTERM after `graceMs`, SIGKILL after twice
   * that. With `graceMs` 0 (Moshi quitting) the signal goes at once.
   */
  stop(graceMs = 3_000): void {
    this.end();
    if (this.exitInfo) return;
    const terminate = (): void => this.signal("SIGTERM");
    const force = (): void => this.signal("SIGKILL");
    if (graceMs <= 0) terminate();
    else this.killTimers.push(setTimeout(terminate, graceMs));
    const timer = setTimeout(force, Math.max(graceMs, 1_000) * 2);
    timer.unref?.();
    this.killTimers.push(timer);
  }

  /** Moshi is about to exit: SIGKILL now, to the Agent's group on this Mac even when the Agent itself has exited. */
  kill(): void {
    this.end();
    if (this.launch.where === "local") this.signalGroup("SIGKILL");
    if (this.exitInfo || !this.child) return;
    try { this.child.kill("SIGKILL"); } catch { /* already gone */ }
  }

  private begin(): void {
    if (this.launch.where === "local") {
      const spawnLocal = this.options.spawnLocal ?? ((command, args, options) => spawn(command, [...args], options));
      try {
        // Its own process group: closing the chat signals the commands it started too.
        this.attach(spawnLocal(this.launch.command, this.launch.args, { cwd: this.launch.cwd, env: this.launch.env, detached: true }));
      } catch (error) {
        this.finish({ code: null, signal: null, error: asError(error) });
      }
      return;
    }
    const remote = this.options.remote;
    if (!remote) {
      this.finish({ code: null, signal: null, error: new Error("无法连接远程主机") });
      return;
    }
    let argv: string[];
    try {
      argv = remoteAgentArgv(this.launch.cwd, this.launch.command, this.launch.args, this.launch.env, this.options.idleSeconds ?? DEFAULT_IDLE_SECONDS);
    } catch (error) {
      this.finish({ code: null, signal: null, error: asError(error) });
      return;
    }
    remote.spawnStream(this.launch.host, argv).then((child) => {
      if (this.exitInfo) {
        child.kill("SIGTERM");
        return;
      }
      this.attach(child);
    }, (error: unknown) => this.finish({ code: null, signal: null, error: asError(error) }));
  }

  private attach(child: ChildProcessWithoutNullStreams): void {
    this.child = child;
    child.stdin.on("error", () => undefined);
    child.stdout.on("data", (chunk: Buffer) => this.framer.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      this.stderrText = (this.stderrText + chunk.toString("utf8")).slice(-STDERR_TAIL);
    });
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    const done = (): void => {
      if (closeTimer) clearTimeout(closeTimer);
      this.framer.end();
      this.finish({ code: exitCode, signal: exitSignal });
    };
    child.once("error", (error) => {
      if (this.exitInfo) return;
      this.framer.end();
      this.finish({ code: null, signal: null, error });
    });
    child.once("exit", (code, signal) => {
      exitCode = code;
      exitSignal = signal;
      // What it started may still run (and hold stdout open): it goes with the Agent, by force if need be.
      this.signalGroup("SIGTERM");
      setTimeout(() => this.signalGroup("SIGKILL"), GROUP_KILL_AFTER_EXIT_MS).unref?.();
      closeTimer = setTimeout(done, CLOSE_AFTER_EXIT_MS);
    });
    child.once("close", (code: number | null, signal: NodeJS.Signals | null) => {
      if (exitCode === null && exitSignal === null) {
        exitCode = code;
        exitSignal = signal;
      }
      done();
    });
    for (const text of this.queued.splice(0)) child.stdin.write(text);
    if (this.stdinEnded) child.stdin.end();
  }

  private onLine(line: FramedLine): void {
    if (this.launch.where === "remote" && !this.framed) {
      // Before the watchdog's line everything is the login shell's (motd, rc files), never the Agent's.
      const ready = line.kind === "frame" ? line.value.type === WATCHDOG_READY_TYPE
        : line.kind === "malformed" && line.text.endsWith(WATCHDOG_READY_LINE);
      if (ready) {
        this.framed = true;
        this.startKeepalive();
      } else if (line.kind !== "oversized") {
        this.stderrText = (this.stderrText + (line.kind === "frame" ? line.line : line.text) + "\n").slice(-STDERR_TAIL);
      }
      return;
    }
    this.emit("line", line);
  }

  private startKeepalive(): void {
    if (this.watchdog || this.stdinEnded) return;
    this.watchdog = true;
    this.keepalive = setInterval(() => {
      // Only between lines: never inside a frame the Agent is being sent.
      if (this.atLineStart && this.child?.stdin.writable && !this.stdinEnded) this.child.stdin.write(`${KEEPALIVE_LINE}\n`);
    }, this.options.keepaliveMs ?? DEFAULT_KEEPALIVE_MS);
    this.keepalive.unref?.();
  }

  private stopKeepalive(): void {
    if (this.keepalive) clearInterval(this.keepalive);
    this.keepalive = undefined;
  }

  private signal(signal: NodeJS.Signals): void {
    if (this.exitInfo || !this.child) return;
    if (this.launch.where === "local") this.signalGroup(signal);
    // Remote: ending the ssh client closes the session; the watchdog then ends the Agent's group.
    try { this.child.kill(signal); } catch { /* already gone */ }
  }

  private signalGroup(signal: NodeJS.Signals): void {
    const pid = this.child?.pid;
    if (this.launch.where !== "local" || !pid) return;
    try { process.kill(-pid, signal); } catch { /* the group is gone */ }
  }

  private finish(exit: Omit<AgentExit, "stderr">): void {
    if (this.exitInfo) return;
    this.stopKeepalive();
    for (const timer of this.killTimers.splice(0)) clearTimeout(timer);
    this.stdinEnded = true;
    this.exitInfo = { ...exit, stderr: this.stderrText };
    this.emit("exit", this.exitInfo);
  }
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/** What to tell the user about an Agent that exited without being asked to. */
export function describeAgentExit(agent: "claude" | "codex", exit: AgentExit, remote: boolean): string {
  const name = agent === "claude" ? "Claude Code" : "Codex";
  const command = agent === "claude" ? "claude" : "codex";
  const tail = exit.stderr.trim().split("\n").filter(Boolean).slice(-3).join(" ").slice(-300);
  const code = (exit.error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT" && !remote) return `本机找不到 ${name}（${command}）`;
  if (exit.code === 127) return `${remote ? "这台主机" : "本机"}上找不到 ${name}（${command}）。请先安装，或确认登录 shell 的 PATH 里有它`;
  if (exit.code === 66) return "主机上没有这个目录";
  if (remote && exit.code === 69) return "这台主机上没有可用的 python3：Moshi 要靠它在断开时结束 Agent 和它启动的命令，所以没有启动";
  if (exit.error) return `${name} 没能启动：${exit.error.message}`;
  if (remote && exit.code === 255) return `SSH 连接断开${tail ? `：${tail}` : ""}`;
  const how = exit.signal ? `被信号 ${exit.signal} 结束` : `已退出（状态 ${exit.code ?? "未知"}）`;
  return `${name} ${how}${tail ? `：${tail}` : ""}`;
}
