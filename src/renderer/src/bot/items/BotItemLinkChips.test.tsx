// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { botItemChannels, type BotItemLinkView } from "../../../../shared/bot-items";
import { ipcChannels } from "../../../../shared/contracts";
import { BotItemLinkChips } from "./BotItemLinkChips";
import { BotItemView } from "./BotItemView";
import { itemBot, itemsWorld } from "./items.test-support";
import { forgetPullRequestReads } from "./use-bot-items";

afterEach(() => { cleanup(); forgetPullRequestReads(); });
const links: BotItemLinkView[] = [
  { kind: "execution", ref: "e1", title: "修复登录", state: "working" },
  { kind: "file", ref: "/repo/src/login.ts" },
];

describe("BotItemLinkChips step-in", () => {
  it("preserves inert spans, titles, classes and worker status without callbacks", () => {
    const { client } = itemsWorld();
    const { container } = render(<BotItemLinkChips client={client} links={links} />);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(screen.getByText("修复登录").closest(".bot-item-chip")?.tagName).toBe("SPAN");
    expect(screen.getByText("login.ts").closest(".bot-item-chip")).toHaveAttribute("title", "/repo/src/login.ts");
    expect(container.querySelector(".bot-item-chip--worker-working")).toHaveTextContent("进行中");
  });

  it("opens execution records and files with the original identifiers", () => {
    const { client } = itemsWorld();
    const onOpenExecution = vi.fn();
    const onOpenFile = vi.fn();
    render(<BotItemLinkChips client={client} links={links} onOpenExecution={onOpenExecution} onOpenFile={onOpenFile} />);
    const execution = screen.getByRole("button", { name: "打开执行记录 修复登录" });
    expect(execution).toHaveAttribute("type", "button");
    fireEvent.click(execution);
    expect(onOpenExecution).toHaveBeenCalledExactlyOnceWith("e1");
    fireEvent.click(screen.getByRole("button", { name: "打开文件 /repo/src/login.ts" }));
    expect(onOpenFile).toHaveBeenCalledExactlyOnceWith("/repo/src/login.ts");
  });

  it("opens Diff when it is the available file action, preferring the file when both are provided", () => {
    const { client } = itemsWorld();
    const onOpenDiff = vi.fn();
    const onOpenFile = vi.fn();
    const view = render(<BotItemLinkChips client={client} links={links} onOpenDiff={onOpenDiff} />);
    fireEvent.click(screen.getByRole("button", { name: "查看 Diff /repo/src/login.ts" }));
    expect(onOpenDiff).toHaveBeenCalledExactlyOnceWith("/repo/src/login.ts");
    view.rerender(<BotItemLinkChips client={client} links={links} onOpenDiff={onOpenDiff} onOpenFile={onOpenFile} />);
    fireEvent.click(screen.getByRole("button", { name: "打开文件 /repo/src/login.ts" }));
    expect(onOpenFile).toHaveBeenCalledExactlyOnceWith("/repo/src/login.ts");
    expect(onOpenDiff).toHaveBeenCalledTimes(1);
  });

  it("supports English and falls back to execution ids and full paths without a basename", () => {
    const { client } = itemsWorld();
    render(<BotItemLinkChips client={client} language="en" links={[{ kind: "execution", ref: "e2", title: null, state: "missing" }, { kind: "file", ref: "/repo/" }]}
      onOpenExecution={vi.fn()} onOpenFile={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Open execution e2" })).toHaveTextContent("e2");
    expect(screen.getByRole("button", { name: "Open file /repo/" })).toHaveTextContent("/repo/");
  });

  it("keeps task and external link behavior and renders nothing for an empty list", async () => {
    const w = itemsWorld();
    const onOpenTask = vi.fn();
    const view = render(<BotItemLinkChips client={w.client} links={[]} />);
    expect(view.container).toBeEmptyDOMElement();
    view.rerender(<BotItemLinkChips client={w.client} onOpenTask={onOpenTask} links={[
      { kind: "task", ref: "t1", title: "发布", completed: true },
      { kind: "url", ref: "https://example.com/docs" },
      { kind: "pr", ref: "acme/app#41", url: "https://github.com/acme/app/pull/41", repo: "acme/app", number: 41 },
    ]} />);
    fireEvent.click(screen.getByRole("button", { name: /发布/u }));
    expect(onOpenTask).toHaveBeenCalledExactlyOnceWith("t1");
    fireEvent.click(screen.getByRole("button", { name: "example.com/docs" }));
    expect(w.invoke).toHaveBeenCalledWith(ipcChannels.externalOpen, { url: "https://example.com/docs" });
    fireEvent.click(await screen.findByRole("button", { name: "acme/app#41 · 已合并 · 检查通过 · 已批准" }));
    expect(w.invoke).toHaveBeenCalledWith(ipcChannels.externalOpen, { url: "https://github.com/acme/app/pull/41" });
  });

  it.each(["file", "diff"] as const)("passes execution and %s callbacks through BotItemView", async (action) => {
    const w = itemsWorld();
    const { uid } = w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "登录任务", links: [{ kind: "execution", ref: "e1" }, { kind: "file", ref: "/repo/src/login.ts" }] }, itemBot);
    const onOpenExecution = vi.fn();
    const onOpenPath = vi.fn();
    render(<BotItemView client={w.client} uid={uid} now={Date.now()} onBack={vi.fn()} onError={vi.fn()} onOpenExecution={onOpenExecution}
      {...(action === "file" ? { onOpenFile: onOpenPath } : { onOpenDiff: onOpenPath })} />);
    fireEvent.click(await screen.findByRole("button", { name: "打开执行记录 e1" }));
    expect(onOpenExecution).toHaveBeenCalledExactlyOnceWith("e1");
    fireEvent.click(screen.getByRole("button", { name: `${action === "file" ? "打开文件" : "查看 Diff"} /repo/src/login.ts` }));
    expect(onOpenPath).toHaveBeenCalledExactlyOnceWith("/repo/src/login.ts");
    await waitFor(() => expect(w.invoke).toHaveBeenCalledWith(botItemChannels.show, { uid }));
  });
});
