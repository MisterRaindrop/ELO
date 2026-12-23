import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TmuxClientSizing } from "./tmux-client-sizing";
import { buildTmuxAttachCommand, tmuxClientOption } from "./command";

describe("tmux client sizing", () => {
  let calls: Array<[string, boolean]>;
  let reachable: boolean;
  const make = () => new TmuxClientSizing({
    setClientSize: async (_hostId, key, claim) => { calls.push([key, claim]); return reachable; },
    forgetClient: async (_hostId, key) => { calls.push([`forget:${key}`, false]); },
    retryDelayMs: 100,
  });
  const settle = async (): Promise<void> => { await vi.advanceTimersByTimeAsync(0); };

  beforeEach(() => {
    vi.useFakeTimers();
    calls = [];
    reachable = true;
  });
  afterEach(() => vi.useRealTimers());

  it("lets a tmux client's size count while its terminal is in front of a window on screen, focused or not", async () => {
    const sizing = make();
    sizing.add("a", "h");
    sizing.add("b", "h");
    await settle();
    expect(calls).toEqual([["a", false], ["b", false]]);

    calls = [];
    sizing.setFront(["a"], true);
    await settle();
    expect(calls).toEqual([["a", true]]);

    // Another window or app takes the focus: the terminal is still on screen and keeps the size,
    // so a client nobody uses (a mosh client left attached) cannot shrink the window under it.
    calls = [];
    sizing.setFront(["a"], false);
    await settle();
    expect(calls).toEqual([]);

    // Focused again: it takes the size back, in case another terminal took it meanwhile.
    sizing.setFront(["a"], true);
    await settle();
    expect(calls).toEqual([["a", true]]);

    // Its tab goes behind another: it stands aside.
    calls = [];
    sizing.setFront(["b"], true);
    await settle();
    expect(calls).toEqual([["a", false], ["b", true]]);

    // The window is hidden or minimized: nothing of it is seen, everything stands aside.
    calls = [];
    sizing.setFront(["b"], false, false);
    await settle();
    expect(calls).toEqual([["b", false]]);
    calls = [];
    sizing.setFront(["b"], false, true);
    await settle();
    expect(calls).toEqual([["b", true]]);
  });

  it("takes the size back when focused again even while the last claim is on its way", async () => {
    let finish: (value: boolean) => void = () => undefined;
    const sent: boolean[] = [];
    const sizing = new TmuxClientSizing({
      setClientSize: (_hostId, _key, claim) => { sent.push(claim); return new Promise((resolve) => { finish = resolve; }); },
      forgetClient: async () => undefined,
    });
    sizing.add("a", "h");
    sizing.setFront(["a"], true);
    finish(true);
    await settle();
    expect(sent).toEqual([false, true]);
    // Blurred and focused again while that claim is still on its way: one more goes out after it.
    sizing.setFront(["a"], false);
    sizing.setFront(["a"], true);
    await settle();
    expect(sent).toEqual([false, true]);
    finish(true);
    await settle();
    expect(sent).toEqual([false, true, true]);
    finish(true);
    await settle();
    expect(sent).toEqual([false, true, true]);
  });

  it("lets a daemon view's size count only while its window is focused too, so the phone's views can size it", async () => {
    const sizing = make();
    sizing.add("d", "h", "focused");
    await settle();
    calls = [];
    sizing.setFront(["d"], true);
    await settle();
    expect(calls).toEqual([["d", true]]);
    calls = [];
    sizing.setFront(["d"], false);
    await settle();
    expect(calls).toEqual([["d", false]]);
  });

  it("tries again while the client has not attached yet, and follows what is wanted by then", async () => {
    reachable = false;
    const sizing = make();
    sizing.add("a", "h");
    await settle();
    sizing.setFront(["a"], true);
    reachable = true;
    await vi.advanceTimersByTimeAsync(150);
    expect(calls[0]).toEqual(["a", false]);
    expect(calls.at(-1)).toEqual(["a", true]);
    const sent = calls.length;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toHaveLength(sent);
  });

  it("forgets the client's note when its connection closes", async () => {
    const sizing = make();
    sizing.add("a", "h");
    await settle();
    sizing.remove("a");
    await settle();
    expect(calls.at(-1)).toEqual(["forget:a", false]);
  });

  it("has the attached client note its own name under the connection's option", () => {
    expect(tmuxClientOption("ab-12")).toBe("@moshi_client_ab_12");
    expect(() => tmuxClientOption("a;b")).toThrow();
    expect(buildTmuxAttachCommand("work", "ab-12"))
      .toContain(`exec tmux attach-session -f active-pane -t '=work' \\; set-option -F -s @moshi_client_ab_12 '#{client_name}'`);
    expect(buildTmuxAttachCommand("%3", "ab-12")).toMatch(/select-pane -t "\$tmux_pane" \\; set-option -F -s @moshi_client_ab_12/u);
    expect(buildTmuxAttachCommand("work")).not.toContain("set-option");
  });
});
