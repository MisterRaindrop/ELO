import { describe, expect, it } from "vitest";
import { shellEventNotice } from "./shell-notices";

const base = { unseen: true, title: "build", language: "zh-CN" as const, commandSeconds: 10, bell: false };
const end = (durationMs: number, exitCode?: number) =>
  ({ connectionId: "c", kind: "command-end" as const, durationMs, ...(exitCode !== undefined ? { exitCode } : {}) });

describe("shell event notices", () => {
  it("tells when a long command ends where the user is not looking, with how it ended", () => {
    expect(shellEventNotice(end(12_400, 0), base)).toEqual({ title: "build", body: "命令结束：成功，用时 12 秒" });
    expect(shellEventNotice(end(61_000, 2), { ...base, language: "en" })).toEqual({ title: "build", body: "Command ended: failed (exit 2) after 61 s" });
  });

  it("stays quiet for a short command, a terminal in front, or the setting off", () => {
    expect(shellEventNotice(end(9_999, 0), base)).toBeUndefined();
    expect(shellEventNotice(end(60_000, 0), { ...base, unseen: false })).toBeUndefined();
    expect(shellEventNotice(end(60_000, 0), { ...base, commandSeconds: 0 })).toBeUndefined();
  });

  it("notifies on the bell only when asked to", () => {
    const bell = { connectionId: "c", kind: "bell" as const };
    expect(shellEventNotice(bell, base)).toBeUndefined();
    expect(shellEventNotice(bell, { ...base, bell: true })).toEqual({ title: "build", body: "终端响铃" });
  });
});
