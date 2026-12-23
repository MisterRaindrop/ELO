import { describe, it, expect } from "vitest";
import { MobileApprovals } from "./mobile-approvals";

describe("mobile approval coordination", () => {
  it("resolves once from the phone and cancels the desktop dialog", async () => {
    const queue = new MobileApprovals(); let cancelled = false;
    const result = queue.request({ kind: "command", detail: "temporary test command", cwd: "/tmp" }, async (signal) => {
      signal.addEventListener("abort", () => { cancelled = true; }); return new Promise(() => undefined);
    });
    await Promise.resolve(); const id = queue.list()[0]!.id;
    queue.resolve({ id, allowed: true }); expect(await result).toBe(true); expect(cancelled).toBe(true);
    expect(queue.list()).toEqual([]); expect(() => queue.resolve({ id, allowed: true })).toThrow();
  });
  it("fails closed on shutdown and malformed answers", async () => {
    const queue = new MobileApprovals();
    const result = queue.request({ kind: "files", detail: "test" }, () => new Promise(() => undefined));
    expect(() => queue.resolve({ id: queue.list()[0]!.id, allowed: "true" })).toThrow();
    queue.close(); expect(await result).toBe(false);
  });
  it("expires without approval", async () => {
    const queue = new MobileApprovals(10);
    expect(await queue.request({ kind: "permissions", detail: "test" }, () => new Promise(() => undefined))).toBe(false);
  });
  it("removes pending approvals and closes the desktop prompt when the operation is cancelled", async () => {
    const queue = new MobileApprovals(); const operation = new AbortController(); let dialogSignal: AbortSignal | undefined;
    const pending = queue.request({ kind: "command", detail: "cancelled operation" }, async (signal) => { dialogSignal = signal; return new Promise(() => undefined); }, operation.signal);
    await Promise.resolve(); const id = queue.list()[0]!.id;
    operation.abort(); expect(await pending).toBe(false); expect(dialogSignal?.aborted).toBe(true);
    expect(queue.list()).toEqual([]); expect(() => queue.resolve({ id, allowed: true })).toThrow("已处理或过期");
    expect(await queue.request({ kind: "command", detail: "already cancelled" }, async () => { throw new Error("Must not open a prompt"); }, operation.signal)).toBe(false);
  });
  it("keeps the desktop decision when it arrives before the phone", async () => {
    const queue = new MobileApprovals();
    const pending = queue.request({ kind: "files", detail: "temporary files" }, async () => false);
    const id = queue.list()[0]!.id;
    expect(await pending).toBe(false);
    expect(() => queue.resolve({ id, allowed: true })).toThrow("已处理或过期");
  });
});
