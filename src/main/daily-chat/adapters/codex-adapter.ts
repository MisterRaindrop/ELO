import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { formatAttachmentsContextBlock } from "../../../shared/attachments";
import type { HostRecord } from "../../../shared/contracts";
import type {
  DailyChatAdapterContract, DailyChatAdapterOutcome, DailyChatAdapterTurn,
  DailyChatAdapterUpdate, DailyChatPromptAnswer, DailyChatRecord,
} from "../../../shared/daily-chat";
import type { AgentProcessOptions } from "../../structured-chat/agent-process";
import { ChatTimeline, PromptQueue } from "../../structured-chat/chat-timeline";
import { CodexChat } from "../../structured-chat/codex-chat";
import type { ChatConnection, ChatSink, ConnectionLaunch } from "../../structured-chat/connection";
import {
  ACCOUNT_UNAVAILABLE, applyNativeCliSpawnEnv, resolveIsolatedNativeCliLaunch,
  type NativeProvider, type ResolvedDailyCliLaunch,
} from "./native-cli-env";

export type { ResolvedDailyCliLaunch } from "./native-cli-env";

export interface NativeDailyChatAdapterDependencies {
  host: HostRecord;
  /** Resolve the explicitly requested account. A missing or unavailable profile resolves to undefined. */
  resolveCliLaunch(provider: NativeProvider, accountId: string):
    ResolvedDailyCliLaunch | undefined | Promise<ResolvedDailyCliLaunch | undefined>;
  connect?: (launch: ConnectionLaunch, sink: ChatSink) => ChatConnection;
  process?: Pick<AgentProcessOptions, "spawnLocal">;
}

interface NativeConnection {
  launch: ResolvedDailyCliLaunch;
  connection?: ChatConnection;
  ended: Promise<void>;
  waitForChildren: Set<Promise<void>>;
  closing?: Promise<void>;
  closed: boolean;
  timeline: ChatTimeline;
  prompts: PromptQueue;
  shownPrompt?: string;
  promptRevision?: number;
  promptCount?: number;
}

interface ActiveTurn {
  input: DailyChatAdapterTurn;
  emit(update: DailyChatAdapterUpdate): void;
  resolve(outcome: DailyChatAdapterOutcome): void;
  slot?: NativeConnection;
  delivery?: Promise<void | "steer">;
  stopping?: Promise<void>;
  delivered?: boolean;
  stopRequested: boolean;
}

/** Native protocols share the same turn, prompt and process lifecycle. */
export class NativeDailyChatAdapter implements DailyChatAdapterContract {
  private slot?: NativeConnection;
  private active?: ActiveTurn;
  private closed = false;
  private closing?: Promise<void>;
  private resume?: string;

  constructor(
    private readonly provider: NativeProvider,
    private readonly record: DailyChatRecord,
    private readonly deps: NativeDailyChatAdapterDependencies,
    private readonly connect: NonNullable<NativeDailyChatAdapterDependencies["connect"]>,
  ) {
    this.resume = record.nativeSessionId;
  }

  isRunning(): boolean {
    const slot = this.slot;
    return !!slot && (!!slot.closing || slot.waitForChildren.size > 0 || slot.connection?.ended === false);
  }

  sendTurn(input: DailyChatAdapterTurn, emit: ActiveTurn["emit"]): Promise<DailyChatAdapterOutcome> {
    if (this.closed) return Promise.resolve({ state: "interrupted" });
    if (this.active) return Promise.resolve({ state: "failed", error: "请先等待当前回合结束。" });
    return new Promise((resolve) => {
      const turn: ActiveTurn = { input, emit, resolve, stopRequested: false };
      this.active = turn;
      void this.start(turn);
    });
  }

  async stopTurn(turnId: string): Promise<void> {
    const turn = this.active;
    if (!turn || turn.input.turnId !== turnId) return;
    turn.stopRequested = true;
    if (!turn.delivery) {
      this.finish(turn, { state: "stopped" });
      return;
    }
    turn.stopping ??= (async () => {
      try {
        // Codex can only interrupt after turn/start has supplied its native turn id.
        await turn.delivery;
        if (this.active === turn) await turn.slot?.connection?.interrupt();
      } catch {
        if (this.active === turn && turn.slot) {
          await this.retire(turn.slot);
          this.finish(turn, { state: "stopped" });
        }
      }
    })();
    await turn.stopping;
  }

  async answerPrompt(promptId: string, answer: DailyChatPromptAnswer): Promise<void> {
    const slot = this.active?.slot;
    const current = slot?.prompts.current;
    if (!slot || slot.closed || current?.prompt.id !== promptId) throw new Error("这个问题已结束。");
    const ids = answer.optionIds ?? [];
    if (answer.structured) current.answer(ids, answer.text, answer.structured);
    else current.answer(ids, answer.text);
    this.changed(slot);
  }

  close(): Promise<void> {
    this.closed = true;
    this.closing ??= (async () => {
      if (this.slot) await this.retire(this.slot);
      if (this.active) this.finish(this.active, { state: "interrupted" });
    })();
    return this.closing;
  }

  private async resolveLaunch(): Promise<ResolvedDailyCliLaunch> {
    const binding = this.record.binding;
    if (binding.kind !== "cli" || binding.provider !== this.provider || !binding.accountId) {
      throw new Error(ACCOUNT_UNAVAILABLE);
    }
    return resolveIsolatedNativeCliLaunch(this.provider, binding.accountId,
      (provider, accountId) => this.deps.resolveCliLaunch(provider, accountId));
  }

  protected firstTurnContext?(input: DailyChatAdapterTurn, connection: ChatConnection, resume?: string): Promise<string>;

  private async start(turn: ActiveTurn): Promise<void> {
    try {
      const launch = await this.resolveLaunch();
      if (this.closed || this.active !== turn) return;
      if (this.slot && (this.slot.closed || this.slot.connection?.ended || !isDeepStrictEqual(this.slot.launch, launch))) {
        await this.retire(this.slot);
      }
      if (this.closed || this.active !== turn) return;
      const opening = !this.slot;
      const resume = this.resume;
      const slot = this.slot ?? this.open(turn, launch);
      turn.slot = slot;
      if (this.closed || this.active !== turn) return;
      const connection = slot.connection!;
      const context = opening && this.firstTurnContext && turn.input.history.length
        ? await this.firstTurnContext(turn.input, connection, resume) : "";
      if (this.closed || this.active !== turn) return;
      const { text, images, attachments } = turn.input;
      const block = attachments?.length ? formatAttachmentsContextBlock(attachments) : "";
      const wireText = [context, text, block].filter(Boolean).join("\n\n");
      turn.delivery = connection.send(wireText, images ?? []);
      if (await turn.delivery === "steer") throw new Error("Agent 仍在处理上一轮消息。");
      turn.delivered = true;
    } catch (error) {
      if (this.active !== turn) return;
      if (this.slot) await this.retire(this.slot);
      this.finish(turn, { state: "failed", error: error instanceof Error ? error.message : "Agent 启动失败。" });
    }
  }

  private open(turn: ActiveTurn, resolved: ResolvedDailyCliLaunch): NativeConnection {
    const cwd = this.record.scratchCwd;
    if (!cwd || !isAbsolute(cwd)) throw new Error("日常 Chat 临时目录不可用。");
    const { model, effort } = this.record.binding.kind === "cli" ? this.record.binding : {};
    let ended!: () => void;
    let connecting = true;
    const slot: NativeConnection = {
      launch: resolved, closed: false, timeline: new ChatTimeline(), prompts: new PromptQueue(),
      waitForChildren: new Set(), ended: new Promise<void>((resolve) => { ended = resolve; }),
    };
    this.slot = turn.slot = slot;
    const emit: ActiveTurn["emit"] = (update) => {
      if (!slot.closed && this.active?.slot === slot) this.active.emit(update);
    };
    const sink: ChatSink = {
      timeline: slot.timeline,
      prompts: slot.prompts,
      changed: () => this.changed(slot),
      notice: (text) => {
        if (text) slot.timeline.upsert({ id: `notice:${randomUUID()}`, kind: "notice", text });
        this.changed(slot);
      },
      plan: (plan) => emit({ kind: "events", upsert: [], plan }),
      turnDiff: (turnDiff) => emit({ kind: "events", upsert: [], turnDiff }),
      model: (value) => emit({ kind: "model", model: value }),
      session: (id) => {
        if (!id || slot.closed) return;
        this.resume = id;
        emit({ kind: "native-session", nativeSessionId: id });
      },
      activity: () => this.changed(slot),
      turnActivity: (anchor, activity) => {
        slot.timeline.upsert({ id: `turn-activity:${anchor}`, kind: "notice", text: "", turnActivity: activity });
        this.changed(slot);
      },
      turnEnded: (outcome) => {
        const current = this.active;
        if (slot.closed || current?.slot !== slot) return;
        // The protocols finish publishing the last rows and clear prompts in the same frame.
        queueMicrotask(() => {
          this.changed(slot);
          if (outcome.kind === "completed") this.finish(current, { state: "completed" });
          else if (outcome.kind === "interrupted") this.finish(current, { state: "interrupted" });
          else this.finish(current, { state: "failed", error: outcome.message });
        });
      },
      ended: (reason) => {
        ended();
        this.changed(slot);
        const current = this.active;
        if (!connecting && !slot.closed && current?.slot === slot) {
          queueMicrotask(() => this.finish(current, !current.delivered && reason
            ? { state: "failed", error: reason }
            : { state: "interrupted" }));
        }
      },
    };
    try {
      slot.connection = this.connect({
        host: this.deps.host, local: true, cwd, executable: resolved.executable, env: resolved.env,
        ...(model ? { model } : {}), ...(effort && effort !== "auto" ? { effort } : {}),
        dailyPolicy: this.record.permission === "full" ? "full" : this.record.permission === "approve-each" ? "approve-each" : "read-only",
        ...(this.resume ? { resume: this.resume } : {}),
        process: {
          spawnLocal: (command, args, options) => {
            if (slot.closed) throw new Error("Agent 已关闭。");
            // Claude's SDK can merge its own environment with process.env. Reapply the masks here.
            const env = applyNativeCliSpawnEnv(this.provider, resolved, options.env ?? {});
            const child = this.deps.process?.spawnLocal
              ? this.deps.process.spawnLocal(command, args, { ...options, env })
              : spawn(command, [...args], { ...options, env });
            const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
            slot.waitForChildren.add(closed);
            void closed.then(() => slot.waitForChildren.delete(closed));
            return child;
          },
        },
      }, sink);
      if (slot.connection.ended) throw new Error("Agent 未能建立连接。");
    } catch (error) {
      ended();
      throw error;
    } finally {
      connecting = false;
    }
    return slot;
  }

  private changed(slot: NativeConnection): void {
    const rows = slot.timeline.takePatch();
    const turn = this.active;
    if (slot.closed || turn?.slot !== slot) return;
    if (rows) {
      // ACP session/load replays old rows via prepend. Daily already owns them in JSONL.
      const current = this.provider === "antigravity" ? rows.upsert : [...rows.prepend, ...rows.upsert];
      const upsert = current.filter((event) => event.kind !== "user");
      if (upsert.length || rows.remove.length) turn.emit({ kind: "events", upsert, remove: rows.remove });
    }
    const prompt = slot.prompts.current?.prompt;
    const count = slot.prompts.size;
    if (prompt?.id !== slot.shownPrompt || (prompt && (prompt.interaction?.revision !== slot.promptRevision || count !== slot.promptCount))) {
      slot.shownPrompt = prompt?.id;
      slot.promptRevision = prompt?.interaction?.revision;
      slot.promptCount = count;
      turn.emit({ kind: "prompt", prompt, ...(count > 1 ? { pendingPromptCount: count } : {}) });
    }
  }

  private finish(turn: ActiveTurn, outcome: DailyChatAdapterOutcome): void {
    if (this.active !== turn) return;
    if (turn.slot?.shownPrompt) {
      turn.slot.shownPrompt = undefined;
      turn.emit({ kind: "prompt" });
    }
    this.active = undefined;
    turn.resolve(turn.stopRequested ? { state: "stopped" } : outcome);
  }

  private retire(slot: NativeConnection): Promise<void> {
    slot.closed = true;
    slot.closing ??= (async () => {
      slot.connection?.close();
      if (!slot.connection?.ended) await slot.ended;
      await Promise.all(slot.waitForChildren);
      if (this.slot === slot) this.slot = undefined;
    })();
    return slot.closing;
  }
}

export class CodexDailyChatAdapter extends NativeDailyChatAdapter {
  constructor(record: DailyChatRecord, deps: NativeDailyChatAdapterDependencies) {
    super("codex", record, deps, deps.connect ?? ((launch, sink) => new CodexChat(launch, sink)));
  }
}
