// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { expect, it } from "vitest";
import { useMountedChats } from "./use-chat-tabs";

it("keeps only the three most recently visited background chats without reordering open tabs", () => {
  const tabs = Array.from({ length: 20 }, (_, i) => String(i));
  const view = renderHook((front: string | undefined) => useMountedChats(tabs, front), { initialProps: "0" as string | undefined });
  for (const tab of tabs) {
    view.rerender(tab);
    expect(view.result.current.length).toBeLessThanOrEqual(4);
  }
  view.rerender("17");
  expect(view.result.current).toEqual(["17", "19", "18", "16"]);
  view.rerender(undefined);
  expect(view.result.current).toEqual(["17", "19", "18"]);
  expect(tabs[0]).toBe("0");
  view.unmount();
});
