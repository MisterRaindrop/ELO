import { describe, expect, it, vi } from "vitest";
import headless from "@xterm/headless";
import { HeadlessEmulator } from "../../daemon/emulation/headless-emulator";
import type { TerminalSnapshot } from "../../daemon/protocol/terminal-snapshot";
import type { TerminalChunk } from "../../shared/contracts";
import { DAEMON_LOST_EXIT_CODE, daemonViewSizing, isTerminalProtocolReply, openDaemonPty, snapshotText, type DaemonPtyClient } from "./daemon-pty";
import { DaemonBackend } from "../sessions/DaemonBackend";
import { TerminalManager } from "./TerminalManager";
import { screenAttachmentObserver } from "./terminal-screen-source";
import type { PtyLike, PtySnapshotMetadata } from "./types";

function snapshot(overrides: Partial<TerminalSnapshot> = {}): TerminalSnapshot {
  return {
    snapshotAnsi: "$ echo hi\r\nhi\r\n$ ", scrollbackAnsi: "old\r\n", rehydrateSequences: "\x1b[?2004h",
    cwd: "/srv", modes: { bracketedPaste: true, mouseTracking: false, applicationCursor: false, alternateScreen: false },
    cols: 100, rows: 30, scrollbackLines: 1, ...overrides,
  };
}

type Handlers = Parameters<DaemonPtyClient["attach"]>[1];

class FakeDaemon {
  handlers: Handlers[] = [];
  detached = 0;
  readonly notifications: Array<[string, unknown]> = [];
  readonly requests: Array<[string, unknown]> = [];
  snapshots = [snapshot(), snapshot({ snapshotAnsi: "fresh", scrollbackAnsi: "", rehydrateSequences: "" })];
  /** False stands in for a daemon from before binary writes, which said nothing about them. */
  binaryWrites = true;
  client: DaemonPtyClient = {
    supportsBinaryWrite: () => this.binaryWrites,
    attach: (async (_id: string, handlers: Handlers) => {
      this.handlers.push(handlers);
      const shot = this.snapshots.shift() ?? snapshot();
      return { info: {} as never, snapshot: shot, detach: async () => { this.detached += 1; } };
    }) as DaemonPtyClient["attach"],
    notify: ((type: string, payload: unknown) => {
      this.notifications.push([type, payload]);
      return true;
    }) as DaemonPtyClient["notify"],
    request: (async (type: string, payload: unknown) => {
      this.requests.push([type, payload]);
      return { resized: true };
    }) as DaemonPtyClient["request"],
  };
  get live(): Handlers {
    return this.handlers.at(-1)!;
  }
}

function collect(pty: PtyLike) {
  const seen = { data: [] as { data: string; snapshot?: PtySnapshotMetadata }[], exits: [] as unknown[] };
  pty.onData((data, snapshot) => seen.data.push({ data, ...(snapshot ? { snapshot } : {}) }));
  pty.onExit((event) => seen.exits.push(event));
  return seen;
}

describe("daemon PTY adapter", () => {
  it("composes a snapshot as history, modes, frame, then a partial escape", () => {
    expect(snapshotText(snapshot({ pendingEscapeTailAnsi: "\x1b[" }))).toBe("old\r\n\x1b[?2004h$ echo hi\r\nhi\r\n$ \x1b[");
  });

  it("resizes to the viewer, draws the snapshot first, then live output, and writes back as notifications", async () => {
    const daemon = new FakeDaemon();
    const pty = await openDaemonPty(daemon.client, "d0000000001", 120, 40);
    expect(daemon.requests).toEqual([["resize", { id: "d0000000001", cols: 120, rows: 40 }]]);
    const seen = collect(pty);
    const legacyListener = vi.fn();
    pty.onData(legacyListener);
    daemon.live.onData("more");
    expect(seen.data).toEqual([
      { data: snapshotText(snapshot()), snapshot: { reset: true, snapshotSize: { columns: 100, rows: 30 }, synchronizedOutputMode: false } },
      { data: "more" },
    ]);
    expect(legacyListener).toHaveBeenCalledExactlyOnceWith("more");
    pty.write("ls\r");
    pty.resize(90, 20);
    expect(daemon.notifications).toEqual([
      ["write", { id: "d0000000001", data: "ls\r" }],
      ["resize", { id: "d0000000001", cols: 90, rows: 20 }],
    ]);
  });

  it("preserves unknown adopted status for both immediate and late exit listeners", async () => {
    const daemon = new FakeDaemon();
    const pty = await openDaemonPty(daemon.client, "adopted", 80, 24);
    const seen = collect(pty);
    daemon.live.onExit?.(0, null, true);
    const event = { exitCode: 0, reason: "process-exit", exitStatusUnknown: true };
    expect(seen.exits).toEqual([event]);
    const late = vi.fn();
    pty.onExit(late);
    await vi.waitFor(() => expect(late).toHaveBeenCalledWith(event));
  });

  it("acknowledges one paste slice at a time and holds another view's submit key behind it", async () => {
    const daemon = new FakeDaemon();
    const first = await openDaemonPty(daemon.client, "d0000000001", 80, 24);
    const other = await openDaemonPty(daemon.client, "d0000000001", 80, 24);
    const writes: string[] = [];
    const confirmations: ((value: { written: boolean }) => void)[] = [];
    daemon.client.request = (async (_type: string, payload: { data: string }) => {
      writes.push(payload.data);
      return new Promise<{ written: boolean }>((resolve) => confirmations.push(resolve));
    }) as DaemonPtyClient["request"];
    const paste = "\x1b[200~" + "x".repeat(64 * 1024 - 7) + "😀\x1b[201~";
    first.write(paste);
    other.write("\r");
    expect(writes).toEqual([paste.slice(0, -8)]);
    confirmations[0]({ written: false });
    await vi.waitFor(() => expect(writes).toEqual([writes[0], writes[0]]));
    confirmations[1]({ written: true });
    await vi.waitFor(() => expect(writes).toHaveLength(3));
    expect(writes.slice(1).join("")).toBe(paste);
    expect(daemon.notifications).toEqual([]);
    confirmations[2]({ written: true });
    await vi.waitFor(() => expect(writes.at(-1)).toBe("\r"));
    confirmations[3]({ written: true });
    first.kill();
    other.kill();
  });

  it("keeps paste slices ahead of another view's Enter across restore PID publication", async () => {
    const daemon = new FakeDaemon();
    const pending = { id: "work", lineageId: "restore", generation: 2, pid: 0 };
    const published = { ...pending, pid: 1002 };
    let pin = pending;
    daemon.client.terminalIdentity = () => pin;
    const attach = daemon.client.attach;
    daemon.client.attach = async (...args) => ({ ...await attach(...args), identity: pin });
    // The first view has entered sizing, but its attach has not returned yet.
    const opening = openDaemonPty(daemon.client, pin.id, 80, 24);
    pin = published;
    const [first, second] = await Promise.all([opening, openDaemonPty(daemon.client, pin.id, 80, 24)]);

    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const writes: string[] = [];
    const requests = vi.spyOn(daemon.client, "request").mockImplementation(async (_type, payload) => {
      writes.push((payload as { data: string }).data);
      if (writes.length === 1) await blocked;
      return { written: true };
    });
    const chunks = ["x".repeat(65536), "y".repeat(1024)];
    first.write(chunks.join(""));
    second.write("\r");
    expect(writes).toEqual([chunks[0]]);
    expect(daemon.notifications).toEqual([]);
    release();
    await vi.waitFor(() => expect(writes).toEqual([...chunks, "\r"]));
    expect(requests.mock.calls.map((call) => call[2])).toEqual([published, published, published]);
    first.kill();
    second.kill();
  });

  it("does not merge distinct published PIDs through a pending restore pin", async () => {
    const sizing = daemonViewSizing(new FakeDaemon().client);
    const open = (pid: number) => sizing.open("work", { cols: 80, rows: 24 },
      { id: "work", lineageId: "restore", generation: 2, pid });
    const views = [open(0), open(1002), open(0), open(1003)];
    await Promise.all(views.map(({ settled }) => settled));
    const [pending, published, late, other] = views.map(({ view }) => view.input);
    expect(pending).toBe(published);
    expect(late).toBe(published);
    expect(late.identity?.pid).toBe(1002);
    expect(other).not.toBe(published);
    for (const { view } of views) sizing.close(view);
  });

  it("does not retry an unknown write outcome or submit a partial paste", async () => {
    const daemon = new FakeDaemon();
    const pty = await openDaemonPty(daemon.client, "d0000000001", 80, 24);
    const seen = collect(pty);
    const request = vi.spyOn(daemon.client, "request").mockRejectedValue(new Error("lost reply"));
    pty.write("中".repeat(256 * 1024));
    pty.write("\r");
    await vi.waitFor(() => expect(seen.exits).toHaveLength(1));
    expect(seen.data.at(-1)?.data).toContain("input was interrupted");
    expect(request).toHaveBeenCalledOnce();
    expect(daemon.notifications).toEqual([]);
  });

  it("blocks submit in every attached view after overflow, even once the accepted paste drains", async () => {
    const daemon = new FakeDaemon();
    const id = "d0000000001";
    const first = await openDaemonPty(daemon.client, id, 80, 24);
    const other = await openDaemonPty(daemon.client, id, 80, 24);
    const writes: string[] = [];
    const request = daemon.client.request;
    daemon.client.request = (async (_type: string, payload: { data: string }) => {
      writes.push(payload.data);
      return { written: true, flushed: true };
    }) as DaemonPtyClient["request"];
    const paste = "a".repeat(16 * 1024 * 1024);
    first.write(paste);
    expect(() => first.write("b".repeat(2 * 1024 * 1024))).toThrow("queue is full");
    expect(() => other.write("\r")).toThrow("interrupted");
    await new Promise((resolve) => setImmediate(resolve));
    expect(() => first.write("\n")).toThrow("interrupted");
    first.kill();
    expect(daemonViewSizing(daemon.client).hasPendingInput(id)).toBe(true);
    expect(() => other.write("run\r")).toThrow("interrupted");
    expect(writes.join("") === paste).toBe(true);
    expect(daemon.notifications).toEqual([]);
    other.kill();
    expect(daemonViewSizing(daemon.client).hasPendingInput(id)).toBe(false);
    daemon.client.request = request;
    const reconnected = await openDaemonPty(daemon.client, id, 80, 24);
    reconnected.write("\x03");
    expect(daemon.notifications).toEqual([["write", { id, data: "\x03" }]]);
    reconnected.kill();
  });

  it("keeps a sibling view from submitting after a lost write reply or rejected notification", async () => {
    for (const data of ["a", "a".repeat(4_096)]) {
      const daemon = new FakeDaemon();
      const first = await openDaemonPty(daemon.client, "d0000000001", 80, 24);
      const other = await openDaemonPty(daemon.client, "d0000000001", 80, 24);
      vi.spyOn(daemon.client, "request").mockRejectedValue(new Error("reply lost"));
      vi.spyOn(daemon.client, "notify").mockReturnValueOnce(false);
      first.write(data);
      await new Promise((resolve) => setImmediate(resolve));
      expect(() => other.write("\r")).toThrow("interrupted");
      expect(daemon.notifications).toEqual([]);
      other.kill();
    }
  });

  it("stops after an accepted write whose PTY flush timed out", async () => {
    const daemon = new FakeDaemon();
    const pty = await openDaemonPty(daemon.client, "d0000000001", 80, 24);
    const seen = collect(pty);
    const request = vi.spyOn(daemon.client, "request").mockResolvedValue({
      written: true, accepted: true, flushed: false, acceptedThrough: 65536, writtenThrough: 32768,
    });
    pty.write("x".repeat(256 * 1024));
    pty.write("\r");
    await vi.waitFor(() => expect(seen.exits).toHaveLength(1));
    expect(request).toHaveBeenCalledExactlyOnceWith("write", expect.objectContaining({ waitForWrite: true }));
    expect(daemon.notifications).toEqual([]);
  });

  it("replaces what a reused view still shows with the snapshot: the dead program's alternate screen goes", async () => {
    // The view in front when the daemon died keeps its xterm and attaches again on a new
    // connection: it is still in the old program's alternate screen, under the reconnect notices.
    const view = new headless.Terminal({ cols: 100, rows: 30, scrollback: 100, allowProposedApi: true });
    const write = (data: string): Promise<void> => new Promise((resolve) => view.write(data, resolve));
    await write("$ top\r\n\x1b[?1049h\x1b[2J\x1b[HSTALE TOP FRAME\r\n\r\n[Terminal session ended]\r\n\r\n[Reconnecting…]\r\n");
    const daemon = new FakeDaemon();
    const pty = await openDaemonPty(daemon.client, "d0000000001", 100, 30);
    const seen = collect(pty);
    for (const { data, snapshot } of seen.data) await write(snapshot?.reset ? "\x18\x1bc" + data : data);
    const lines: string[] = [];
    for (let row = 0; row < view.buffer.active.length; row += 1) lines.push(view.buffer.active.getLine(row)?.translateToString(true) ?? "");
    expect(view.buffer.active.type).toBe("normal");
    expect(lines.join("\n")).not.toContain("STALE TOP FRAME");
    expect(lines.map((line) => line.trimEnd()).filter(Boolean)).toEqual(["old", "$ echo hi", "hi", "$"]);
    view.dispose();
  });

  it("only detaches on kill: the terminal keeps running in the daemon", async () => {
    const daemon = new FakeDaemon();
    const pty = await openDaemonPty(daemon.client, "d0000000001", 80, 24);
    const seen = collect(pty);
    pty.kill();
    await new Promise((resolve) => setImmediate(resolve));
    expect(daemon.detached).toBe(1);
    expect(daemon.requests.map(([type]) => type)).not.toContain("kill");
    pty.write("x");
    expect(daemon.notifications).toEqual([]);
    expect(seen.exits).toEqual([]);
  });

  it("reports the shell's exit and a lost daemon as an exit", async () => {
    const daemon = new FakeDaemon();
    const pty = await openDaemonPty(daemon.client, "d0000000001", 80, 24);
    const seen = collect(pty);
    daemon.live.onExit?.(0, null);
    expect(seen.exits).toEqual([{ exitCode: 0, reason: "process-exit" }]);
    const other = await openDaemonPty(new FakeDaemon().client, "d0000000002", 80, 24);
    const lost = new FakeDaemon();
    const third = await openDaemonPty(lost.client, "d0000000003", 80, 24);
    const lostSeen = collect(third);
    lost.live.onDisconnect?.();
    expect(lostSeen.exits).toEqual([{ exitCode: DAEMON_LOST_EXIT_CODE, reason: "daemon-disconnected" }]);
    other.kill();
  });

  it("an exit before anyone listened still reaches a later listener", async () => {
    const daemon = new FakeDaemon();
    const pty = await openDaemonPty(daemon.client, "d0000000001", 80, 24);
    daemon.live.onExit?.(1, 15);
    const listener = vi.fn();
    pty.onExit(listener);
    await Promise.resolve();
    expect(listener).toHaveBeenCalledWith({ exitCode: 1, signal: 15, reason: "process-exit" });
  });

  it("redraws from a fresh snapshot after output was dropped", async () => {
    const daemon = new FakeDaemon();
    const delegated = daemon.client.attach;
    const observers: unknown[] = [];
    daemon.client.attach = (...args) => {
      observers.push(screenAttachmentObserver.getStore());
      return delegated(...args);
    };
    const observer = vi.fn();
    const source = new HeadlessEmulator({ cols: 120, rows: 40 });
    source.writeSync("\x1b[?2026hfresh\x1b[");
    daemon.snapshots[1] = source.getSnapshot();
    source.dispose();
    const pty = await screenAttachmentObserver.run(observer, () => openDaemonPty(daemon.client, "d0000000001", 80, 24));
    const seen = collect(pty);
    screenAttachmentObserver.run(vi.fn(), () => daemon.live.onGap?.());
    await vi.waitFor(() => expect(seen.data).toHaveLength(2));
    expect(observers).toEqual([observer, observer]);
    expect(seen.data[1]).toEqual({
      data: expect.stringMatching(/^\x1b\[\?2026h.*fresh.*\x1b\[$/u),
      snapshot: { reset: true, snapshotSize: { columns: 120, rows: 40 }, synchronizedOutputMode: true },
    });
    daemon.live.onData("2Kupdated\x1b[?2026l");
    expect(seen.data[2]).toEqual({ data: "2Kupdated\x1b[?2026l" });
    expect(daemon.detached).toBe(1);
    expect(daemon.handlers).toHaveLength(2);
  });
});

describe("daemon terminal sizing across views", () => {
  const local = { id: "local", address: "127.0.0.1", username: "me" } as never;
  const sizes = (daemon: FakeDaemon) => [
    ...daemon.requests.filter(([type]) => type === "resize").map(([, payload]) => ["open", payload]),
    ...daemon.notifications.filter(([type]) => type === "resize").map(([, payload]) => ["resize", payload]),
  ];

  it("reports a phone paste to the desktop backend until its last slice drains, even during detach", async () => {
    const daemon = new FakeDaemon();
    const backend = new DaemonBackend(daemon.client as never, { localUser: "me" });
    const id = "d0000000001";
    const desktop = await openDaemonPty(daemon.client, id, 80, 24);
    const phone = await openDaemonPty(daemon.client, id, 80, 24);
    let acknowledge!: () => void;
    const writes = vi.spyOn(daemon.client, "request").mockResolvedValueOnce({ written: true })
      .mockReturnValueOnce(new Promise((resolve) => { acknowledge = () => resolve({ written: true }); }));
    expect(backend.hasPendingInput(local, id)).toBe(false);
    phone.write("x".repeat(64 * 1024 + 1));
    expect(backend.hasPendingInput(local, id)).toBe(true);
    expect(backend.hasPendingInput(local, "d0000000002")).toBe(false);
    await vi.waitFor(() => expect(writes).toHaveBeenCalledTimes(2));
    phone.kill();
    expect(daemon.detached).toBe(0);
    expect(backend.hasPendingInput(local, id)).toBe(true);
    acknowledge();
    await vi.waitFor(() => expect(daemon.detached).toBe(1));
    expect(backend.hasPendingInput(local, id)).toBe(false);
    desktop.kill();
  });

  it("does not cache a refused resize and retries only the latest size until accepted", async () => {
    const daemon = new FakeDaemon();
    const id = "d0000000001";
    const pty = await openDaemonPty(daemon.client, id, 80, 24);
    const notify = vi.spyOn(daemon.client, "notify").mockReturnValue(false);
    vi.useFakeTimers();
    try {
      pty.resize(90, 30);
      pty.resize(90, 30);
      expect(notify).toHaveBeenCalledTimes(2);
      pty.resize(100, 40);
      notify.mockReturnValue(true);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(notify).toHaveBeenCalledTimes(4);
      expect(notify).toHaveBeenLastCalledWith("resize", { id, cols: 100, rows: 40 });
      pty.resize(100, 40);
      expect(notify).toHaveBeenCalledTimes(4);
      notify.mockReturnValue(false);
      pty.resize(91, 32);
      pty.kill();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(notify).toHaveBeenCalledTimes(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it("recovers a stale view only after the resize is accepted", async () => {
    const daemon = new FakeDaemon();
    const id = "d0000000001";
    const desktop = await openDaemonPty(daemon.client, id, 120, 40);
    const phone = await openDaemonPty(daemon.client, id, 50, 25);
    const seen = collect(desktop);
    vi.spyOn(daemon.client, "notify").mockReturnValueOnce(false);
    desktop.resize(120, 40);
    await Promise.resolve();
    expect(daemon.detached).toEqual(0);
    expect(seen.data).toHaveLength(1);
    desktop.resize(120, 40);
    await vi.waitFor(() => expect(seen.data).toHaveLength(2));
    expect(daemon.notifications).toEqual([["resize", { id, cols: 120, rows: 40 }]]);
    desktop.kill();
    phone.kill();
  });

  it("lets the desktop view in front of a focused window size the terminal; the phone stands aside", async () => {
    const daemon = new FakeDaemon();
    const backend = new DaemonBackend(daemon.client as never, { localUser: "me" });
    const id = "d0000000001";
    const desktop = await openDaemonPty(daemon.client, id, 120, 40);
    desktop.setViewKey("desktop-1");
    // The window has the focus: TmuxClientSizing claims through the backend.
    expect(await backend.setClientSize(local, "desktop-1", true)).toBe(true);
    expect(await backend.setClientSize(local, "nobody", true)).toBe(false);

    // The phone opens and resizes: its size never reaches the terminal while the desktop claims.
    const phone = await openDaemonPty(daemon.client, id, 50, 30);
    phone.setViewKey("phone-1");
    phone.resize(48, 28);
    expect(sizes(daemon)).toEqual([["open", { id, cols: 120, rows: 40 }]]);
    desktop.resize(100, 40);
    expect(daemon.notifications.at(-1)).toEqual(["resize", { id, cols: 100, rows: 40 }]);

    // The window loses the focus: the latest view (the desktop's own resize) still applies...
    expect(await backend.setClientSize(local, "desktop-1", false)).toBe(true);
    expect(daemon.notifications.at(-1)).toEqual(["resize", { id, cols: 100, rows: 40 }]);
    // ...until the phone resizes again; claiming takes the terminal back to the desktop's size.
    phone.resize(46, 28);
    expect(daemon.notifications.at(-1)).toEqual(["resize", { id, cols: 46, rows: 28 }]);
    await backend.setClientSize(local, "desktop-1", true);
    expect(daemon.notifications.at(-1)).toEqual(["resize", { id, cols: 100, rows: 40 }]);

    // The desktop closes its view: the phone's size applies.
    desktop.kill();
    expect(daemon.notifications.at(-1)).toEqual(["resize", { id, cols: 46, rows: 28 }]);
    await backend.forgetClient(local, "desktop-1");
    phone.kill();
  });

  it("lets real user input on the phone take sizing from a claimed desktop view and resyncs stale snapshots, while ignoring protocol replies", async () => {
    const daemon = new FakeDaemon();
    const backend = new DaemonBackend(daemon.client as never, { localUser: "me" });
    const id = "d0000000001";
    daemon.snapshots = [
      snapshot({ cols: 140, rows: 40, snapshotAnsi: "desktop-140" }),
      snapshot({ cols: 140, rows: 40, snapshotAnsi: "desktop-140-to-phone" }),
      snapshot({ cols: 56, rows: 32, snapshotAnsi: "phone-56-resynced" }),
      snapshot({ cols: 140, rows: 40, snapshotAnsi: "desktop-140-resynced" }),
    ];
    const desktop = await openDaemonPty(daemon.client, id, 140, 40);
    desktop.setViewKey("desktop-1");
    expect(await backend.setClientSize(local, "desktop-1", true)).toBe(true);

    const phone = await openDaemonPty(daemon.client, id, 56, 32);
    const phoneSeen = collect(phone);
    expect(phoneSeen.data).toHaveLength(1);

    // Automatic Ghostty/xterm protocol replies must not steal sizing from a focused desktop window.
    expect(isTerminalProtocolReply("\x1b[?62;22c")).toBe(true);
    expect(isTerminalProtocolReply("\x1b]11;rgb:0000/0000/0000\x07")).toBe(true);
    expect(isTerminalProtocolReply("\x1b[12;34R")).toBe(true);
    expect(isTerminalProtocolReply("\x1b[0n")).toBe(true);
    expect(isTerminalProtocolReply("\x1b[I")).toBe(true);
    expect(isTerminalProtocolReply("\x1b[R")).toBe(false);
    expect(isTerminalProtocolReply("\x1b[B")).toBe(false);
    expect(isTerminalProtocolReply("y\r")).toBe(false);

    phone.write("\x1b[?62;22c");
    expect(daemon.notifications).toEqual([["write", { id, data: "\x1b[?62;22c" }]]);

    // Real user input (e.g. Down arrow in AGY's approval menu) resizes BEFORE writing and resyncs the stale phone view.
    phone.write("\x1b[B");
    expect(daemon.requests.at(-1)).toEqual(["resize", { id, cols: 56, rows: 32 }]);
    expect(daemon.notifications).toHaveLength(1);
    await vi.waitFor(() => expect(daemon.notifications.at(-1)).toEqual(["write", { id, data: "\x1b[B" }]));
    expect(phoneSeen.data).toHaveLength(2);
    expect(phoneSeen.data[1]).toMatchObject({
      data: expect.stringContaining("phone-56-resynced"),
      snapshot: { reset: true, snapshotSize: { columns: 56, rows: 32 } },
    });

    // Desktop regains sizing when refocused or typed into.
    const desktopSeen = collect(desktop);
    expect(await backend.setClientSize(local, "desktop-1", true)).toBe(true);
    expect(daemon.notifications.at(-1)).toEqual(["resize", { id, cols: 140, rows: 40 }]);
    await vi.waitFor(() => expect(desktopSeen.data.some((entry) => entry.data.includes("desktop-140-resynced"))).toBe(true));

    desktop.kill();
    phone.kill();
  });

  it("flushes queued menu input only after the resize ack and the phone's new snapshot", async () => {
    const daemon = new FakeDaemon();
    const backend = new DaemonBackend(daemon.client as never, { localUser: "me" });
    const id = "d0000000001";
    const desktop = await openDaemonPty(daemon.client, id, 120, 40);
    desktop.setViewKey("desktop");
    await backend.setClientSize(local, "desktop", true);
    const phone = await openDaemonPty(daemon.client, id, 50, 25);
    const seen = collect(phone);

    let acknowledgeResize!: () => void;
    const resizeAck = new Promise<void>((resolve) => { acknowledgeResize = resolve; });
    const request = daemon.client.request;
    vi.spyOn(daemon.client, "request").mockImplementationOnce(async (type, payload) => {
      const result = await request(type, payload);
      await resizeAck;
      return result;
    });
    let attachPhone!: () => void;
    const attachReady = new Promise<void>((resolve) => { attachPhone = resolve; });
    const attach = daemon.client.attach;
    daemon.snapshots = [snapshot({ snapshotAnsi: "phone menu", cols: 50, rows: 25 })];
    vi.spyOn(daemon.client, "attach").mockImplementationOnce(async (...args) => {
      await attachReady;
      return attach(...args);
    });
    const notify = daemon.client.notify;
    vi.spyOn(daemon.client, "notify").mockImplementation((type, payload) => {
      if (type === "write") daemon.live.onData(`\x1b[2A\x1b[2Kchosen ${payload.data}`);
      return notify(type, payload);
    });

    phone.write("1");
    phone.write("\r");
    expect(daemon.requests.at(-1)).toEqual(["resize", { id, cols: 50, rows: 25 }]);
    expect(daemon.detached).toBe(0);
    expect(daemon.notifications).toEqual([]);

    acknowledgeResize();
    await vi.waitFor(() => expect(daemon.detached).toBe(1));
    expect(daemon.notifications).toEqual([]);
    attachPhone();
    await vi.waitFor(() => expect(seen.data).toHaveLength(4));
    expect(seen.data.slice(1)).toEqual([
      { data: expect.stringContaining("phone menu"), snapshot: { reset: true, snapshotSize: { columns: 50, rows: 25 }, synchronizedOutputMode: false } },
      { data: "\x1b[2A\x1b[2Kchosen 1" },
      { data: "\x1b[2A\x1b[2Kchosen \r" },
    ]);
    expect(daemon.notifications).toEqual([["write", { id, data: "1" }], ["write", { id, data: "\r" }]]);
    desktop.kill();
    phone.kill();
  });

  it("drains accepted writes before detaching if the phone closes during a delayed resize ack", async () => {
    const daemon = new FakeDaemon();
    const backend = new DaemonBackend(daemon.client as never, { localUser: "me" });
    const id = "d0000000001";
    const desktop = await openDaemonPty(daemon.client, id, 120, 40);
    desktop.setViewKey("desktop");
    await backend.setClientSize(local, "desktop", true);
    const phone = await openDaemonPty(daemon.client, id, 50, 25);

    let acknowledgeResize!: () => void;
    const resizeAck = new Promise<void>((resolve) => { acknowledgeResize = resolve; });
    const request = daemon.client.request;
    vi.spyOn(daemon.client, "request").mockImplementationOnce(async (type, payload) => {
      const result = await request(type, payload);
      await resizeAck;
      return result;
    });

    phone.write("1");
    phone.write("\r");
    phone.kill();
    expect(daemon.detached).toBe(0);
    expect(daemon.notifications).toEqual([]);

    acknowledgeResize();
    await vi.waitFor(() => expect(daemon.notifications.filter(([type]) => type === "write")).toEqual([
      ["write", { id, data: "1" }],
      ["write", { id, data: "\r" }],
    ]));
    await vi.waitFor(() => expect(daemon.detached).toBe(2)); // phone detach + desktop size-recovery resync
    desktop.kill();
  });
});

describe("binary input to a daemon terminal", () => {
  /** X10 wheel reports at column 121 (its column byte 0x99) and at column 11 (all ASCII). */
  const wide = Buffer.from([0x1b, 0x5b, 0x4d, 0x60, 0x99, 0x23]);
  const narrow = Buffer.from([0x1b, 0x5b, 0x4d, 0x60, 0x2b, 0x23]);

  /** What the daemon writes to the program: a daemon from before binary writes UTF-8 encodes every write. */
  function programBytes(daemon: FakeDaemon): Buffer {
    return Buffer.concat(daemon.notifications.filter(([type]) => type === "write").map(([, payload]) => {
      const { data, binary } = payload as { data: string; binary?: boolean };
      return Buffer.from(data, binary && daemon.binaryWrites ? "latin1" : "utf8");
    }));
  }

  it("reaches a daemon that takes binary writes byte for byte", async () => {
    const daemon = new FakeDaemon();
    const pty = await openDaemonPty(daemon.client, "d0000000001", 130, 40);
    pty.write(wide);
    pty.write("é");
    expect(programBytes(daemon)).toEqual(Buffer.concat([wide, Buffer.from("é")]));
  });

  it("reaches an older daemon only as reports UTF-8 leaves alone, never altered", async () => {
    const daemon = new FakeDaemon();
    daemon.binaryWrites = false;
    const pty = await openDaemonPty(daemon.client, "d0000000001", 130, 40);
    pty.write(wide);
    pty.write(narrow);
    pty.write("é");
    expect(programBytes(daemon)).toEqual(Buffer.concat([narrow, Buffer.from("é")]));
  });
});

describe("TerminalManager with daemon sessions", () => {
  const target = (provider: "moshi" | "tmux") => ({
    host: { id: "local", address: "127.0.0.1", sshPort: 22, username: "me", authKind: "ssh-agent" as const, preferredTransport: "ssh" as const },
    session: { id: "s1", provider, remoteSessionId: "work", tmuxPane: "work" },
  });

  it("streams the full 16 MiB paste with its bracket markers and submit in order", async () => {
    const daemon = new FakeDaemon();
    const manager = new TerminalManager({
      openDaemon: (_target, cols, rows) => openDaemonPty(daemon.client, "d0000000001", cols, rows),
      resolveTarget: () => target("moshi"),
    });
    const { connectionId } = await manager.open({ hostId: "local", sessionId: "s1", columns: 80, rows: 24 });
    const paste = "\x1b[200~" + "x".repeat(16 * 1024 * 1024) + "\x1b[201~";
    const writes: string[] = [];
    daemon.client.request = (async (_type: string, payload: { data: string }) => {
      writes.push(payload.data);
      return { written: true, flushed: true };
    }) as DaemonPtyClient["request"];
    manager.write(connectionId, paste);
    manager.write(connectionId, "\r");
    expect(writes).toHaveLength(1);
    await vi.waitFor(() => expect(writes.at(-1)).toBe("\r"));
    expect(writes.every((chunk) => chunk.length <= 64 * 1024)).toBe(true);
    expect(writes.join("") === paste + "\r").toBe(true);
    expect(daemon.notifications).toEqual([]);
    manager.closeAll();
  });

  it("opens a moshi session through the daemon, without ssh credentials or a tmux client", async () => {
    const daemon = new FakeDaemon();
    const spawn = vi.fn();
    const resolveEnvironment = vi.fn(async () => ({}));
    const openDaemon = vi.fn(async (_target: unknown, columns: number, rows: number) => openDaemonPty(daemon.client, "d0000000001", columns, rows));
    const manager = new TerminalManager({ spawn, resolveEnvironment, openDaemon, noteTmuxClients: true, createConnectionId: () => "c1", resolveTarget: () => target("moshi") });
    const chunks: TerminalChunk[] = [];
    manager.onData((chunk) => chunks.push(chunk));
    const opened = await manager.open({ hostId: "local", sessionId: "s1", columns: 132, rows: 43 });
    expect(opened).toEqual({ connectionId: "c1", transport: "daemon" });
    expect(manager.transportOf("c1")).toBe("daemon");
    expect(spawn).not.toHaveBeenCalled();
    expect(resolveEnvironment).not.toHaveBeenCalled();
    expect(openDaemon).toHaveBeenCalledWith(target("moshi"), 132, 43);
    daemon.live.onData("first");
    daemon.live.onData(" second");
    expect(chunks).toEqual([]);
    manager.ready("c1");
    expect(chunks).toEqual([
      { connectionId: "c1", data: snapshotText(snapshot()), reset: true, snapshotSize: { columns: 100, rows: 30 }, synchronizedOutputMode: false },
      { connectionId: "c1", data: "first second" },
    ]);
    manager.write("c1", "echo hi\r");
    expect(daemon.notifications).toContainEqual(["write", { id: "d0000000001", data: "echo hi\r" }]);
    manager.close("c1");
    await new Promise((resolve) => setImmediate(resolve));
    expect(daemon.detached).toBe(1);
  });

  it("keeps a complete resync snapshot larger than the pending live output limit before ready", async () => {
    const daemon = new FakeDaemon();
    const newest = snapshot({ cols: 120, rows: 40, scrollbackAnsi: "中".repeat(270_000) });
    daemon.snapshots[1] = newest;
    const manager = new TerminalManager({
      openDaemon: (_target, columns, rows) => openDaemonPty(daemon.client, "d0000000001", columns, rows),
      createConnectionId: () => "c1",
      resolveTarget: () => target("moshi"),
    });
    const receive = vi.fn();
    manager.onData(receive);
    await manager.open({ hostId: "local", sessionId: "s1", columns: 80, rows: 24 });
    daemon.live.onData("superseded");
    daemon.live.onGap?.();
    await vi.waitFor(() => expect(daemon.handlers).toHaveLength(2));
    daemon.live.onData("new live data");
    manager.ready("c1");
    expect(receive.mock.calls).toEqual([
      [{ connectionId: "c1", data: snapshotText(newest), reset: true, snapshotSize: { columns: 120, rows: 40 }, synchronizedOutputMode: false }],
      [{ connectionId: "c1", data: "new live data" }],
    ]);
    manager.closeAll();
  });

  it("refuses a moshi session when Moshi runs without the daemon", async () => {
    const manager = new TerminalManager({ spawn: vi.fn(), resolveTarget: () => target("moshi") });
    await expect(manager.open({ hostId: "local", sessionId: "s1", columns: 80, rows: 24 })).rejects.toThrow("后台进程");
  });
});
