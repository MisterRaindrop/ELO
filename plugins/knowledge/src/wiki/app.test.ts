// @vitest-environment jsdom
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeHost, createFakeRaw, fakeSummary, said, type FakeHost, type FakeRaw } from "../knowledge/testing";
import { createKnowledgeWorker } from "../worker";

let host: FakeHost;
let raw: FakeRaw;
let requests: string[];
let inputs: { name: string; input: unknown }[];
let worker: ReturnType<typeof createKnowledgeWorker>;
let post: (event: string, payload?: unknown) => void;
let openSettings = vi.fn();

async function mountPanel(
  override?: (name: string, input: unknown) => Promise<unknown> | undefined,
): Promise<void> {
  const html = readFileSync(join(__dirname, "index.html"), "utf8");
  document.body.innerHTML = /<body>([\s\S]*)<\/body>/.exec(html)?.[1].replace(/<script[\s\S]*?<\/script>/, "") ?? "";
  const listeners = new Map<string, (payload: unknown) => void>();
  post = (event, payload) => listeners.get(event)?.(payload);
  host.panels = { post };
  worker = createKnowledgeWorker(host, raw);
  requests = [];
  inputs = [];
  (window as unknown as { moshi: unknown }).moshi = {
    plugin: {
      on(event: string, listener: (payload: unknown) => void) {
        listeners.set(event, listener);
        return () => listeners.delete(event);
      },
      // Same as the real bridge: JSON in, JSON out.
      request: async (name: string, input: unknown) => {
        requests.push(name);
        const value = JSON.parse(JSON.stringify(input ?? {}));
        inputs.push({ name, input: value });
        return JSON.parse(JSON.stringify(await (override?.(name, value) ?? worker.handlePanelRequest(name, value))));
      },
    },
    shell: { openSettings },
  };
  vi.resetModules();
  await import("./app");
}

function clickButton(text: string): void {
  const button = Array.from(document.querySelectorAll("button")).find((element) => element.textContent?.trim().startsWith(text));
  if (!button) throw new Error(`no button ${text}: ${document.body.textContent}`);
  button.click();
}

beforeEach(async () => {
  host = await createFakeHost();
  raw = createFakeRaw();
  openSettings = vi.fn();
});

afterEach(async () => {
  document.body.innerHTML = "";
  await worker?.dispose();
  await host.cleanup();
});

describe("wiki panel", () => {
  it("starts on knowledge, then reviews and approves a draft", async () => {
    raw.sessions.push(fakeSummary({ id: "host-a/claude/s1", title: "<img src=x onerror=alert(1)> 编译", did: ["修好了"] }));
    raw.records.set("host-a/claude/s1", [said("user", "帮我编译")]);
    await mountPanel();
    await vi.waitFor(() => expect(document.querySelector("#tabs .active")?.textContent).toBe("知识"));
    expect(document.querySelector("#detail h2")?.textContent).toBe("知识库状态");
    clickButton("原始会话");
    await vi.waitFor(() => expect(document.getElementById("list")?.textContent).toContain("编译"), { timeout: 10_000 });
    expect(document.querySelector("#list img")).toBeNull();

    await worker.callMcpTool("kb_propose_entry", { title: "编译经验", body: "## 步骤\n\n1. make\n\n<img src=x onerror=alert(1)>", sources: ["host-a/claude/s1"] }, { label: "Claude" });

    clickButton("待审核");
    await vi.waitFor(() => expect(document.getElementById("list")?.textContent).toContain("编译经验"), { timeout: 10_000 });
    expect(document.querySelector("#tabs")?.textContent).toContain("待审核 (1)");
    (document.querySelector("#list .row") as HTMLButtonElement).click();
    await vi.waitFor(() => expect(document.querySelector(".review-right")?.textContent).toContain("帮我编译"), { timeout: 10_000 });
    const textarea = document.querySelector("textarea") as HTMLTextAreaElement;
    expect(textarea.value).toContain("<img src=x onerror=alert(1)>");

    clickButton("预览");
    expect(document.querySelector(".preview h2")?.textContent).toBe("步骤");
    expect(document.querySelector(".preview img")).toBeNull();
    clickButton("编辑");

    textarea.value = "## 步骤\n\n1. make -j8";
    const keywords = document.querySelector<HTMLInputElement>('input[placeholder^="关键词"]')!;
    keywords.value = "parallel build, compiler error";
    clickButton("通过");
    await vi.waitFor(() => expect(document.getElementById("status")?.textContent).toContain("已写入知识层"), { timeout: 10_000 });
    const repoDir = join(host.dataDirPath, "knowledge");
    const file = execFileSync("git", ["ls-files", "experience"], { cwd: repoDir, encoding: "utf8" }).trim();
    expect(readFileSync(join(repoDir, file), "utf8")).toContain("make -j8");
    expect(readFileSync(join(repoDir, file), "utf8")).toContain("parallel build");
    await vi.waitFor(() => expect(document.querySelector("#tabs")?.textContent).toContain("待审核 (0)"), { timeout: 10_000 });

    clickButton("知识");
    await vi.waitFor(() => expect(document.getElementById("list")?.textContent).toContain("编译经验"), { timeout: 10_000 });
    (document.querySelector("#list .row") as HTMLButtonElement).click();
    await vi.waitFor(() => expect(document.querySelector("#detail .markdown li")?.textContent).toBe("make -j8"), { timeout: 10_000 });
  });

  it("rejects from the review tab", async () => {
    await mountPanel();
    await worker.callMcpTool("kb_propose_entry", { title: "没用的", body: "x" }, { label: "Claude" });
    clickButton("待审核");
    await vi.waitFor(() => expect(document.querySelectorAll("#list .row").length).toBe(1), { timeout: 10_000 });
    (document.querySelector("#list .row") as HTMLButtonElement).click();
    await vi.waitFor(() => expect(document.querySelector("textarea")).not.toBeNull(), { timeout: 10_000 });
    clickButton("拒绝");
    await vi.waitFor(() => expect(document.getElementById("status")?.textContent).toContain("已拒绝"), { timeout: 10_000 });
    expect(requests).toContain("pending.reject");
  });

  it("opens search hits at the matching record or pending draft and restores the previous tab", async () => {
    raw.sessions.push(fakeSummary({ id: "h/claude/a", title: "Compile session" }));
    raw.records.set("h/claude/a", [said("user", "Earlier"), said("assistant", "example-repo 怎么编译")]);
    await mountPanel((name) => name === "search" ? Promise.resolve({
      knowledge: [{ id: "draft:p", pendingId: "p", isPending: true, title: "Draft search hit", kind: "experience", snippet: "draft" }],
      raw: [{ sessionId: "h/claude/a", recordIndex: 1, ts: 2, snippet: "example-repo 怎么编译" }],
    }) : name === "pending.get" ? Promise.resolve({
      item: { id: "p", title: "Draft search hit", body: "Saved body", kind: "experience", origin: "session-end", tags: [], revision: 1 }, sources: [], target: null,
    }) : undefined);
    clickButton("文档");
    const search = document.getElementById("search") as HTMLInputElement;
    search.value = "example-repo";
    search.dispatchEvent(new Event("input"));
    await vi.waitFor(() => expect(document.getElementById("list")?.textContent).toContain("原始层（1）"), { timeout: 10_000 });
    const rows = document.querySelectorAll<HTMLButtonElement>("#list .row");
    rows[1].click();
    await vi.waitFor(() => expect(document.querySelector("#detail h2")?.textContent).toBe("Compile session"));
    expect(inputs).toContainEqual({ name: "session.get", input: { id: "h/claude/a", aroundIndex: 1 } });
    rows[0].click();
    await vi.waitFor(() => expect(document.querySelector("textarea")?.value).toBe("Saved body"));
    expect(inputs).toContainEqual({ name: "pending.get", input: { id: "p" } });
    search.value = "";
    search.dispatchEvent(new Event("input"));
    expect(document.querySelector("#tabs .active")?.textContent).toBe("文档");
  });

  it("uses the revision-only approval request for an unchanged large draft", async () => {
    await mountPanel();
    await worker.callMcpTool("kb_propose_entry", { title: "Large draft", body: "汉".repeat(30_000) }, { label: "Claude" });
    clickButton("待审核");
    await vi.waitFor(() => expect(document.querySelector("#list .row")).not.toBeNull());
    document.querySelector<HTMLButtonElement>("#list .row")!.click();
    await vi.waitFor(() => expect(document.querySelector("textarea")?.value.length).toBe(30_000));
    clickButton("通过");
    await vi.waitFor(() => expect(document.getElementById("status")?.textContent).toContain("已写入知识层"));
    expect(inputs.find(({ name }) => name === "pending.approve")?.input)
      .toEqual({ id: expect.any(String), expectedRevision: expect.any(Number) });
  });

  it("continues reading and deletes a standalone document", async () => {
    const body = "汉🙂".repeat(30_000) + "Document end";
    raw.documents.set("standalone", { name: "handoff.txt", content: body });
    raw.deleteDocument = async (id) => raw.documents.delete(id);
    await mountPanel();
    clickButton("文档");
    await vi.waitFor(() => expect(document.querySelector("#list .row")?.textContent).toContain("独立保存"));
    document.querySelector<HTMLButtonElement>("#list .row")!.click();
    await vi.waitFor(() => expect(document.querySelector("#detail .record-text")).not.toBeNull());
    expect(document.querySelector("#detail .record-text")?.textContent).not.toContain("Document end");
    clickButton("加载下一段");
    await vi.waitFor(() => expect(document.querySelector("#detail .record-text")?.textContent).toBe(body));
    expect(inputs).toContainEqual({ name: "document.get", input: { id: "standalone", offsetBytes: expect.any(Number) } });
    clickButton("删除文档");
    expect(raw.documents.has("standalone")).toBe(true);
    clickButton("确认");
    await vi.waitFor(() => expect(document.querySelector("#list")?.textContent).toContain("没有已保存"));
    expect(raw.documents.has("standalone")).toBe(false);
  });

  it("keeps conflicts selected after batch approval and confirms batch rejection in the DOM", async () => {
    await mountPanel();
    await worker.callMcpTool("kb_propose_entry", { title: "Approve me", body: "a" }, { label: "Claude" });
    await worker.callMcpTool("kb_propose_entry", { title: "Conflict", body: "b" }, { label: "Claude" });
    clickButton("待审核");
    await vi.waitFor(() => expect(document.querySelectorAll("#list .review-row input[type=checkbox]")).toHaveLength(2));
    document.querySelectorAll<HTMLInputElement>("#list .review-row input[type=checkbox]").forEach((input) => input.click());
    const { items } = await worker.handlePanelRequest("pending.list", {}) as { items: { id: string; title: string }[] };
    await worker.handlePanelRequest("pending.update", { id: items.find((item) => item.title === "Conflict")!.id, edits: { title: "Updated conflict" } });
    clickButton("批量通过");
    await vi.waitFor(() => expect(document.querySelector("#list .job-error")?.textContent).toContain("有更新"));
    expect(document.querySelectorAll("#list .review-row")).toHaveLength(1);
    expect(document.querySelector<HTMLInputElement>("#list .review-row input")?.checked).toBe(true);
    clickButton("批量拒绝");
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain("拒绝这 1 条草稿");
    expect(requests).not.toContain("pending.rejectBatch");
    clickButton("取消");
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    clickButton("批量拒绝");
    clickButton("确认");
    await vi.waitFor(() => expect(document.getElementById("list")?.textContent).toContain("没有待审核"));
  });

  it("loads collection and MCP while the model probe and Git list are pending", async () => {
    let finishList!: (value: unknown) => void;
    const oldList = new Promise((resolve) => { finishList = resolve; });
    let finishModel!: (value: Awaited<ReturnType<NonNullable<FakeHost["model"]["status"]>>>) => void;
    host.model.status = () => new Promise((resolve) => { finishModel = resolve; });
    host.mcp = { status: async () => ({ running: true, configured: true, mayWrite: false, scope: "read-only" }) };
    await mountPanel((name) => name === "knowledge.list" ? oldList : undefined);
    await vi.waitFor(() => expect(document.querySelector("#detail")?.textContent).toContain("未选择采集主机"));
    await vi.waitFor(() => expect(document.querySelector("#detail")?.textContent).toContain("只读"));
    finishModel({ ready: false, mode: "none", provider: "", model: "", reasonCode: "missing_key" });
    await vi.waitFor(() => expect(document.querySelector("#detail")?.textContent).toContain("未配置 API Key"));
    clickButton("配置提炼模型");
    expect(openSettings).toHaveBeenCalledWith("providerAccounts");
    host.model.status = async () => ({ ready: true, mode: "api", provider: "provider", model: "test", reasonCode: "ready" });
    post("status.changed");
    await vi.waitFor(() => expect(document.querySelector("#detail")?.textContent).toContain("API 模型已就绪"));
    clickButton("文档");
    await vi.waitFor(() => expect(document.querySelector("#list")?.textContent).toContain("没有已保存"));
    finishList({ entries: [{ id: "old", kind: "experience", title: "Stale entry", tags: [], updated: 1 }] });
    await Promise.resolve();
    expect(document.querySelector("#list")?.textContent).not.toContain("Stale entry");
  });

  it("keeps the newest detail view when an older request completes last", async () => {
    let finishSlow!: (value: unknown) => void;
    const slow = new Promise((resolve) => { finishSlow = resolve; });
    const entries = ["Slow", "Fast"].map((title) => ({ id: title, kind: "experience", title, tags: [], updated: 1, path: `repo/${title}`, project: "Actual project" }));
    await mountPanel((name, input) => {
      if (name === "knowledge.list") return Promise.resolve({ entries });
      if (name === "knowledge.get") {
        const { id } = input as { id: string };
        return id === "Slow" ? slow : Promise.resolve({ entry: { ...entries[1], body: "New detail", sources: [] } });
      }
    });
    await vi.waitFor(() => expect(document.querySelector("#list .group")?.textContent).toBe("Actual project"));
    clickButton("经验Slow");
    clickButton("经验Fast");
    await vi.waitFor(() => expect(document.querySelector("#detail .markdown")?.textContent).toBe("New detail"));
    finishSlow({ entry: { ...entries[0], body: "Stale detail", sources: [] } });
    await Promise.resolve();
    expect(document.querySelector("#detail .markdown")?.textContent).toBe("New detail");
  });

  it("auto-collapses empty sources, renders evidence cards, and edits draft rules", async () => {
    raw.sessions.push(fakeSummary({ id: "local/claude/019c8e14-7b24-4a91-b802-8689e7a2c099", title: "调试 Keychain 长度" }));
    raw.records.set("local/claude/019c8e14-7b24-4a91-b802-8689e7a2c099", [
      { ts: 1, role: "tool_call", tool: "Bash", command: "security add-generic-password -w", text: "security add-generic-password -w", source: { path: "/t.jsonl", line: 1 } },
      { ts: 2, role: "tool_result", text: "truncated to 128", exitCode: 1, isError: true, source: { path: "/t.jsonl", line: 2 } },
      { ts: 3, role: "tool_call", tool: "Bash", command: "security add-generic-password -X hex", text: "security add-generic-password -X hex", source: { path: "/t.jsonl", line: 3 } },
      { ts: 4, role: "tool_result", text: "ok", exitCode: 0, isError: false, source: { path: "/t.jsonl", line: 4 } },
    ]);
    await mountPanel();
    await worker.callMcpTool("kb_propose_entry", { title: "无来源草稿", body: "standalone", sources: [] }, { label: "Claude" });
    await worker.callMcpTool("kb_propose_entry", { title: "带证据草稿", body: "with evidence", sources: ["local/claude/019c8e14-7b24-4a91-b802-8689e7a2c099"] }, { label: "Claude" });

    clickButton("待审核");
    await vi.waitFor(() => expect(document.querySelectorAll("#list .review-row")).toHaveLength(2));

    // Open draft with no sources: right panel auto-collapses.
    const rows = Array.from(document.querySelectorAll<HTMLButtonElement>("#list .review-row .row"));
    rows.find((row) => row.textContent?.includes("无来源草稿"))!.click();
    await vi.waitFor(() => expect(document.querySelector(".review.sources-collapsed")).not.toBeNull());

    // Open draft with source evidence: right panel expands and renders fail->succeed commands.
    rows.find((row) => row.textContent?.includes("带证据草稿"))!.click();
    await vi.waitFor(() => expect(document.querySelector(".review-right .cmd-box.fail")?.textContent).toContain("security add-generic-password -w"));
    expect(document.querySelector(".review-right .cmd-box.pass")?.textContent).toContain("security add-generic-password -X hex");

    // Open and save draft rules dialog.
    clickButton("规则");
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')?.textContent).toContain("跳过自动化巡查机器人会话"));
    expect(document.querySelector("body > main")?.hasAttribute("inert")).toBe(true);
    clickButton("保存规则");
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
    expect(document.querySelector("body > main")?.hasAttribute("inert")).toBe(false);
    expect(requests).toContain("draftRules.set");
  });
});
