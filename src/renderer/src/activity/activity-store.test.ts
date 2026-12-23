// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  acknowledgeActivity,
  ACTIVITY_STORAGE_KEY,
  clearActivityThreads,
  markActivityRead,
  markActivityUnread,
  readActivityState,
  reconcileActivity,
  resetActivityStoreForTests,
  resolveActivityCardFields,
  resolveActivityViewMode,
  settleActivityThreads,
  setActivityPrefs,
  unsettleActivityThreads,
} from "./activity-store";
import { AUTO_SETTLE_AFTER_MS, buildActivityThreads, type ActivityThread } from "./activity-threads";
import { useActivityThreads } from "./use-activity";
import type { HostSnapshot, SessionRecord } from "../../../shared/contracts";

const thread = (key: string, overrides: Partial<ActivityThread> = {}): ActivityThread => ({
  key, kind: "session", status: "done", approval: false, title: key, detail: "", agent: "claude", at: 0,
  unread: false, bell: false, cleared: false, clearable: true, event: `e-${key}`,
  shelf: "inbox", settled: false, settleable: true, autoSettled: false, ...overrides,
});

const start = Date.UTC(2026, 10, 24, 11);
const key = "session:s";
function finishedSessionSources(seq: number, unreadCompleted: ReadonlySet<string> = new Set()) {
  const session: SessionRecord = {
    id: "s", provider: "tmux", hostId: "h", remoteSessionId: "s", agentType: "claude", runtimeState: "idle",
    hookState: { paneId: "%1", state: "idle", seq, event: "Stop" }, lastActivityAt: `2026-11-24T10:0${seq}:00.000Z`,
  };
  const hosts: HostSnapshot[] = [{ host: { id: "h", displayName: "h", address: "h", sshPort: 22, username: "me", authKind: "ssh-agent", preferredTransport: "mosh", createdAt: "", updatedAt: "" }, runtimeState: "online", sessions: [session] }];
  return { hosts, botRows: [], unreadCompleted, language: "zh-CN" as const };
}

function finishedSession(seq = 1, now = start, unreadCompleted?: ReadonlySet<string>): ActivityThread {
  return buildActivityThreads({ ...finishedSessionSources(seq, unreadCompleted), marks: readActivityState().marks, now })[0];
}

const stored = new Map<string, string>();
const writes = vi.fn();
beforeEach(() => {
  stored.clear();
  writes.mockReset();
  vi.stubGlobal("localStorage", { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => { writes(key); stored.set(key, value); } });
  resetActivityStoreForTests();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the activity store", () => {
  it("reads threads at their event, marks them unread by hand, and remembers both across launches", () => {
    markActivityUnread([thread("session:a")]);
    expect(readActivityState().marks.unread).toEqual({ "session:a": "e-session:a" });
    markActivityRead([thread("session:a"), thread("session:b", { event: undefined })], start);
    expect(readActivityState().marks).toMatchObject({ reads: { "session:a": "e-session:a", "session:b": "" }, readAt: { "session:a": start, "session:b": start }, unread: {}, settled: {} });
    resetActivityStoreForTests();
    expect(JSON.parse(stored.get(ACTIVITY_STORAGE_KEY)!)).toMatchObject({ version: 2, marks: { reads: { "session:a": "e-session:a" }, readAt: { "session:a": start } } });
    expect(readActivityState().marks.reads["session:a"]).toBe("e-session:a");
    expect(readActivityState().marks.readAt?.["session:a"]).toBe(start);
  });

  it("baselines sessions once they have an event or hook state", () => {
    const hook = { paneId: "%1", state: "working" as const, seq: 1 };
    const session = { id: "s", provider: "tmux" as const, hostId: "h", remoteSessionId: "s", runtimeState: "working" as const };
    reconcileActivity([
      thread("session:failed", { status: "failed" }),
      thread("session:working", { event: undefined, status: "working", settleable: false, clearable: false, session: { ...session, hookState: hook } }),
      // Listed before its hooks spoke (as at launch): it waits, so the event they bring is not news.
      thread("session:unknown", { event: undefined, status: "idle", settleable: false, clearable: false, session }),
      thread("bot:q", { kind: "bot" }),
    ], start);
    expect(readActivityState().marks).toMatchObject({
      reads: { "session:failed": "e-session:failed", "session:working": "" },
      readAt: { "session:failed": start, "session:working": start }, settled: {},
    });
  });

  it("starts a first-seen read completion in Settled and wakes it for a new completion", () => {
    const done = finishedSession();
    expect(done).toMatchObject({ shelf: "inbox", unread: false });
    reconcileActivity([done], start);
    expect(readActivityState().marks).toMatchObject({ reads: { [key]: done.event }, readAt: { [key]: start }, settled: { [key]: done.event }, cleared: { [key]: done.event } });
    expect(finishedSession()).toMatchObject({ shelf: "settled", settled: true, autoSettled: false });

    const next = finishedSession(2);
    expect(next).toMatchObject({ shelf: "inbox", unread: true });
    reconcileActivity([next], start);
    expect(readActivityState().marks).toMatchObject({ settled: {}, cleared: {} });
    expect(finishedSession(2)).toMatchObject({ shelf: "inbox", unread: true });
  });

  it("keeps a first-seen unread completion in Inbox and clicking it only reads it", () => {
    const unseen = finishedSession(1, start, new Set(["s"]));
    reconcileActivity([unseen], start);
    expect(readActivityState().marks.settled).toEqual({});
    expect(finishedSession(1, start, new Set(["s"]))).toMatchObject({ shelf: "inbox", unread: true });

    const openedAt = start + 10;
    markActivityRead([unseen], openedAt);
    expect(finishedSession(1, openedAt)).toMatchObject({ shelf: "inbox", unread: false, settled: false });
    expect(readActivityState().marks).toMatchObject({ reads: { [key]: unseen.event }, readAt: { [key]: openedAt }, settled: {}, cleared: {} });
  });

  it("settles and unsets a manual mark while keeping the thread read", () => {
    const done = finishedSession();
    markActivityUnread([done]);
    const waiting = thread("session:waiting", { status: "waiting", settleable: false, clearable: false });
    expect(settleActivityThreads([finishedSession(), waiting], start)).toBe(1);
    expect(readActivityState().marks).toMatchObject({ reads: { [key]: done.event }, readAt: { [key]: start }, unread: {}, settled: { [key]: done.event }, cleared: { [key]: done.event } });
    expect(finishedSession()).toMatchObject({ shelf: "settled", unread: false, autoSettled: false });
    expect(settleActivityThreads([finishedSession()], start + 1)).toBe(0);

    const reopenedAt = start + AUTO_SETTLE_AFTER_MS;
    expect(unsettleActivityThreads([finishedSession(1, reopenedAt), waiting], reopenedAt)).toBe(1);
    expect(finishedSession(1, reopenedAt)).toMatchObject({ shelf: "inbox", unread: false });
    expect(readActivityState().marks).toMatchObject({ reads: { [key]: done.event }, readAt: { [key]: reopenedAt }, unread: {}, settled: {}, cleared: {} });
    expect(unsettleActivityThreads([finishedSession(1, reopenedAt)], reopenedAt)).toBe(0);
  });

  it("restarts the inactivity timer when unsetting an auto-settled thread", () => {
    markActivityRead([finishedSession()], start);
    const reopenedAt = start + AUTO_SETTLE_AFTER_MS;
    const autoSettled = finishedSession(1, reopenedAt);
    expect(autoSettled).toMatchObject({ shelf: "settled", autoSettled: true });
    expect(readActivityState().marks.settled).toEqual({});
    expect(unsettleActivityThreads([autoSettled], reopenedAt)).toBe(1);
    expect(readActivityState().marks.readAt?.[key]).toBe(reopenedAt);
    expect(finishedSession(1, reopenedAt + AUTO_SETTLE_AFTER_MS - 1)).toMatchObject({ shelf: "inbox", unread: false });
    const settledAgain = finishedSession(1, reopenedAt + AUTO_SETTLE_AFTER_MS);
    expect(settledAgain).toMatchObject({ shelf: "settled", autoSettled: true });
    expect(settleActivityThreads([settledAgain], reopenedAt + AUTO_SETTLE_AFTER_MS)).toBe(1);
    expect(finishedSession(1, reopenedAt + AUTO_SETTLE_AFTER_MS)).toMatchObject({ shelf: "settled", autoSettled: false });
  });

  it("auto-settles on the next clock tick with no source changes and clears the timer on unmount", () => {
    vi.useFakeTimers();
    vi.setSystemTime(start + AUTO_SETTLE_AFTER_MS - 60_000);
    markActivityRead([finishedSession()], start);
    const sources = finishedSessionSources(1);
    const { result, unmount } = renderHook(() => useActivityThreads(sources));
    expect(result.current.threads[0]).toMatchObject({ shelf: "inbox", autoSettled: false });

    act(() => { vi.advanceTimersByTime(60_000); });
    expect(result.current.threads[0]).toMatchObject({ shelf: "settled", autoSettled: true });
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("wakes a manually settled thread when marked unread and keeps it in Inbox past 24 hours", () => {
    settleActivityThreads([finishedSession()], start);
    markActivityUnread([finishedSession()]);
    expect(readActivityState().marks).toMatchObject({ unread: { [key]: finishedSession().event }, settled: {}, cleared: {} });
    expect(finishedSession(1, start + 2 * AUTO_SETTLE_AFTER_MS)).toMatchObject({ shelf: "inbox", unread: true, settled: false, autoSettled: false });
  });

  it("keeps Clear as an alias and drops the settle mark when the thread starts working", () => {
    const done = thread("session:done");
    expect(clearActivityThreads([done, thread("session:busy", { status: "working", settleable: false, clearable: false })])).toBe(1);
    expect(readActivityState().marks.cleared).toEqual({ "session:done": "e-session:done" });
    reconcileActivity([done]);
    expect(readActivityState().marks.cleared).toEqual({ "session:done": "e-session:done" });
    reconcileActivity([{ ...done, status: "working", settleable: false, clearable: false, event: undefined }]);
    expect(readActivityState().marks).toMatchObject({ settled: {}, cleared: {} });
  });

  it("does not write when nothing changes", () => {
    reconcileActivity([thread("session:a")]);
    const before = readActivityState();
    reconcileActivity([thread("session:a")]);
    expect(readActivityState()).toBe(before);
  });

  it("keeps the view's preferences, never folding what waits", () => {
    expect(readActivityState().prefs).toEqual({ unreadOnly: false, hosts: null, collapsed: ["settled"] });
    setActivityPrefs({ unreadOnly: true, hosts: ["h1"], collapsed: ["working", "inbox", "waiting"] });
    resetActivityStoreForTests();
    expect(readActivityState().prefs).toEqual({ unreadOnly: true, hosts: ["h1"], collapsed: ["working"] });
  });

  it("persists card viewMode and per-field display switches across launches", () => {
    expect(resolveActivityViewMode(readActivityState().prefs)).toBe("compact");
    expect(resolveActivityCardFields(readActivityState().prefs).machine).toBe(true);

    setActivityPrefs({ viewMode: "card", cardFields: { machine: false, directory: false } });
    resetActivityStoreForTests();
    const loaded = readActivityState().prefs;
    expect(resolveActivityViewMode(loaded)).toBe("card");
    expect(resolveActivityCardFields(loaded)).toMatchObject({
      semanticTitle: true,
      summary: true,
      directory: false,
      machine: false,
    });

    setActivityPrefs({ viewMode: "compact", cardFields: { machine: true, directory: true } });
    resetActivityStoreForTests();
    expect(readActivityState().prefs).toEqual({ unreadOnly: false, hosts: null, collapsed: ["settled"] });
  });

  it("migrates legacy clear marks, prefers new settle marks, and collapses Settled for legacy prefs", () => {
    stored.set(ACTIVITY_STORAGE_KEY, `{
      "marks": {
        "reads": { "${key}": "h:%1:1:2026-11-24T10:01:00.000Z" },
        "readAt": { "${key}": ${start}, "text": "10", "nonfinite": 1e999, "empty": null },
        "cleared": { "${key}": "h:%1:1:2026-11-24T10:01:00.000Z", "both": "old" },
        "settled": { "both": "new" }
      },
      "prefs": { "collapsed": ["working", "inbox", "waiting"] }
    }`);
    resetActivityStoreForTests();
    const { marks, prefs } = readActivityState();
    expect(marks.readAt).toEqual({ [key]: start });
    expect(marks.settled).toEqual({ [key]: finishedSession().event, both: "new" });
    expect(marks.cleared).toBe(marks.settled);
    expect(finishedSession()).toMatchObject({ shelf: "settled", autoSettled: false });
    expect(prefs.collapsed).toEqual(["working", "settled"]);

    setActivityPrefs({ collapsed: [] });
    resetActivityStoreForTests();
    expect(readActivityState().prefs.collapsed).toEqual([]);
    expect(JSON.parse(stored.get(ACTIVITY_STORAGE_KEY)!)).toMatchObject({ version: 2, marks: { settled: marks.settled, cleared: marks.settled } });
  });

  it("starts empty when storage is unreadable", () => {
    stored.set(ACTIVITY_STORAGE_KEY, "{not json");
    resetActivityStoreForTests();
    expect(readActivityState().marks).toEqual({ reads: {}, readAt: {}, unread: {}, settled: {}, cleared: {} });
  });

  it("reaches a fixed point past the remembered limit: live sessions keep their baseline, one write, then none", () => {
    const threads = Array.from({ length: 601 }, (_, index) => thread(`session:s${index}`));
    reconcileActivity(threads);
    expect(writes).toHaveBeenCalledTimes(1);
    const settled = readActivityState();
    expect(Object.keys(settled.marks.reads)).toHaveLength(601);
    expect(Object.keys(settled.marks.readAt!)).toHaveLength(601);
    reconcileActivity(threads);
    reconcileActivity(threads);
    expect(writes).toHaveBeenCalledTimes(1);
    expect(readActivityState()).toBe(settled);
  });

  it("forgets the oldest marks of threads no longer listed first", () => {
    const old = Array.from({ length: 600 }, (_, index) => thread(`session:old${index}`));
    reconcileActivity(old);
    reconcileActivity([thread("session:new")]);
    const { reads, readAt } = readActivityState().marks;
    expect(Object.keys(reads)).toHaveLength(600);
    expect(reads["session:new"]).toBe("e-session:new");
    expect(reads["session:old0"]).toBeUndefined();
    expect(Object.keys(readAt!)).toEqual(Object.keys(reads));
  });

  it("keeps a hand-made unread mark through the auto-read of a visible terminal; a new event or opening it ends it", () => {
    reconcileActivity([finishedSession(1)], start);
    expect(finishedSession(1).unread).toBe(false);
    markActivityUnread([finishedSession(1)]);
    acknowledgeActivity([finishedSession(1)], start + 1);
    expect(finishedSession(1).unread).toBe(true);
    expect(readActivityState().marks.readAt?.[key]).toBe(start);
    // A new event replaces the hand-made mark; the visible terminal then reads it.
    expect(finishedSession(2).unread).toBe(true);
    acknowledgeActivity([finishedSession(2)], start + 2);
    expect(finishedSession(2)).toMatchObject({ shelf: "inbox", unread: false });
    expect(readActivityState().marks.readAt?.[key]).toBe(start + 2);
    markActivityUnread([finishedSession(2)]);
    expect(finishedSession(2).unread).toBe(true);
    markActivityRead([finishedSession(2)], start + 3);
    expect(finishedSession(2)).toMatchObject({ shelf: "inbox", unread: false });
    expect(readActivityState().marks.unread).toEqual({});
  });
});
