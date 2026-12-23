import { codexHookEntries } from "./codex-hook-trust";
import { describe, expect, it } from "vitest";
import { addMoshiHooks, installedEvents, removeMoshiHooks, untrustedCodexEvents } from "./hook-config";

const ccmuxCodex = JSON.stringify({
  hooks: {
    SessionStart: [{ matcher: "startup|resume|clear", hooks: [{ type: "command", command: "/root/.codex/hooks/ccmux-session-start.sh", timeoutSec: 1 }] }],
    Stop: [{ hooks: [{ type: "command", command: "/root/.codex/hooks/ccmux-stop.sh", timeoutSec: 1 }] }],
  },
}, null, 2);

const claudeSettings = JSON.stringify({
  hooks: { Notification: [{ matcher: "idle_prompt", hooks: [{ type: "command", command: "/root/.claude/hooks/ccmux-state-notify.sh" }] }] },
  theme: "dark",
  statusLine: { type: "command", command: "bash -c 'x'" },
});

describe("Moshi hook configuration", () => {
  it("preserves lookalikes and mismatched agents/events during install, detection and removal", () => {
    const commands = [
      "sh /tmp/payload # /root/.moshi/hooks/moshi-hook codex Stop",
      "/root/.moshi/hooks/moshi-hook codex Stop # keep",
      "env /root/.moshi/hooks/moshi-hook codex Stop",
      "/root/.moshi/hooks/moshi-hook codex PreToolUse",
      "/root/.moshi/hooks/moshi-hook claude Stop",
      "/root/.moshi/hooks/moshi-hook-other codex Stop",
    ];
    const groups = commands.map((command) => ({ hooks: [{ type: "command", command }] }));
    const source = JSON.stringify({ hooks: { Stop: groups } });
    expect(installedEvents(source, "codex")).toEqual([]);
    const installed = addMoshiHooks(source, "codex", "/root");
    expect(JSON.parse(installed).hooks.Stop.slice(0, groups.length)).toEqual(groups);
    expect(JSON.parse(removeMoshiHooks(installed, "codex")!).hooks.Stop).toEqual(groups);
    expect(removeMoshiHooks(source, "codex")).toBe(source);
  });
  it("appends Moshi groups after existing ccmux groups", () => {
    const merged = JSON.parse(addMoshiHooks(ccmuxCodex, "codex", "/root"));
    expect(merged.hooks.Stop).toEqual([
      { hooks: [{ type: "command", command: "/root/.codex/hooks/ccmux-stop.sh", timeoutSec: 1 }] },
      { hooks: [{ type: "command", command: "/root/.moshi/hooks/moshi-hook codex Stop", timeoutSec: 2 }] },
    ]);
    expect(merged.hooks.SessionStart[0].matcher).toBe("startup|resume|clear");
    expect(merged.hooks.PermissionRequest).toHaveLength(1);
  });

  it("is idempotent and keeps unrelated Claude settings", () => {
    const once = addMoshiHooks(claudeSettings, "claude", "/root");
    expect(addMoshiHooks(once, "claude", "/root")).toBe(once);
    const parsed = JSON.parse(once);
    expect(parsed.theme).toBe("dark");
    expect(parsed.statusLine.command).toBe("bash -c 'x'");
    expect(parsed.hooks.Notification).toHaveLength(1);
    expect(parsed.hooks.PermissionRequest[0]).toEqual({ matcher: "", hooks: [{ type: "command", command: "/root/.moshi/hooks/moshi-hook claude PermissionRequest", timeout: 5 }] });
    expect(installedEvents(once, "claude")).toEqual(["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionRequest", "SubagentStart", "SubagentStop", "Stop", "SessionEnd"]);
  });

  it("creates a configuration when none exists", () => {
    expect(installedEvents(addMoshiHooks(undefined, "codex", "/home/u"), "codex")).toHaveLength(7);
  });

  it.each(["SubagentStart", "SubagentStop"])("registers Claude %s alongside existing handlers and removes only Moshi's handler", (event) => {
    const existing = { matcher: "researcher", hooks: [{ type: "command", command: "/root/child-log.sh" }] };
    const source = JSON.stringify({ theme: "dark", hooks: { [event]: [existing] } });
    const installed = addMoshiHooks(source, "claude", "/root");
    expect(JSON.parse(installed).hooks[event]).toEqual([
      existing, { matcher: "", hooks: [{ type: "command", command: `/root/.moshi/hooks/moshi-hook claude ${event}`, timeout: 5 }] },
    ]);
    expect(installedEvents(installed, "claude")).toContain(event);
    expect(addMoshiHooks(installed, "claude", "/root")).toBe(installed);
    expect(JSON.parse(removeMoshiHooks(installed, "claude")!)).toEqual(JSON.parse(source));
  });

  it("removes only Moshi hooks", () => {
    const merged = addMoshiHooks(ccmuxCodex, "codex", "/root");
    const removed = removeMoshiHooks(merged, "codex")!;
    expect(JSON.parse(removed)).toEqual(JSON.parse(ccmuxCodex));
    expect(removeMoshiHooks(ccmuxCodex, "codex")).toBe(ccmuxCodex);
    expect(removeMoshiHooks(undefined, "codex")).toBeUndefined();
    const claudeOnly = removeMoshiHooks(addMoshiHooks(undefined, "claude", "/root"), "claude")!;
    expect(JSON.parse(claudeOnly)).toEqual({});
  });

  it("reports Codex hooks that still need the user's review", () => {
    const merged = addMoshiHooks(ccmuxCodex, "codex", "/root");
    const path = "/root/.codex/hooks.json";
    const stop = codexHookEntries(merged, path).find((entry) => entry.own && entry.key.includes(":stop:"))!;
    const config = { [stop.key]: { trusted_hash: stop.hash }, [`${path}:stop:0:0`]: { trusted_hash: "sha256:user" } };
    expect(untrustedCodexEvents(merged, config, path)).toEqual(["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PermissionRequest", "Interrupt"]);
  });

  it("refuses to rewrite a file that is not a JSON object", () => {
    expect(() => addMoshiHooks("[1]", "codex", "/root")).toThrow("不是 JSON 对象");
    expect(() => addMoshiHooks("{oops", "codex", "/root")).toThrow();
  });

  it("installs, detects, and removes Antigravity hooks in ~/.gemini/config/hooks.json alongside Orca hooks", () => {
    const orcaAntigravity = JSON.stringify({
      "orca-status": {
        PreInvocation: [{ type: "command", command: "/bin/sh /root/.orca/antigravity.sh", timeout: 10 }],
        PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "/bin/sh /root/.orca/antigravity.sh", timeout: 10 }] }],
      },
    }, null, 2);

    const once = addMoshiHooks(orcaAntigravity, "antigravity", "/root");
    expect(addMoshiHooks(once, "antigravity", "/root")).toBe(once);
    const parsed = JSON.parse(once);
    expect(parsed["orca-status"]).toEqual(JSON.parse(orcaAntigravity)["orca-status"]);
    expect(parsed["moshi-status"].PreInvocation).toEqual([
      { type: "command", command: "/root/.moshi/hooks/moshi-hook antigravity PreInvocation", timeout: 5 },
    ]);
    expect(parsed["moshi-status"].PreToolUse).toEqual([
      { matcher: "*", hooks: [{ type: "command", command: "/root/.moshi/hooks/moshi-hook antigravity PreToolUse", timeout: 5 }] },
    ]);
    expect(installedEvents(once, "antigravity", "/root")).toEqual([
      "SessionStart",
      "PreInvocation",
      "PostInvocation",
      "PreToolUse",
      "PostToolUse",
      "Stop",
    ]);

    const removed = removeMoshiHooks(once, "antigravity", "/root")!;
    expect(JSON.parse(removed)).toEqual(JSON.parse(orcaAntigravity));
    expect(installedEvents(removed, "antigravity", "/root")).toEqual([]);
    expect(removeMoshiHooks(orcaAntigravity, "antigravity", "/root")).toBe(orcaAntigravity);
  });
});
