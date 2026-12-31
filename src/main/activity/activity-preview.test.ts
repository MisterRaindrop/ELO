import { describe, expect, it, vi } from "vitest";
import {
  ActivityPreviewReader, extractActivitySummary, extractActivityTitle, latestAssistantText, sanitizeNativeAgentTitle,
} from "./activity-preview";
import { SessionTitleService } from "./session-title-service";

const path = "/home/example/.moshi/attachments/batch/secret.pdf";
const block = `<elo_attachments>\n- secret.pdf (document): ${path}\n  contents: private-report\n</elo_attachments>`;
describe("attachment-free activity previews", () => {
  it("prefers a redacted custom rename over native and AI titles, keeping the enriched summary", async () => {
    const input = { hostId: "h", sessionId: "s" };
    const redact = (text: string) => text.replace("private", "…");
    const readRecord = async () => ({
      available: true, nativeTitle: "Explain relay or node discovery feature",
      events: [{ kind: "user", text: "Check relay" }, { kind: "assistant", text: "Done" }],
    });
    const titles = new SessionTitleService({ readRecord, getSnapshot: () => ({ hosts: [], language: "en" }) });
    await titles.importHostTitle("s", { title: "Old rule", titleSource: "rule", updatedAt: "2026-12-01T00:00:00Z" });
    await titles.setCustomTitle("s", "  Review private  ");
    const reader = new ActivityPreviewReader(readRecord, {
      customTitleFor: (id) => titles.peekCustomTitle(id),
      aiSummary: { summarize: async () => ({ title: "核查 iOS 多设备中继直连功能", summary: "Verified", progress: "1/1" }) },
    });
    await expect(reader.preview(input, "en", redact)).resolves.toMatchObject({ title: "Review …" });
    const enriched = await reader.preview({ ...input, useAiSummary: true }, "en", redact);
    expect(enriched).toMatchObject({ title: "Review …", summary: "Verified", progress: "1/1", summarySource: "llm" });
    expect(JSON.stringify(enriched)).not.toContain("private");

    await titles.setCustomTitle("s", "");
    expect(titles.peekTitle("s")).toBe("Old rule");
    await expect(reader.preview({ ...input, useAiSummary: true }, "en", redact)).resolves.toMatchObject({
      title: "Explain relay or node discovery feature", summary: "Verified",
    });
    titles.dispose();
  });

  it("keeps a custom title over locked and cached host titles and ignores empty renames", async () => {
    const input = { hostId: "h", sessionId: "s" };
    let custom = "Custom task";
    const reader = new ActivityPreviewReader(async ({ sessionId }) => sessionId === "remote"
      ? { available: false }
      : { available: true, events: [{ kind: "user", text: "Rule title" }, { kind: "assistant", text: "Done" }] }, {
      customTitleFor: () => custom,
      aiSummary: {
        isEnabled: () => true, peekTitle: () => "Locked task",
        summarize: async () => ({ summary: "Updated" }),
        cachedHostSummary: async () => ({ title: "Cached task", summary: "Remote reply" }),
      },
    });
    await expect(reader.preview(input)).resolves.toMatchObject({ title: "Custom task" });
    await expect(reader.preview({ ...input, sessionId: "remote", useAiSummary: true }, "en", (s) => s.replace("Custom", "…")))
      .resolves.toMatchObject({ title: "… task", summary: "Remote reply" });
    custom = "  ";
    await expect(reader.preview({ ...input, useAiSummary: true })).resolves.toMatchObject({ title: "Locked task", summary: "Updated" });
  });

  it("uses a redacted host summary without a transcript only for an AI preview of the same event", async () => {
    const summarize = vi.fn();
    const cachedHostSummary = vi.fn(async ({ eventId }) => eventId === "done"
      ? { title: "Task", summary: "Wrote fixture", progress: "1/1" } : undefined);
    const reader = new ActivityPreviewReader(async () => ({ available: false }), { aiSummary: { summarize, cachedHostSummary } });
    const input = { hostId: "h", sessionId: "s", eventId: "done" };
    await expect(reader.preview(input)).resolves.toMatchObject({ available: false });
    expect(cachedHostSummary).not.toHaveBeenCalled();
    await expect(reader.preview({ ...input, useAiSummary: true }, "en", (s) => s.replace("fixture", "…"))).resolves.toEqual({
      available: true, text: "", summarySource: "llm", title: "Task", summary: "Wrote …", progress: "1/1",
    });
    await expect(reader.preview({ ...input, eventId: "another", useAiSummary: true })).resolves.toMatchObject({ available: false });
    expect(summarize).not.toHaveBeenCalled();
  });

  it("removes multiline blocks before choosing a title or clipping an assistant reply", () => {
    expect(extractActivityTitle([{ kind: "user", text: block }, { kind: "user", text: "检查日志" }])).toBe("检查日志");
    expect(extractActivityTitle([{ kind: "user", text: block }])).toBeUndefined();
    expect(sanitizeNativeAgentTitle(`分析日志 ${block}`)).toBe("分析日志");
    expect(extractActivitySummary(`**已完成** ${block} ${path}`)).toBe("已完成");
    expect(latestAssistantText([{ kind: "assistant", text: `${block} 已处理 ${path}` }])).toEqual({ text: "已处理" });
  });

  it("does not leak the staged path into the enrichment request", async () => {
    const summarize = vi.fn().mockResolvedValue(undefined);
    const reader = new ActivityPreviewReader(async () => ({
      available: true, headEvents: [{ kind: "user", text: `解析文件\n${block}` }],
      events: [{ kind: "assistant", text: `文件已解析 ${path}` }],
    }), { aiSummary: { summarize } });
    expect(await reader.preview({ hostId: "h", sessionId: "s", useAiSummary: true })).toMatchObject({ title: "解析文件", text: "文件已解析" });
    expect(summarize).toHaveBeenCalledOnce();
    expect(JSON.stringify(summarize.mock.calls)).not.toMatch(/secret.pdf|private-report|elo_attachments/u);
  });
});
