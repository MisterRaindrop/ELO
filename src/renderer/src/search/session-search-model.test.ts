import { describe, expect, it } from "vitest";
import type { HostSnapshot } from "../../../shared/contracts";
import type { SessionSearchHit, SessionSearchResult, SessionSearchSource } from "../../../shared/session-search";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import { chatForHit, hostForSource, indexStatusText, mergeSearchResults, problemText, projectName, relativeTime, resumeCommand } from "./session-search-model";

const hit = (source: string, sessionId: string, updatedAt?: string, extra: Partial<SessionSearchHit> = {}): SessionSearchHit => ({
  source, agent: "claude", sessionId, title: sessionId, messageCount: 1, path: "/p", score: 1, ...(updatedAt ? { updatedAt } : {}), ...extra,
});
const result = (source: string, hits: SessionSearchHit[]): SessionSearchResult => ({ source, outcome: "searched", hits });
const host = (id: string, address: string, username = "dev"): HostSnapshot => ({
  host: { id, displayName: id, address, sshPort: 22, username, authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "" },
  runtimeState: "online", sessions: [],
});
const SID = "11111111-1111-4111-8111-111111111111";

describe("session search model", () => {
  it("takes turns by computer for relevance, since one computer's scores mean nothing on another, and goes by time for newest", () => {
    const results = new Map([
      ["host:b", result("host:b", [hit("host:b", "b1", "2026-11-03T00:00:00Z"), hit("host:b", "b2", "2026-11-01T00:00:00Z")])],
      ["local", result("local", [hit("local", "l1", "2026-11-02T00:00:00Z"), hit("local", "l2", "2026-11-05T00:00:00Z"), hit("local", "l3")])],
    ]);
    expect(mergeSearchResults(["local", "host:a", "host:b"], results, "relevance").map((entry) => entry.sessionId)).toEqual(["l1", "b1", "l2", "b2", "l3"]);
    expect(mergeSearchResults(["local", "host:b"], results, "newest").map((entry) => entry.sessionId)).toEqual(["l2", "b1", "l1", "b2", "l3"]);
    // One conversation twice from one computer (an older index, a Codex thread in several files) is one row.
    const twice = new Map([["local", result("local", [hit("local", "l1"), hit("local", "l2"), hit("local", "l1")])]]);
    expect(mergeSearchResults(["local"], twice, "relevance").map((entry) => entry.sessionId)).toEqual(["l1", "l2"]);
    expect(mergeSearchResults(["local"], twice, "newest").map((entry) => entry.sessionId)).toHaveLength(2);
    // A computer left out of the order (no longer listed) is left out of the list.
    expect(mergeSearchResults(["host:b"], results, "relevance").map((entry) => entry.sessionId)).toEqual(["b1", "b2"]);
  });

  it("continues a conversation as Orca's history resumes it, and never with an id that is not plain", () => {
    expect(resumeCommand({ agent: "claude", sessionId: SID })).toBe(`claude --resume ${SID}`);
    expect(resumeCommand({ agent: "codex", sessionId: SID })).toBe(`codex resume ${SID}`);
    expect(resumeCommand({ agent: "claude", sessionId: "x; rm -rf ~" })).toBeUndefined();
    expect(resumeCommand({ agent: "codex", sessionId: "$(reboot)aaaa" })).toBeUndefined();
  });

  it("finds where a conversation continues: the host itself, or this Mac's host record", () => {
    const hosts = [host("mac", "127.0.0.1", "me"), host("h1", "h1.example")];
    expect(hostForSource("host:h1", hosts, "me")?.host.id).toBe("h1");
    expect(hostForSource("local", hosts, "me")?.host.id).toBe("mac");
    expect(hostForSource("local", hosts, "someone-else")).toBeUndefined();
    expect(hostForSource("host:gone", hosts, "me")).toBeUndefined();
  });

  it("knows a structured chat Moshi runs for the conversation, on the same computer only", () => {
    const hosts = [host("mac", "127.0.0.1", "me"), host("h1", "h1.example")];
    const chat = (id: string, hostId: string, agentSessionId?: string): StructuredChatSummary =>
      ({ id, hostId, cwd: "/", agent: "claude", title: id, createdAt: "", status: "idle", ...(agentSessionId ? { agentSessionId } : {}) });
    const chats = [chat("c0", "h1"), chat("c1", "h1", SID), chat("c2", "mac", SID)];
    expect(chatForHit(hit("host:h1", SID), chats, hosts, "me")?.id).toBe("c1");
    expect(chatForHit(hit("local", SID), chats, hosts, "me")?.id).toBe("c2");
    expect(chatForHit(hit("host:h2", SID), chats, hosts, "me")).toBeUndefined();
    expect(chatForHit(hit("host:h1", SID, undefined, { agent: "codex" }), chats, hosts, "me")).toBeUndefined();
  });

  it("names projects and times, and says what a computer's index holds or why it cannot answer", () => {
    expect(projectName("/srv/app/")).toBe("app");
    expect(projectName(undefined)).toBe("");
    expect(relativeTime("2026-11-21T09:30:00Z", "zh-CN", Date.parse("2026-11-21T10:00:00Z"))).toBe("30分钟前");
    expect(relativeTime("2026-01-02T00:00:00Z", "en", Date.parse("2026-11-21T10:00:00Z"))).toMatch(/2026/u);
    const source = (extra: Partial<SessionSearchSource>): SessionSearchSource => ({ key: "local", label: "", local: true, enabled: true, reachable: true, indexing: false, ...extra });
    expect(indexStatusText(source({ enabled: false }), "zh-CN")).toBeUndefined();
    expect(indexStatusText(source({ status: { built: true, mode: "trigram", sessions: 1200, messages: 34000, due: 0 } }), "zh-CN")).toBe("1,200 个会话 · 34,000 条消息可搜索");
    expect(indexStatusText(source({ status: { built: true, mode: "trigram", sessions: 3, messages: 9, due: 40 } }), "zh-CN")).toBe("3 个会话 · 9 条消息可搜索，还有 40 个会话在建立索引");
    expect(indexStatusText(source({ status: { built: true, mode: "like", sessions: 1, messages: 2, due: 0 } }), "zh-CN")).toContain("SQLite 较旧");
    expect(indexStatusText(source({ indexing: true }), "zh-CN")).toBe("正在建立索引…");
    expect(indexStatusText(source({ problem: { code: "no-python", at: 0 } }), "zh-CN")).toBe("没有 python3，无法建立搜索索引");
    expect(problemText({ code: "failed", detail: "ssh: connect refused" }, "zh-CN")).toBe("出错了：ssh: connect refused");
  });
});
