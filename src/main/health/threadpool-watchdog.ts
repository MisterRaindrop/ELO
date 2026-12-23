// Notices when the main process's libuv thread pool stops running work.
//
// File reads and writes, DNS lookups and crypto all run on that pool. On 2026-11-20 the test
// build's pool stopped for six hours: the workers slept on a condition variable whose
// user-space counters said nobody was waiting, so new work was queued but never picked up.
// Timers, child processes and the window kept working, so nothing told the user; saving a
// host and every knowledge collection just never finished, and quitting hung too.
//
// The watchdog runs one tiny file read at a time. When it has not finished after `timeoutMs`
// the pool is taken as stuck and `onStuck` fires once; when that read finally finishes,
// `onRecovered` fires. A failed read still counts as finished: the pool ran it.

export interface ThreadpoolWatchdogOptions {
  /** One small piece of thread-pool work, such as `fs.promises.stat` on the data directory. */
  probe(): Promise<unknown>;
  onStuck(): void;
  onRecovered?(stuckForMs: number): void;
  /** How often a probe starts (when none is in flight). */
  intervalMs?: number;
  /** How long a probe may take before the pool counts as stuck. */
  timeoutMs?: number;
  now?(): number;
}

export class ThreadpoolWatchdog {
  private readonly intervalMs: number;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private interval: ReturnType<typeof setInterval> | undefined;
  private inFlight: { startedAt: number; timer: ReturnType<typeof setTimeout> | undefined } | undefined;
  private stuck = false;

  constructor(private readonly options: ThreadpoolWatchdogOptions) {
    this.intervalMs = options.intervalMs ?? 60_000;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.now = options.now ?? Date.now;
  }

  start(): void {
    if (this.interval) return;
    this.interval = setInterval(() => this.check(), this.intervalMs);
    this.interval.unref?.();
  }

  stop(): void {
    if (this.interval) clearInterval(this.interval);
    this.interval = undefined;
    if (this.inFlight?.timer) clearTimeout(this.inFlight.timer);
    this.inFlight = undefined;
    this.stuck = false;
  }

  /**
   * The Mac is going to sleep. The running probe's timeout is put aside until `resumed`, so an
   * overdue timer that fires on waking (before the resume event arrives) cannot report the
   * minutes the Mac slept as a stuck pool.
   */
  suspended(): void {
    const probe = this.inFlight;
    if (!probe || this.stuck || !probe.timer) return;
    clearTimeout(probe.timer);
    probe.timer = undefined;
  }

  /** The Mac woke from sleep. A probe that started before the sleep gets its full time again. */
  resumed(): void {
    const probe = this.inFlight;
    if (!probe || this.stuck) return;
    if (probe.timer) clearTimeout(probe.timer);
    probe.timer = this.armTimeout(probe);
  }

  /** Starts a probe unless one is still in flight. Runs on every interval tick. */
  check(): void {
    if (!this.interval || this.inFlight) return;
    const probe: { startedAt: number; timer: ReturnType<typeof setTimeout> | undefined } = { startedAt: this.now(), timer: undefined };
    this.inFlight = probe;
    probe.timer = this.armTimeout(probe);
    const finished = (): void => this.finished(probe);
    try {
      void this.options.probe().then(finished, finished);
    } catch {
      finished();
    }
  }

  private armTimeout(probe: { startedAt: number }): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      if (this.inFlight !== probe || this.stuck) return;
      this.stuck = true;
      this.options.onStuck();
    }, this.timeoutMs);
    timer.unref?.();
    return timer;
  }

  private finished(probe: { startedAt: number; timer: ReturnType<typeof setTimeout> | undefined }): void {
    if (this.inFlight !== probe) return;
    if (probe.timer) clearTimeout(probe.timer);
    this.inFlight = undefined;
    if (!this.stuck) return;
    this.stuck = false;
    this.options.onRecovered?.(this.now() - probe.startedAt);
  }
}

/** The message shown when the pool is stuck. Restarting is offered only where Moshi can relaunch itself. */
export function threadpoolStuckDialog(language: "zh-CN" | "en", canRelaunch: boolean): {
  title: string; message: string; detail: string; buttons: [string, string];
} {
  if (language === "en") {
    return {
      title: "Moshi is stuck",
      message: "Moshi's background work has stopped responding",
      detail: "A small file read has not finished in 30 seconds; until it does, reading and writing files and connecting to hosts hang. " +
        "If Moshi is only busy, this message closes by itself once it recovers. If it stays, " +
        `${canRelaunch ? "restarting Moshi" : "quitting and opening Moshi again"} fixes it; sessions in tmux and in the Moshi daemon keep running.`,
      buttons: [canRelaunch ? "Restart Moshi" : "Quit Moshi", "Later"],
    };
  }
  return {
    title: "Moshi 后台卡住了",
    message: "Moshi 的后台已经没有反应",
    detail: "一次很小的读文件 30 秒都没有完成，这时读写文件、连接主机都会卡住。" +
      "如果只是一时太忙，恢复后这个提示会自己关掉；一直不关的话，" +
      `${canRelaunch ? "重启 Moshi" : "退出后重新打开 Moshi"} 就能恢复，tmux 和后台进程里的会话不受影响。`,
    buttons: [canRelaunch ? "重启 Moshi" : "退出 Moshi", "稍后"],
  };
}

/**
 * Ends this process from outside once it has had `afterMs` to quit by itself, then runs
 * `relaunch` (if given) after it is gone.
 *
 * Needed because Electron's own exit cannot finish while the pool is stuck: shutting down Node
 * waits for every request already handed to the pool (found 2026-11-20, main thread parked in
 * Environment::CleanupHandles), so `app.quit()` and `app.exit()` both hang and nothing inside
 * the process can end it. A detached shell is out of reach of the stuck pool; starting it uses
 * a plain spawn, which does not need the pool.
 */
export function scheduleForcedExit(
  spawnDetached: (command: string, args: string[]) => void,
  options: { pid: number; afterMs: number; relaunch?: string[] },
): void {
  const ticks = Math.max(1, Math.ceil(options.afterMs / 200));
  // The process is told apart by its start time, so a pid reused after Moshi quit is never killed.
  const script = 'pid=$1; ticks=$2; shift 2; i=0; ' +
    'started=$(ps -o lstart= -p "$pid" 2>/dev/null); ' +
    'while [ -n "$started" ] && [ "$(ps -o lstart= -p "$pid" 2>/dev/null)" = "$started" ]; do ' +
    'if [ "$i" -ge "$ticks" ]; then kill -9 "$pid" 2>/dev/null; fi; i=$((i+1)); sleep 0.2; done; ' +
    '[ "$#" -gt 0 ] && exec "$@"';
  spawnDetached("/bin/sh", ["-c", script, "moshi-forced-exit", String(options.pid), String(ticks), ...(options.relaunch ?? [])]);
}
