// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ThreadSummary } from "../../../shared/bot-contracts";
import { defaultThreadKeys, ThreadBar } from "./TaskThreads";

afterEach(cleanup);

const thread = (id: string, title: string): ThreadSummary => ({ id, taskId: `task-${id}`, title, status: "waiting", unread: false, updatedAt: "" });

function Fixture({ threads, onOpen }: { threads: ThreadSummary[]; onOpen: (id: string | undefined) => void }): React.JSX.Element {
  const [listOpen, setListOpen] = useState(true);
  return <ThreadBar threads={threads} conversationName="主会话" expanded onExpandedChange={() => undefined}
    activeId={undefined} listOpen={listOpen} onListOpenChange={setListOpen} rows={3} keys={defaultThreadKeys}
    canPrev={false} who={() => "Bot"} onOpen={onOpen} onNext={() => undefined} onPrev={() => undefined}
    onLinkMore={() => undefined} onUnlink={() => undefined} />;
}

describe("ThreadBar keyboard navigation", () => {
  it("keeps the arrow highlight when a fresh thread snapshot has the same active thread", () => {
    const threads = [thread("a", "修导入"), thread("b", "补文档")];
    const view = render(<Fixture threads={threads} onOpen={vi.fn()} />);
    fireEvent.keyDown(document.body, { key: "ArrowDown" });
    const list = screen.getByRole("listbox", { name: "关联任务" });
    expect(within(list).getByRole("option", { name: /修导入/u })).toHaveAttribute("data-highlight", "true");
    view.rerender(<Fixture threads={threads.map((entry) => ({ ...entry }))} onOpen={vi.fn()} />);
    expect(within(list).getByRole("option", { name: /修导入/u })).toHaveAttribute("data-highlight", "true");
  });

  it("leaves Enter to the focused remove button, rather than opening the highlighted thread", () => {
    const onOpen = vi.fn();
    render(<Fixture threads={[thread("a", "修导入"), thread("b", "补文档")]} onOpen={onOpen} />);
    const remove = screen.getByRole("button", { name: "取消关联「补文档」" });
    remove.focus();
    fireEvent.keyDown(remove, { key: "Enter" });
    expect(onOpen).not.toHaveBeenCalled();
    expect(screen.getByRole("listbox", { name: "关联任务" })).toBeInTheDocument();
  });
});
