import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { currentAiProxySettings, mergeEnvironment, setProxyOverride } from "../login-environment";
import { isolatedTestEnvironment } from "../runtime-profile";
import { CodexRpc } from "./codex-rpc";

// A stand-in `codex app-server` speaking just enough JSONL: it answers every
// call, and "probe" with the proxy and pid it was started with.
const fakeCodex = `
require("readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  const result = message.method === "probe" ? { proxy: process.env.HTTPS_PROXY || "", pid: process.pid } : {};
  process.stdout.write(JSON.stringify({ id: message.id, result }) + "\\n");
});
`;

function fakeChild(replyToInitialize = true) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    requests: [] as Array<{ id: number; method: string }>, kill: vi.fn(),
  });
  child.stdin.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString().trim().split("\n")) {
      const request = JSON.parse(line) as { id?: number; method: string };
      if (request.id === undefined) continue;
      child.requests.push({ id: request.id, method: request.method });
      if (replyToInitialize && request.method === "initialize") child.stdout.write(JSON.stringify({ id: request.id, result: {} }) + "\n");
    }
  });
  return child;
}

describe("voice Codex connection", () => {
  it("ignores delayed output and errors from a previous app-server", async () => {
    const children: Array<ReturnType<typeof fakeChild>> = [];
    const rpc = new CodexRpc(async () => {
      const child = fakeChild(); children.push(child); return child as unknown as ChildProcessWithoutNullStreams;
    });
    try {
      await rpc.ready();
      rpc.reset();
      await rpc.ready();
      const disconnected = vi.fn(); rpc.on("disconnected", disconnected);
      const current = children[1];
      const pending = rpc.call("probe", {});
      const id = current.requests.at(-1)!.id;
      let settled = false;
      void pending.then(() => { settled = true; }, () => { settled = true; });
      children[0].stdout.write(JSON.stringify({ id, result: { source: "old" } }) + "\n");
      children[0].stdin.emit("error", new Error("late write failure"));
      children[0].emit("error", new Error("late child failure"));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(settled).toBe(false);
      expect(disconnected).not.toHaveBeenCalled();
      current.stdout.write(JSON.stringify({ id, result: { source: "current" } }) + "\n");
      await expect(pending).resolves.toEqual({ source: "current" });
    } finally { rpc.dispose(); }
  });
  it("does not close a replacement while the previous initialize is rejecting", async () => {
    const children: Array<ReturnType<typeof fakeChild>> = [];
    const rpc = new CodexRpc(async () => {
      const child = fakeChild(children.length > 0); children.push(child); return child as unknown as ChildProcessWithoutNullStreams;
    });
    try {
      const oldReady = rpc.ready();
      const failure = expect(oldReady).rejects.toThrow("临时连接已释放");
      await vi.waitFor(() => expect(children[0]?.requests[0]?.method).toBe("initialize"));
      rpc.reset();
      const nextReady = rpc.ready();
      await failure;
      await nextReady;
      const probe = rpc.call("probe", {});
      const id = children[1].requests.at(-1)!.id;
      children[1].stdout.write(JSON.stringify({ id, result: { ok: true } }) + "\n");
      await expect(probe).resolves.toEqual({ ok: true });
    } finally { rpc.dispose(); }
  });

  it("discards a previous launch that finishes after a replacement is ready", async () => {
    let release!: (child: ChildProcessWithoutNullStreams) => void;
    let launches = 0;
    const stale = fakeChild();
    const current = fakeChild();
    const rpc = new CodexRpc(async () => ++launches === 1
      ? new Promise<ChildProcessWithoutNullStreams>((resolve) => { release = resolve; })
      : current as unknown as ChildProcessWithoutNullStreams);
    try {
      const previous = rpc.ready();
      const failure = expect(previous).rejects.toThrow("订阅连接已关闭");
      rpc.reset();
      await rpc.ready();
      release(stale as unknown as ChildProcessWithoutNullStreams);
      await failure;
      expect(stale.kill).toHaveBeenCalled();
      const probe = rpc.call("probe", {});
      const id = current.requests.at(-1)!.id;
      current.stdout.write(JSON.stringify({ id, result: { ok: true } }) + "\n");
      await expect(probe).resolves.toEqual({ ok: true });
    } finally { rpc.dispose(); }
  });

  it("starts a new app-server with a changed proxy, but never under an operation or voice thread in use", async () => {
    const profile = mkdtempSync(join(tmpdir(), "moshi-fake-codex-"));
    const fixturePath = join(profile, "codex.cjs");
    const rpc = new CodexRpc(async () => spawn(process.execPath, [fixturePath], {
      env: mergeEnvironment(isolatedTestEnvironment(profile, process.env), {}, currentAiProxySettings()),
      stdio: "pipe",
    }));
    const probe = () => rpc.hold(async () => {
      await rpc.ready();
      return rpc.call<{ proxy: string; pid: number }>("probe", {});
    });
    try {
      writeFileSync(fixturePath, fakeCodex);
      setProxyOverride("http://127.0.0.1:7001");
      const first = await probe();
      expect(first.proxy).toBe("http://127.0.0.1:7001");

      // An operation between two calls (nothing in flight at that moment) keeps the connection.
      let release!: () => void;
      const operation = rpc.hold(async () => {
        await rpc.ready();
        const before = await rpc.call<{ pid: number }>("probe", {});
        await new Promise<void>((resolve) => { release = resolve; });
        const after = await rpc.call<{ pid: number }>("probe", {});
        return [before.pid, after.pid];
      });
      await vi.waitFor(() => expect(release).toBeTypeOf("function"));
      setProxyOverride("http://127.0.0.1:7002");
      expect((await probe()).pid).toBe(first.pid);
      release();
      expect(await operation).toEqual([first.pid, first.pid]);

      // A live voice thread listens on the connection: keep it.
      const listening = (): void => undefined;
      rpc.on("disconnected", listening);
      expect((await probe()).pid).toBe(first.pid);

      // Once idle, the next operation starts over with the new proxy.
      rpc.off("disconnected", listening);
      const second = await probe();
      expect(second.pid).not.toBe(first.pid);
      expect(second.proxy).toBe("http://127.0.0.1:7002");
    } finally {
      rpc.dispose();
      setProxyOverride(undefined);
      rmSync(profile, { recursive: true, force: true });
    }
  }, 30_000);
});
