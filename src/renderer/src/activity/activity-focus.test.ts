// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostSnapshot, SessionRecord } from "../../../shared/contracts";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import { acknowledgeVisibleChat, acknowledgeVisibleSessions, focusTargetSession, markChatThreadRead, markSessionThreadRead } from "./activity-focus";
import { markActivityUnread, readActivityState, resetActivityStoreForTests } from "./activity-store";
import { buildActivityThreads, structuredChatUnread } from "./activity-threads";

const session = (id: string, hostId: string, overrides: Partial<SessionRecord> = {}): SessionRecord => ({
  id, hostId, provider: "tmux", remoteSessionId: id, runtimeState: "idle", ...overrides,
});

const now = Date.UTC(2026, 10, 24, 12);
beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(now);
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, value) });
  resetActivityStoreForTests();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a clicked session notification", () => {
  it("finds its session only on the same host", () => {
    const sessions = [session("s1", "h1"), session("s1", "h2")];
    expect(focusTargetSession({ hostId: "h2", sessionId: "s1" }, sessions)).toBe(sessions[1]);
    expect(focusTargetSession({ hostId: "h3", sessionId: "s1" }, sessions)).toBeUndefined();
  });

  it("reads a completed session on open and keeps it in Inbox", () => {
    const done = session("s1", "h1", { hookState: { paneId: "%1", state: "idle", seq: 5, event: "Stop" }, lastActivityAt: "2026-11-24T10:00:00.000Z" });
    const hosts: HostSnapshot[] = [{
      host: { id: "h1", displayName: "h1", address: "h1", sshPort: 22, username: "me", authKind: "ssh-agent", preferredTransport: "mosh", createdAt: "", updatedAt: "" },
      runtimeState: "online", sessions: [done],
    }];
    const build = () => buildActivityThreads({ hosts, botRows: [], unreadCompleted: new Set(), marks: readActivityState().marks, language: "en", now: Date.now() })[0];
    const key = "session:s1";
    const event = "h:%1:5:2026-11-24T10:00:00.000Z";
    markActivityUnread([{ key, event }]);
    acknowledgeVisibleSessions([done]);
    expect(readActivityState().marks).toMatchObject({ reads: { [key]: event }, readAt: { [key]: now }, unread: { [key]: event }, settled: {} });
    expect(build()).toMatchObject({ shelf: "inbox", unread: true });

    vi.mocked(Date.now).mockReturnValue(now + 1);
    markSessionThreadRead(done);
    expect(readActivityState().marks).toMatchObject({ reads: { [key]: event }, readAt: { [key]: now + 1 }, unread: {}, settled: {}, cleared: {} });
    expect(build()).toMatchObject({ shelf: "inbox", unread: false, settled: false });
  });

  it("reads what the terminals in front show, leaving the window's own finished-unseen guess to its flag", () => {
    const hooked = session("s1", "h1", { hookState: { paneId: "%1", state: "idle", seq: 5, event: "Stop" }, lastActivityAt: "2026-11-24T10:00:00.000Z" });
    const quiet = session("s2", "h1", { agentType: "gemini", runtimeState: "completed" });
    const working = session("s3", "h1", { runtimeState: "working", hookState: { paneId: "%3", state: "working", seq: 2 } });
    acknowledgeVisibleSessions([hooked, quiet, working]);
    expect(readActivityState().marks.reads).toEqual({ "session:s1": "h:%1:5:2026-11-24T10:00:00.000Z" });
    expect(readActivityState().marks.readAt).toEqual({ "session:s1": now });
    expect(readActivityState().marks.settled).toEqual({});
    const before = readActivityState();
    vi.mocked(Date.now).mockReturnValue(now + 1);
    acknowledgeVisibleSessions([hooked]);
    expect(readActivityState()).toBe(before);
  });
});

describe("a structured chat in front", () => {
  const endedAt = "2026-11-24T10:00:00.000Z";
  const chat: StructuredChatSummary = {
    id: "c1", hostId: "h1", agent: "antigravity", title: "Fix", cwd: "/src", createdAt: endedAt, updatedAt: endedAt,
    status: "idle", lastTurn: { status: "done", endedAt },
  };
  const unread = (value: StructuredChatSummary) => structuredChatUnread(value, readActivityState().marks);

  it("reads each finished turn as it comes, but not the next one", () => {
    expect(unread(chat)).toBe(true);
    acknowledgeVisibleChat({ ...chat, status: "working", lastTurn: undefined });
    expect(unread(chat)).toBe(true);
    acknowledgeVisibleChat(chat);
    expect(unread(chat)).toBe(false);
    expect(unread({ ...chat, lastTurn: { status: "done", endedAt: "2026-11-24T11:00:00.000Z" } })).toBe(true);
  });

  it("stays read after a restart, when only the saved record is left", () => {
    acknowledgeVisibleChat(chat);
    expect(unread({ ...chat, lastTurn: undefined })).toBe(false);
  });

  it("keeps a hand-made unread mark until the chat is opened", () => {
    markActivityUnread([{ key: "chat:c1", event: `chat-turn:done:${endedAt}` }]);
    acknowledgeVisibleChat(chat);
    expect(unread(chat)).toBe(true);
    markChatThreadRead(chat);
    expect(unread(chat)).toBe(false);
  });
});
