// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { botItemFixture } from "../../../../shared/bot-items.test-fixture";
import { useQuestionSteps, type QuestionStepsPost } from "./BotItemQuestion";

afterEach(cleanup);

const item = botItemFixture({
  status: "needs_you",
  question: { eventId: "e7", text: "", gist: "三件事", decisions: ["环境？", "通知谁？", "何时？"].map((question) => ({ question, replies: [] })) },
});

function deferred() {
  let resolve: () => void = () => undefined;
  let reject: (reason: Error) => void = () => undefined;
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

describe("useQuestionSteps", () => {
  it("answers and sends nothing more while a set is on its way, so a newer answer is never cleared by an older send", async () => {
    const sends: Array<ReturnType<typeof deferred>> = [];
    const post = vi.fn<QuestionStepsPost>(() => { const send = deferred(); sends.push(send); return send.promise; });
    const { result } = renderHook(() => useQuestionSteps(item, post));
    await act(() => result.current!.answer(0, "预发"));
    let first!: Promise<void>;
    act(() => { first = result.current!.sendHeld(); });
    expect(result.current!.sending).toBe(true);
    expect(post).toHaveBeenCalledWith("环境？ → 预发", "e7", []);
    // While it is on its way, a newer answer or send is refused and changes nothing.
    await expect(result.current!.answer(1, "alice")).rejects.toThrow("正在发送");
    await expect(result.current!.sendHeld()).rejects.toThrow("正在发送");
    await expect(result.current!.submit(2, "今晚", [])).rejects.toThrow("正在发送");
    expect(result.current!.held).toEqual(["预发", null, null]);
    expect(post).toHaveBeenCalledTimes(1);
    await act(async () => { sends[0]!.resolve(); await first; });
    expect(result.current!.sending).toBe(false);
    expect(result.current!.held).toEqual([null, null, null]);
  });

  it("keeps the answers when the send fails, and takes new ones again afterwards", async () => {
    const send = deferred();
    const post = vi.fn<QuestionStepsPost>(() => send.promise);
    const { result } = renderHook(() => useQuestionSteps(item, post));
    await act(() => result.current!.answer(0, "预发"));
    let first!: Promise<void>;
    act(() => { first = result.current!.sendHeld(); });
    await act(async () => { send.reject(new Error("Core 没有响应")); await expect(first).rejects.toThrow("Core 没有响应"); });
    expect(result.current!.sending).toBe(false);
    expect(result.current!.held).toEqual(["预发", null, null]);
    await act(() => result.current!.answer(1, "alice"));
    expect(result.current!.held).toEqual(["预发", "alice", null]);
  });
});
