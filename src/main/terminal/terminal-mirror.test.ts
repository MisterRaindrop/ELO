import { setImmediate as nextTurn } from "node:timers/promises";
import type { AuthorityScreen, OutputPauseState } from "./terminal-screen-source";
import { afterEach, describe, expect, it, vi } from "vitest";
import headless from "@xterm/headless";
import { HeadlessEmulator } from "../../daemon/emulation/headless-emulator";
import { snapshotText } from "./daemon-pty";
import type { TerminalChunk } from "../../shared/contracts";
import { mirrorScrollback, osc7Path, restoreCaptureTimeoutMs, restoreQueueLimitChars, TerminalDelivery, TerminalMirrors } from "./terminal-mirror";
import { modernUnicodeWidths } from "../../shared/unicode-widths";

const mirrorsToDispose: TerminalMirrors[] = [];

it.each([
  ["file:///C:/Users/A%20B/src/a%23b", "C:/Users/A B/src/a#b"],
  ["file://localhost/D:/repo", "D:/repo"],
  ["file://devbox/C:/src", "/C:/src"],
  ["file://devbox/srv/src", "/srv/src"],
  ["file:///C:/bad%00path", undefined],
])("decodes the terminal directory URI %s", (uri, path) => {
  expect(osc7Path(uri)).toBe(path);
});
afterEach(() => {
  for (const mirrors of mirrorsToDispose.splice(0)) mirrors.dispose();
  vi.unstubAllEnvs();
});

/** Draws chunks the way a view would: a reset clears the terminal first. */
async function draw(chunks: TerminalChunk[], columns = 40, rows = 5): Promise<string> {
  const terminal = new headless.Terminal({ cols: columns, rows, scrollback: 1000, allowProposedApi: true });
  for (const chunk of chunks) {
    await new Promise<void>((resolve) => terminal.write(chunk.reset ? "\x18\x1bc" + chunk.data : chunk.data, resolve));
  }
  const buffer = terminal.buffer.active;
  const lines: string[] = [];
  for (let row = 0; row < buffer.length; row += 1) lines.push(buffer.getLine(row)?.translateToString(true) ?? "");
  terminal.dispose();
  return lines.join("\n").replace(/\n+$/u, "");
}

function setup(columns = 40, rows = 5): TerminalMirrors {
  const mirrors = new TerminalMirrors();
  mirrorsToDispose.push(mirrors);
  mirrors.open("c1", columns, rows);
  return mirrors;
}

function setupRestore(setOutputPaused?: AuthorityScreen["setOutputPaused"]) {
  const mirrors = new TerminalMirrors();
  const captures: Array<{ cut: () => void; finish: (snapshot?: string) => void; fail: (error: Error) => void }> = [];
  const authority: AuthorityScreen = {
    setOutputPaused,
    captureViewport: (_layered, cut) => new Promise((resolve, reject) => {
      captures.push({ cut, fail: reject, finish: (snapshotAnsi) => resolve(snapshotAnsi === undefined ? undefined : {
        snapshot: {
          snapshotAnsi, scrollbackAnsi: "", rehydrateSequences: "", cwd: null, cols: 80, rows: 24,
          scrollbackLines: 0, modes: { alternateScreen: false, applicationCursor: false, bracketedPaste: false, mouseTracking: false },
        },
      }) });
    }),
    readScreenText: async () => undefined,
    getModes: async () => undefined,
    onShellEvent: () => () => undefined,
    readHistoryPage: vi.fn(),
  };
  const view = new TerminalDelivery("c1", mirrors, 80, 24, vi.fn(), authority);
  const subscriber: { output: "live" | { dirty: boolean }; outputSeq: number } = {
    output: setOutputPaused ? "live" : { dirty: true }, outputSeq: 0,
  };
  view.subscribers.set(1, subscriber);
  const live: string[] = [];
  const deliver = (chunk: TerminalChunk) => live.push(chunk.data);
  const sendRecovery = vi.fn(() => true);
  const goLive = vi.fn();
  const setProducerPaused = vi.fn();
  const restore = (redraw = true) => view.restoreSubscriber(subscriber, redraw, {
    current: () => true, flush: vi.fn(), deliver, sendRecovery, goLive, setProducerPaused,
  });
  const write = (data: string) => view.write({ connectionId: "c1", data }, authority, deliver);
  return { view, subscriber, captures, live, write, sendRecovery, goLive, setProducerPaused, restore };
}

describe("parked daemon output", () => {
  const idle = { streamSeq: 42, resizeGeneration: 0, cols: 80, rows: 24 };

  function park(pause: NonNullable<AuthorityScreen["setOutputPaused"]>) {
    const context = setupRestore(pause);
    const { view, subscriber, captures, sendRecovery, goLive, restore } = context;
    view.start();
    expect(view.park(subscriber)).toBe(true);
    const expectSnapshot = async (restoring = restore(false)) => {
      await nextTurn();
      expect(captures).toHaveLength(1);
      expect(goLive).not.toHaveBeenCalled();
      captures[0].cut();
      captures[0].finish("fresh");
      expect(await restoring).toBe(true);
      expect(sendRecovery).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reset: true, data: "fresh" }));
      expect(goLive).toHaveBeenCalledOnce();
      view.close();
    };
    return { ...context, expectSnapshot };
  }

  it("goes live without a capture, reset or producer pause after an unchanged round trip", async () => {
    const pause = vi.fn(async () => ({ ...idle }));
    const { view, subscriber, captures, goLive, sendRecovery, setProducerPaused, restore, write, live } = park(pause);
    await nextTurn();
    expect(await restore(false)).toBe(true);
    expect(pause.mock.calls).toEqual([[true], [false]]);
    expect(captures).toHaveLength(0);
    expect(setProducerPaused).not.toHaveBeenCalled();
    expect(sendRecovery).not.toHaveBeenCalled();
    expect(goLive).toHaveBeenCalledOnce();
    expect(subscriber.output).toBe("live");
    write("following");
    expect(live).toEqual(["following"]);
    view.close();
  });

  it.each([
    ["output", { ...idle, streamSeq: 43 }],
    ["resize back to the original grid", { ...idle, resizeGeneration: 2 }],
    ["different columns", { ...idle, cols: 81 }],
    ["different rows", { ...idle, rows: 25 }],
    ["missing resume state", undefined],
  ] as const)("captures after %s", async (_reason, resumed) => {
    const { expectSnapshot } = park(async (paused) => paused ? idle : resumed);
    await nextTurn();
    await expectSnapshot();
  });

  it.each([
    ["legacy reply", undefined],
    ["missing generation", { streamSeq: 42, cols: 80, rows: 24 }],
    ["unsafe sequence", { ...idle, streamSeq: Number.MAX_SAFE_INTEGER + 1 }],
    ["negative generation", { ...idle, resizeGeneration: -1 }],
    ["mismatched local grid", { ...idle, rows: 23 }],
  ] as const)("rejects matching but untrusted pause replies (%s)", async (_reason, result) => {
    const { expectSnapshot } = park(async () => result);
    await nextTurn();
    await expectSnapshot();
  });

  it.each([true, false])("captures if the pauseOutput=%s RPC rejects", async (failed) => {
    const pause = vi.fn(async (paused: boolean) => {
      if (paused === failed) throw new Error("unavailable");
      return idle;
    });
    const { expectSnapshot } = park(pause);
    await nextTurn();
    await expectSnapshot();
    expect(pause.mock.calls).toEqual([[true], [false]]);
  });

  it("does not wait for or reuse a late pause acknowledgement", async () => {
    let finish!: (value: OutputPauseState) => void;
    const pending = new Promise<OutputPauseState>((resolve) => { finish = resolve; });
    const { expectSnapshot, restore, captures } = park(async (paused) => paused ? pending : idle);
    const restoring = restore(false);
    expect(captures).toHaveLength(1);
    finish(idle);
    await expectSnapshot(restoring);
  });

  it.each(["write", "resize", "redraw"] as const)("rechecks a %s racing the resume acknowledgement", async (action) => {
    const { view, write, restore, expectSnapshot } = park(async () => idle);
    await nextTurn();
    const restoring = restore(false);
    if (action === "write") write("after resume");
    if (action === "resize") {
      view.resize(90, 24);
      view.resize(80, 24);
    }
    if (action === "redraw") expect(restore(true)).toBe(restoring);
    await expectSnapshot(restoring);
  });

  it("keeps bytes seen before the pause acknowledgement dirty", async () => {
    const { write, expectSnapshot } = park(async () => idle);
    write("before pause");
    await nextTurn();
    await expectSnapshot();
  });

  it("honors an explicit redraw even when the authority is unchanged", async () => {
    const { restore, expectSnapshot } = park(async () => idle);
    await nextTurn();
    await expectSnapshot(restore(true));
  });

  it("does not revive a terminal that exited during resume", async () => {
    const { view, restore, goLive, captures } = park(async () => idle);
    await nextTurn();
    const restoring = restore(false);
    view.exitPayload = "c1";
    expect(await restoring).toBe(false);
    expect(goLive).not.toHaveBeenCalled();
    expect(captures).toHaveLength(0);
    view.close();
  });

  it("cannot use a cancelled resume to revive a re-parked subscriber", async () => {
    const { view, subscriber, restore, goLive, expectSnapshot } = park(async () => idle);
    await nextTurn();
    const restoring = restore(false);
    view.park(subscriber);
    expect(await restoring).toBe(false);
    expect(goLive).not.toHaveBeenCalled();
    await expectSnapshot();
  });

  it("waits for another subscriber's cut and then takes its own snapshot", async () => {
    const { view, captures, restore, sendRecovery, goLive } = park(async () => idle);
    await nextTurn();
    const other = { output: { dirty: true }, outputSeq: 0 };
    view.subscribers.set(2, other);
    const first = view.restoreSubscriber(other, true, {
      current: () => true, flush: vi.fn(), deliver: vi.fn(), setProducerPaused: vi.fn(), sendRecovery, goLive,
    });
    const second = restore(false);
    expect(captures).toHaveLength(1);
    captures[0].cut();
    captures[0].finish("other");
    expect(await first).toBe(true);
    expect(captures).toHaveLength(2);
    captures[1].cut();
    captures[1].finish("ours");
    expect(await second).toBe(true);
    expect(sendRecovery).toHaveBeenCalledTimes(2);
    view.close();
  });
});

it("retries an overflowing restore cut while live subscribers keep seeing output in order", async () => {
  const { view, captures, live, write, sendRecovery, goLive, restore } = setupRestore();
  const restoring = restore();

  const large = "x".repeat(restoreQueueLimitChars);
  write("pre-cut");
  write(large);
  expect(live).toEqual(["pre-cut", large]);
  captures[0]!.cut();
  write(large);
  for (let i = 0; i < 4; i += 1) write("continuing while the RPC is pending");
  expect(live).toEqual(["pre-cut", large, large, ...Array(4).fill("continuing while the RPC is pending")]);
  expect(sendRecovery).not.toHaveBeenCalled();
  expect(captures).toHaveLength(1);

  captures[0]!.finish("obsolete snapshot");
  await vi.waitFor(() => expect(captures).toHaveLength(2));
  captures[1]!.cut();
  write("live after new cut");
  captures[1]!.finish("fresh snapshot");
  await expect(restoring).resolves.toBe(true);
  expect(sendRecovery).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ data: "fresh snapshot", reset: true }));
  expect(goLive).toHaveBeenCalledOnce();
  expect(live.at(-1)).toBe("live after new cut");
  view.close();
});

it("pauses each capture and restores the final bounded viewport under continuous overflow", async () => {
  const { view, subscriber, captures, live, write, sendRecovery, goLive, setProducerPaused, restore } = setupRestore();
  const restoring = restore();
  const chunk = "x".repeat(64 * 1024);
  const burst = Array<string>(restoreQueueLimitChars / chunk.length + 1).fill(chunk);
  const finalOffset = 3 * burst.length * chunk.length;
  for (let index = 0; index < 3; index += 1) {
    await vi.waitFor(() => expect(captures).toHaveLength(index + 1));
    expect(setProducerPaused).toHaveBeenLastCalledWith(true);
    captures[index]!.cut();
    for (const data of burst) write(data);
    captures[index]!.finish(`viewport ${index + 1}`);
  }
  await expect(restoring).resolves.toBe(true);
  expect(setProducerPaused.mock.calls).toEqual([[true], [false], [true], [false], [true], [false]]);
  expect(sendRecovery).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    reset: true, data: "viewport 3\x18\x1b[?2026l",
    outputSeq: finalOffset, outputGap: "restore-overflow",
  }));
  expect(goLive).toHaveBeenCalledOnce();
  expect(subscriber.output).toBe("live");
  expect(subscriber.outputSeq).toBe(finalOffset);
  write("resumed output");
  expect(live).toEqual([...burst, ...burst, ...burst, "resumed output"]);
  view.close();
});

it("resumes live delivery after a capture deadline, an undefined snapshot and a rejected capture", async () => {
  vi.useFakeTimers();
  const { view, subscriber, captures, write, sendRecovery, goLive, setProducerPaused, restore } = setupRestore();
  try {
    const restoring = restore();
    expect(setProducerPaused).toHaveBeenLastCalledWith(true);
    write("while parked");
    await vi.advanceTimersByTimeAsync(restoreCaptureTimeoutMs);
    expect(captures).toHaveLength(2);
    // A late cut and reply from the timed-out attempt must not commit to the current view.
    captures[0]!.cut();
    captures[0]!.finish("expired");
    captures[1]!.finish(undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(captures).toHaveLength(3);
    captures[2]!.fail(new Error("authority disconnected"));
    await expect(restoring).resolves.toBe(true);
    expect(sendRecovery).toHaveBeenCalledExactlyOnceWith({
      connectionId: "c1", data: "\x18\x1b[?2026l", outputSeq: "while parked".length,
      outputGap: "restore-failed",
    });
    expect(goLive).toHaveBeenCalledOnce();
    expect(subscriber.output).toBe("live");
    expect(subscriber.outputSeq).toBe("while parked".length);
    expect(setProducerPaused.mock.calls).toEqual([[true], [false], [true], [false], [true], [false]]);
  } finally {
    view.close();
    vi.useRealTimers();
  }
});

describe("terminal mirror snapshots", () => {
  it("restores and pages the retained history of a 20,000-line session at a stable output cut", async () => {
    const mirrors = setup();
    const lines = Array.from({ length: 20_000 }, (_, i) => `line ${i} 新🙂`);
    const output = lines.join("\r\n");
    // Save a non-home cursor and start an OSC 8 link that spans the cut.
    const modes = "\x1b[?1002h\x1b[?1006h\x1b[?2004h\x1b7\x1b]8;id=moshi;https://example.com\x1b\\link\x1b[";
    mirrors.write("c1", output + modes);
    vi.stubEnv("MOSHI_DISABLE_LAYERED_RESTORE", "1");
    const full = (await mirrors.snapshotChunk("c1"))!;
    expect(full.restoreLayer).toBe("full");
    expect(full.snapshotId).toBeUndefined();
    vi.stubEnv("MOSHI_DISABLE_LAYERED_RESTORE", undefined);

    const drawCut = mirrors.snapshotChunk("c1");
    const continued = "2Ccontinued\x1b]8;;\x1b\\\x1b8!";
    const nextSeq = mirrors.write("c1", continued);
    const snapshot = (await drawCut)!;
    expect(snapshot).toMatchObject({
      restoreLayer: "viewport", snapshotSize: { columns: 40, rows: 5 },
      snapshotId: expect.any(String), hasOlderHistory: true, outputSeq: output.length + modes.length,
    });
    expect(nextSeq).toBe(snapshot.outputSeq! + continued.length);
    expect(snapshot.outputSeq).toBe(full.outputSeq);
    expect(Buffer.byteLength(snapshot.data) * 10).toBeLessThan(Buffer.byteLength(full.data));
    expect(snapshot.data).toMatch(/\x1b\[$/u);
    expect(snapshot.data).toContain("\x1b]8;id=moshi;https://example.com");

    const view = new headless.Terminal({ cols: 40, rows: 5, scrollback: 1000, allowProposedApi: true });
    view.unicode.register(modernUnicodeWidths);
    view.unicode.activeVersion = modernUnicodeWidths.version;
    try {
      await new Promise<void>((done) => view.write("\x18\x1bc" + snapshot.data, done));
      const buffer = view.buffer.active;
      expect(buffer.type).toBe("normal");
      expect(buffer.length).toBe(350);
      expect(Array.from({ length: 349 }, (_, i) => buffer.getLine(i)?.translateToString(true))).toEqual(lines.slice(-350, -1));
      expect(view.modes.mouseTrackingMode).toBe("drag");
      expect(view.modes.bracketedPasteMode).toBe(true);
      expect(snapshot.data).toContain("\x1b[?1006h");
      await new Promise<void>((done) => view.write(continued, done));
      expect(buffer.getLine(349)?.translateToString(true)).toBe(lines.at(-1) + "!ink  continued");
    } finally {
      view.dispose();
    }

    const request = { connectionId: "c1", snapshotId: snapshot.snapshotId!, lines: 1000 };
    let page = mirrors.readHistoryPage(request);
    expect(mirrors.readHistoryPage({ ...request, lines: Number.MAX_SAFE_INTEGER }).lines).toHaveLength(5000);
    expect(mirrors.readHistoryPage({ ...request, lines: -2 }).lines).toHaveLength(1);
    expect(() => mirrors.readHistoryPage({ ...request, cursor: "elsewhere:10" })).toThrow("Invalid terminal history cursor");
    const pages = [page.lines];
    // Live scrollback has moved since the first page, even though this snapshot has not.
    mirrors.write("c1", ("after\r\n").repeat(1000));
    await mirrors.screenText("c1");
    while (page.nextCursor) {
      const previous = mirrors.readHistoryPage({ ...request, cursor: page.nextCursor });
      expect(previous.startLine + previous.lines.length).toBe(page.startLine);
      pages.unshift(previous.lines);
      page = previous;
    }
    expect(page).toMatchObject({ startLine: 0, nextCursor: null, done: true });
    expect(pages.flat()).toEqual(lines.slice(20_000 - mirrorScrollback - 5, -350));

    const originalPage = mirrors.readHistoryPage(request);
    const second = (await mirrors.snapshotChunk("c1"))!;
    expect(second.snapshotId).not.toBe(snapshot.snapshotId);
    expect(mirrors.readHistoryPage({ ...request, snapshotId: second.snapshotId! }).lines).not.toEqual(originalPage.lines);
    expect(mirrors.readHistoryPage(request)).toEqual(originalPage);
    expect(mirrors.readHistoryPage({ ...request, cursor: originalPage.nextCursor! }).lines).toHaveLength(1000);
    expect(mirrors.readHistoryPage({ ...request, connectionId: "another" }).staleSnapshot).toBe(true);
    mirrors.close("c1");
    expect(mirrors.readHistoryPage(request).staleSnapshot).toBe(true);
    expect(mirrors.readHistoryPage({ ...request, snapshotId: second.snapshotId! }).staleSnapshot).toBe(true);
  });

  it("keeps three screenfuls on a tall viewport, along with recent command marks", async () => {
    const mirrors = setup(40, 140);
    mirrors.write("c1", "row\r\n".repeat(450) + "\x1b]133;A\x07$ test\r\n\x1b]133;C\x07answer\r\n\x1b]133;D;0\x07");
    const snapshot = (await mirrors.snapshotChunk("c1"))!;
    expect(snapshot.restoreLayer).toBe("viewport");
    expect(snapshot.snapshotCommandMarks).toEqual([
      { line: -3, mark: "A" }, { line: -2, mark: "C" }, { line: -1, mark: "D" },
    ]);
    const replayed = await draw([snapshot], 40, 140);
    expect(replayed.split("\n")).toHaveLength(419);
    expect(mirrors.readHistoryPage({ connectionId: "c1", snapshotId: snapshot.snapshotId!, lines: 1000 }))
      .toMatchObject({ lines: Array<string>(33).fill("row"), done: true });
  });

  it("falls back for small buffers and alternate screens and expires history on reset and close", async () => {
    const mirrors = setup();
    mirrors.write("c1", "row\r\n".repeat(349));
    expect(await mirrors.snapshotChunk("c1")).toMatchObject({ restoreLayer: "full" });
    mirrors.write("c1", "last\r\n");
    const snapshot = (await mirrors.snapshotChunk("c1"))!;
    const request = { connectionId: "c1", snapshotId: snapshot.snapshotId!, lines: 1000 };
    expect(mirrors.readHistoryPage(request).lines).toEqual(["row"]);
    mirrors.write("c1", "\x1b[?1049hEDITOR");
    const alternate = (await mirrors.snapshotChunk("c1"))!;
    expect(alternate).toMatchObject({ restoreLayer: "full", data: expect.stringContaining("EDITOR") });
    expect(alternate.snapshotId).toBeUndefined();
    mirrors.write("c1", "\x1b[?1049l");
    for (const clear of [() => mirrors.write("c1", "\x1b[3J"), () => mirrors.write("c1", "\x1bc"), () => mirrors.close("c1")]) {
      mirrors.write("c1", "row\r\n".repeat(350));
      const next = (await mirrors.snapshotChunk("c1"))!;
      expect(next.snapshotId).not.toBe(snapshot.snapshotId);
      clear();
      await mirrors.screenText("c1");
      expect(mirrors.readHistoryPage({ ...request, snapshotId: next.snapshotId! }).staleSnapshot).toBe(true);
    }
  });

  it("bounds retained snapshots across connections", async () => {
    const mirrors = setup();
    const ids = Array.from({ length: 33 }, (_, i) => `term-${i}`);
    for (const connectionId of ids) {
      mirrors.open(connectionId, 40, 5);
      mirrors.write(connectionId, "history\r\n".repeat(350));
    }
    const snapshots = await Promise.all(ids.map((id) => mirrors.snapshotChunk(id)));
    const [oldest, next] = snapshots;
    expect(mirrors.readHistoryPage({ connectionId: ids[0], snapshotId: oldest!.snapshotId!, lines: 1 }).staleSnapshot).toBe(true);
    expect(mirrors.readHistoryPage({ connectionId: ids[1], snapshotId: next!.snapshotId!, lines: 1 }).lines).toEqual(["history"]);
  });

  it("evicts the oldest wide history snapshot when the byte budget is exceeded", async () => {
    const mirrors = setup();
    const columns = 1_024;
    const requests = [];
    for (const connectionId of ["oldest", "second", "third", "newest"]) {
      const line = connectionId.padEnd(columns, "x");
      mirrors.open(connectionId, columns, 5);
      // Each snapshot retains 4,100 wide lines, so the fourth crosses 32 MiB.
      mirrors.write(connectionId, (line + "\r\n").repeat(4_449));
      const snapshot = (await mirrors.snapshotChunk(connectionId))!;
      expect(snapshot.restoreLayer).toBe("viewport");
      requests.push({ connectionId, snapshotId: snapshot.snapshotId!, lines: 1 });
      expect(mirrors.readHistoryPage(requests.at(-1)!).lines).toEqual([line]);
    }
    const [oldest, ...retained] = requests;
    expect(mirrors.readHistoryPage(oldest).staleSnapshot).toBe(true);
    for (const request of retained) {
      expect(mirrors.readHistoryPage(request).lines).toEqual([request.connectionId.padEnd(columns, "x")]);
    }
  });

  it("disposes OSC 133 markers beyond the mirror cap and on RIS", async () => {
    const mirrors = setup();
    mirrors.write("c1", "\x1b]133;A\x07first prompt\r\n");
    const oldest = (await mirrors.atCurrentOutput("c1", ({ marks }) => marks[0].marker))!;
    mirrors.write("c1", "\x1b]133;A\x07new prompt\r\n".repeat(2_100));
    const retained = (await mirrors.atCurrentOutput("c1", ({ marks }) => marks.map(({ marker }) => marker)))!;
    expect(retained.length).toBeLessThanOrEqual(2_000);
    expect(retained.at(-1)?.isDisposed).toBe(false);
    expect(oldest.isDisposed).toBe(true);
    mirrors.write("c1", "\x1bc");
    expect(await mirrors.atCurrentOutput("c1", ({ marks }) => marks)).toEqual([]);
    expect(retained.every((marker) => marker.isDisposed)).toBe(true);
  });

  it("replays a daemon reset arriving during restore on its source grid, then parses live bytes on the pane grid", async () => {
    const mirrors = new TerminalMirrors();
    const delivery = new TerminalDelivery("c1", mirrors, 132, 43, vi.fn());
    const viewer = { output: { dirty: true }, outputSeq: 0 };
    delivery.subscribers.set(1, viewer);
    const delivered: TerminalChunk[] = [];
    const deliver = (chunk: TerminalChunk) => { delivered.push(chunk); };
    const write = (chunk: TerminalChunk) => delivery.write(chunk, undefined, deliver);
    const source = new HeadlessEmulator({ cols: 120, rows: 40 });
    try {
      write({ connectionId: "c1", data: "stale frame\x1b]0;unfinished title" });
      delivered.length = 0;
      const snapshots: TerminalChunk[] = [];
      const restoring = delivery.restoreSubscriber(viewer, true, {
        current: () => true, flush: vi.fn(), goLive: vi.fn(), setProducerPaused: vi.fn(), deliver,
        sendRecovery: (chunk) => { snapshots.push(chunk); return true; },
      });

      const wide = "中".repeat(50) + "abcdefghij".repeat(2);
      source.writeSync("\x1b[?2026h\x1b[?1049h" + wide + "wrapped\x1b[3;131");
      const reset: TerminalChunk = {
        connectionId: "c1",
        data: snapshotText(source.getSnapshot()),
        reset: true,
        snapshotSize: { columns: 120, rows: 40 },
      };
      const live = { connectionId: "c1", data: "HX\x1b[?2026l" };
      write(reset);
      const duringFrame = mirrors.snapshotChunk("c1");
      write(live);
      expect(await restoring).toBe(true);
      expect((await duringFrame)?.data.startsWith("\x1b[?2026h")).toBe(true);
      expect(snapshots[0]).toMatchObject({ reset: true, snapshotSize: { columns: 132, rows: 43 } });
      expect(delivered).toEqual([expect.objectContaining(reset), expect.objectContaining(live)]);
      expect((await mirrors.snapshotChunk("c1"))?.snapshotSize).toEqual({ columns: 132, rows: 43 });
      expect((await mirrors.screenText("c1"))?.split("\n")).toEqual([wide, "wrapped", " ".repeat(130) + "X"]);
    } finally {
      source.dispose();
      mirrors.dispose();
    }
  });

  it("brings back a full-screen program's screen and the shell under it", async () => {
    const mirrors = setup();
    mirrors.write("c1", "$ vim\r\n");
    mirrors.write("c1", "\x1b[?1049h\x1b[2J\x1b[HEDITOR TOP\x1b[5;1H-- INSERT --");
    const view = new headless.Terminal({ cols: 40, rows: 5, allowProposedApi: true });
    const snapshot = (await mirrors.snapshotChunk("c1"))!;
    await new Promise<void>((resolve) => view.write(snapshot.data, resolve));
    expect(view.buffer.active.type).toBe("alternate");
    expect(view.buffer.active.getLine(0)?.translateToString(true)).toBe("EDITOR TOP");
    expect(view.buffer.active.getLine(4)?.translateToString(true)).toBe("-- INSERT --");
    expect(view.buffer.normal.getLine(0)?.translateToString(true)).toBe("$ vim");
    view.dispose();
  });

  it("redraws emoji at the width the view gives them, so text after them stays in its column", async () => {
    const mirrors = setup();
    // tmux gives ✅ two cells and puts X over the b in column 4.
    mirrors.write("c1", "\u2705ab\x1b[1;4HX");
    const view = new headless.Terminal({ cols: 40, rows: 5, allowProposedApi: true });
    view.unicode.register(modernUnicodeWidths);
    view.unicode.activeVersion = modernUnicodeWidths.version;
    const snapshot = (await mirrors.snapshotChunk("c1"))!;
    await new Promise<void>((resolve) => view.write(snapshot.data, resolve));
    expect(view.buffer.active.getLine(0)?.translateToString(true)).toBe("\u2705aX");
    view.dispose();
  });

  it("clips every alternate-screen row after a queued split resize and replays the current grid", async () => {
    const mirrors = setup();
    const row = (index: number, text: string) => `\x1b[${index};1H${text}`;
    mirrors.resize("c1", 42, 4);
    const wide = Array.from({ length: 4 }, (_, index) => row(index + 1, `old ${index}`.padEnd(42, "X")));
    mirrors.write("c1", "\x1b[?1049h" + wide.join(""));
    mirrors.resize("c1", 15, 4);
    const narrow = Array.from({ length: 4 }, (_, index) => row(index + 1, `新${index + 1}short`.padEnd(14, " ")));
    mirrors.write("c1", narrow.join(""));
    const snapshot = (await mirrors.snapshotChunk("c1"))!;
    expect(snapshot.snapshotSize).toEqual({ columns: 15, rows: 4 });
    expect((await draw([snapshot], 15, 4)).split("\n").map((line) => line.trimEnd()))
      .toEqual(["新1short", "新2short", "新3short", "新4short"]);
  });

  it("replays the first desktop and daemon snapshots after a settled 42-column WAIT screen shrinks to 15", async () => {
    const mirrors = new TerminalMirrors();
    mirrors.open("c1", 42, 4);
    const daemon = new HeadlessEmulator({ cols: 42, rows: 4 });
    const live = new headless.Terminal({ cols: 42, rows: 4, allowProposedApi: true });
    live.unicode.register(modernUnicodeWidths);
    live.unicode.activeVersion = modernUnicodeWidths.version;
    const row = (n: number, value: string) => `\x1b[${n};1H${value}`;
    const expected = [1, 2, 3, 4].map((n) => `${n} 已完成`);
    const old = "\x1b[?1049h\x1b[?25l" + [1, 2, 3, 4].map((n) => row(n, (`WAIT ${n} ` + "WAIT ".repeat(9)).slice(0, 42))).join("");
    const updated = expected.map((value, i) => row(i + 1, value + " ".repeat(7))).join("");
    try {
      mirrors.write("c1", old);
      await mirrors.snapshot("c1");
      await daemon.write(old);
      await new Promise<void>((done) => live.write(old, done));
      live.resize(15, 4);
      daemon.resize(15, 4);
      mirrors.resize("c1", 15, 4);
      mirrors.write("c1", updated);
      const desktop = await mirrors.snapshotChunk("c1");
      await daemon.write(updated);
      const attached = daemon.getSnapshot();
      await new Promise<void>((done) => live.write(updated, done));
      const direct = expected.map((_, row) => live.buffer.active.getLine(row)?.translateToString(true, 0, live.cols).trimEnd());
      expect(direct).toEqual(expected);
      expect.soft(desktop?.snapshotSize).toEqual({ columns: 15, rows: 4 });
      expect.soft((await draw([desktop!], 15, 4)).split("\n").map((value) => value.trimEnd())).toEqual(direct);
      expect({ cols: attached.cols, rows: attached.rows }).toEqual({ cols: 15, rows: 4 });
      expect((await draw([{ connectionId: "c1", reset: true, data: snapshotText(attached) }], 15, 4))
        .split("\n").map((value) => value.trimEnd())).toEqual(direct);
    } finally {
      live.dispose();
      daemon.dispose();
      mirrors.close("c1");
    }
  });

  it.each(["\x1b", "\x1b[", "\x1b[2"])("finishes an erase split at %j across a parked snapshot", async (partial) => {
    const mirrors = setup();
    mirrors.write("c1", "旧字样 previous tokens\r" + partial);
    const restored = mirrors.snapshotChunk("c1");
    const continuation = "\x1b[2K".slice(partial.length) + "新";
    mirrors.write("c1", continuation);
    expect(await draw([(await restored)!, { connectionId: "c1", data: continuation }])).toBe("新");
  });

  it.each(["🙂", "𠀀"])("keeps both UTF-16 halves when %s crosses the snapshot", async (character) => {
    const mirrors = setup();
    mirrors.write("c1", "A" + character[0]);
    const restored = mirrors.snapshotChunk("c1");
    const continuation = character[1] + "Z";
    mirrors.write("c1", continuation);
    expect(await draw([(await restored)!, { connectionId: "c1", data: continuation }])).toBe("A" + character + "Z");
  });

  it("reads the screen and the paste mode for readers with no view up", async () => {
    const mirrors = setup();
    mirrors.write("c1", "hello\r\n\x1b[?2004h$ ");
    expect(await mirrors.screenText("c1")).toMatch(/^hello\n\$ ?$/u);
    expect(await mirrors.bracketedPasteMode("c1")).toBe(true);
    expect(await mirrors.screenText("missing")).toBeUndefined();
  });

  it("a closed connection keeps no mirror", async () => {
    const mirrors = setup();
    mirrors.close("c1");
    expect(await mirrors.snapshotChunk("c1")).toBeUndefined();
  });
});

describe("mouse reports after a redraw from the mirror", () => {
  type MouseReport = { channel: "data" | "binary"; report: string };
  type XtermCore = { _core: { coreMouseService: { triggerMouseEvent(event: object): boolean } } };

  const write = (terminal: InstanceType<typeof headless.Terminal>, data: string): Promise<void> =>
    new Promise((resolve) => terminal.write(data, resolve));

  /**
   * What one wheel notch up over column 11, row 3 sends, and on which channel: xterm sends
   * SGR reports through onData and legacy (X10-encoded) ones through onBinary.
   */
  function wheelUp(terminal: InstanceType<typeof headless.Terminal>): MouseReport[] {
    const sent: MouseReport[] = [];
    const data = terminal.onData((report) => sent.push({ channel: "data", report }));
    const binary = terminal.onBinary((report) => sent.push({ channel: "binary", report }));
    (terminal as unknown as XtermCore)._core.coreMouseService.triggerMouseEvent({ col: 10, row: 2, x: 0, y: 0, button: 4, action: 0 });
    data.dispose();
    binary.dispose();
    return sent;
  }

  /** A view that drew `program` live, then was redrawn from the mirror after missing output. */
  async function redrawnView(program: string): Promise<{ before: MouseReport[]; view: InstanceType<typeof headless.Terminal> }> {
    const mirrors = setup();
    const view = new headless.Terminal({ cols: 40, rows: 5, allowProposedApi: true });
    mirrors.write("c1", program);
    await write(view, program);
    const before = wheelUp(view);
    mirrors.write("c1", "\x1b[2;1Hprinted while hidden");
    const snapshot = (await mirrors.snapshotChunk("c1"))!;
    // TerminalView's handling of a reset chunk.
    view.reset();
    await write(view, snapshot.data);
    return { before, view };
  }

  it("keeps tmux's SGR wheel reports on the data channel after the redraw", async () => {
    // tmux with `mouse on` asks the outer terminal for button tracking with SGR encoding.
    const { before, view } = await redrawnView("$ tmux attach\r\n\x1b[?1049h\x1b[?1000h\x1b[?1002h\x1b[?1006hstatus");
    expect(before).toEqual([{ channel: "data", report: "\x1b[<64;11;3M" }]);
    expect(view.modes.mouseTrackingMode).toBe("drag");
    expect(wheelUp(view)).toEqual([{ channel: "data", report: "\x1b[<64;11;3M" }]);
    view.dispose();
  });

  it("keeps SGR pixel reports after the redraw", async () => {
    const { view } = await redrawnView("\x1b[?1003h\x1b[?1016h");
    expect(wheelUp(view)).toEqual([{ channel: "data", report: expect.stringMatching(/^\x1b\[<64;\d+;\d+M$/u) }]);
    view.dispose();
  });

  it("keeps an encoding armed while tracking is off, for the program to turn tracking back on", async () => {
    const { view } = await redrawnView("\x1b[?1006h");
    expect(view.modes.mouseTrackingMode).toBe("none");
    await write(view, "\x1b[?1000h");
    expect(wheelUp(view)).toEqual([{ channel: "data", report: "\x1b[<64;11;3M" }]);
    view.dispose();
  });

  it("keeps the other modes that decide what keys, a paste and focus send", async () => {
    const { view } = await redrawnView("\x1b[?1h\x1b=\x1b[?2004h\x1b[?1004h");
    expect(view.modes).toMatchObject({
      applicationCursorKeysMode: true, applicationKeypadMode: true, bracketedPasteMode: true, sendFocusMode: true,
    });
    view.dispose();
  });

  it("leaves a program that asked for legacy reports with legacy reports", async () => {
    const { before, view } = await redrawnView("\x1b[?1000h");
    expect(before).toEqual([{ channel: "binary", report: "\x1b[M`+#" }]);
    expect(wheelUp(view)).toEqual(before);
    view.dispose();
  });
});

describe("what shells tell through their output", () => {
  it("reads the directory, each command's end with its exit code, and the bell", async () => {
    const mirrors = setup();
    const events: unknown[] = [];
    mirrors.onShellEvent((event) => events.push(event));
    mirrors.write("c1", "\x1b]7;file://box/srv/my%20app\x07\x1b]133;A\x07$ ");
    mirrors.write("c1", "\x1b]133;C\x07output\r\n\x1b]133;D;2\x07\x1b]133;A\x07$ ");
    mirrors.write("c1", "\x07\x1b]0;title with bell end\x07");
    await mirrors.screenText("c1");
    expect(events).toEqual([
      { connectionId: "c1", kind: "cwd", path: "/srv/my app" },
      { connectionId: "c1", kind: "command-start" },
      { connectionId: "c1", kind: "command-end", exitCode: 2, durationMs: expect.any(Number) },
      { connectionId: "c1", kind: "bell" },
    ]);
  });

  it("takes an end mark without a start (bash before 4.4, the first prompt) as no command", async () => {
    const mirrors = setup();
    const events: unknown[] = [];
    mirrors.onShellEvent((event) => events.push(event));
    mirrors.write("c1", "\x1b]133;D;0\x07\x1b]133;A\x07");
    await mirrors.screenText("c1");
    expect(events).toEqual([]);
  });
});
