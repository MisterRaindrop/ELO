// Every way a message B can meet an earlier turn A's end, as one table: what is sent, whether Moshi
// continues by itself (at most once per cut, never after the user stepped in), what stays offered
// (also after a later message C is refused), and that a restart continues nothing that finished.
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostRecord } from "../../shared/contracts";
import type { ChatImage, ChatRecovery } from "../../shared/structured-chat";
import type { RemoteCommandRunner } from "../remote";
import { CHAT_CONTINUE_TEXT } from "./chat-recovery";
import type { ChatConnection, ChatSink, ChatTurnOutcome, ConnectionLaunch } from "./connection";
import { StructuredChatService } from "./structured-chat-service";
import { StructuredChatStore } from "./structured-chat-store";

const BOX = { id: "box", displayName: "Box", address: "10.0.0.2", sshPort: 22, username: "dev" } as HostRecord;

class FakeConnection implements ChatConnection {
  ended = false;
  readonly sent: string[] = [];
  onSend?: (text: string) => void | "steer" | Promise<void | "steer">;
  constructor(readonly launch: ConnectionLaunch, readonly sink: ChatSink) { sink.activity("idle"); }
  async send(text: string, _images: readonly ChatImage[]): Promise<void | "steer"> {
    this.sent.push(text);
    this.sink.activity("working");
    return await this.onSend?.(text);
  }
  async interrupt(): Promise<void> {}
  close(): void { this.ended = true; this.sink.ended(undefined); }
  kill(): void {}
  end(outcome: ChatTurnOutcome): void {
    this.sink.turnEnded?.(outcome);
    this.sink.activity("idle");
  }
}

type Kind = "new turn" | "steer";
type Fate = "accepted" | "refused" | "send fails" | "persistence fails";
type Ending = "usage limit" | "failure" | "completion";
type Point = "before B's send resolves" | "after it resolves, before persistence" | "after persistence";
interface Row { kind: Kind; fate: Fate; ending: Ending; point: Point }

const kinds: Kind[] = ["new turn", "steer"];
const fates: Fate[] = ["accepted", "refused", "send fails", "persistence fails"];
const endings: Ending[] = ["usage limit", "failure", "completion"];
const points: Point[] = ["before B's send resolves", "after it resolves, before persistence", "after persistence"];
const rows: Row[] = kinds.flatMap((kind) => fates.flatMap((fate) => endings.flatMap((ending) => points.map((point) => ({ kind, fate, ending, point })))));

/** What should happen, from the rule: a turn of B's own after A picks A's cut up; a cut that came while B was on its way and B never ran means the user stepped in. */
function expected(row: Row): { sent: string[]; continues: boolean; offer: undefined | { kind: ChatRecovery["kind"]; timed: boolean } } {
  const reached = row.fate !== "persistence fails";
  const accepted = row.fate === "accepted";
  const pickedUp = accepted && row.kind === "new turn";
  const steppedIn = !accepted && row.point === "before B's send resolves";
  const cut = row.ending !== "completion" && !pickedUp;
  const continues = cut && row.ending === "usage limit" && !steppedIn;
  const offer = !cut || continues ? undefined : row.ending === "failure" ? { kind: "failed" as const, timed: false } : { kind: "usage_limit" as const, timed: false };
  return { sent: ["A", ...(reached ? ["B"] : []), ...(continues ? [CHAT_CONTINUE_TEXT] : [])], continues, offer };
}

const directories: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

const realSetTimeout = globalThis.setTimeout;

/** Lets real disk writes and the fake clock's due work run until `done` holds (or a while passes). */
async function until(done: () => boolean, tries = 200): Promise<void> {
  for (let attempt = 0; attempt < tries && !done(); attempt += 1) {
    await vi.advanceTimersByTimeAsync(0);
    await new Promise((resolve) => setImmediate(resolve));
    if (!done() && attempt >= 10) await new Promise((resolve) => realSetTimeout(resolve, 10));
  }
}

async function settle(store: StructuredChatStore): Promise<void> {
  for (let round = 0; round < 5; round += 1) {
    await until(() => false, 3);
    await store.list();
  }
}

describe("a message B meets an earlier turn A's end", () => {
  it.each(rows)("B: $kind, $fate; A ends with $ending, $point", async (row) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const dataDirectory = await mkdtemp(join(tmpdir(), "moshi-chat-table-"));
    directories.push(dataDirectory);
    const store = new StructuredChatStore({ dataDirectory });
    const connections: FakeConnection[] = [];
    const records: RemoteCommandRunner = { run: async () => ({ stdout: JSON.stringify({ available: false, reason: "no record" }), stderr: "", exitCode: 0 }) };
    const make = () => new StructuredChatService({
      store, host: async (id) => (id === BOX.id ? BOX : undefined), isLocal: () => false, records,
      localEnvironment: async () => ({}), findExecutable: async () => undefined,
      connect: (_agent, launch, sink) => { const connection = new FakeConnection(launch, sink); connections.push(connection); return connection; },
      patchIntervalMs: 1, recovery: () => ({ resumeWorkOnRestart: true, autoContinueAfterUsageLimit: true }),
    });
    const chats = make();
    const { chat } = await chats.create({ hostId: "box", directory: "/srv/app", agent: "codex", prompt: "A" });
    await settle(store);
    const connection = connections[0];
    const internal = () => (chats as unknown as { chats: Map<string, { recovery?: ChatRecovery }> }).chats.get(chat.id)!;

    // Writes can be held, and the next one made to fail.
    let hold = false;
    let held = 0;
    let releaseWrites!: () => void;
    let writesGate = new Promise<void>((resolve) => { releaseWrites = resolve; });
    let failNext = false;
    const update = store.update.bind(store);
    vi.spyOn(store, "update").mockImplementation(async (...args) => {
      if (hold) {
        held += 1;
        await writesGate;
      }
      if (failNext) {
        failNext = false;
        throw new Error("磁盘已满");
      }
      return update(...args);
    });
    const holdWrites = () => { hold = true; held = 0; writesGate = new Promise<void>((resolve) => { releaseWrites = resolve; }); };
    const letWritesGo = () => { hold = false; releaseWrites(); };

    // B's send waits for the test, then is taken as asked.
    let resolveSend!: () => void;
    const sendGate = new Promise<void>((resolve) => { resolveSend = resolve; });
    connection.onSend = (text) => text !== "B" ? undefined : sendGate.then(() => {
      if (row.fate === "refused") throw new Error("Agent 拒绝了这条消息");
      if (row.fate === "send fails") throw new Error("连接断了");
      return row.kind === "steer" ? "steer" as const : undefined;
    });
    const endA = () => connection.end(row.ending === "usage limit" ? { kind: "usage_limit", message: "limit", resetsAt: Date.now() }
      : row.ending === "failure" ? { kind: "failed", message: "boom" } : { kind: "completed" });

    let settledB = false;
    const sendB = () => chats.send({ chatId: chat.id, text: "B" }).then(() => undefined, (error: unknown) => error).finally(() => { settledB = true; });

    if (row.fate === "persistence fails") {
      if (row.point === "before B's send resolves") {
        holdWrites();
        failNext = true;
        const b = sendB();
        await until(() => held > 0);
        endA();
        letWritesGo();
        expect(await b).toBeInstanceOf(Error);
      } else {
        failNext = true;
        expect(await sendB()).toBeInstanceOf(Error);
        endA();
      }
    } else {
      const b = sendB();
      await until(() => connection.sent.includes("B"));
      if (row.point === "before B's send resolves") {
        endA();
        resolveSend();
        await b;
      } else if (row.point === "after it resolves, before persistence") {
        holdWrites();
        resolveSend();
        await until(() => settledB || held > 0);
        endA();
        letWritesGo();
        await b;
      } else {
        resolveSend();
        await b;
        endA();
      }
    }

    // The cut's continue would fall due a minute after the reset.
    const want = expected(row);
    await settle(store);
    if (want.continues) await until(() => internal().recovery?.continueAt !== undefined, 200);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    await until(() => connection.sent.includes(CHAT_CONTINUE_TEXT), want.continues ? 200 : 10);
    await settle(store);

    expect(connection.sent).toEqual(want.sent);
    const recovery = internal().recovery;
    expect(recovery ? { kind: recovery.kind, timed: recovery.continueAt !== undefined } : undefined).toEqual(want.offer);
    if (want.offer?.kind === "failed") expect(recovery?.action).toBe("retry");

    // A later message C the Agent refuses changes nothing of that: no stale cut comes back.
    connection.onSend = (text) => {
      if (text === "C") throw new Error("积压太多");
    };
    expect(await chats.send({ chatId: chat.id, text: "C" }).catch((error: unknown) => error)).toBeInstanceOf(Error);
    const afterC = internal().recovery;
    expect(afterC ? { kind: afterC.kind, timed: afterC.continueAt !== undefined } : undefined).toEqual(want.offer);

    // Every turn still running finishes; then a restart continues nothing.
    const running = (row.fate === "accepted" && row.kind === "new turn" ? 1 : 0) + (want.continues ? 1 : 0);
    for (let turn = 0; turn < running; turn += 1) connection.end({ kind: "completed" });
    await settle(store);
    expect((await store.get(chat.id))?.turn).toBeUndefined();
    await chats.closeAll(0);
    expect(await make().resumeAfterRestart()).toBe(0);
    expect(connections).toHaveLength(1);
  });

  it("covers every combination", () => {
    expect(rows).toHaveLength(72);
  });
});

// Three messages: A ends while B is still being sent, and the user sends C before B settles.
type Third = "refused" | "mark fails" | "accepted";
interface ThreeRow { kind: Kind; third: Third; ending: Exclude<Ending, "completion"> }
const thirds: Third[] = ["refused", "mark fails", "accepted"];
const threeRows: ThreeRow[] = kinds.flatMap((kind) => thirds.flatMap((third) => (["usage limit", "failure"] as const).map((ending) => ({ kind, third, ending }))));

/** B's own turn, or C's, picks A's cut up; otherwise C's refusal (or failed mark) means the user stepped in. */
function expectedThree(row: ThreeRow): { sent: string[]; offer: undefined | { kind: ChatRecovery["kind"]; timed: boolean } } {
  const pickedUp = row.kind === "new turn" || row.third === "accepted";
  return {
    sent: ["A", "B", ...(row.third === "mark fails" ? [] : ["C"])],
    offer: pickedUp ? undefined : { kind: row.ending === "failure" ? "failed" : "usage_limit", timed: false },
  };
}

describe("A ends while B is being sent, and the user sends C", () => {
  it.each(threeRows)("B: $kind; C $third; A ends with $ending", async (row) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const dataDirectory = await mkdtemp(join(tmpdir(), "moshi-chat-table3-"));
    directories.push(dataDirectory);
    const store = new StructuredChatStore({ dataDirectory });
    const connections: FakeConnection[] = [];
    const records: RemoteCommandRunner = { run: async () => ({ stdout: JSON.stringify({ available: false, reason: "no record" }), stderr: "", exitCode: 0 }) };
    const make = () => new StructuredChatService({
      store, host: async (id) => (id === BOX.id ? BOX : undefined), isLocal: () => false, records,
      localEnvironment: async () => ({}), findExecutable: async () => undefined,
      connect: (_agent, launch, sink) => { const connection = new FakeConnection(launch, sink); connections.push(connection); return connection; },
      patchIntervalMs: 1, recovery: () => ({ resumeWorkOnRestart: true, autoContinueAfterUsageLimit: true }),
    });
    const chats = make();
    const { chat } = await chats.create({ hostId: "box", directory: "/srv/app", agent: "codex", prompt: "A" });
    await settle(store);
    const connection = connections[0];
    const internal = () => (chats as unknown as { chats: Map<string, { recovery?: ChatRecovery }> }).chats.get(chat.id)!;
    let failNext = false;
    const update = store.update.bind(store);
    vi.spyOn(store, "update").mockImplementation(async (...args) => {
      if (failNext) {
        failNext = false;
        throw new Error("磁盘已满");
      }
      return update(...args);
    });
    let resolveB!: () => void;
    const gateB = new Promise<void>((resolve) => { resolveB = resolve; });
    connection.onSend = (text) => {
      if (text === "B") return gateB.then(() => (row.kind === "steer" ? "steer" as const : undefined));
      if (text === "C" && row.third === "refused") throw new Error("积压太多");
      return undefined;
    };

    const b = chats.send({ chatId: chat.id, text: "B" }).catch((error: unknown) => error);
    await until(() => connection.sent.includes("B"));
    connection.end(row.ending === "usage limit" ? { kind: "usage_limit", message: "limit", resetsAt: Date.now() } : { kind: "failed", message: "boom" });
    if (row.third === "mark fails") failNext = true;
    const c = await chats.send({ chatId: chat.id, text: "C" }).catch((error: unknown) => error);
    expect(c instanceof Error).toBe(row.third !== "accepted");
    resolveB();
    expect(await b).toBeUndefined();

    await settle(store);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    await until(() => connection.sent.includes(CHAT_CONTINUE_TEXT), 40);
    await settle(store);

    const want = expectedThree(row);
    // Never an automatic continue once the user stepped in.
    expect(connection.sent).toEqual(want.sent);
    const recovery = internal().recovery;
    expect(recovery ? { kind: recovery.kind, timed: recovery.continueAt !== undefined } : undefined).toEqual(want.offer);

    const running = (row.kind === "new turn" ? 1 : 0) + (row.third === "accepted" ? 1 : 0);
    for (let turn = 0; turn < running; turn += 1) connection.end({ kind: "completed" });
    await settle(store);
    expect((await store.get(chat.id))?.turn).toBeUndefined();
    await chats.closeAll(0);
    expect(await make().resumeAfterRestart()).toBe(0);
    expect(connections).toHaveLength(1);
  });

  it("covers every combination", () => {
    expect(threeRows).toHaveLength(12);
  });
});
