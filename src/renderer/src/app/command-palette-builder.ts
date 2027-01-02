import type { AppSnapshot, Language, SessionRecord } from "../../../shared/contracts";
import type { DailyChatSummary } from "../../../shared/daily-chat";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import type { WorktreeOverview } from "../../../shared/worktrees";
import type { PaletteCommand } from "../CommandPalette";
import { agentLabel } from "../chat/agent-label";
import type { StaticSettingsPage } from "../forms/settings-catalog";
import { type CommandId, commandLabels, createPaletteSearch, SETTINGS_COMMANDS } from "../menu";
import { normalizeDirectory, sessionDirectory, type TerminalNotes } from "../session/projects";
import type { AppCopyStrings, ExperienceMode, WorkspaceRoute } from "./workspace-helpers";

export interface BuildPaletteCommandsInput {
  paletteOpen: boolean;
  paletteSearch?: ReturnType<typeof createPaletteSearch>;
  language: Language;
  copy: AppCopyStrings;
  displayHosts: AppSnapshot["hosts"];
  sessionNamesById: ReadonlyMap<string, string>;
  dailyChats: readonly Pick<DailyChatSummary, "id" | "title">[];
  structuredChats: readonly StructuredChatSummary[];
  botsEnabled: boolean;
  botConversations: readonly { id: string; name: string }[];
  worktreeOverviews: Record<string, WorktreeOverview | undefined>;
  terminalNotes: TerminalNotes;
  foundDirectories: Record<string, string>;
  sessionTitlesById?: ReadonlyMap<string, string>;
  selectedSessionId?: string;
  setExperienceMode(mode: ExperienceMode): void;
  navigateWorkspace(route: WorkspaceRoute): void;
  openDailyChat(chatId: string): void;
  openNewDailyChat(): void;
  openStructuredChat(chat: StructuredChatSummary): void;
  openBotConversation(conversationId: string): void;
  selectSession(session: SessionRecord): void;
  openBoard(): void;
  openSearchPage(): void;
  openNewSession(): void;
  activateAutopilot(): void;
  activateBots(): void;
  requestRuntimeCenter(): void;
  toggleSidebar(): void;
  openSettings(page?: StaticSettingsPage): void;
  setSettingsOpen(open: boolean): void;
  checkForUpdates(): void;
  openWorktreeCleanup(): void;
  openAddHost(): void;
}

const recentKey = "elo.palette.recent";
let rendererSearch: ReturnType<typeof createPaletteSearch> | undefined;

function defaultSearch() {
  if (rendererSearch) return rendererSearch;
  let recent: string[] = [];
  try {
    const saved: unknown = JSON.parse(window.localStorage.getItem(recentKey) ?? "[]");
    if (Array.isArray(saved)) recent = saved.filter((id) => typeof id === "string");
  } catch {
    // Storage may be unavailable in a restricted renderer, or contain an old format.
  }
  rendererSearch = createPaletteSearch({
    recent,
    onRecentChange(ids) {
      try {
        window.localStorage.setItem(recentKey, JSON.stringify(ids));
      } catch {
        // Recents still work in memory. A storage failure must never block activation.
      }
    },
  });
  return rendererSearch;
}

export function buildPaletteCommands(input: BuildPaletteCommandsInput): PaletteCommand[] {
  if (!input.paletteOpen) return [];
  const { language, copy: t } = input;
  const search = input.paletteSearch ?? defaultSearch();
  const action = (id: CommandId, run: () => void, detail?: string): PaletteCommand => {
    const { full, key } = commandLabels(id, language);
    return { id, label: full, detail, shortcut: key, run };
  };
  const view = (mode: "board" | "terminal"): void => {
    input.setExperienceMode("sessions");
    input.navigateWorkspace({
      mode,
      ...(mode === "terminal" && input.selectedSessionId ? { sessionId: input.selectedSessionId } : {}),
    });
  };
  const hostNames = new Map(input.displayHosts.map(({ host }) => [host.id, host.displayName]));
  // A large repo can have one worktree per session. Index its branches just once.
  const branches = new Map<string, string>();
  for (const [hostId, overview] of Object.entries(input.worktreeOverviews)) {
    for (const repo of overview?.repos ?? []) {
      for (const tree of repo.worktrees) {
        if (tree.branch) branches.set(`${hostId}\0${repo.path}\0${tree.path}`, tree.branch);
      }
    }
  }
  const location = (hostId: string, cwd?: string): string => {
    const path = normalizeDirectory(cwd);
    const overview = input.worktreeOverviews[hostId];
    const checkout = overview?.directories[path];
    const branch = checkout && branches.get(`${hostId}\0${checkout.repo}\0${checkout.worktree}`);
    return [hostNames.get(hostId) ?? hostId, branch, path].filter(Boolean).join(" · ");
  };

  const commands: PaletteCommand[] = [
    ...input.dailyChats.map((chat) => ({
      id: `daily-chat:${chat.id}`,
      label: chat.title,
      detail: language === "zh-CN" ? "日常聊天" : "Daily chat",
      run: () => input.openDailyChat(chat.id),
    })),
    action("daily-chat:new", input.openNewDailyChat),
    ...input.structuredChats.map((chat) => {
      const semanticTitle = input.sessionTitlesById?.get(`chat:${chat.id}`)?.trim();
      const label = semanticTitle || chat.title;
      const detail = [
        `${agentLabel(chat.agent)} Chat`,
        semanticTitle && semanticTitle !== chat.title ? chat.title : undefined,
        location(chat.hostId, chat.cwd),
      ]
        .filter(Boolean)
        .join(" · ");
      return {
        id: `chat:${chat.id}`,
        label,
        detail,
        run: () => input.openStructuredChat(chat),
      };
    }),
    ...(input.botsEnabled
      ? input.botConversations.map((conversation) => ({
          id: `bot:${conversation.id}`,
          label: conversation.name,
          detail: t.paletteBot,
          run: () => input.openBotConversation(conversation.id),
        }))
      : []),
    ...input.displayHosts.flatMap((snapshot) =>
      snapshot.sessions.map((session) => {
        const rawName = input.sessionNamesById.get(session.id) ?? session.remoteSessionId;
        const semanticTitle = input.sessionTitlesById?.get(session.id)?.trim();
        const label = semanticTitle || rawName;
        const detail = [
          t.terminal,
          semanticTitle && semanticTitle !== rawName ? rawName : undefined,
          location(session.hostId, sessionDirectory(session, input.terminalNotes, input.foundDirectories)),
        ]
          .filter(Boolean)
          .join(" · ");
        return {
          id: `session:${session.id}`,
          label,
          detail,
          run: () => input.selectSession(session),
        };
      }),
    ),
    action("view:board", input.openBoard, t.paletteView),
    action("view:terminal", () => view("terminal"), t.paletteView),
    action("view:search", input.openSearchPage, t.paletteView),
    action("session:new", () => input.openNewSession()),
    action("view:autopilot", input.activateAutopilot, t.paletteView),
    ...(input.botsEnabled ? [action("view:bots", input.activateBots, t.paletteView)] : []),
    action("runtime-center", () => input.requestRuntimeCenter(), t.paletteRuntimeCenterDetail),
    action("sidebar", input.toggleSidebar),
    action("settings", () => input.openSettings()),
    action("check-updates", input.checkForUpdates),
    action("cleanup:worktrees", input.openWorktreeCleanup),
    action("host:add", input.openAddHost),
    ...(Object.keys(SETTINGS_COMMANDS) as (keyof typeof SETTINGS_COMMANDS)[]).map((id) =>
      action(id, () => input.openSettings(id.slice(4) as StaticSettingsPage)),
    ),
  ];
  return search.order(commands).map((command) => ({
    ...command,
    run: () => {
      search.record(command.id);
      // Switching settings pages should keep the current settings window mounted.
      if (command.id !== "settings" && !command.id.startsWith("set.")) input.setSettingsOpen(false);
      command.run();
    },
  }));
}
