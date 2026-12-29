import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityBadgeText,
  activityChannels,
  ACTIVITY_PREVIEW_MAX_CHARS,
  ACTIVITY_REDACTED,
  DEFAULT_ACTIVITY_AI_SUMMARY_SETTINGS,
  formatActivityModelLabel,
  type ActivityAiSummarySettingsSnapshot,
} from "../../shared/activity";
import type { Language } from "../../shared/contracts";
import type { ActivityAiSummaryService } from "./activity-ai-summary";
import {
  ActivityPreviewReader,
  clipPreview,
  extractActivityModel,
  extractActivityProgress,
  extractActivitySummary,
  extractActivityTitle,
  latestAssistantText,
  sanitizeNativeAgentTitle,
} from "./activity-preview";
import { ActivityFocusQueue } from "./focus-queue";
import { activityHandlers, registerActivityIpc } from "./register-activity-ipc";
import { createSessionNotifier, type NotificationLike } from "./session-notifications";

const ipc = vi.hoisted(() => ({ handlers: new Map<string, (event: unknown, input: unknown) => unknown>() }));
vi.mock("electron", () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (event: unknown, input: unknown) => unknown) => ipc.handlers.set(channel, handler)),
    removeHandler: vi.fn((channel: string) => ipc.handlers.delete(channel)),
  },
}));

class FakeNotification implements NotificationLike {
  static made: FakeNotification[] = [];
  readonly listeners = new Map<string, () => void>();
  shown = false;
  constructor(readonly options: { title: string; body: string }) {
    FakeNotification.made.push(this);
  }
  on(event: "click" | "close" | "failed", listener: () => void): this {
    this.listeners.set(event, listener);
    return this;
  }
  show(): void {
    this.shown = true;
  }
  fire(event: "click" | "close" | "failed"): void {
    this.listeners.get(event)?.();
  }
}

beforeEach(() => {
  FakeNotification.made = [];
  ipc.handlers.clear();
});

describe("a session notification", () => {
  it("opens the session it is about when clicked, and is kept alive until then", () => {
    const focus = vi.fn();
    const notifier = createSessionNotifier({ isSupported: () => true, create: (options) => new FakeNotification(options), focus });
    notifier.show({ title: "Session 已完成", body: "alpha 已停止输出", focus: { hostId: "h1", sessionId: "s-a" } });
    const [notification] = FakeNotification.made;
    expect(notification.shown).toBe(true);
    expect(notifier.pending).toBe(1);
    notification.fire("click");
    expect(focus).toHaveBeenCalledWith({ hostId: "h1", sessionId: "s-a" });
    expect(notifier.pending).toBe(0);
  });

  it("lets go of one closed unclicked, keeps a bounded number, and has no click without a session", () => {
    const focus = vi.fn();
    const notifier = createSessionNotifier({ isSupported: () => true, create: (options) => new FakeNotification(options), focus, keep: 2 });
    notifier.show({ title: "t", body: "b" });
    expect(FakeNotification.made[0].listeners.has("click")).toBe(false);
    expect(notifier.pending).toBe(0);
    for (const id of ["a", "b", "c"]) notifier.show({ title: "t", body: "b", focus: { hostId: "h", sessionId: id } });
    expect(notifier.pending).toBe(2);
    FakeNotification.made[3].fire("close");
    expect(notifier.pending).toBe(1);
  });

  it("shows nothing where notifications are not supported", () => {
    const notifier = createSessionNotifier({ isSupported: () => false, create: (options) => new FakeNotification(options), focus: vi.fn() });
    notifier.show({ title: "t", body: "b" });
    expect(FakeNotification.made).toHaveLength(0);
  });
});

describe("the activity IPC", () => {
  it("checks a notification's text and target before showing it", () => {
    const notify = vi.fn();
    const handlers = activityHandlers({ notify });
    handlers[activityChannels.notify]({ title: "Session 已完成", body: "alpha", focus: { hostId: "h1", sessionId: "s-a" } });
    expect(notify).toHaveBeenCalledWith({ title: "Session 已完成", body: "alpha", focus: { hostId: "h1", sessionId: "s-a" } });
    handlers[activityChannels.notify]({ title: "t", body: "b" });
    expect(notify).toHaveBeenLastCalledWith({ title: "t", body: "b" });
    expect(() => handlers[activityChannels.notify]({ title: "t", body: "b", focus: { hostId: "h1" } })).toThrow("Invalid notification target");
    expect(() => handlers[activityChannels.notify]({ title: "", body: "b" })).toThrow("Invalid notification");
  });

  it("accepts only a valid Agent notification setting and exposure report from the window", () => {
    const agentContext = vi.fn();
    const handlers = activityHandlers({ notify: vi.fn(), agentContext });
    const context = { enabled: false, language: "en", exposedSessions: [{ hostId: "h1", sessionId: "s1" }] };
    handlers[activityChannels.agentContext](context);
    expect(agentContext).toHaveBeenCalledWith(context);
    for (const invalid of [null, { ...context, enabled: "false" }, { ...context, language: "xx" }, { ...context, exposedSessions: ["s1"] }]) {
      expect(() => handlers[activityChannels.agentContext](invalid)).toThrow("Invalid Agent notification context");
    }
    expect(agentContext).toHaveBeenCalledTimes(1);
  });

  it("sets the Dock badge to the bell's count, clearing it at zero", () => {
    const setBadge = vi.fn();
    const handlers = activityHandlers({ notify: vi.fn(), setBadge });
    handlers[activityChannels.badge]({ count: 3 });
    handlers[activityChannels.badge]({ count: 0 });
    handlers[activityChannels.badge]({ count: 250 });
    expect(setBadge.mock.calls.map(([text]) => text)).toEqual(["3", "", "99+"]);
    expect(() => handlers[activityChannels.badge]({ count: "3" })).toThrow("Invalid badge count");
    // Without a Dock it does nothing.
    expect(() => activityHandlers({ notify: vi.fn() })[activityChannels.badge]({ count: 2 })).not.toThrow();
    expect(activityBadgeText(Number.NaN)).toBe("");
  });

  it("asks for a preview only of a named session", async () => {
    const preview = vi.fn(async () => ({ available: true as const, text: "done" }));
    const handlers = activityHandlers({ notify: vi.fn(), preview });
    await expect(handlers[activityChannels.preview]({ hostId: "h1", sessionId: "s-a", extra: 1 })).resolves.toEqual({ available: true, text: "done" });
    expect(preview).toHaveBeenCalledWith({ hostId: "h1", sessionId: "s-a" });
    await expect(handlers[activityChannels.preview]({ hostId: "h1" })).rejects.toThrow("Invalid activity preview request");
  });

  it("passes valid preview options through as supplied", async () => {
    const preview = vi.fn(async () => ({ available: true as const, text: "done" }));
    const handlers = activityHandlers({ notify: vi.fn(), preview });
    const target = { hostId: "h1", sessionId: "s-a" };
    const enriched = { ...target, eventId: "event".padEnd(512, "a"), useAiSummary: true };
    await handlers[activityChannels.preview](enriched);
    expect(preview).toHaveBeenLastCalledWith(enriched);
    await handlers[activityChannels.preview]({ ...target, useAiSummary: false });
    expect(preview).toHaveBeenLastCalledWith({ ...target, useAiSummary: false });
    for (const options of [{ eventId: "a".repeat(513) }, { eventId: 42 }, { useAiSummary: "true" }]) {
      await expect(handlers[activityChannels.preview]({ ...target, ...options })).rejects.toThrow("Invalid activity");
    }
    expect(preview).toHaveBeenCalledTimes(2);
  });

  it("validates session title IPC reads and writes", async () => {
    const snapshot = { s1: { title: "iOS UI Redesign Planning", source: "native" as const, updatedAt: 1 } };
    const sessionTitlesGet = vi.fn(async () => snapshot);
    const sessionTitleSet = vi.fn(async () => snapshot);
    const handlers = activityHandlers({ notify: vi.fn(), sessionTitlesGet, sessionTitleSet });
    await expect(handlers[activityChannels.sessionTitlesGet](undefined)).resolves.toEqual(snapshot);
    await expect(handlers[activityChannels.sessionTitleSet]({ sessionId: "s1", title: "Custom" })).resolves.toEqual(snapshot);
    expect(sessionTitleSet).toHaveBeenCalledWith({ sessionId: "s1", title: "Custom" });
    await expect(handlers[activityChannels.sessionTitleSet]({ sessionId: "s1" })).resolves.toEqual(snapshot);
    expect(sessionTitleSet).toHaveBeenLastCalledWith({ sessionId: "s1" });
    for (const invalid of [null, [], { sessionId: "" }, { sessionId: "s1", title: 42 }, { sessionId: "s1", title: "a".repeat(201) }]) {
      await expect(handlers[activityChannels.sessionTitleSet](invalid)).rejects.toThrow("Invalid session");
    }
  });

  it("registers settings handlers on the trusted main frame and validates writes", async () => {
    const settings = { enabled: true, provider: "openai", models: { deepseek: "", openai: "my-model", custom: "" } } as const;
    const snapshot: ActivityAiSummarySettingsSnapshot = {
      settings,
      resolved: { ready: true, provider: "openai", providerLabel: "OpenAI", model: "my-model" },
      availableProviders: { deepseek: false, openai: true, custom: false },
    };
    const aiSummarySettingsGet = vi.fn(async () => snapshot);
    const aiSummarySettingsSave = vi.fn(async (_input: unknown) => snapshot);
    const dispose = registerActivityIpc({ notify: vi.fn(), aiSummarySettingsGet, aiSummarySettingsSave }, () => true);
    try {
      const sender = { mainFrame: {} };
      const trusted = { sender, senderFrame: sender.mainFrame };
      const get = ipc.handlers.get(activityChannels.aiSummarySettingsGet)!;
      const save = ipc.handlers.get(activityChannels.aiSummarySettingsSave)!;
      expect(() => get({ sender, senderFrame: {} }, undefined)).toThrow("Untrusted activity request");
      await expect(get(trusted, undefined)).resolves.toEqual(snapshot);
      await expect(save(trusted, settings)).resolves.toEqual(snapshot);
      expect(aiSummarySettingsGet).toHaveBeenCalledOnce();
      expect(aiSummarySettingsSave).toHaveBeenCalledWith(settings);
      for (const invalid of [
        null, [], { enabled: "true" }, { provider: "gemini" }, { models: [] }, { models: { openai: 42 } },
        { models: { openai: "sk-proj-synthetic-invalid-key" } },
      ]) {
        await expect(save(trusted, invalid)).rejects.toThrow();
      }
      expect(aiSummarySettingsSave).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
    }
    expect(ipc.handlers.size).toBe(0);
  });

  it("uses a disabled settings snapshot when the AI summary dependency is absent", async () => {
    const handlers = activityHandlers({ notify: vi.fn() });
    const snapshot = await handlers[activityChannels.aiSummarySettingsGet](undefined);
    expect(snapshot).toMatchObject({
      settings: DEFAULT_ACTIVITY_AI_SUMMARY_SETTINGS,
      availableProviders: { deepseek: false, openai: false, custom: false },
      resolved: { ready: false, provider: "deepseek" },
    });
    await expect(handlers[activityChannels.aiSummarySettingsSave]({ enabled: true })).resolves.toEqual(snapshot);
  });

  it("answers only the window's own frame", () => {
    const notify = vi.fn();
    const dispose = registerActivityIpc({ notify }, () => true);
    const handler = ipc.handlers.get(activityChannels.notify)!;
    const sender = { mainFrame: {} };
    expect(() => handler({ sender, senderFrame: {} }, { title: "t", body: "b" })).toThrow("Untrusted activity request");
    handler({ sender, senderFrame: sender.mainFrame }, { title: "t", body: "b" });
    expect(notify).toHaveBeenCalledTimes(1);
    dispose();
    expect(ipc.handlers.size).toBe(0);
  });
});

describe("the latest reply preview", () => {
  it("is the Agent's last reply in the record's tail, clipped", () => {
    expect(latestAssistantText([
      { kind: "user", text: "fix it" },
      { kind: "assistant", text: "Looking.", at: "t1" },
      { kind: "tool", text: "{}" },
      { kind: "assistant", text: "  All tests pass now.  ", at: "t2" },
      { kind: "result", text: "ok" },
    ])).toEqual({ text: "All tests pass now.", at: "t2" });
    expect(latestAssistantText([{ kind: "user", text: "hi" }])).toBeUndefined();
    expect(latestAssistantText("nope")).toBeUndefined();
    const long = "字".repeat(ACTIVITY_PREVIEW_MAX_CHARS + 50);
    expect(clipPreview(long)).toHaveLength(ACTIVITY_PREVIEW_MAX_CHARS);
    expect(clipPreview(long).endsWith("…")).toBe(true);
    expect(clipPreview(`${"a".repeat(ACTIVITY_PREVIEW_MAX_CHARS - 2)}😀😀`).endsWith("\ud83d…")).toBe(false);
  });

  it("reads a small tail, one read per session in flight and two hosts at once at most", async () => {
    const pending: Array<() => void> = [];
    const read = vi.fn((input: { hostId: string; sessionId: string; cursor: string }) => new Promise<unknown>((resolve) => {
      pending.push(() => resolve({ available: true, events: [{ kind: "assistant", text: `reply ${input.sessionId}` }] }));
    }));
    const reader = new ActivityPreviewReader(read, { concurrency: 2 });
    const a1 = reader.preview({ hostId: "h", sessionId: "a" });
    const a2 = reader.preview({ hostId: "h", sessionId: "a" });
    expect(a1).toBe(a2);
    const b = reader.preview({ hostId: "h", sessionId: "b" });
    const c = reader.preview({ hostId: "h", sessionId: "c" });
    await Promise.resolve();
    expect(read).toHaveBeenCalledTimes(2);
    expect(JSON.parse(read.mock.calls[0][0].cursor)).toEqual({ tail: 128 * 1024, head: 64 * 1024 });
    pending.shift()!();
    await expect(a1).resolves.toEqual({ available: true, text: "reply a" });
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3));
    pending.splice(0).forEach((resolve) => resolve());
    await expect(b).resolves.toEqual({ available: true, text: "reply b" });
    await expect(c).resolves.toEqual({ available: true, text: "reply c" });
  });

  it("says why there is no preview", async () => {
    let language: Language = "zh-CN";
    const reader = new ActivityPreviewReader(async (input) => {
      if (input.sessionId === "gone") throw new Error("此会话暂未识别到运行中的 Agent。");
      if (input.sessionId === "none") return { available: true, events: [{ kind: "user", text: "hi" }] };
      if (input.sessionId === "closed") return { available: false, reason: "Connection closed" };
      if (input.sessionId === "reply") return { available: true, events: [{ kind: "assistant", text: "处理完成\nPGPASSWORD=hunter2 psql" }] };
      if (input.sessionId === "blank") return { available: false };
      return { available: false, reason: "没装 Moshi Hooks" };
    }, { getLanguage: () => language });
    await expect(reader.preview({ hostId: "h", sessionId: "gone" })).resolves.toEqual({ available: false, reason: "此会话暂未识别到运行中的 Agent。" });
    await expect(reader.preview({ hostId: "h", sessionId: "none" })).resolves.toEqual({ available: false, reason: "记录末尾没有 Agent 的回复" });
    await expect(reader.preview({ hostId: "h", sessionId: "x" })).resolves.toEqual({ available: false, reason: "没装 Moshi Hooks" });

    language = "en";
    for (const sessionId of ["gone", "x", "blank"]) {
      await expect(reader.preview({ hostId: "h", sessionId })).resolves.toEqual({
        available: false, reason: "The agent's session record is unavailable.",
      });
    }
    await expect(reader.preview({ hostId: "h", sessionId: "none" })).resolves.toEqual({
      available: false, reason: "There is no agent reply at the end of the session record.",
    });
    await expect(reader.preview({ hostId: "h", sessionId: "closed" })).resolves.toEqual({ available: false, reason: "Connection closed" });
    await expect(reader.preview({ hostId: "h", sessionId: "reply" })).resolves.toMatchObject({
      available: true, text: "处理完成\n[Redacted: may contain a secret]",
    });
  });
});

describe("a notification clicked before the window listens", () => {
  it("waits in main until the window takes it, once, and goes stale after a minute", () => {
    let now = 1_000;
    const queue = new ActivityFocusQueue(() => now);
    queue.offer({ hostId: "h1", sessionId: "s-a" });
    const handlers = activityHandlers({ notify: vi.fn(), takeFocus: () => queue.take() });
    expect(handlers[activityChannels.focusTake](undefined)).toEqual({ hostId: "h1", sessionId: "s-a" });
    expect(handlers[activityChannels.focusTake](undefined)).toBeNull();
    queue.offer({ hostId: "h1", sessionId: "s-b" });
    now += 61_000;
    expect(queue.take()).toBeUndefined();
    // Without a queue there is nothing to take.
    expect(activityHandlers({ notify: vi.fn() })[activityChannels.focusTake](undefined)).toBeNull();
  });

  it("is queued when clicked, and the window is nudged to take it", () => {
    const queue = new ActivityFocusQueue();
    const nudge = vi.fn();
    const notifier = createSessionNotifier({ isSupported: () => true, create: (options) => new FakeNotification(options), focus: (target) => { queue.offer(target); nudge(); } });
    notifier.show({ title: "t", body: "b", focus: { hostId: "h1", sessionId: "s-a" } });
    FakeNotification.made[0].fire("click");
    expect(nudge).toHaveBeenCalledTimes(1);
    expect(queue.take()).toEqual({ hostId: "h1", sessionId: "s-a" });
  });
});

describe("previews and notifications keep secrets out", () => {
  it("hides lines of a reply that hold a key before it is clipped, kept or sent", () => {
    const reply = [
      "Set these and rerun:",
      `OPENAI_API_KEY=sk-proj-${"test".repeat(4)}1`,
      "KEY=9f8e7d6c5b4a",
      `export GH=ghp_${"test".repeat(5)}2`,
      `Slack: xoxb-${"test".repeat(5)}3`,
      `${"-----BEGIN"} OPENSSH PRIVATE KEY-----`,
      "synthetic-key-body",
      `${"-----END"} OPENSSH PRIVATE KEY-----`,
      "Then open https://example.com/list?page=2 and https://example.com/hook?token=abc123",
      "All tests pass.",
    ].join("\n");
    const text = latestAssistantText([{ kind: "assistant", text: reply }])!.text;
    for (const secret of ["sk-proj", "9f8e7d6c5b4a", "ghp_", "xoxb-", "synthetic-key-body", "BEGIN OPENSSH", "token=abc123"]) expect(text).not.toContain(secret);
    expect(text).toContain("Set these and rerun:");
    expect(text).toContain("All tests pass.");
    expect(text.match(/Redacted/gu)).toHaveLength(6);
  });

  it("hides what Bot export refuses too: credentials named in Chinese, in a URL's sign-in part, or glued to a word", () => {
    const reply = "Connect with:\n服务器密码：Abc@12345\npostgres://admin:s3cret@db:5432/x\nPGPASSWORD=hunter2 psql\nDone.";
    const text = latestAssistantText([{ kind: "assistant", text: reply }])!.text;
    for (const secret of ["Abc@12345", "s3cret", "hunter2"]) expect(text).not.toContain(secret);
    expect(text).toContain("Connect with:");
    expect(text).toContain("Done.");
    const notify = vi.fn();
    activityHandlers({ notify })[activityChannels.notify]({ title: "t", body: "PGPASSWORD=hunter2 psql" });
    expect(notify.mock.calls[0][0].body).not.toContain("hunter2");
  });

  it("hides a credential split over two lines, in a preview and in a notification body", () => {
    for (const secret of ["服务器密码：\nAbc@12345", "PGPASSWORD=\nhunter2 psql"]) {
      const text = latestAssistantText([{ kind: "assistant", text: `Here:\n${secret}\nDone.` }])!.text;
      expect(text, secret).not.toMatch(/Abc@12345|hunter2/u);
      expect(text).toContain("Done.");
      const notify = vi.fn();
      activityHandlers({ notify })[activityChannels.notify]({ title: "t", body: secret });
      expect(notify.mock.calls[0][0].body, secret).not.toMatch(/Abc@12345|hunter2/u);
    }
  });

  const yamlPasswords = ["|", ">", "|-", ">-", "|+", ">+", ""].map((indicator) => `password: ${indicator}\n  hunter2`);

  it.each(yamlPasswords)("hides a multi-line password in a preview: %s", (yaml) => {
    const text = latestAssistantText([{ kind: "assistant", text: `Config:\n${yaml}\nDone.` }])!.text;
    expect(text).not.toContain("hunter2");
    expect(text).toContain("Config:");
    expect(text).toContain("Done.");
  });

  it.each(yamlPasswords)("hides a multi-line password in a notification body: %s", (yaml) => {
    const notify = vi.fn();
    activityHandlers({ notify })[activityChannels.notify]({ title: "t", body: `Config:\n${yaml}\nDone.` });
    const body = notify.mock.calls[0][0].body;
    expect(body).not.toContain("hunter2");
    expect(body).toContain("Config:");
    expect(body).toContain("Done.");
  });

  it("leaves a reply with no key as it is, and hides a key in a notification's body", () => {
    expect(latestAssistantText([{ kind: "assistant", text: "The key is to run the tests first.\nDone: 12 passed." }])!.text)
      .toBe("The key is to run the tests first.\nDone: 12 passed.");
    const notify = vi.fn();
    activityHandlers({ notify })[activityChannels.notify]({ title: "Session 已完成", body: "token: abc123def" });
    expect(notify.mock.calls[0][0].body).not.toContain("abc123def");
  });
});

describe("card context extraction (title, summary, model, progress)", () => {
  it("extracts a clean semantic title from the earliest meaningful user message and skips secrets", () => {
    expect(extractActivityTitle([
      { kind: "user", text: "请帮我修复 A 股日线复权接口超时与重试逻辑。顺便看 /var/folders/v1/tmp/a.png" },
      { kind: "assistant", text: "好的" },
    ])).toBe("修复 A 股日线复权接口超时与重试逻辑");

    expect(extractActivityTitle([
      { kind: "user", text: "继续" },
      { kind: "user", text: "优化分布式查询 Planner 聚合下推" },
    ])).toBe("优化分布式查询 Planner 聚合下推");

    expect(extractActivityTitle([
      { kind: "user", text: "PGPASSWORD=hunter2 psql" },
    ])).toBeUndefined();

    expect(extractActivityTitle([
      { kind: "user", text: "首先我切换到聊天模式排查发送失败" },
    ])).toBe("我切换到聊天模式排查发送失败");

    expect(extractActivityTitle([
      { kind: "user", text: "<environment_context>\n<cwd>/srv/app</cwd>\n</environment_context>" },
      { kind: "user", text: "# AGENTS.md instructions for /srv/app\n\nBe concise." },
      { kind: "user", text: "实现收件箱智能摘要开关" },
    ])).toBe("实现收件箱智能摘要开关");
  });

  it("extracts concise summary, model label, and checklist/tool progress in ActivityPreviewReader", async () => {
    const reader = new ActivityPreviewReader(async () => ({
      available: true,
      events: [
        { kind: "user", text: "请帮我把收件箱做成卡片视图并加设置开关" },
        { kind: "tool", name: "edit_file", text: "{}" },
        {
          kind: "assistant",
          model: "claude-sonnet-4-6-20260101",
          text: "## 完成情况\n- [x] 新增卡片样式\n- [x] 合并设置按钮\n- [ ] 补齐回归测试\n\n`ActivityPanel.tsx` 已更新。",
        },
      ],
    }));
    const preview = await reader.preview({ hostId: "h1", sessionId: "s1" });
    expect(preview).toMatchObject({
      available: true,
      title: "把收件箱做成卡片视图并加设置开关",
      model: "claude-sonnet-4-6-20260101",
      progress: "2/3",
    });
    if (preview.available) {
      expect(preview.summary).toContain("ActivityPanel.tsx 已更新");
      expect(preview.summary).not.toContain("##");
    }
    expect(extractActivityModel([{ kind: "metadata", model: "gemini-2.5-pro-preview" }])).toBe("gemini-2.5-pro-preview");
    expect(extractActivityProgress([{ kind: "tool", name: "run_command" }])).toBe("run_command");
    expect(extractActivitySummary("All tests pass.")).toBeUndefined();
    expect(formatActivityModelLabel("claude-sonnet-4-6-20260101")).toBe("Sonnet 4.6");
    expect(formatActivityModelLabel("gemini-2.5-pro-preview")).toBe("Gemini 2.5 Pro");
    expect(formatActivityModelLabel("gpt-5.4")).toBe("GPT-5.4");
  });

  it("merges only populated AI fields and keeps the rule preview when enrichment is unavailable", async () => {
    const events = [
      { kind: "user", text: "修复重试逻辑" },
      { kind: "tool", name: "run_tests" },
      { kind: "assistant", text: "## 等待验收", at: "t1", model: "gpt-5.4" },
    ];
    const summarize = vi.fn<ActivityAiSummaryService["summarize"]>();
    summarize
      .mockResolvedValueOnce({ title: "改进请求重试", summary: "测试通过，等待验收。", progress: " " })
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("offline"));
    const reader = new ActivityPreviewReader(async () => ({ available: true, events }), { aiSummary: { summarize } });
    const target = { hostId: "h", sessionId: "s", eventId: "e1" };
    const raw = await reader.preview(target);
    expect(raw).toEqual({
      available: true, text: "## 等待验收", at: "t1", title: "修复重试逻辑", summary: "等待验收", model: "gpt-5.4", progress: "run_tests",
    });
    expect(summarize).not.toHaveBeenCalled();
    await expect(reader.preview({ ...target, useAiSummary: true })).resolves.toEqual({
      ...raw, title: "改进请求重试", summary: "测试通过，等待验收。", summarySource: "llm",
    });
    expect(summarize).toHaveBeenCalledWith({ sessionId: "s", eventId: "e1", events, fallbackText: "## 等待验收", language: "en" });
    await expect(reader.preview({ ...target, useAiSummary: true })).resolves.toEqual(raw);
    await expect(reader.preview({ ...target, useAiSummary: true })).resolves.toEqual(raw);
  });

  it("deduplicates AI previews per event and lets raw previews resolve during enrichment", async () => {
    const read = vi.fn(async () => ({ available: true, events: [{ kind: "assistant", text: "done" }] }));
    const pending: Array<(value: { title: string }) => void> = [];
    const summarize = vi.fn(() => new Promise<{ title: string }>((resolve) => pending.push(resolve)));
    const reader = new ActivityPreviewReader(read, { concurrency: 1, aiSummary: { summarize } });
    const input = { hostId: "h", sessionId: "s", eventId: "e1", useAiSummary: true };
    const first = reader.preview(input);
    expect(reader.preview(input)).toBe(first);
    const second = reader.preview({ ...input, eventId: "e2" });
    await expect(reader.preview({ ...input, useAiSummary: false })).resolves.toEqual({ available: true, text: "done" });
    expect(read).toHaveBeenCalledTimes(3);
    expect(summarize).toHaveBeenCalledTimes(2);
    pending[0]({ title: "第一轮" });
    pending[1]({ title: "第二轮" });
    await expect(first).resolves.toEqual({ available: true, text: "done", title: "第一轮", summarySource: "llm" });
    await expect(second).resolves.toEqual({ available: true, text: "done", title: "第二轮", summarySource: "llm" });
  });

  it("fixes the language at preview entry and only deduplicates requests in that language", async () => {
    let language: Language = "zh-CN";
    const events = [{ kind: "assistant", text: "Done\nPGPASSWORD=hunter2 psql" }];
    const read = vi.fn(async () => ({ available: true, events }));
    const summarize = vi.fn<ActivityAiSummaryService["summarize"]>(async ({ language }) =>
      ({ title: language === "en" ? "Work finished" : "工作完成" }));
    const reader = new ActivityPreviewReader(read, { concurrency: 1, aiSummary: { summarize }, getLanguage: () => language });
    const input = { hostId: "h", sessionId: "s", eventId: "e1", useAiSummary: true };
    const chinese = reader.preview(input);
    language = "en";
    const english = reader.preview(input);
    expect(chinese).not.toBe(english);
    expect(reader.preview(input)).toBe(english);
    expect(reader.preview(input, "zh-CN")).toBe(chinese);
    await expect(chinese).resolves.toMatchObject({ title: "工作完成", text: expect.stringContaining(ACTIVITY_REDACTED) });
    await expect(english).resolves.toMatchObject({ title: "Work finished", text: expect.stringContaining("[Redacted: may contain a secret]") });
    expect(read).toHaveBeenCalledTimes(2);
    expect(summarize.mock.calls.map(([input]) => input.language)).toEqual(["zh-CN", "en"]);
  });

  it("prefers headEvents for initial rule title, forwards headEvents to AI, and keeps locked AI title on non-AI reads", async () => {
    let aiEnabled = true;
    const summarize = vi.fn<ActivityAiSummaryService["summarize"]>(async () => ({
      title: "锁定初始任务标题",
      summary: "整体总结：已完成收件箱修复并通过回归。",
    }));
    const peekTitle = vi.fn(() => "锁定初始任务标题");
    const reader = new ActivityPreviewReader(
      async () => ({
        available: true,
        identity: "conv-1",
        headEvents: [{ id: "u0", kind: "user", text: "最初任务：重构收件箱摘要与标题锁定" }],
        events: [
          { id: "u5", kind: "user", text: "帮我看下 56 上还有后台任务吗" },
          { id: "a5", kind: "assistant", text: "56 上已经没有在跑的任务了。" },
        ],
      }),
      {
        aiSummary: {
          summarize,
          isEnabled: () => aiEnabled,
          peekTitle,
        },
      },
    );

    const aiPreview = await reader.preview({ hostId: "h", sessionId: "s", eventId: "e2", useAiSummary: true }, "zh-CN");
    expect(aiPreview).toMatchObject({ available: true, title: "锁定初始任务标题", summarySource: "llm" });
    expect(summarize).toHaveBeenCalledWith(expect.objectContaining({
      conversationId: "conv-1",
      headEvents: [{ id: "u0", kind: "user", text: "最初任务：重构收件箱摘要与标题锁定" }],
    }));

    // While working/waiting (useAiSummary: false), keep the locked AI title when AI summary is enabled.
    const workingPreview = await reader.preview({ hostId: "h", sessionId: "s", useAiSummary: false }, "zh-CN");
    expect(workingPreview).toMatchObject({ available: true, title: "锁定初始任务标题" });

    // When AI summary is turned off, fall back to the initial title from headEvents (not the later tail message).
    aiEnabled = false;
    const rulePreview = await reader.preview({ hostId: "h", sessionId: "s", eventId: "e3", useAiSummary: false }, "zh-CN");
    expect(rulePreview).toMatchObject({ available: true, title: "最初任务：重构收件箱摘要与标题锁定" });
  });

  it("prefers sanitized native agent titles and skips bare slash commands during rule extraction", async () => {
    expect(sanitizeNativeAgentTitle("  Agy 桌面端语音调整\n")).toBe("Agy 桌面端语音调整");
    expect(sanitizeNativeAgentTitle("Untitled")).toBeUndefined();
    expect(sanitizeNativeAgentTitle("OPENAI_API_KEY=sk-proj-synthetic-secret-123456")).toBeUndefined();
    expect(extractActivityTitle([
      { kind: "user", text: "/model gemini-4" },
      { kind: "user", text: "帮我总结侧边栏会话标题\n/var/folders/v1/moshi-hub-images-501/img.png" },
    ])).toBe("总结侧边栏会话标题");

    const summarize = vi.fn<ActivityAiSummaryService["summarize"]>()
      .mockResolvedValueOnce({ title: "LLM Title", summary: "已完成调整。" })
      .mockResolvedValueOnce(undefined);
    const reader = new ActivityPreviewReader(
      async () => ({
        available: true,
        nativeTitle: "Agy 桌面端语音调整",
        events: [
          { kind: "user", text: "调整语音" },
          { kind: "assistant", text: "已完成语音调整。" },
        ],
      }),
      { aiSummary: { summarize } },
    );

    const enriched = await reader.preview({ hostId: "h", sessionId: "s", eventId: "e1", useAiSummary: true }, "zh-CN");
    expect(enriched).toMatchObject({ available: true, title: "Agy 桌面端语音调整", summary: "已完成调整。", summarySource: "llm" });
    const fallback = await reader.preview({ hostId: "h", sessionId: "s", eventId: "e2", useAiSummary: true }, "zh-CN");
    expect(fallback).toMatchObject({ available: true, title: "Agy 桌面端语音调整" });
    expect(fallback).not.toHaveProperty("summarySource", "llm");
  });

  it("uses stable agentSessionID instead of rolling identity when scoping AI title locks", async () => {
    let identity = "1".repeat(64);
    const summarize = vi.fn<ActivityAiSummaryService["summarize"]>(async () => ({
      title: "初始任务标题",
      summary: "已完成。",
    }));
    const peekTitle = vi.fn(() => "初始任务标题");
    const reader = new ActivityPreviewReader(
      async () => ({
        available: true,
        agentSessionID: "7d34091e-663b-4069-b76f-9ab59918cad6",
        identity,
        events: [{ id: "a1", kind: "assistant", text: "完成了。" }],
      }),
      { aiSummary: { summarize, isEnabled: () => true, peekTitle } },
    );

    await reader.preview({ hostId: "h", sessionId: "s", eventId: "e1", useAiSummary: true }, "zh-CN");
    identity = "2".repeat(64);
    await reader.preview({ hostId: "h", sessionId: "s", useAiSummary: false }, "zh-CN");

    expect(summarize).toHaveBeenCalledWith(expect.objectContaining({
      conversationId: "7d34091e-663b-4069-b76f-9ab59918cad6",
    }));
    expect(peekTitle).toHaveBeenCalledWith(expect.objectContaining({
      conversationId: "7d34091e-663b-4069-b76f-9ab59918cad6",
    }));
  });
});

