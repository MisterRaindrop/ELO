// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ChatFindBar } from "./ChatFindBar";
import type { ChatEvent } from "./chat-feed";

afterEach(cleanup);

it("stops reading events when closed and reuses the query against current rows on reopen", () => {
  const read = vi.fn(() => "needle");
  const jump = vi.fn();
  const row = (id: string): ChatEvent => ({ id, kind: "assistant", get text() { return read(); } });
  const view = (open: boolean, events: ChatEvent[]) => (
    <ChatFindBar open={open} language="en" events={events} onJumpToEvent={(id) => jump(id)} onClose={() => {}} />
  );
  const first = row("first");
  const { rerender } = render(view(true, [first]));
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "Needle" } });
  expect(jump).toHaveBeenCalledWith("first");
  rerender(view(true, [first, row("tail")]));
  expect(jump).toHaveBeenCalledOnce();
  expect(read).toHaveBeenCalledTimes(2);
  fireEvent.keyDown(screen.getByRole("searchbox"), { key: "Enter" });
  expect(jump).toHaveBeenLastCalledWith("tail");
  rerender(view(false, [row("closed")]));
  rerender(view(false, [row("streaming")]));
  expect(read).toHaveBeenCalledTimes(2);
  rerender(view(true, [row("latest")]));
  expect(jump.mock.calls).toEqual([["first"], ["tail"], ["latest"]]);
  expect(read).toHaveBeenCalledTimes(3);
});
