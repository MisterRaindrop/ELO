import type { AppSnapshot, Language, SessionRecord } from "../../../shared/contracts";
import type { DailyChatSummary } from "../../../shared/daily-chat";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import type { WorktreeOverview } from "../../../shared/worktrees";
import type { PaletteCommand } from "../CommandPalette";
import { agentLabel } from "../chat/agent-label";
import { normalizeDirectory, sessionDirectory, type TerminalNotes } from "../session/projects";
import type { AppCopyStrings, ExperienceMode, WorkspaceRoute } from "./workspace-helpers";

export interface BuildPaletteCommandsInput {
  paletteOpen: boolean;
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
  openSettings(): void;
  setSettingsOpen(open: boolean): void;
  checkForUpdates(): void;
  openWorktreeCleanup(): void;
  openAddHost(): void;
}

export function buildPaletteCommands(input: BuildPaletteCommandsInput): PaletteCommand[] {
  if (!input.paletteOpen) return [];
  const { language, copy: t } = input;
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

  return [
    ...input.dailyChats.map((chat) => ({
      id: `daily-chat:${chat.id}`,
      label: chat.title,
      detail: language === "zh-CN" ? "日常聊天" : "Daily chat",
      run: () => input.openDailyChat(chat.id),
    })),
    {
      id: "daily-chat:new",
      label: language === "zh-CN" ? "新聊天" : "New chat",
      shortcut: "⌘N",
      run: input.openNewDailyChat,
    },
    ...input.structuredChats.map((chat) => {
      const semanticTitle = input.sessionTitlesById?.get(`chat:${chat.id}`)?.trim();
      const label = semanticTitle || chat.title;
      const detail = [
        `${agentLabel(chat.agent)} Chat`,
        semanticTitle && semanticTitle !== chat.title ? chat.title : undefined,
        location(chat.hostId, chat.cwd),
      ].filter(Boolean).join(" · ");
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
    ...input.displayHosts.flatMap((snapshot) => snapshot.sessions.map((session) => {
      const rawName = input.sessionNamesById.get(session.id) ?? session.remoteSessionId;
      const semanticTitle = input.sessionTitlesById?.get(session.id)?.trim();
      const label = semanticTitle || rawName;
      const detail = [
        t.terminal,
        semanticTitle && semanticTitle !== rawName ? rawName : undefined,
        location(session.hostId, sessionDirectory(session, input.terminalNotes, input.foundDirectories)),
      ].filter(Boolean).join(" · ");
      return {
        id: `session:${session.id}`,
        label,
        detail,
        run: () => input.selectSession(session),
      };
    })),
    { id: "view:board", label: t.workspaceBoard, detail: t.paletteView, shortcut: "⇧⌘B", run: input.openBoard },
    { id: "view:terminal", label: t.terminal, detail: t.paletteView, run: () => view("terminal") },
    {
      id: "view:search",
      label: language === "zh-CN" ? "对话搜索" : "Session search",
      detail: t.paletteView,
      shortcut: "⇧⌘F",
      run: input.openSearchPage,
    },
    { id: "session:new", label: t.newSession, run: () => input.openNewSession() },
    { id: "view:autopilot", label: "Autopilot IDE", detail: t.paletteView, run: input.activateAutopilot },
    ...(input.botsEnabled ? [{ id: "view:bots", label: t.paletteOpenBots, detail: t.paletteView, run: input.activateBots }] : []),
    {
      id: "runtime-center",
      label: t.paletteRuntimeCenter,
      detail: t.paletteRuntimeCenterDetail,
      shortcut: "⌥⌘R",
      run: () => input.requestRuntimeCenter(),
    },
    { id: "sidebar", label: t.paletteToggleSidebar, run: input.toggleSidebar },
    { id: "settings", label: t.paletteSettings, run: () => input.openSettings() },
    { id: "check-updates", label: t.paletteCheckUpdates, run: input.checkForUpdates },
    {
      id: "cleanup:worktrees",
      label: language === "zh-CN" ? "清理 worktree…" : "Clean up worktrees…",
      run: input.openWorktreeCleanup,
    },
    { id: "host:add", label: t.paletteAddHost, run: input.openAddHost },
    // ⌘K also works over 设置; a command that goes somewhere else closes it first, so the
    // destination is not left underneath the settings page.
  ].map((command) => command.id === "settings"
    ? command
    : { ...command, run: () => { input.setSettingsOpen(false); command.run(); } });
}
