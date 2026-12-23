import { describe, expect, it, vi } from "vitest";
import type { AppSnapshot, Language, SessionRecord } from "../../shared/contracts";
import type { SnapshotCoordinator } from "./snapshot-coordinator";

vi.mock("electron", () => ({
  Notification: class {
    static isSupported() { return true; }
    show() {}
  },
}));

import { WaitingSessionNotifier, type NotificationSink } from "./session-notifier";

function makeSnapshot(language: Language, sessions: SessionRecord[]): AppSnapshot {
  return {
    language,
    hosts: [{ id: "local", name: "Local", sessions } as unknown as AppSnapshot["hosts"][number]],
  } as AppSnapshot;
}

describe("WaitingSessionNotifier", () => {
  it.each([
    ["en", "permission", "Session needs you", "repo · Needs approval"],
    ["en", "plan", "Session needs you", "repo · Plan review"],
    ["en", "question", "Session needs you", "repo · Needs an answer"],
    ["zh-CN", "permission", "会话正在等待你", "repo · 需要批准"],
    ["zh-CN", "plan", "会话正在等待你", "repo · 待确认计划"],
    ["zh-CN", "question", "会话正在等待你", "repo · 需要回答"],
  ] as const)("formats waiting notifications in %s for %s", (language, attentionType, expectedTitle, expectedBody) => {
    let listener: ((snapshot: AppSnapshot) => void) | undefined;
    const coordinator = {
      subscribe: (fn: (snapshot: AppSnapshot) => void) => {
        listener = fn;
        return () => { listener = undefined; };
      },
    } as unknown as SnapshotCoordinator;
    const show = vi.fn();
    const sink: NotificationSink = { show };
    const notifier = new WaitingSessionNotifier(coordinator, sink);
    notifier.start();

    const base: SessionRecord = {
      id: "s1",
      hostId: "local",
      provider: "moshi",
      remoteSessionId: "alpha",
      displayName: "Alpha",
      cwd: "/Users/dev/repo",
      runtimeState: "working",
    };
    listener?.(makeSnapshot(language, [base]));
    expect(show).not.toHaveBeenCalled();

    listener?.(makeSnapshot(language, [{ ...base, runtimeState: "waiting", attentionType }]));
    expect(show).toHaveBeenCalledTimes(1);
    expect(show).toHaveBeenCalledWith(expectedTitle, expectedBody);

    // Repeating waiting state does not re-notify.
    listener?.(makeSnapshot(language, [{ ...base, runtimeState: "waiting", attentionType }]));
    expect(show).toHaveBeenCalledTimes(1);

    notifier.stop();
  });

  it("prefers pendingTool over attentionType when present", () => {
    let listener: ((snapshot: AppSnapshot) => void) | undefined;
    const coordinator = {
      subscribe: (fn: (snapshot: AppSnapshot) => void) => {
        listener = fn;
        return () => { listener = undefined; };
      },
    } as unknown as SnapshotCoordinator;
    const show = vi.fn();
    const notifier = new WaitingSessionNotifier(coordinator, { show });
    notifier.start();

    listener?.(makeSnapshot("en", [{
      id: "s1",
      hostId: "local",
      provider: "moshi",
      remoteSessionId: "alpha",
      displayName: "Alpha",
      runtimeState: "waiting",
      pendingTool: "Bash",
      attentionType: "permission",
    }]));
    expect(show).toHaveBeenCalledWith("Session needs you", "alpha · Bash");
  });
});
