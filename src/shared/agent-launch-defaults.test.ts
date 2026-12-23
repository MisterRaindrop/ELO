import { describe, expect, it } from "vitest";
import { formatEnv, normalizeAgentLaunchDefaults, parseEnv, parseExtraArgs, resolveAgentPermission, resolveStructuredChatPermission } from "./agent-launch-defaults";

describe("parseExtraArgs", () => {
  it("splits words as a shell would, expanding nothing", () => {
    expect(parseExtraArgs("--sandbox  workspace-write")).toEqual(["--sandbox", "workspace-write"]);
    expect(parseExtraArgs(`--allow "*" --note 'a b' c\\ d`)).toEqual(["--allow", "*", "--note", "a b", "c d"]);
    expect(parseExtraArgs(`"$HOME" '$(reboot)' ;`)).toEqual(["$HOME", "$(reboot)", ";"]);
    expect(parseExtraArgs(`"say \\"hi\\""`)).toEqual([`say "hi"`]);
    expect(parseExtraArgs(`""`)).toEqual([""]);
    expect(parseExtraArgs("   ")).toEqual([]);
  });

  it("refuses an unclosed quote or a line break", () => {
    expect(() => parseExtraArgs(`--note 'oops`)).toThrow("没闭合的引号");
    expect(() => parseExtraArgs("a\nb")).toThrow("换行");
  });
});

describe("environment text", () => {
  it("reads NAME=value words and writes them back the same way", () => {
    const env = parseEnv(`GOOSE_MODE=auto NOTE='two words' EMPTY=`);
    expect(env).toEqual({ GOOSE_MODE: "auto", NOTE: "two words", EMPTY: "" });
    expect(parseEnv(formatEnv(env))).toEqual(env);
    expect(formatEnv({ A: "it's" })).toBe(`A='it'\\''s'`);
    expect(() => parseEnv("not-a-pair")).toThrow("NAME=value");
    expect(() => parseEnv("1BAD=x")).toThrow("NAME=value");
  });
});

describe("normalizeAgentLaunchDefaults", () => {
  it("keeps what a launch can use and drops the rest", () => {
    expect(normalizeAgentLaunchDefaults({
      agents: {
        gemini: { model: "gemini-2.5-pro", permission: "full", extraArgs: " --sandbox ", env: { GEMINI_API_KEY: "k", "bad name": "x", CTRL: "a\nb" } },
        claude: { effort: "xhigh", permission: "default" },
        codex: { model: "bad model;", effort: "auto", extraArgs: "'unclosed" },
        nope: { model: "x" },
      },
    })).toEqual({
      agents: {
        gemini: { model: "gemini-2.5-pro", permission: "full", extraArgs: "--sandbox", env: { GEMINI_API_KEY: "k" } },
        claude: { effort: "xhigh" },
      },
    });
    expect(normalizeAgentLaunchDefaults(undefined)).toEqual({ agents: {} });
    expect(normalizeAgentLaunchDefaults({ agents: [] })).toEqual({ agents: {} });
    expect(normalizeAgentLaunchDefaults({ defaultPermission: "auto", agents: {} })).toEqual({ defaultPermission: "auto", agents: {} });
    expect(normalizeAgentLaunchDefaults({ defaultPermission: "default", agents: {} })).toEqual({ agents: {} });
    expect(normalizeAgentLaunchDefaults({ defaultPermission: "invalid", agents: {} })).toEqual({ agents: {} });
    // Explicit per-agent "default" is preserved when a global defaultPermission is active so one agent can opt out.
    expect(normalizeAgentLaunchDefaults({
      defaultPermission: "full",
      agents: { claude: { permission: "default" } },
    })).toEqual({
      defaultPermission: "full",
      agents: { claude: { permission: "default" } },
    });
  });
});

describe("resolveAgentPermission", () => {
  it("applies session override > per-agent default > global default > default, respecting agent capabilities", () => {
    const defaults = normalizeAgentLaunchDefaults({
      defaultPermission: "auto",
      agents: {
        claude: { permission: "read-only" },
        gemini: { permission: "full" },
      },
    });
    expect(resolveAgentPermission("claude", defaults)).toBe("read-only");
    expect(resolveAgentPermission("claude", defaults, "full")).toBe("full");
    expect(resolveAgentPermission("claude", defaults, "default")).toBe("default");
    expect(resolveAgentPermission("codex", defaults)).toBe("auto");
    // Gemini supports only "default" and "full", so global "auto" safely falls back to "default".
    expect(resolveAgentPermission("gemini", { defaultPermission: "auto", agents: {} })).toBe("default");
    expect(resolveAgentPermission("gemini", defaults)).toBe("full");
    // OpenCode has no permission flags at all.
    expect(resolveAgentPermission("opencode", { defaultPermission: "full", agents: {} })).toBe("default");
  });

  it("allows an explicit per-agent default permission to override global full permission", () => {
    const defaults = normalizeAgentLaunchDefaults({
      defaultPermission: "full",
      agents: {
        claude: { permission: "default" },
      },
    });
    expect(resolveAgentPermission("claude", defaults)).toBe("default");
    expect(resolveAgentPermission("codex", defaults)).toBe("full");
    // Explicit session override still wins over explicit per-agent "default".
    expect(resolveAgentPermission("claude", defaults, "read-only")).toBe("read-only");
    // An unsupported explicit per-agent permission never escalates to global "full".
    expect(resolveAgentPermission("gemini", {
      defaultPermission: "full",
      agents: { gemini: { permission: "auto" } },
    })).toBe("default");
  });

  it("preserves auto and read-only for ACP structured chats like Antigravity instead of downgrading to default", () => {
    expect(resolveStructuredChatPermission("antigravity", { defaultPermission: "auto", agents: {} })).toBe("auto");
    expect(resolveStructuredChatPermission("antigravity", { defaultPermission: "full", agents: {} })).toBe("full");
    expect(resolveStructuredChatPermission("antigravity", { defaultPermission: "read-only", agents: {} })).toBe("read-only");
    expect(resolveStructuredChatPermission("antigravity", { defaultPermission: "auto", agents: { antigravity: { permission: "default" } } })).toBe("default");
    expect(resolveStructuredChatPermission("antigravity", { defaultPermission: "default", agents: {} }, "auto")).toBe("auto");
  });
});
