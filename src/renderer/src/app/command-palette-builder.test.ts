import { describe, expect, it, vi } from "vitest";
import type { AppSnapshot, SessionRecord } from "../../../shared/contracts";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import { commandLabels, createPaletteSearch } from "../menu";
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
    paletteSearch: createPaletteSearch(),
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

    const titledCommands = buildPaletteCommands(
      createBaseInput({
        sessionTitlesById: new Map([
          ["sess-1", "iOS UI Redesign Planning"],
          ["chat:chat-1", "Agy 桌面端语音调整"],
        ]),
      }),
    );
    expect(titledCommands.find((cmd) => cmd.id === "session:sess-1")).toMatchObject({
      label: "iOS UI Redesign Planning",
      detail: expect.stringContaining("dev"),
    });
    expect(titledCommands.find((cmd) => cmd.id === "chat:chat-1")).toMatchObject({
      label: "Agy 桌面端语音调整",
      detail: expect.stringContaining("Auth Refactor"),
    });
    expect(commands.some((cmd) => cmd.id === "view:bots")).toBe(true);

    const withoutBots = buildPaletteCommands(
      createBaseInput({ botsEnabled: false, language: "zh-CN", copy: appCopy["zh-CN"] }),
    );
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

describe("registry-backed palette actions", () => {
  it.each(["zh-CN", "en"] as const)("uses full labels and only live shortcuts in %s", (language) => {
    const input = createBaseInput({ language, copy: appCopy[language] });
    const commands = buildPaletteCommands(input);
    for (const id of [
      "daily-chat:new",
      "view:search",
      "view:board",
      "runtime-center",
      "settings",
      "sidebar",
    ] as const) {
      const labels = commandLabels(id, language);
      expect(commands.find((command) => command.id === id)).toMatchObject({ label: labels.full, shortcut: labels.key });
    }
    expect(commands.find((command) => command.id === "view:search")?.shortcut).toBe("⇧⌘F");
    expect(commands.find((command) => command.id === "sidebar")?.shortcut).toBeUndefined();
    expect(commands.find((command) => command.id === "settings")?.shortcut).toBe("⌘,");
    expect(new Set(commands.map(({ id }) => id)).size).toBe(commands.length);
  });

  it("tracks executed dynamic and static ids across openings and rebinds the current destinations", () => {
    const paletteSearch = createPaletteSearch();
    const input = createBaseInput({ paletteSearch });
    const commands = buildPaletteCommands(input);
    expect(paletteSearch.recent).toEqual([]);
    for (const id of [
      "daily-chat:dc-1",
      "session:sess-1",
      "view:board",
      "view:search",
      "settings",
      "chat:chat-1",
      "view:board",
    ]) {
      commands.find((command) => command.id === id)?.run();
    }
    const next = createBaseInput({ paletteSearch, language: "zh-CN", copy: appCopy["zh-CN"] });
    const reopened = buildPaletteCommands(next);
    expect(reopened.slice(0, 5).map(({ id }) => id)).toEqual([
      "view:board",
      "chat:chat-1",
      "settings",
      "view:search",
      "session:sess-1",
    ]);
    expect(reopened[0].label).toBe("工作区看板");
    reopened[0].run();
    expect(next.openBoard).toHaveBeenCalledOnce();
    expect(input.openBoard).toHaveBeenCalledTimes(2);
    expect(buildPaletteCommands({ ...next, structuredChats: [] })[1].id).toBe("settings");
  });

  it("routes less frequent settings pages directly without closing the current settings window", () => {
    const input = createBaseInput();
    const commands = buildPaletteCommands(input);
    const editor = commands.find(({ id }) => id === "set.codeEditor");
    expect(editor?.label).toBe("Settings · Code editor");
    editor?.run();
    expect(input.openSettings).toHaveBeenCalledWith("codeEditor");
    expect(input.setSettingsOpen).not.toHaveBeenCalled();
  });
});

it("loads recent ids from storage, drops invalid values and still activates on a failed write", () => {
  const getItem = vi.fn(() => JSON.stringify([123, "missing", "settings", "view:board", "settings"]));
  const setItem = vi.fn(() => {
    throw new Error("storage unavailable");
  });
  vi.stubGlobal("window", { localStorage: { getItem, setItem } });
  try {
    const input = createBaseInput({ paletteSearch: undefined });
    const commands = buildPaletteCommands(input);
    expect(commands.slice(0, 2).map(({ id }) => id)).toEqual(["settings", "view:board"]);
    commands[1].run();
    expect(input.openBoard).toHaveBeenCalledOnce();
    expect(setItem).toHaveBeenCalledWith("elo.palette.recent", JSON.stringify(["view:board", "missing", "settings"]));
    expect(buildPaletteCommands(input)[0].id).toBe("view:board");
    expect(getItem).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllGlobals();
  }
});
