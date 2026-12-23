import { gunzipSync, inflateRawSync } from "node:zlib";
import { expect, it, vi } from "vitest";
import { MobileServer, terminalFrame } from "./mobile-server";

it("preserves cursor, flags and reset payload when asynchronously deflating terminal output", async () => {
  const data = Buffer.from("工作区🙂".repeat(2000));
  const frame = await terminalFrame(2, 2 ** 40, data, 1);
  expect(frame[0]).toBe(2);
  expect(frame[1]).toBe(3);
  expect(frame.readBigUInt64BE(2)).toBe(2n ** 40n);
  expect(frame.readUInt32BE(10)).toBe(frame.length - 14);
  expect(inflateRawSync(frame.subarray(14))).toEqual(data);
  const small = await terminalFrame(1, 9, Buffer.from("test"));
  expect(small[1]).toBe(0);
  expect(small.subarray(14).toString()).toBe("test");
});

it("negotiates gzip for JSON and ignores a response closed during compression", async () => {
  const body = Buffer.from(JSON.stringify({ content: "中文文本".repeat(5000) }));
  const res = { statusCode: 200, destroyed: false, setHeader: vi.fn(), end: vi.fn() };
  const server = Object.assign(Object.create(MobileServer.prototype), {
    inFlight: new Map([[res, { device: {} }]]), requireActive: vi.fn(),
  });
  const send = (encoding: string) => MobileServer.prototype["replyJson"].call(server, {
    url: "/v1/snapshot", headers: { "accept-encoding": encoding },
  } as never, res as never, body);
  await send("gzip");
  const compressed = res.end.mock.calls[0][0] as Buffer;
  expect(res.setHeader).toHaveBeenCalledWith("Content-Encoding", "gzip");
  expect(res.setHeader).toHaveBeenCalledWith("Content-Length", String(compressed.length));
  expect(gunzipSync(compressed)).toEqual(body);
  await send("gzip;q=0");
  expect(res.end).toHaveBeenLastCalledWith(body);
  const expired = send("gzip");
  server.requireActive.mockImplementationOnce(() => { throw new Error("expired"); });
  await expect(expired).rejects.toThrow("expired");
  const pending = send("gzip");
  res.destroyed = true;
  await pending;
  expect(res.end).toHaveBeenCalledTimes(2);
});
