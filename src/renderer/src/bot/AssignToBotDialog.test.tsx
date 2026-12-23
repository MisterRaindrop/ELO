// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostSnapshot, TaskRecord } from "../../../shared/contracts";
import { AssignToBotDialog, proposeAssignment, taskGoal } from "./AssignToBotDialog";

const task = (id: string, extra: Partial<TaskRecord> = {}): TaskRecord => ({
  id, title: `任务 ${id}`, stage: "develop", priority: "medium", checklist: [], createdAt: "", updatedAt: "", ...extra,
});

const hosts: HostSnapshot[] = [{
  host: { id: "h1", displayName: "dev", address: "a", sshPort: 22, username: "u", authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "" },
  runtimeState: "online",
  sessions: [
    { id: "s1", provider: "tmux", hostId: "h1", remoteSessionId: "one", runtimeState: "idle" },
    { id: "s2", provider: "tmux", hostId: "h1", remoteSessionId: "two", runtimeState: "idle" },
  ],
}];

afterEach(cleanup);

describe("assigning board tasks to a Bot", () => {
  it("provides Bot material tokens when rendered outside the Bot workspace", () => {
    const invoke = vi.fn(async () => ({ bots: [], conversations: [], executions: [] })) as never;
    render(<AssignToBotDialog tasks={[task("a")]} hosts={hosts} invoke={invoke} onClose={vi.fn()} onAssigned={vi.fn()} />);
    expect(screen.getByRole("dialog").parentElement?.classList.contains("bot-modal-backdrop--standalone")).toBe(true);
  });

  it("keeps linked tasks on their session and balances the rest", () => {
    const sessions = [{ hostId: "h1", sessionId: "s1" }, { hostId: "h1", sessionId: "s2" }];
    expect(proposeAssignment([task("a"), task("b", { sessionId: "s1" }), task("c"), task("d")], sessions)).toEqual({
      a: "h1/s1", b: "h1/s1", c: "h1/s2", d: "h1/s2",
    });
  });

  it("builds the goal from the task's description and open checklist", () => {
    const goal = taskGoal(task("x", { description: "修复导入", checklist: [{ id: "1", title: "写测试", done: false }, { id: "2", title: "已完成项", done: true }] }));
    expect(goal).toContain("完成任务：任务 x");
    expect(goal).toContain("修复导入");
    expect(goal).toContain("- 写测试");
    expect(goal).not.toContain("已完成项");
  });

  it("creates one execution per task on the chosen sessions", async () => {
    const calls: Array<[string, unknown]> = [];
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      calls.push([channel, payload]);
      if (channel === "bot:snapshot") return { bots: [{ id: "b1", name: "助手" }], conversations: [], executions: [] };
      if (channel === "bot:open-direct") return { id: "chat-1" };
      return [];
    }) as never;
    const onAssigned = vi.fn();
    render(<AssignToBotDialog tasks={[task("a"), task("b"), task("c")]} hosts={hosts} invoke={invoke} onClose={vi.fn()} onAssigned={onAssigned} />);
    await screen.findByRole("option", { name: "助手" });
    fireEvent.click(screen.getByLabelText("dev one"));
    fireEvent.click(screen.getByLabelText("dev two"));
    fireEvent.change(screen.getByLabelText("任务 c 的会话"), { target: { value: "h1/s2" } });
    fireEvent.click(screen.getByRole("button", { name: "确认分配" }));
    await waitFor(() => expect(onAssigned).toHaveBeenCalledWith("chat-1"));
    const creates = calls.filter(([channel]) => channel === "execution:create").map(([, payload]) => payload as { targets: unknown[]; taskIds: string[]; botId: string });
    expect(creates.map((create) => [create.taskIds[0], create.targets[0]])).toEqual([
      ["a", { hostId: "h1", sessionId: "s1" }],
      ["b", { hostId: "h1", sessionId: "s2" }],
      ["c", { hostId: "h1", sessionId: "s2" }],
    ]);
    expect(creates.every((create) => create.botId === "b1")).toBe(true);
  });

  it("keeps manual picks when the parent re-renders and never re-creates tasks after a partial failure", async () => {
    let failOn: string | undefined = "b";
    const created: string[] = [];
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === "bot:snapshot") return { bots: [{ id: "b1", name: "助手" }], conversations: [], executions: [] };
      if (channel === "bot:open-direct") return { id: "chat-1" };
      const taskId = (payload as { taskIds: string[] }).taskIds[0];
      if (taskId === failOn) throw new Error("所选会话不存在");
      created.push(taskId);
      return [];
    }) as never;
    const onAssigned = vi.fn();
    const props = { hosts, invoke, onClose: vi.fn(), onAssigned };
    const { rerender } = render(<AssignToBotDialog tasks={[task("a"), task("b"), task("c")]} {...props} />);
    await screen.findByRole("option", { name: "助手" });
    fireEvent.click(screen.getByLabelText("dev one"));
    fireEvent.click(screen.getByLabelText("dev two"));
    fireEvent.change(screen.getByLabelText("任务 c 的会话"), { target: { value: "h1/s1" } });
    // App re-renders often and passes a new array each time.
    rerender(<AssignToBotDialog tasks={[task("a"), task("b"), task("c")]} {...props} />);
    expect((screen.getByLabelText("任务 c 的会话") as HTMLSelectElement).value).toBe("h1/s1");

    fireEvent.click(screen.getByRole("button", { name: "确认分配" }));
    expect((await screen.findByRole("alert")).textContent).toContain("所选会话不存在");
    expect(created).toEqual(["a"]);
    failOn = undefined;
    fireEvent.click(screen.getByRole("button", { name: "确认分配" }));
    await waitFor(() => expect(onAssigned).toHaveBeenCalledOnce());
    expect(created).toEqual(["a", "b", "c"]);
  });

  it("keeps a non-default pick across a retry and reuses sessions already added from the host's tmux list", async () => {
    const calls: Array<[string, unknown]> = [];
    let failB = true;
    let failSecondAdd = true;
    const added = (name: string, id: string) => ({ id, provider: "tmux", hostId: "h1", remoteSessionId: name, tmuxPane: name, runtimeState: "ready" });
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      calls.push([channel, payload]);
      if (channel === "bot:snapshot") return { bots: [{ id: "b1", name: "助手" }], conversations: [], executions: [] };
      if (channel === "bot:open-direct") return { id: "chat-1" };
      if (channel === "tmux:list") return [{ name: "one", windows: 1, attachedClients: 0 }, { name: "fresh", windows: 1, attachedClients: 0 }, { name: "other", windows: 1, attachedClients: 0 }];
      if (channel === "session:create") {
        const name = (payload as { name: string }).name;
        if (name === "other" && failSecondAdd) {
          failSecondAdd = false;
          throw new Error("连接断开");
        }
        return { hosts: [{ ...hosts[0], sessions: [...hosts[0].sessions, added("fresh", "s-fresh"), added("other", "s-other")] }] };
      }
      if (channel === "execution:create" && (payload as { taskIds: string[] }).taskIds[0] === "b" && failB) {
        failB = false;
        throw new Error("暂时失败");
      }
      return [];
    }) as never;
    render(<AssignToBotDialog tasks={[task("a"), task("b"), task("c")]} hosts={hosts} invoke={invoke} onClose={vi.fn()} onAssigned={vi.fn()} />);
    await screen.findByRole("option", { name: "助手" });
    fireEvent.click(screen.getByLabelText("dev one"));
    fireEvent.click(await screen.findByLabelText("dev fresh"));
    fireEvent.click(screen.getByLabelText("dev other"));
    fireEvent.change(screen.getByLabelText("任务 a 的会话"), { target: { value: "h1/tmux:other" } });
    fireEvent.change(screen.getByLabelText("任务 c 的会话"), { target: { value: "h1/tmux:fresh" } });

    // First try: adding "other" fails after "fresh" was added.
    fireEvent.click(screen.getByRole("button", { name: "确认分配" }));
    expect(await screen.findByText("连接断开")).toBeTruthy();
    // Second try: task b fails.
    fireEvent.click(screen.getByRole("button", { name: "确认分配" }));
    expect(await screen.findByText("暂时失败")).toBeTruthy();
    expect((screen.getByLabelText("任务 c 的会话") as HTMLSelectElement).value).toBe("h1/tmux:fresh");
    // Third try finishes.
    fireEvent.click(screen.getByRole("button", { name: "确认分配" }));
    await waitFor(() => expect(calls.filter(([channel]) => channel === "execution:create")).toHaveLength(4));
    const creates = calls.filter(([channel]) => channel === "execution:create").map(([, payload]) => payload as { targets: Array<{ sessionId: string }>; taskIds: string[] });
    const done = new Map(creates.map((create) => [create.taskIds[0], create.targets[0].sessionId]));
    expect(Object.fromEntries(done)).toEqual({ a: "s-other", b: "s-fresh", c: "s-fresh" });
    expect(calls.filter(([channel, payload]) => channel === "session:create" && (payload as { name: string }).name === "fresh")).toHaveLength(1);
  });

  it("closes on Escape", async () => {
    const onClose = vi.fn();
    const invoke = vi.fn(async () => ({ bots: [], conversations: [], executions: [] })) as never;
    render(<AssignToBotDialog tasks={[task("a")]} hosts={hosts} invoke={invoke} onClose={onClose} onAssigned={vi.fn()} />);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("opens the chat with the handed-over tasks when closed after a partial failure", async () => {
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === "bot:snapshot") return { bots: [{ id: "b1", name: "助手" }], conversations: [], executions: [] };
      if (channel === "bot:open-direct") return { id: "chat-9" };
      if ((payload as { taskIds: string[] }).taskIds[0] === "b") throw new Error("所选会话不存在");
      return [];
    }) as never;
    const onAssigned = vi.fn();
    const onClose = vi.fn();
    render(<AssignToBotDialog tasks={[task("a"), task("b")]} hosts={hosts} invoke={invoke} onClose={onClose} onAssigned={onAssigned} />);
    await screen.findByRole("option", { name: "助手" });
    fireEvent.click(screen.getByLabelText("dev one"));
    fireEvent.click(screen.getByRole("button", { name: "确认分配" }));
    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("button", { name: "关闭并查看已分配的任务" }));
    expect(onAssigned).toHaveBeenCalledWith("chat-9");
    expect(onClose).not.toHaveBeenCalled();
  });
});
