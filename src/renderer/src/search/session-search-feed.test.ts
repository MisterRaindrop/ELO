import { describe, expect, it, vi } from "vitest";
import { sessionSearchChannels, type SessionSearchHit } from "../../../shared/session-search";
import type { ChatSnapshot } from "../chat/chat-feed";
import { SessionSearchTranscriptFeed } from "./session-search-feed";

const SID = "11111111-1111-4111-8111-111111111111";
const hit: SessionSearchHit = { source: "host:h1", agent: "claude", sessionId: SID, title: "t", cwd: "/srv/app", messageCount: 2, path: "/p", score: 1 };
const event = (id: string, text: string) => ({ id, kind: "user" as const, text });

describe("a conversation found by search, read-only", () => {
  it("reads the newest page, then earlier ones on request, and refuses to send", async () => {
    const invoke = vi.fn(async (_channel: string, payload?: unknown) => {
      const before = (payload as { before?: unknown }).before;
      return before ? { events: [event("e0", "最早"), event("e1", "早")] } : { events: [event("e1", "早"), event("e2", "新")], earlier: { identity: "i", start: 100 }, model: "opus" };
    });
    const feed = new SessionSearchTranscriptFeed(hit, "zh-CN", invoke as never);
    const snapshots: ChatSnapshot[] = [];
    feed.subscribe((snapshot) => snapshots.push(snapshot));
    expect(snapshots[0]).toMatchObject({ status: "starting", reason: "正在读取对话记录…" });
    await vi.waitFor(() => expect(snapshots.at(-1)?.status).toBe("idle"));
    expect(invoke).toHaveBeenCalledWith(sessionSearchChannels.transcript, { source: "host:h1", agent: "claude", sessionId: SID, cwd: "/srv/app", path: "/p" });
    expect(snapshots.at(-1)).toMatchObject({ model: "opus", hasEarlier: true, cannotSend: expect.stringContaining("只读") });
    await feed.loadEarlier();
    expect(invoke).toHaveBeenLastCalledWith(sessionSearchChannels.transcript, expect.objectContaining({ before: { identity: "i", start: 100 } }));
    expect(snapshots.at(-1)!.events.map((row) => row.text)).toEqual(["最早", "早", "新"]);
    expect(snapshots.at(-1)!.hasEarlier).toBe(false);
    await expect(feed.send()).rejects.toThrow("只读");
    await expect(feed.answer()).rejects.toThrow("只读");
    await expect(feed.stop()).rejects.toThrow("只读");
    feed.dispose();
  });

  it("says plainly why a conversation cannot be read, and when it has nothing to show", async () => {
    const failing = new SessionSearchTranscriptFeed(hit, "zh-CN", vi.fn(async () => { throw new Error("Error invoking remote method 'session-search:transcript': Error: 尚未找到此 Agent 的唯一会话记录"); }) as never);
    let last: ChatSnapshot | undefined;
    failing.subscribe((snapshot) => { last = snapshot; });
    await vi.waitFor(() => expect(last?.status).toBe("unavailable"));
    expect(last?.reason).toBe("尚未找到此 Agent 的唯一会话记录");
    const empty = new SessionSearchTranscriptFeed(hit, "zh-CN", vi.fn(async () => ({ events: [] })) as never);
    empty.subscribe((snapshot) => { last = snapshot; });
    await vi.waitFor(() => expect(last?.status).toBe("idle"));
    expect(last?.reason).toBe("这段对话里没有能显示的消息。");
  });
});
