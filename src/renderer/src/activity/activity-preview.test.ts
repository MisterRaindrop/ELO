// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { activityChannels } from "../../../shared/activity";
import type { HostSnapshot, SessionRecord } from "../../../shared/contracts";
import { aiSummaryEligible, cachedActivityPreview, loadActivityPreview, previewable, resetActivityPreviewsForTests } from "./activity-preview";
import { buildActivityThreads, noActivityMarks } from "./activity-threads";

const quiet: SessionRecord = { id: "q", provider: "tmux", hostId: "h", remoteSessionId: "q", agentType: "claude", runtimeState: "completed" };
const hosts: HostSnapshot[] = [{
  host: { id: "h", displayName: "h", address: "h", sshPort: 22, username: "me", authKind: "ssh-agent", preferredTransport: "mosh", createdAt: "", updatedAt: "" },
  runtimeState: "online",
  sessions: [quiet],
}];

beforeEach(() => resetActivityPreviewsForTests());

describe("the hover card's latest reply", () => {
  it("supports claude, codex, and antigravity sessions and gates AI summary to finished turns", () => {
    expect(previewable({ kind: "session", agent: "claude", session: quiet })).toBe(true);
    expect(previewable({ kind: "session", agent: "codex", session: quiet })).toBe(true);
    expect(previewable({ kind: "session", agent: "antigravity", session: quiet })).toBe(true);
    expect(previewable({ kind: "session", agent: "terminal", session: quiet })).toBe(false);

    expect(aiSummaryEligible({ status: "done" })).toBe(true);
    expect(aiSummaryEligible({ status: "failed" })).toBe(true);
    expect(aiSummaryEligible({ status: "interrupted" })).toBe(true);
    expect(aiSummaryEligible({ status: "working" })).toBe(false);
    expect(aiSummaryEligible({ status: "waiting" })).toBe(false);
  });

  it("keeps local fallback retryable for AI summary instead of permanently caching it under the AI key", async () => {
    const thread = buildActivityThreads({
      hosts, botRows: [], unreadCompleted: new Set(["q"]), marks: noActivityMarks, language: "zh-CN", completions: { q: 1 },
    })[0];
    const invoke = vi.fn()
      .mockResolvedValueOnce({ available: true, text: "local rule reply" })
      .mockResolvedValueOnce({ available: true, text: "local rule reply", title: "AI Title", summarySource: "llm" });

    const first = await loadActivityPreview(thread, invoke, { useAiSummary: true });
    expect(first).toEqual({ available: true, text: "local rule reply" });
    expect(cachedActivityPreview(thread, true)).toEqual({ available: true, text: "local rule reply" });

    // A subsequent AI request retries and upgrades to the LLM summary.
    const second = await loadActivityPreview(thread, invoke, { useAiSummary: true });
    expect(second).toMatchObject({ available: true, title: "AI Title", summarySource: "llm" });
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("is read again for each turn a terminal without hooks finishes", async () => {
    const invoke = vi.fn(async (_channel: string, _payload?: unknown) => ({ available: true, text: "reply" }) as never);
    const thread = (completions: number) => buildActivityThreads({
      hosts, botRows: [], unreadCompleted: new Set(["q"]), marks: noActivityMarks, language: "zh-CN", completions: { q: completions },
    })[0];
    const first = thread(1);
    const second = thread(2);
    expect(first.event).not.toBe(second.event);
    await loadActivityPreview(first, invoke);
    await loadActivityPreview(first, invoke);
    await loadActivityPreview(second, invoke);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenCalledWith(activityChannels.preview, { hostId: "h", sessionId: "q" });
  });

  it("does not re-fetch previews for working sessions when only lastActivityAt ticks", async () => {
    const invoke = vi.fn(async () => ({ available: true, text: "working reply", title: "Initial task" }) as never);
    const makeWorking = (lastActivityAt: string) => buildActivityThreads({
      hosts: [{
        ...hosts[0],
        sessions: [{ ...quiet, id: "w", remoteSessionId: "w", runtimeState: "working", lastActivityAt }],
      }],
      botRows: [], unreadCompleted: new Set(), marks: noActivityMarks, language: "zh-CN",
    })[0];

    await loadActivityPreview(makeWorking("2026-12-15T08:00:00.000Z"), invoke);
    await loadActivityPreview(makeWorking("2026-12-15T08:00:05.000Z"), invoke);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("refreshes the working preview cache key after a finished turn instead of staying stuck on turn 1", async () => {
    const invoke = vi.fn()
      .mockResolvedValueOnce({ available: false, reason: "记录末尾没有 Agent 的回复" })
      .mockResolvedValueOnce({ available: true, text: "turn 1 reply", title: "锁定标题", summary: "第一轮摘要", summarySource: "llm" })
      .mockResolvedValueOnce({ available: true, text: "turn 2 working", title: "锁定标题" });
    const makeWorking = (lastActivityAt: string) => buildActivityThreads({
      hosts: [{
        ...hosts[0],
        sessions: [{ ...quiet, id: "w2", remoteSessionId: "w2", runtimeState: "working", lastActivityAt }],
      }],
      botRows: [], unreadCompleted: new Set(), marks: noActivityMarks, language: "zh-CN",
    })[0];
    const makeDone = (seq: number) => buildActivityThreads({
      hosts: [{
        ...hosts[0],
        sessions: [{
          ...quiet,
          id: "w2",
          remoteSessionId: "w2",
          runtimeState: "idle",
          hookState: { paneId: "%1", state: "idle", seq, event: "Stop" },
          lastActivityAt: "2026-12-15T08:01:00.000Z",
        }],
      }],
      botRows: [], unreadCompleted: new Set(), marks: noActivityMarks, language: "zh-CN",
    })[0];

    // Turn 1 working: no reply yet.
    const t1Work = await loadActivityPreview(makeWorking("2026-12-15T08:00:00.000Z"), invoke);
    expect(t1Work.available).toBe(false);
    // Turn 1 completes with an AI summary.
    const t1Done = await loadActivityPreview(makeDone(1), invoke, { useAiSummary: true });
    expect(t1Done).toMatchObject({ available: true, title: "锁定标题", summarySource: "llm" });
    // Turn 2 working gets a fresh working key (no longer pinned to turn 1's unavailable cache)
    // and still deduplicates ticks within turn 2.
    const t2Work = await loadActivityPreview(makeWorking("2026-12-15T08:02:00.000Z"), invoke);
    expect(t2Work).toMatchObject({ available: true, title: "锁定标题", text: "turn 2 working" });
    await loadActivityPreview(makeWorking("2026-12-15T08:02:05.000Z"), invoke);
    expect(invoke).toHaveBeenCalledTimes(3);
  });
});
