import { describe, expect, it } from "vitest";
import {
  evaluateCrossAgentPermission,
  needsRestartToApplyPermission,
  structuredAgentCapability,
} from "./structured-chat-capabilities";

describe("structured-chat-capabilities", () => {
  it("detects launch-bound permission restarts accurately", () => {
    // Antigravity bakes --dangerously-skip-permissions on full and --sandbox on read-only.
    expect(needsRestartToApplyPermission("antigravity", "full", "default")).toBe(true);
    expect(needsRestartToApplyPermission("antigravity", "full", "auto")).toBe(true);
    expect(needsRestartToApplyPermission("antigravity", "read-only", "default")).toBe(true);
    expect(needsRestartToApplyPermission("antigravity", "default", "read-only")).toBe(true);
    // Live upgrade from default/auto -> full or default <-> auto works without restart.
    expect(needsRestartToApplyPermission("antigravity", "default", "full")).toBe(false);
    expect(needsRestartToApplyPermission("antigravity", "auto", "full")).toBe(false);
    expect(needsRestartToApplyPermission("antigravity", "default", "auto")).toBe(false);
    // Codex applies sandboxPolicy per turn; no launch-bound restart required.
    expect(needsRestartToApplyPermission("codex", "full", "read-only")).toBe(false);
    expect(needsRestartToApplyPermission("codex", "read-only", "full")).toBe(false);
  });

  it("enforces non-escalating cross-agent permission and sandbox policies", () => {
    // Claude is enabled via @anthropic-ai/claude-agent-sdk and enforces read-only via plan/hooks.
    const toClaude = evaluateCrossAgentPermission({
      sourceAgent: "codex",
      targetAgent: "claude",
      currentPermission: "read-only",
    });
    expect(toClaude).toEqual({
      allowed: true,
      targetPermission: "read-only",
      requiresConfirmation: false,
    });
    expect(needsRestartToApplyPermission("claude", "full", "default")).toBe(true);
    expect(needsRestartToApplyPermission("claude", "default", "auto")).toBe(false);

    // Rejects non-sandboxed target when OS sandbox is required.
    const noSandbox = evaluateCrossAgentPermission({
      sourceAgent: "codex",
      targetAgent: "antigravity",
      currentPermission: "auto",
      requireOsSandbox: true,
    });
    expect(noSandbox.allowed).toBe(false);

    // Switching from OS-enforced read-only (codex) to voluntary read-only (antigravity) requires confirmation.
    const needsConfirm = evaluateCrossAgentPermission({
      sourceAgent: "codex",
      targetAgent: "antigravity",
      currentPermission: "read-only",
    });
    expect(needsConfirm).toMatchObject({
      allowed: true,
      targetPermission: "read-only",
      requiresConfirmation: true,
    });

    // Confirmed relaxation passes without requiring another confirmation.
    const confirmed = evaluateCrossAgentPermission({
      sourceAgent: "codex",
      targetAgent: "antigravity",
      currentPermission: "read-only",
      confirmedRelaxation: true,
    });
    expect(confirmed).toEqual({
      allowed: true,
      targetPermission: "read-only",
      requiresConfirmation: false,
    });

    // Non-escalating mapping preserves lower rank and never escalates.
    const safeSwitch = evaluateCrossAgentPermission({
      sourceAgent: "antigravity",
      targetAgent: "codex",
      currentPermission: "default",
    });
    expect(safeSwitch).toEqual({
      allowed: true,
      targetPermission: "default",
      requiresConfirmation: false,
    });
  });

  it("distinguishes native terminal resume support", () => {
    expect(structuredAgentCapability("codex").supportsNativeTerminalResume).toBe(true);
    expect(structuredAgentCapability("claude").supportsNativeTerminalResume).toBe(true);
    expect(structuredAgentCapability("antigravity").supportsNativeTerminalResume).toBe(false);
    expect(structuredAgentCapability("gemini").supportsNativeTerminalResume).toBe(false);
  });
});
