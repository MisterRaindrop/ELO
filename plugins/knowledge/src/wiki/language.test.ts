// @vitest-environment jsdom
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";

let change: ((language: "zh-CN" | "en") => void) | undefined;
let push: (event: string, payload: unknown) => void;
const listeners = new Map<string, (payload: unknown) => void>();
const hanOrFullwidth = /[\p{Script=Han}\u3000-\u303f\uff00-\uffef]/u;
const defaultRequest = async (name: string, input?: { section?: string }): Promise<unknown> => {
  switch (name) {
    case "dashboard":
      return input?.section === "knowledge"
        ? { assets: { experience: 0, skill: 0, report: 0 } }
        : {
          assets: { sessions: 0, documents: 0, pending: 0 },
          collection: { value: { selected: [], online: [], invalid: [], lastCollect: null } },
          model: { value: { ready: false, mode: "none", reasonCode: "missing_key" }, backlog: 0, recentBacklog: 0 },
          mcp: { value: { running: false, configured: false, mayWrite: false } },
          push: { value: { remoteSet: false, lastPushAt: null } },
        };
    case "jobs.list": return { jobs: [] };
    case "sessions.list": return { sessions: [] };
    case "knowledge.list": return { entries: [] };
    case "pending.list": return { items: [] };
    case "documents.list": return { documents: [] };
    default: return {};
  }
};
const request = vi.fn(defaultRequest);

async function mount(language: "zh-CN" | "en" = "zh-CN") {
  document.body.innerHTML = /<body>([\s\S]*)<\/body>/.exec(readFileSync(join(__dirname, "index.html"), "utf8"))![1].replace(/<script[\s\S]*?<\/script>/, "");
  push = (event, payload) => listeners.get(event)?.(payload);
  Object.defineProperty(window, "moshi", { configurable: true, value: {
    plugin: {
      request,
      on: (event: string, listener: (payload: unknown) => void) => { listeners.set(event, listener); return () => listeners.delete(event); },
    },
    shell: {
      getLanguage: async () => language,
      onLanguageChanged: (listener: typeof change) => { change = listener; return () => undefined; },
    },
  } });
  vi.resetModules();
  await import("./app");
  await vi.waitFor(() => expect(document.querySelector(".health-status")?.textContent).toMatch(/采集主机|computers/i));
}

const text = () => [
  document.title,
  document.body.textContent?.trim(),
  ...Array.from(document.querySelectorAll("[aria-label], [placeholder], [title]"), (el) =>
    [el.getAttribute("aria-label"), el.getAttribute("placeholder"), el.getAttribute("title")].filter(Boolean).join(" ")),
].join("\n");

function button(label: string): HTMLButtonElement {
  const result = Array.from(document.querySelectorAll("button")).find((el) => el.textContent === label);
  expect(result, label).toBeTruthy();
  return result!;
}

async function click(label: string): Promise<void> {
  button(label).click();
  await vi.waitFor(() => expect(document.querySelector("#list")?.textContent).not.toMatch(/加载中|Loading/));
}

afterEach(() => {
  document.body.innerHTML = "";
  change = undefined;
  listeners.clear();
  request.mockReset();
  request.mockImplementation(defaultRequest);
});

it("shows the Chinese dashboard and empty tabs in results-first order", async () => {
  await mount();
  const pages = [text()];
  for (const tab of ["待审核 (0)", "文档", "原始会话"]) {
    await click(tab);
    pages.push(text());
  }
  expect(pages).toMatchSnapshot();
});

it("uses only English UI copy on every tab and after live language changes", async () => {
  await mount("en");
  expect(document.documentElement.lang).toBe("en");
  expect(text()).not.toMatch(hanOrFullwidth);
  for (const tab of ["Pending review (0)", "Documents", "Raw sessions", "Knowledge"]) {
    await click(tab);
    expect(text()).not.toMatch(hanOrFullwidth);
  }
  change?.("zh-CN");
  await vi.waitFor(() => expect(document.querySelector("#tabs")?.textContent).toContain("待审核"));
  expect(document.documentElement.lang).toBe("zh-CN");
  change?.("en");
  await vi.waitFor(() => expect(text()).toContain("No knowledge yet"));
  expect(document.documentElement.lang).toBe("en");
  expect(text()).not.toMatch(hanOrFullwidth);
});

it("localizes populated health, job results and push errors without exposing raw diagnostics", async () => {
  request.mockImplementation(async (name, input) => {
    if (name === "dashboard" && input?.section === "knowledge") return { assets: {}, knowledgeError: "repository_unavailable" };
    if (name === "dashboard") return {
      assets: { sessions: 42, documents: 11, pending: 3 },
      collection: { value: { selected: [{ hostId: "a", name: "Lab" }], online: [], invalid: [{ hostId: "a", name: "Lab" }],
        lastCollect: { status: "partial", finishedAt: 2, errorCount: 1, changedSessions: 14, errors: ["原文错误："], hostResults: [{ hostId: "a", errorCode: "host_unreachable", error: "原文错误：" }] } } },
      model: { value: { ready: true, reasonCode: "cli_ready", model: "Codex", cliFallback: { budgets: { summary: { remaining: 11, limit: 30 } } } },
        backlog: 18, recentBacklog: 6, unrecoverable: 2, lastInference: { at: 1, errorCode: "budget_exhausted" } },
      mcp: { value: { running: true, configured: true, mayWrite: false } },
      push: { value: { remoteSet: true, lastPushAt: 1, errorCode: "push_failed", lastPushError: "推送失败：" } },
    };
    return defaultRequest(name, input);
  });
  await mount("en");
  expect(text()).toContain("Could not read the knowledge repository");
  expect(text()).toContain("Computer unreachable");
  expect(text()).toContain("Local CLI ready");
  expect(text()).toContain("Summary backlog: 18");
  expect(text()).toContain("Read only");
  expect(text()).toContain("Retry push");
  expect(text()).not.toMatch(hanOrFullwidth);
  push("job.state", { jobId: "retry", kind: "repo.retryPush", running: false, startedAt: 1, errorCode: "timeout" });
  await vi.waitFor(() => expect(text()).toContain("Operation timed out"));
  expect(text()).not.toMatch(hanOrFullwidth);
});

it("translates details and confirmation while preserving selected drafts and unsaved edits", async () => {
  const summary = { id: "s", hostId: "host", agent: "claude", title: "Session title", startedAt: 0, endedAt: 1, ended: true, outcome: "success", did: ["Work"], problems: ["Problem"], keyCommands: ["make"], documents: [] };
  request.mockImplementation(async (name, input) => {
    if (name === "sessions.list") return { sessions: [summary] };
    if (name === "session.get") return { summary, records: [{ role: "tool_result", ts: 0, text: "output", exitCode: 1 }], truncated: true };
    if (name === "pending.list") return { items: [{ id: "p", title: "Draft title", kind: "skill", action: "update", createdAt: 1 }] };
    if (name === "pending.get") return {
      item: { id: "p", title: "Draft title", name: "draft", kind: "skill", action: "update", targetId: "old", tags: [], keywords: ["test"], body: "User body", origin: "agent" },
      sources: [{ id: "s", summary, records: [], truncated: true }, { id: "missing", missing: true }],
      target: { title: "Old title", body: "Old body" },
    };
    if (name === "documents.list") return { documents: [{ id: "doc", name: "handoff.md", sessionId: null, sessionTitle: null, at: 1 }] };
    if (name === "document.get") return { document: { name: "handoff.md", content: "Handoff" } };
    return defaultRequest(name, input);
  });
  await mount("en");
  await click("Raw sessions");
  document.querySelector<HTMLButtonElement>("#list .row")!.click();
  await vi.waitFor(() => expect(document.querySelector("#detail h2")?.textContent).toBe("Session title"));
  expect(text()).not.toMatch(hanOrFullwidth);
  await click("Documents");
  expect(text()).toContain("Saved independently");
  expect(text()).not.toContain("undefined");
  document.querySelector<HTMLButtonElement>("#list .row")!.click();
  await vi.waitFor(() => expect(document.querySelector("#detail")?.textContent).toContain("Saved independently"));
  expect(text()).not.toMatch(hanOrFullwidth);
  await click("Pending review (0)");
  document.querySelector<HTMLInputElement>("#list input")!.click();
  document.querySelector<HTMLButtonElement>("#list .row")!.click();
  await vi.waitFor(() => expect(document.querySelector("textarea")).not.toBeNull());
  expect(text()).not.toMatch(hanOrFullwidth);
  const body = document.querySelector<HTMLTextAreaElement>("textarea")!;
  body.value = "My unsaved edit";
  button("Preview").click();
  button("Reject selected").click();
  expect(text()).toContain("Reject these 1 drafts?");
  change?.("zh-CN");
  await vi.waitFor(() => expect(document.querySelector("#list input")).not.toBeNull());
  expect(document.querySelector(".preview")?.textContent).toBe("My unsaved edit");
  expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain("确认");
  change?.("en");
  await vi.waitFor(() => expect(text()).toContain("Save changes"));
  await vi.waitFor(() => expect(document.querySelector<HTMLInputElement>("#list input")?.checked).toBe(true));
  expect(document.querySelector("textarea")?.value).toBe("My unsaved edit");
  expect(document.querySelector("#list .row.selected")).not.toBeNull();
  expect(text()).not.toMatch(hanOrFullwidth);
  expect(request.mock.calls.some(([name]) => /approve|update|reject/.test(name))).toBe(false);
});
