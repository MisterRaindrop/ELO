import { describe, expect, it, vi } from "vitest";
import type { AppSnapshot, SessionRecord } from "../../../shared/contracts";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import { buildPaletteCommands, type BuildPaletteCommandsInput } from "./command-palette-builder";
import { appCopy } from "./workspace-helpers";

function createBaseInput(overrides: Partial<BuildPaletteCommandsInput> = {}): BuildPaletteCommandsInput {
  const session: SessionRecord = {
    id: "sess-1",
    hostId: "host-1",
    provider: "tmux",
    remoteSessionId: "dev",
    displayName: "dev",
    cwd: "/repo/wt-1",
    runtimeState: "idle",
  };
  const displayHosts: AppSnapshot["hosts"] = [
    {
      host: {
        id: "host-1",
        displayName: "Local Mac",
        address: "127.0.0.1",
        sshPort: 22,
        username: "dev",
        authKind: "ssh-agent",
        preferredTransport: "ssh",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
      runtimeState: "online",
      sessions: [session],
    },
  ];
  const structuredChat: StructuredChatSummary = {
    id: "chat-1",
    hostId: "host-1",
    agent: "claude",
    title: "Auth Refactor",
    cwd: "/repo/wt-1",
    status: "idle",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };

  return {
    paletteOpen: true,
    language: "en",
    copy: appCopy.en,
    displayHosts,
    sessionNamesById: new Map([["sess-1", "dev"]]),
    dailyChats: [{ id: "dc-1", title: "Daily Planning" }],
    structuredChats: [structuredChat],
    botsEnabled: true,
    botConversations: [{ id: "bot-1", name: "Ops Bot" }],
    worktreeOverviews: {
      "host-1": {
        hostId: "host-1",
        checkedAt: 1735689600000,
        directories: { "/repo/wt-1": { repo: "/repo", worktree: "/repo/wt-1" } },
        repos: [
          {
            path: "/repo",
            worktrees: [
              {
                path: "/repo/wt-1",
                branch: "feat/palette",
                main: false,
                bare: false,
                locked: false,
                prunable: false,
                moshi: true,
              },
            ],
          },
        ],
      },
    },
    terminalNotes: {},
    foundDirectories: {},
    selectedSessionId: "sess-1",
    setExperienceMode: vi.fn(),
    navigateWorkspace: vi.fn(),
    openDailyChat: vi.fn(),
    openNewDailyChat: vi.fn(),
    openStructuredChat: vi.fn(),
    openBotConversation: vi.fn(),
    selectSession: vi.fn(),
    openBoard: vi.fn(),
    openSearchPage: vi.fn(),
    openNewSession: vi.fn(),
    activateAutopilot: vi.fn(),
    activateBots: vi.fn(),
    requestRuntimeCenter: vi.fn(),
    toggleSidebar: vi.fn(),
    openSettings: vi.fn(),
    setSettingsOpen: vi.fn(),
    checkForUpdates: vi.fn(),
    openWorktreeCleanup: vi.fn(),
    openAddHost: vi.fn(),
    ...overrides,
  };
}

describe("buildPaletteCommands", () => {
  it.each([100, 500, 1000, 5000])("reads the shared name index once per session (%i)", (count) => {
    const input = createBaseInput();
    const host = input.displayHosts[0]!;
    const names = new Map<string, string>();
    host.sessions = Array.from({ length: count }, (_, id) => {
      names.set(String(id), `dev · ${id}`);
      return { ...host.sessions[0]!, id: String(id), remoteSessionId: String(id) };
    });
    const lookup = vi.spyOn(names, "get");
    const scan = vi.spyOn(host.sessions, "some");
    const commands = buildPaletteCommands({ ...input, sessionNamesById: names });
    expect(lookup).toHaveBeenCalledTimes(count);
    expect(scan).not.toHaveBeenCalled();
    expect(commands.find((cmd) => cmd.id === `session:${count - 1}`)?.label).toBe(`dev · ${count - 1}`);
  });

  it("returns an empty list when the palette is closed", () => {
    expect(buildPaletteCommands(createBaseInput({ paletteOpen: false }))).toEqual([]);
  });

  it("builds localized commands with branch locations and hides bot commands when bots are disabled", () => {
    const input = createBaseInput();
    const commands = buildPaletteCommands(input);

    const sessionCmd = commands.find((cmd) => cmd.id === "session:sess-1");
    expect(sessionCmd?.detail).toContain("Local Mac");
    expect(sessionCmd?.detail).toContain("feat/palette");
    expect(sessionCmd?.detail).toContain("/repo/wt-1");

    const chatCmd = commands.find((cmd) => cmd.id === "chat:chat-1");
    expect(chatCmd?.detail).toContain("feat/palette");

    expect(commands.some((cmd) => cmd.id === "bot:bot-1")).toBe(true);

    const titledCommands = buildPaletteCommands(createBaseInput({
      sessionTitlesById: new Map([
        ["sess-1", "iOS UI Redesign Planning"],
        ["chat:chat-1", "Agy 桌面端语音调整"],
      ]),
    }));
    expect(titledCommands.find((cmd) => cmd.id === "session:sess-1")).toMatchObject({
      label: "iOS UI Redesign Planning",
      detail: expect.stringContaining("dev"),
    });
    expect(titledCommands.find((cmd) => cmd.id === "chat:chat-1")).toMatchObject({
      label: "Agy 桌面端语音调整",
      detail: expect.stringContaining("Auth Refactor"),
    });
    expect(commands.some((cmd) => cmd.id === "view:bots")).toBe(true);

    const withoutBots = buildPaletteCommands(createBaseInput({ botsEnabled: false, language: "zh-CN", copy: appCopy["zh-CN"] }));
    expect(withoutBots.some((cmd) => cmd.id === "bot:bot-1")).toBe(false);
    expect(withoutBots.some((cmd) => cmd.id === "view:bots")).toBe(false);
    expect(withoutBots.find((cmd) => cmd.id === "daily-chat:new")?.label).toBe("新聊天");
  });

  it("closes settings before running non-settings commands, but keeps settings open for the settings command itself", () => {
    const input = createBaseInput();
    const commands = buildPaletteCommands(input);

    commands.find((cmd) => cmd.id === "view:board")?.run();
    expect(input.setSettingsOpen).toHaveBeenCalledWith(false);
    expect(input.openBoard).toHaveBeenCalledTimes(1);

    vi.mocked(input.setSettingsOpen).mockClear();
    commands.find((cmd) => cmd.id === "settings")?.run();
    expect(input.setSettingsOpen).not.toHaveBeenCalled();
    expect(input.openSettings).toHaveBeenCalledTimes(1);
  });
});
