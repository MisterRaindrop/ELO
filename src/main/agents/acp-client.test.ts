import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { NDJSON_MAX_LINE_BYTES } from "../../daemon/shared/ndjson-framer";
import { AcpClient, AcpError } from "./acp-client";

function fixture() {
  const stdin = Object.assign(new EventEmitter(), { write: vi.fn((_line: string) => true) });
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdin, stdout, stderr, exitCode: null as number | null, signalCode: null, killed: false,
    kill: vi.fn(() => { child.killed = true; return true; }),
  });
  const client = new AcpClient(child as unknown as ChildProcessWithoutNullStreams);
  const sent = () => stdin.write.mock.calls.map(([line]) => JSON.parse(line));
  return { child, client, stdin, stdout, stderr, sent };
}

afterEach(() => vi.useRealTimers());

it("reads split UTF-8 and coalesced JSON-RPC messages, ignoring log lines and invalid records", async () => {
  const { client, stdout, sent } = fixture();
  const notify = vi.fn();
  client.onNotification = notify;
  client.onRequest = async (_method, params) => params;
  const reply = client.call("initialize", {});
  const failure = expect(client.call("session/new", {})).rejects.toMatchObject({ code: -32000, message: "missing" });
  const wire = Buffer.from([
    "bootstrap log", "", "null", "[]", "{}", "{bad json}",
    JSON.stringify({ id: 1, result: "字🐈" }),
    JSON.stringify({ id: 2, error: { code: -32000, message: "missing" } }),
    JSON.stringify({ method: "session/update", params: { text: "中文" } }),
    JSON.stringify({ method: "agent/request", id: "agent", params: "reply" }), "",
  ].join("\r\n"));
  const split = wire.indexOf("🐈") + 1;
  stdout.write(wire.subarray(0, split));
  stdout.write(wire.subarray(split));
  await expect(reply).resolves.toBe("字🐈");
  await failure;
  expect(notify).toHaveBeenCalledExactlyOnceWith("session/update", { text: "中文" });
  expect(sent().at(-1)).toEqual({ jsonrpc: "2.0", id: "agent", result: "reply" });
  client.dispose();
});

it("allows a line exactly at the UTF-8 byte limit over 4 KiB fragments", async () => {
  const { client, stdout } = fixture();
  const result = client.call<string>("session/prompt", {}, 0);
  const start = '{"id":1,"result":"猫';
  const end = '"}';
  stdout.write(start);
  const size = NDJSON_MAX_LINE_BYTES - Buffer.byteLength(start + end);
  const block = Buffer.alloc(4096, 120);
  for (let n = 0; n < size; n += block.length) stdout.write(block.subarray(0, size - n));
  stdout.write(end + "\n");
  const text = await result;
  expect(text.length).toBe(size + 1);
  expect(text.startsWith("猫")).toBe(true);
  client.dispose();
});

it("fails pending calls before newline on oversized input, terminates once and releases all timers", async () => {
  vi.useFakeTimers();
  const { child, client, stdin, stdout, stderr } = fixture();
  const notify = vi.fn();
  client.onNotification = notify;
  const pending = Promise.allSettled([client.call("session/prompt", {}, 0), client.call("initialize", {})]);
  const block = Buffer.alloc(4096, 120);
  for (let i = 0; i < NDJSON_MAX_LINE_BYTES; i += block.length) stdout.write(block);
  expect(child.kill).not.toHaveBeenCalled();
  stdout.write("猫");
  stdout.write('\n{"method":"session/update"}\n');
  const results = await pending;
  for (const result of results) {
    expect(result).toMatchObject({ status: "rejected", reason: { name: "AcpError", message: expect.stringContaining(String(NDJSON_MAX_LINE_BYTES)) } });
  }
  expect(child.kill).toHaveBeenCalledOnce();
  expect(notify).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
  expect(stdout.listenerCount("data")).toBe(0);
  expect(stderr.listenerCount("data")).toBe(0);
  expect(child.listenerCount("exit")).toBe(0);
  expect(client.onNotification).toBeUndefined();
  await expect(client.call("again", {})).rejects.toBeInstanceOf(AcpError);
  client.dispose();
  expect(child.kill).toHaveBeenCalledOnce();
  for (const source of [child, stdin, stdout, stderr]) {
    source.emit("error", new Error("late child error"));
    source.emit("close");
    expect(source.listenerCount("error")).toBe(0);
  }
});

it("drains writes in order without repeating accepted data or sending timed-out calls", async () => {
  vi.useFakeTimers();
  const { client, stdin, stdout, sent } = fixture();
  stdin.write.mockReturnValue(false);
  const first = client.call("first", {});
  const expired = expect(client.call("expire", {}, 5)).rejects.toThrow("expire");
  client.notify("notify", {});
  const last = client.call("last", {});
  expect(sent().map((message) => message.method)).toEqual(["first"]);
  stdout.write('{"id":1,"result":1}\n');
  await expect(first).resolves.toBe(1);
  await vi.advanceTimersByTimeAsync(6);
  await expired;
  stdin.emit("drain");
  expect(sent().map((message) => message.method)).toEqual(["first", "notify"]);
  stdin.emit("drain");
  stdout.write('{"id":3,"result":3}\n');
  await expect(last).resolves.toBe(3);
  expect(sent().map((message) => message.method)).toEqual(["first", "notify", "last"]);
  client.dispose();
  expect(stdin.listenerCount("drain")).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["count", "bytes"])("bounds queued notifications by %s and drops queued writes on teardown", async (limit) => {
  const { child, client, stdin } = fixture();
  stdin.write.mockReturnValue(false);
  const pending = expect(client.call("session/prompt", {}, 0)).rejects.toThrow("发送队列已满");
  if (limit === "count") {
    for (let i = 0; i < 1_025; i++) client.notify("update", {});
  } else {
    const payload = "猫".repeat(1024 * 1024);
    for (let i = 0; i < 6; i++) client.notify("update", payload);
  }
  await pending;
  expect(child.kill).toHaveBeenCalledOnce();
  stdin.emit("drain");
  expect(stdin.write).toHaveBeenCalledOnce();
  expect(client["queued"].size).toBe(0);
  expect(client["queuedBytes"]).toBe(0);
});

it("keeps only the error tail on exit and ignores delayed Agent request results", async () => {
  const { child, client, stdout, stderr, stdin } = fixture();
  let finish!: (value: string) => void;
  client.onRequest = () => new Promise<string>((resolve) => { finish = resolve; });
  const pending = expect(client.call("pending", {})).rejects.toThrow(/退出码 7.*failure/u);
  stdout.write('{"id":"child","method":"permission"}\n');
  stderr.write("x".repeat(8_192) + "failure");
  child.exitCode = 7;
  child.emit("exit", 7, null);
  finish("late");
  await pending;
  expect(client.onRequest).toBeUndefined();
  expect(client["stderr"]).toBe("");
  expect(stdin.write).toHaveBeenCalledOnce();
  client.dispose();
  expect(child.kill).not.toHaveBeenCalled();
});
