import cases from "../../../tests/fixtures/agent-selection-parity.json";
import type { ReasoningEffort } from "../../shared/bot-contracts";
import { agentLaunchCommand } from "../sessions/agent-launch";
import { describe, expect, it } from "vitest";
import { mergeBotAgentModels, resolveBotLaunch, type BotLaunchInput } from "./BotLaunchResolver";

const backends = ["codex", "claude", "antigravity", "gemini", "opencode", "deepseek", "acp:custom"].map((id) => ({ id, available: true, enforcesReadOnly: true }));
const conversation = { brainProvider: "codex" as const, brainModel: "conversation-codex", reasoningEffort: "high" as const };
const bot = { defaultAgent: "claude", model: "legacy-claude", agentModels: { claude: "saved-claude", antigravity: "saved-agy" }, reasoningEffort: "max" as const };
function launch(input: Partial<BotLaunchInput> = {}) { return resolveBotLaunch({ availableBackends: backends, ...input }); }

describe("resolveBotLaunch", () => {
  it.each(cases)("shares Codex effort precedence and flags with Rust: %j", (entry) => {
    const result = launch({
      conversation: { brainProvider: "codex", reasoningEffort: entry.conversation as ReasoningEffort },
      bot: { defaultAgent: "codex", reasoningEffort: entry.bot as ReasoningEffort },
      hostDefaults: { codex: { effort: entry.host } },
    });
    expect(result.effort).toBe(entry.expected);
    expect(agentLaunchCommand("codex", { effort: result.effort === "auto" ? undefined : result.effort }))
      .toBe(["codex", ...entry.args].join(" "));
  });

  it("resolves message, Bot, conversation, then the default Agent", () => {
    expect(launch({ bot, conversation, messageOverride: { agentId: "antigravity" } })).toEqual({ requestedAgentId: "antigravity", effectiveAgentId: "antigravity", resolvedFrom: { agent: "messageOverride" } });
    expect(launch({ bot, conversation })).toMatchObject({ requestedAgentId: "claude", effectiveAgentId: "claude", model: "saved-claude", resolvedFrom: { agent: "bot" } });
    expect(launch({ conversation })).toMatchObject({ requestedAgentId: "codex", model: "conversation-codex", resolvedFrom: { agent: "conversation" } });
    expect(launch()).toEqual({ requestedAgentId: "codex", effectiveAgentId: "codex", resolvedFrom: { agent: "fallback" } });
  });

  it.each([
    [{ messageOverride: { model: " message " } }, "message", "messageOverride"],
    [{}, "conversation-codex", "conversation"],
    [{ conversation: undefined }, "saved-codex", "bot.agentModels"],
    [{ conversation: undefined, bot: { defaultAgent: "codex", model: "legacy-codex" } }, "legacy-codex", "bot"],
    [{ conversation: undefined, bot: undefined }, "host-codex", "hostDefaults"],
  ] satisfies Array<[Partial<BotLaunchInput>, string, string]>)("uses model precedence for the exact selected Agent: %j", (changes, model, source) => {
    const result = launch({ bot: { defaultAgent: "codex", model: "legacy-codex", agentModels: { codex: "saved-codex" } }, conversation,
      hostDefaults: { codex: { model: "host-codex" } }, ...changes });
    expect(result).toMatchObject({ model, resolvedFrom: { model: source } });
  });

  it.each(["antigravity", "gemini", "acp:custom"])("never borrows a model from another Agent for %s", (agentId) => {
    const result = launch({ conversation, bot: { ...bot, agentModels: undefined }, messageOverride: { agentId }, hostDefaults: { codex: { model: "host-codex" }, claude: { model: "host-claude" } } });
    expect(result.effectiveAgentId).toBe(agentId);
    expect(result).not.toHaveProperty("model");
    expect(result).not.toHaveProperty("effort");
  });

  it("treats an empty message model as the explicit CLI default", () => {
    expect(launch({ conversation, messageOverride: { model: "" } })).toMatchObject({ model: "", resolvedFrom: { model: "messageOverride" } });
    expect(launch({ bot, messageOverride: { agentId: "acp:antigravity" }, availableBackends: [{ id: "acp:antigravity", available: true, enforcesReadOnly: true }] })).not.toHaveProperty("model");
  });

  it.each([undefined, ""])("ignores historical Bot models when following the conversation's default model (%j)", (brainModel) => {
    const input = { bot: { defaultAgent: undefined, agentModels: { codex: "historical-model" } }, conversation: { ...conversation, brainModel } };
    expect(launch(input)).toEqual({ requestedAgentId: "codex", effectiveAgentId: "codex", resolvedFrom: { agent: "conversation", effort: "conversation" }, effort: "high" });
    expect(launch({ ...input, hostDefaults: { codex: { model: "host-default" } } }))
      .toMatchObject({ model: "host-default", resolvedFrom: { model: "hostDefaults" } });
  });

  it("maps API-only conversation providers to the default backend without leaking their model", () => {
    for (const brainProvider of ["openai", "custom"] as const) {
      expect(launch({ conversation: { ...conversation, brainProvider, brainModel: "api-model" } })).toEqual({ requestedAgentId: "codex", effectiveAgentId: "codex", resolvedFrom: { agent: "fallback" } });
    }
    expect(launch({ conversation: { ...conversation, brainProvider: "deepseek", brainModel: "deepseek/model" } })).toMatchObject({ effectiveAgentId: "deepseek", model: "deepseek/model" });
  });

  it("falls back from an unavailable Agent using only the replacement Agent's defaults", () => {
    expect(launch({ availableBackends: [{ id: "antigravity", available: false, enforcesReadOnly: true, reason: "agy is missing" }, backends[0]!],
      messageOverride: { agentId: "antigravity", model: "override-agy", effort: "max" },
      conversation: { ...conversation, brainProvider: "antigravity", brainModel: "conversation-agy" },
      bot: { defaultAgent: "antigravity", model: "bot-agy", agentModels: { codex: "replacement-codex" } },
      hostDefaults: { codex: { model: "host-codex" } },
    })).toEqual({ requestedAgentId: "antigravity", effectiveAgentId: "codex", model: "host-codex", resolvedFrom: { agent: "fallback", model: "hostDefaults" }, fallbackReason: "agy is missing" });
  });

  it("respects read-only enforcement and reports why a requested backend was replaced", () => {
    const availableBackends = [{ id: "antigravity", available: true, enforcesReadOnly: false }, backends[1]!];
    expect(launch({ availableBackends, readOnly: true, messageOverride: { agentId: "antigravity", model: "agy-model" }, hostDefaults: { claude: { model: "claude-host", effort: "medium" } } }))
      .toMatchObject({ requestedAgentId: "antigravity", effectiveAgentId: "claude", model: "claude-host", effort: "medium", fallbackReason: "antigravity cannot enforce read-only access." });
    expect(launch({ availableBackends, messageOverride: { agentId: "antigravity" } }).effectiveAgentId).toBe("antigravity");
    expect(() => launch({ availableBackends: [availableBackends[0]!], readOnly: true })).toThrow("enforce read-only");
    expect(() => launch({ availableBackends: [] })).toThrow("No Agent backend");
  });

  it("uses deterministic codex/claude/first-available fallback order", () => {
    expect(launch({ availableBackends: [backends[2]!, backends[1]!] }).effectiveAgentId).toBe("claude");
    expect(launch({ availableBackends: [backends[2]!] }).effectiveAgentId).toBe("antigravity");
    expect(launch({ messageOverride: { agentId: "missing" } }).fallbackReason).toContain("missing");
  });

  it("resolves effort from the selected Agent and preserves explicit auto", () => {
    const base: Partial<BotLaunchInput> = { bot, conversation: { ...conversation, brainProvider: "claude" }, hostDefaults: { claude: { effort: "low" } } };
    expect(launch({ ...base, messageOverride: { effort: "auto" } })).toMatchObject({ effort: "auto", resolvedFrom: { effort: "messageOverride" } });
    expect(launch(base)).toMatchObject({ effort: "high", resolvedFrom: { effort: "conversation" } });
    expect(launch({ ...base, conversation: undefined })).toMatchObject({ effort: "max", resolvedFrom: { effort: "bot" } });
    expect(launch({ ...base, conversation: undefined, bot: { defaultAgent: "claude" } })).toMatchObject({ effort: "low", resolvedFrom: { effort: "hostDefaults" } });
    expect(launch({ conversation: { brainProvider: "codex", reasoningEffort: "auto" }, hostDefaults: { codex: { effort: "high" } } }))
      .toMatchObject({ effort: "high", resolvedFrom: { effort: "hostDefaults" } });
    expect(launch({ conversation: { brainProvider: "codex", reasoningEffort: "auto" } }))
      .toMatchObject({ effort: "auto", resolvedFrom: { effort: "conversation" } });
    expect(launch({ hostDefaults: { codex: { effort: "invalid", model: "  " } } })).not.toHaveProperty("effort");
  });

  it("does not mutate settings or read inherited model properties", () => {
    const input = { bot, conversation, availableBackends: backends, messageOverride: { agentId: "constructor" } };
    const before = JSON.stringify(input);
    launch(input);
    expect(JSON.stringify(input)).toBe(before);
    expect(launch({ availableBackends: [{ id: "constructor", available: true, enforcesReadOnly: true }], messageOverride: { agentId: "constructor" }, bot })).not.toHaveProperty("model");
  });
});

describe("mergeBotAgentModels", () => {
  it.each(["", "  \t "])("deletes explicitly cleared outgoing models when saving a different Agent (%j)", (cleared) => {
    const current = { defaultAgent: "codex", model: "old-codex", agentModels: { claude: "opus" } };
    const saved = mergeBotAgentModels(current, "claude", undefined, { codex: cleared });
    expect(saved).toEqual({ model: "opus", agentModels: { claude: "opus" } });
    expect(mergeBotAgentModels({ ...saved, defaultAgent: "claude" }, "codex", undefined).model).toBeUndefined();
  });

  it("remembers the outgoing legacy model and restores the incoming Agent's choice", () => {
    const current = { defaultAgent: "codex", model: "gpt", agentModels: { antigravity: "neon" } };
    const first = mergeBotAgentModels(current, "antigravity", undefined);
    expect(first).toEqual({ model: "neon", agentModels: { codex: "gpt", antigravity: "neon" } });
    expect(mergeBotAgentModels({ ...first, defaultAgent: "antigravity" }, "codex", undefined)).toEqual({ model: "gpt", agentModels: { codex: "gpt", antigravity: "neon" } });
    expect(current).toEqual({ defaultAgent: "codex", model: "gpt", agentModels: { antigravity: "neon" } });
  });

  it("merges explicit choices, then gives an explicit selected model precedence", () => {
    expect(mergeBotAgentModels(bot, "antigravity", " chosen ", { antigravity: "explicit-agy", codex: "explicit-codex" }))
      .toEqual({ model: "chosen", agentModels: { claude: "saved-claude", antigravity: "chosen", codex: "explicit-codex" } });
    expect(mergeBotAgentModels(bot, "antigravity", undefined, { antigravity: "explicit-agy" }).model).toBe("explicit-agy");
  });

  it("clears only the selected model on an explicit empty string and keeps other Agents", () => {
    expect(mergeBotAgentModels(bot, "antigravity", "")).toEqual({ model: undefined, agentModels: { claude: "saved-claude" } });
    expect(mergeBotAgentModels(bot, "codex", undefined).model).toBeUndefined();
    expect(mergeBotAgentModels(bot, undefined, undefined)).toEqual({ model: undefined, agentModels: { claude: "saved-claude", antigravity: "saved-agy" } });
    expect(mergeBotAgentModels(undefined, undefined, undefined)).toEqual({ model: undefined, agentModels: undefined });
  });
});
