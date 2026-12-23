import { describe, expect, it, vi } from "vitest";
import { parseStreamData, readSseLines } from "./sse-stream";

const encoder = new TextEncoder();

function stream(...chunks: Array<string | Uint8Array>): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
      controller.close();
    },
  });
}

describe("readSseLines", () => {
  it("keeps partial lines, CRLF and UTF-8 characters across chunks", async () => {
    const word = encoder.encode("日");
    const body = stream("event: message\r\n\r\nda", "ta:  ", word.slice(0, 1), word.slice(1), "\r", "\n\ndata: tail");
    const onData = vi.fn();
    await expect(readSseLines(body, new AbortController().signal, onData)).resolves.toBe(false);
    expect(onData.mock.calls).toEqual([["日"], ["tail"]]);
    expect(body.locked).toBe(false);
  });

  it("joins consecutive data lines in event mode and ignores empty separators", async () => {
    const body = stream("\n: comment\r\n\r\ndata: {\r\ndata: ", '  "type": "message"\ndata: }\r', "\n\r\n\n", "data:\n\n");
    const onData = vi.fn();
    await expect(readSseLines(body, new AbortController().signal, onData, { joinDataLines: true })).resolves.toBe(false);
    expect(onData.mock.calls).toEqual([['{\n  "type": "message"\n}'], [""]]);
    expect(parseStreamData(onData.mock.calls[0][0])).toEqual({ type: "message" });
  });

  it("lets the consumer stop at [DONE] and cancels the remaining body", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream({
      start(controller) { controller.enqueue(encoder.encode("data: first\n\ndata: [DONE]\n\ndata: late\n\n")); },
      cancel,
    });
    const onData = vi.fn((data: string) => data === "[DONE]");
    await expect(readSseLines(body, new AbortController().signal, onData)).resolves.toBe(true);
    expect(onData.mock.calls).toEqual([["first"], ["[DONE]"]]);
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
  });

  it("stops as soon as the callback reports completion in event mode", async () => {
    const onData = vi.fn(() => true);
    const body = stream("data: final\n\ndata: ignored\n\n");
    await expect(readSseLines(body, new AbortController().signal, onData, { joinDataLines: true })).resolves.toBe(true);
    expect(onData.mock.calls).toEqual([["final"]]);
  });

  it("cancels a pending read on abort and releases the reader", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ cancel });
    const controller = new AbortController();
    const onData = vi.fn();
    const reading = readSseLines(body, controller.signal, onData);
    const reason = new Error("stopped");
    controller.abort(reason);
    await expect(reading).rejects.toBe(reason);
    expect(cancel).toHaveBeenCalledExactlyOnceWith(reason);
    expect(onData).not.toHaveBeenCalled();
    expect(body.locked).toBe(false);
  });
});
