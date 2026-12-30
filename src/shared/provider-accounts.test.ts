import { describe, expect, it } from "vitest";
import {
  buildManagedLoginCommand,
  defaultProviderAccountPreferences,
  normalizeAccountLabel,
  normalizeProviderAccountPreferences,
  normalizeStoredProviderAccounts,
  providerAccountInvokeChannels,
  providerAccountSpec,
  terminalSwitchBehaviors,
} from "./provider-accounts";

describe("provider-accounts shared contracts", () => {
  it("normalizes account labels and rejects blank or overlong names", () => {
    expect(normalizeAccountLabel("  Work Claude \n ")).toBe("Work Claude");
    expect(() => normalizeAccountLabel("   ")).toThrow("请输入账户名称");
    expect(() => normalizeAccountLabel("a".repeat(81))).toThrow("80");
  });

  it("normalizes stored accounts and drops unknown providers, invalid ids, dangling active ids, and legacy restart policy", () => {
    const normalized = normalizeStoredProviderAccounts({
      activeAccounts: {
        claude: "work",
        codex: "missing-id",
        unknown: "x",
      },
      accounts: [
        { id: "work", provider: "claude", label: "Work", createdAt: "2026-11-26T00:00:00Z", profileDirName: "work-1" },
        { id: "work", provider: "claude", label: "Duplicate", createdAt: "2026-11-26T00:00:00Z", profileDirName: "work-2" },
        { id: "../escape", provider: "claude", label: "Bad", createdAt: "2026-11-26T00:00:00Z", profileDirName: "bad" },
        { id: "system", provider: "claude", label: "Reserved", createdAt: "2026-11-26T00:00:00Z", profileDirName: "sys" },
        { id: "personal", provider: "codex", label: "Personal", createdAt: "invalid-date", profileDirName: "personal-1" },
      ],
      preferences: {
        claudeUsagePolling: true,
        cursorUsagePolling: true,
        opencodeUsagePolling: false,
        antigravityUsagePolling: "invalid",
        claudeTerminalSwitchBehavior: "restart",
      },
    });

    expect(normalized).toEqual({
      activeAccounts: { claude: "work" },
      accounts: [
        { id: "work", provider: "claude", label: "Work", createdAt: "2026-11-26T00:00:00.000Z", profileDirName: "work-1" },
        { id: "personal", provider: "codex", label: "Personal", createdAt: "1970-01-01T00:00:00.000Z", profileDirName: "personal-1" },
      ],
      preferences: {
        claudeUsagePolling: true,
        cursorUsagePolling: true,
        opencodeUsagePolling: false,
        antigravityUsagePolling: false,
        claudeTerminalSwitchBehavior: "ask",
        autoFailoverOnUsageLimit: false,
      },
    });
    expect(terminalSwitchBehaviors).toEqual(["ask", "new-sessions-only"]);
    expect(defaultProviderAccountPreferences).toEqual({
      claudeUsagePolling: false,
      cursorUsagePolling: false,
      opencodeUsagePolling: false,
      antigravityUsagePolling: false,
      claudeTerminalSwitchBehavior: "ask",
      autoFailoverOnUsageLimit: false,
    });
    expect(normalizeProviderAccountPreferences({ claudeTerminalSwitchBehavior: "new-sessions-only" })).toEqual({
      claudeUsagePolling: false,
      cursorUsagePolling: false,
      opencodeUsagePolling: false,
      antigravityUsagePolling: false,
      claudeTerminalSwitchBehavior: "new-sessions-only",
      autoFailoverOnUsageLimit: false,
    });
    expect(normalizeStoredProviderAccounts(undefined)).toEqual({
      activeAccounts: {},
      accounts: [],
      preferences: defaultProviderAccountPreferences,
    });
  });

  it("declares accurate isolation env vars, Claude masked vars, and Devin non-managed status", () => {
    expect(providerAccountSpec("claude")).toMatchObject({
      supportsManagedProfiles: true,
      profileEnvVar: "CLAUDE_CONFIG_DIR",
      maskedEnvVars: ["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_SECURESTORAGE_CONFIG_DIR"],
    });
    expect(providerAccountSpec("opencode")).toMatchObject({
      supportsManagedProfiles: true,
      profileEnvVar: "XDG_DATA_HOME",
      maskedEnvVars: ["OPENCODE_AUTH_CONTENT", "OPENCODE_API_KEY", "OPENCODE_DB"],
    });
    expect(providerAccountSpec("devin").supportsManagedProfiles).toBe(false);
    expect(providerAccountSpec("devin").profileEnvVar).toBeUndefined();
    expect(providerAccountSpec("antigravity")).toMatchObject({
      label: "Antigravity",
      supportsManagedProfiles: false,
      loginCli: "agy login",
      setupCommandHint: "agy login",
    });
    expect(providerAccountSpec("antigravity").profileEnvVar).toBeUndefined();
  });

  it("builds safely shell-quoted login commands for managed profiles", () => {
    expect(buildManagedLoginCommand("claude", "/Users/alice/Application Support/moshi/provider-accounts/claude/work-1"))
      .toBe("CLAUDE_CONFIG_DIR='/Users/alice/Application Support/moshi/provider-accounts/claude/work-1' claude");
    expect(buildManagedLoginCommand("codex", "/tmp/codex-work"))
      .toBe("CODEX_HOME=/tmp/codex-work codex login");
    expect(buildManagedLoginCommand("antigravity", "/tmp/agy"))
      .toBe("agy login");
    expect(buildManagedLoginCommand("gemini", "/tmp/gemini-work"))
      .toBe("GEMINI_CLI_HOME=/tmp/gemini-work gemini");
    expect(buildManagedLoginCommand("opencode", "/tmp/oc'work"))
      .toBe("env -u OPENCODE_AUTH_CONTENT -u OPENCODE_API_KEY -u OPENCODE_DB XDG_DATA_HOME='/tmp/oc'\\''work' opencode auth login");
    expect(buildManagedLoginCommand("devin", "/tmp/devin"))
      .toBe("devin auth login");
    expect(providerAccountInvokeChannels.length).toBeGreaterThan(0);
  });
});
