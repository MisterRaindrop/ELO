import type { ChildProcess } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { pluginCancel, pluginRequest, type PluginEnvelope } from "../../shared/plugins/plugin-protocol";
import { MAX_WORKER_BYTES, PluginWorkerOutbox } from "./plugin-worker-outbox";

function channel() {
  const callbacks: Array<(error: Error | null) => void> = [];
  const sent: PluginEnvelope[] = [];
  const failed = vi.fn();
  const send = (message: PluginEnvelope, callback: (error: Error | null) => void): boolean => {
    callbacks.push(callback);
    sent.push(message);
    return sent.length !== 2;
  };
  const outbox = new PluginWorkerOutbox({ connected: true, send: send as ChildProcess["send"] }, failed);
  return { callbacks, sent, outbox, failed };
}

describe("plugin worker IPC outbox", () => {
  it("stops after send returns false, skips cancelled entries and resumes only on the matching callback", () => {
    const { callbacks, sent, outbox } = channel();
    const messages = [0, 1, 2, 3].map((id) => pluginRequest(id, "method"));
    for (const message of messages) expect(outbox.send(message)).toBe(true);
    expect(sent).toEqual(messages.slice(0, 2));
    expect(outbox.removeRequest(0)).toBe(false);
    expect(outbox.removeRequest(2)).toBe(true);
    callbacks[0]!(null);
    expect(sent).toEqual(messages.slice(0, 2));
    callbacks[1]!(null);
    expect(sent).toEqual([messages[0], messages[1], messages[3]]);
  });

  it("counts unflushed bytes, admits cancellation on a full pipe and bounds the control reserve", () => {
    const { callbacks, outbox } = channel();
    expect(outbox.send(pluginRequest(1, "large"), MAX_WORKER_BYTES)).toBe(true);
    expect(outbox.send(pluginRequest(2, "small"))).toBe(false);
    expect(outbox.send(pluginCancel(1))).toBe(true);
    callbacks[0]!(null);
    expect(outbox.send(pluginRequest(2, "small"))).toBe(true);
    for (let i = 0; i < 200; i++) outbox.send(pluginCancel(i));
    expect(outbox.send(pluginCancel(201))).toBe(false);
  });

  it("discards buffered sends on write error and ignores further completions after teardown", () => {
    const { callbacks, sent, outbox, failed } = channel();
    for (let i = 0; i < 4; i++) outbox.send(pluginRequest(i, "method"));
    callbacks[0]!(new Error("broken pipe"));
    callbacks[1]!(null);
    expect(failed).toHaveBeenCalledOnce();
    expect(sent).toHaveLength(2);
    expect(outbox.send(pluginRequest(5, "method"))).toBe(false);
  });
});
