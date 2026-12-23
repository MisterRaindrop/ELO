// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { prepareMarkdown } from "./ExecutionViews";

afterEach(() => vi.unstubAllGlobals());

it("keeps parsing while the renderer is busy, when each idle callback only fires on its timeout", () => {
  // A busy renderer: the callback runs because its timeout passed, with no idle time left.
  const queue: IdleRequestCallback[] = [];
  vi.stubGlobal("requestIdleCallback", (callback: IdleRequestCallback) => queue.push(callback));
  vi.stubGlobal("cancelIdleCallback", () => undefined);
  const done = vi.fn();
  prepareMarkdown(["甲 **一**", "乙 _二_", "丙 `三`"], done);
  for (let round = 0; round < 10 && queue.length; round += 1) queue.shift()!({ didTimeout: true, timeRemaining: () => 0 });
  expect(done).toHaveBeenCalledOnce();
});
