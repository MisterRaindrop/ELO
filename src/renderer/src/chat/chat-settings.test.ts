import { describe, expect, it } from "vitest";
import { chatWidthPixels, agentDefaultSurface, chatUiEnabled, defaultChatSettings, loadChatSettings, newSessionView, saveChatSettings, CHAT_SETTINGS_STORAGE_KEY } from "./chat-settings";
import { CHAT_SURFACES_STORAGE_KEY, loadChatSessions, rememberChatSession } from "./chat-surfaces";

function memory(initial: Record<string, string> = {}) {
  const items = new Map(Object.entries(initial));
  return { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => { items.set(key, value); }, items };
}

describe("聊天界面 settings", () => {
  it("defaults to the 720px standard conversation and composer width", () => {
    expect(defaultChatSettings.width).toBe("standard");
    expect(chatWidthPixels).toEqual({ compact: 560, standard: 720, wide: 920, full: 1400 });
  });

  it("opens Agents in the terminal on a fresh install, as Orca does", () => {
    const settings = loadChatSettings(memory());
    expect(settings).toEqual(defaultChatSettings);
    expect(chatUiEnabled(settings)).toBe(false);
    expect(agentDefaultSurface("claude", settings)).toBe("cli");
  });

  it("opens each Agent by its own choice, else by the 聊天界面 default; a shell and unknown Agents always as CLI", () => {
    const on = { ...defaultChatSettings, enabled: true, agents: { codex: "cli" as const } };
    expect(agentDefaultSurface("claude", on)).toBe("chat");
    expect(agentDefaultSurface("Claude Code", on)).toBe("chat");
    expect(agentDefaultSurface("codex", on)).toBe("cli");
    expect(agentDefaultSurface("opencode", on)).toBe("chat");
    expect(agentDefaultSurface("unknown-cli", on)).toBe("cli");
    expect(newSessionView("claude", on)).toBe("chat");
    expect(newSessionView("codex", on)).toBe("terminal");
    expect(newSessionView("shell", on)).toBe("terminal");
    const off = { ...defaultChatSettings, agents: { claude: "chat" as const } };
    expect(newSessionView("claude", off)).toBe("chat");
    expect(newSessionView("codex", off)).toBe("terminal");
  });

  it("keeps what it saved and repairs what it cannot use", () => {
    const storage = memory();
    const saved = { ...defaultChatSettings, enabled: true, agents: { claude: "cli" as const }, matchTerminal: true, contrast: 140, idleStopMinutes: 3_600 };
    saveChatSettings(saved, storage);
    expect(loadChatSettings(storage)).toEqual(saved);
    const odd = memory({ [CHAT_SETTINGS_STORAGE_KEY]: JSON.stringify({ enabled: "yes", agents: { claude: "maybe", gemini: "chat", unknown: "chat" }, contrast: 999, idleStopMinutes: -10 }) });
    expect(loadChatSettings(odd)).toEqual({ ...defaultChatSettings, enabled: false, agents: { gemini: "chat" }, matchTerminal: false, contrast: 150, idleStopMinutes: 0 });
    expect(loadChatSettings(memory({ [CHAT_SETTINGS_STORAGE_KEY]: "{" }))).toEqual(defaultChatSettings);
  });
});

describe("sessions shown as chat", () => {
  it("remembers each session's choice, the latest last, and forgets the oldest past its limit", () => {
    const storage = memory();
    let sessions = rememberChatSession([], "a", true, storage);
    sessions = rememberChatSession(sessions, "b", true, storage);
    sessions = rememberChatSession(sessions, "a", true, storage);
    expect(loadChatSessions(storage)).toEqual(["b", "a"]);
    sessions = rememberChatSession(sessions, "b", false, storage);
    expect(loadChatSessions(storage)).toEqual(["a"]);
    for (let index = 0; index < 600; index += 1) sessions = rememberChatSession(sessions, `s${index}`, true, storage);
    expect(sessions).toHaveLength(500);
    expect(sessions.at(-1)).toBe("s599");
    expect(loadChatSessions(memory({ [CHAT_SURFACES_STORAGE_KEY]: '{"a":1}' }))).toEqual([]);
  });
});
