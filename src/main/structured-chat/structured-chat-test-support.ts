// Fake Agent processes for the structured chat's tests: they speak Claude Code's stream-json
// control protocol or Codex's app-server JSON-RPC on their stdio and replay recorded frames
// (__fixtures__, captured by Orca from Claude Code 2.1.280 and codex-cli 0.141/0.158).
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { PassThrough, Writable } from "node:stream";
import { ChatTimeline, PromptQueue } from "./chat-timeline";
import type { ChatActivity, ChatSink, ChatTurnOutcome } from "./connection";

type Frame = Record<string, any>;

export function fixture(name: string): string {
  return readFileSync(fileURLToPath(new URL(`./__fixtures__/${name}`, import.meta.url)), "utf8");
}

/** A child process whose stdio the test drives. No pid, so nothing real is ever signalled. */
export class FakeChild extends EventEmitter {
  readonly stdin: PassThrough | Writable;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  readonly signals: NodeJS.Signals[] = [];
  /** Every frame written to its stdin. */
  readonly received: Frame[] = [];
  stdinEnded = false;
  private waiters: Array<{ match: (frame: Frame) => boolean; resolve: (frame: Frame) => void }> = [];
  onFrame?: (frame: Frame) => void;

  /** `stalled`: an Agent that has stopped reading; whatever is written stays in the pipe. */
  constructor(readonly command = "", readonly args: readonly string[] = [], options: { stalled?: boolean } = {}) {
    super();
    this.stdin = options.stalled ? new Writable({ highWaterMark: 1, write: () => undefined }) : new PassThrough();
    if (this.stdin instanceof PassThrough) createInterface({ input: this.stdin }).on("line", (line) => {
      if (!line.trim()) return;
      let frame: Frame;
      try { frame = JSON.parse(line) as Frame; } catch { frame = { unparsed: line }; }
      this.received.push(frame);
      for (const waiter of [...this.waiters]) {
        if (waiter.match(frame)) {
          this.waiters = this.waiters.filter((item) => item !== waiter);
          waiter.resolve(frame);
        }
      }
      this.onFrame?.(frame);
    });
    this.stdin.on("finish", () => { this.stdinEnded = true; this.emit("stdin-end"); });
  }

  asChild(): ChildProcessWithoutNullStreams {
    return this as unknown as ChildProcessWithoutNullStreams;
  }

  /** As the remote watchdog starts: its line, after whatever the login shell printed. */
  asRemote(banner = ""): ChildProcessWithoutNullStreams {
    this.stdout.write(`${banner}\n{"type":"moshi_chat_watchdog","version":1}\n`);
    return this.asChild();
  }

  send(frame: Frame): void {
    if (this.exitCode === null && this.signalCode === null) this.stdout.write(`${JSON.stringify(frame)}\n`);
  }

  /** The next stdin frame matching (or one already received). */
  next(match: (frame: Frame) => boolean, timeoutMs = 3_000): Promise<Frame> {
    const already = this.received.find(match);
    if (already) return Promise.resolve(already);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("the fake Agent was not sent the expected frame")), timeoutMs);
      this.waiters.push({ match, resolve: (frame) => { clearTimeout(timer); resolve(frame); } });
    });
  }

  exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = code;
    this.signalCode = signal;
    this.stdout.end();
    this.stderr.end();
    this.emit("exit", code, signal);
    setImmediate(() => this.emit("close", code, signal));
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    this.killed = true;
    this.signals.push(signal);
    setImmediate(() => this.exit(null, signal));
    return true;
  }
}

/**
 * A fake `claude` behind the Agent SDK: answers `initialize`, then runs `onUser` for every user
 * message. `replay` writes recorded frames; a recorded `control_request` waits for its answer.
 */
export class FakeClaude extends FakeChild {
  readonly users: Frame[] = [];
  onUser?: (frame: Frame, index: number) => void | Promise<void>;
  onInterrupt?: (frame: Frame) => void;

  constructor(command: string, args: readonly string[], options: { stalled?: boolean } = {}) {
    super(command, args, options);
    this.onFrame = (frame) => {
      if (frame.type === "control_request") {
        if (frame.request?.subtype === "interrupt") this.onInterrupt?.(frame);
        this.send({ type: "control_response", response: { subtype: "success", request_id: frame.request_id, response: frame.request?.subtype === "initialize" ? { commands: [], models: [] } : {} } });
        return;
      }
      if (frame.type === "user") {
        this.users.push(frame);
        void this.onUser?.(frame, this.users.length - 1);
      }
    };
  }

  /** Writes frames in order; a control request waits for the answer and resolves with it. */
  async replay(frames: readonly Frame[]): Promise<Frame[]> {
    const answers: Frame[] = [];
    for (const frame of frames) {
      this.send(frame);
      if (frame.type === "control_request" && frame.request?.subtype === "can_use_tool") {
        answers.push(await this.next((sent) => sent.type === "control_response" && sent.response?.request_id === frame.request_id));
      }
    }
    return answers;
  }
}

/** The recorded fold capture: frames between the user's messages ("dispatch" lines). */
export function foldCapture(): Frame[][] {
  const turns: Frame[][] = [[]];
  for (const line of fixture("claude-adapter-capture-fold.jsonl").split("\n")) {
    if (!line.trim()) continue;
    const entry = JSON.parse(line) as Frame;
    if (entry.kind === "dispatch") turns.push([]);
    if (entry.kind === "frame") turns[turns.length - 1].push(entry.frame);
  }
  return turns;
}

/** A recorded permission scenario's frames as Claude Code wrote them. */
export function permissionCapture(scenario: "fg-allow" | "bg-allow"): Frame[] {
  const capture = JSON.parse(fixture("claude-subagent-permission-frames.json")) as { scenarios: Record<string, Array<{ from: string; frame: Frame }>> };
  return capture.scenarios[scenario].filter((step) => step.from === "cli").map((step) => step.frame);
}

/** One recorded case of Codex app-server notifications. */
export function codexCase(name: string): Frame[] {
  return fixture("codex-app-server-turn-endings.jsonl").split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as Frame).filter((entry) => entry.case === name)
    .map((entry) => ({ method: entry.method, params: entry.params }));
}

/**
 * A fake `codex app-server`: answers the handshake and thread requests; `onTurn` runs for each
 * turn/start. Requests it makes (approvals) resolve with the client's answer.
 */
export class FakeCodex extends FakeChild {
  threadId = "00000000-0000-7000-8000-000000000050";
  turnId = "00000000-0000-7000-8000-000000000051";
  onTurn?: (frame: Frame) => void | Promise<void>;
  onInterrupt?: (frame: Frame) => void;
  resumeError?: string;
  private nextRequest = 0;

  constructor(command: string, args: readonly string[], options: { stalled?: boolean } = {}) {
    super(command, args, options);
    this.onFrame = (frame) => {
      if (frame.method === undefined || frame.id === undefined) return;
      const reply = (result: unknown): void => this.send({ id: frame.id, result });
      switch (frame.method) {
        case "initialize": reply({ userAgent: "fake" }); return;
        case "thread/start": reply({ thread: { id: this.threadId }, model: "gpt-fake" }); return;
        case "thread/resume":
          if (this.resumeError) this.send({ id: frame.id, error: { code: -32600, message: this.resumeError } });
          else reply({ thread: { id: frame.params.threadId }, model: "gpt-fake" });
          return;
        case "turn/start":
          reply({ turn: { id: this.turnId, status: "inProgress" } });
          void this.onTurn?.(frame);
          return;
        case "turn/steer": reply({ turnId: frame.params.expectedTurnId }); return;
        case "turn/interrupt":
          reply({});
          this.onInterrupt?.(frame);
          return;
        default:
          this.send({ id: frame.id, error: { code: -32601, message: "method not found" } });
      }
    };
  }

  notify(method: string, params: Frame): void {
    this.send({ method, params: { threadId: this.threadId, ...params } });
  }

  /** Asks the client something and resolves with its answer. */
  async request(method: string, params: Frame): Promise<Frame> {
    const id = `req-${++this.nextRequest}`;
    this.send({ id, method, params: { threadId: this.threadId, turnId: this.turnId, ...params } });
    return this.next((frame) => frame.id === id && frame.method === undefined);
  }
}

/** A sink as the service gives a connection, recording what it was told. */
export function recordingSink(): ChatSink & { activities: ChatActivity[]; sessions: string[]; models: string[]; endings: Array<string | undefined>; notices: string[]; starts: number; outcomes: ChatTurnOutcome[] } {
  const timeline = new ChatTimeline();
  const prompts = new PromptQueue();
  const sink = {
    timeline, prompts, activities: [] as ChatActivity[], sessions: [] as string[], models: [] as string[],
    endings: [] as Array<string | undefined>, notices: [] as string[], starts: 0, outcomes: [] as ChatTurnOutcome[],
    started: () => { sink.starts += 1; },
    turnEnded: (outcome: ChatTurnOutcome) => { sink.outcomes.push(outcome); },
    changed: () => undefined,
    notice: (text: string) => { sink.notices.push(text); timeline.upsert({ id: `notice:${sink.notices.length}`, kind: "notice", text }); },
    model: (model: string) => { sink.models.push(model); },
    session: (id: string) => { sink.sessions.push(id); },
    activity: (activity: ChatActivity) => { sink.activities.push(activity); },
    ended: (reason: string | undefined) => { sink.endings.push(reason); },
  };
  return sink;
}

/** Resolves once `check` holds (polled), for state reached through streams and the SDK. */
export async function until(check: () => boolean | Promise<boolean>, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("condition not reached in time");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
