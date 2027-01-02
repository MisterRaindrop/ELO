import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useState, type ComponentProps, type Dispatch, type ReactNode, type RefObject, type SetStateAction } from "react";
import { activityChannels } from "../../../shared/activity";
import { ipcChannels, type Language, type SessionRecord } from "../../../shared/contracts";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import { acknowledgeVisibleChat, acknowledgeVisibleSessions } from "../activity/activity-focus";
import { terminalAreaVisible, useOverlayOverTerminals } from "../activity/terminal-exposure";
import { CommandPalette, type PaletteCommand } from "../CommandPalette";
import { sessionDirectory, type TerminalNotes } from "../session/projects";
import { useSessionTitles } from "../session/use-session-titles";
import { isPathMuted } from "../session/worktree-groups";
import { RightSurfacePanel, type RightSurfacePanelProps } from "../workbench/surfaces/RightSurfacePanel";

const PaletteOpen = createContext(false);
const OverlayCovers = createContext(false);
export const SetPaletteOpen = createContext<Dispatch<SetStateAction<boolean>>>(() => {});

export function useWorkspaceCovered(): boolean {
  const open = useContext(PaletteOpen);
  const covered = useContext(OverlayCovers);
  return open || covered;
}

export function WorkspaceOverlayProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const covered = useOverlayOverTerminals();
  return (
    <SetPaletteOpen.Provider value={setOpen}>
      <PaletteOpen.Provider value={open}>
        <OverlayCovers.Provider value={covered}>{children}</OverlayCovers.Provider>
      </PaletteOpen.Provider>
    </SetPaletteOpen.Provider>
  );
}

export function WorkspaceCommandPalette({ getCommands, ...props }: Omit<ComponentProps<typeof CommandPalette>, "commands" | "open"> & {
  getCommands(sessionTitlesById: ReadonlyMap<string, string>): PaletteCommand[];
}) {
  const open = useContext(PaletteOpen);
  const { titlesById } = useSessionTitles(open);
  const commands = useMemo(() => open ? getCommands(titlesById) : [], [getCommands, open, titlesById]);
  return <CommandPalette {...props} open={open} commands={commands} />;
}

export function WorkspaceRightSurface(props: RightSurfacePanelProps) {
  const paletteOpen = useContext(PaletteOpen);
  const covered = useContext(OverlayCovers);
  return <RightSurfacePanel {...props} visible={props.visible !== false && !paletteOpen && !covered} />;
}

interface WorkspaceExposureProps {
  frontConnectionKey: string;
  focusedConnectionId?: string;
  frontTerminalIds: ReadonlySet<string>;
  focusedTerminalSessionId?: string;
  focusedSessionChatShown: boolean;
  activeChatId?: string;
  /** The chat drawn in the workspace, when nothing in it covers that chat. */
  visibleChat?: StructuredChatSummary;
  visibleTerminalRef: RefObject<string | undefined>;
  acknowledgeSessionCompletion(id: string): void;
  botMode: boolean;
  page: boolean;
  newSession: boolean;
  dialogsOpen: boolean;
  sessions: SessionRecord[];
  terminalNotes: TerminalNotes;
  foundDirectories: Readonly<Record<string, string>>;
  mutedPaths: Array<{ hostId: string; path: string }>;
  agentSessionNotify: boolean;
  language: Language;
  dailyReadId?: string;
  unreadDailyChatSeq?: number;
  markDailyChatRead(id: string, seq: number): Promise<unknown>;
}

/** Focus, window visibility and floating overlays drive IPC and read receipts without rendering the workspace. */
export function WorkspaceExposure({
  frontConnectionKey, focusedConnectionId, frontTerminalIds, focusedTerminalSessionId, focusedSessionChatShown, activeChatId, visibleChat,
  visibleTerminalRef, acknowledgeSessionCompletion, botMode, page, newSession, dialogsOpen, sessions,
  terminalNotes, foundDirectories, mutedPaths, agentSessionNotify, language, dailyReadId, unreadDailyChatSeq, markDailyChatRead,
}: WorkspaceExposureProps) {
  const paletteOpen = useContext(PaletteOpen);
  const covered = useContext(OverlayCovers);
  const [windowFocused, setWindowFocused] = useState(() => typeof document !== "undefined" && document.hasFocus());
  const [windowVisible, setWindowVisible] = useState(() => typeof document === "undefined" || document.visibilityState !== "hidden");
  useEffect(() => {
    const focus = () => setWindowFocused(true);
    const blur = () => setWindowFocused(false);
    const visibility = () => setWindowVisible(document.visibilityState !== "hidden");
    window.addEventListener("focus", focus);
    window.addEventListener("blur", blur);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      window.removeEventListener("focus", focus);
      window.removeEventListener("blur", blur);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, []);
  const shown = terminalAreaVisible({ windowFocused, windowVisible, botMode, page, newSession, dialogs: [dialogsOpen, paletteOpen, covered] });
  useEffect(() => {
    document.documentElement.dataset.windowFocused = windowFocused ? "true" : "false";
    return () => {
      delete document.documentElement.dataset.windowFocused;
    };
  }, [windowFocused]);
  useEffect(() => {
    window.moshi?.send(ipcChannels.terminalFront, {
      connectionIds: frontConnectionKey ? frontConnectionKey.split("\0") : [],
      focusedConnectionId: shown ? (focusedConnectionId ?? null) : null,
      focused: windowFocused, visible: windowVisible,
    });
  }, [frontConnectionKey, focusedConnectionId, shown, windowFocused, windowVisible]);

  useLayoutEffect(() => {
    visibleTerminalRef.current = shown && !activeChatId && !focusedSessionChatShown ? focusedTerminalSessionId : undefined;
  }, [shown, activeChatId, focusedSessionChatShown, focusedTerminalSessionId, visibleTerminalRef]);
  useEffect(() => {
    if (shown && focusedTerminalSessionId && !focusedSessionChatShown) acknowledgeSessionCompletion(focusedTerminalSessionId);
  }, [shown, focusedTerminalSessionId, focusedSessionChatShown, acknowledgeSessionCompletion]);

  const exposed = useMemo(() => sessions.filter((session) => frontTerminalIds.has(session.id)), [sessions, frontTerminalIds]);
  const mutedSessions = useMemo(() => mutedPaths.length
    ? sessions.filter((session) => isPathMuted(mutedPaths, session.hostId, sessionDirectory(session, terminalNotes, foundDirectories)))
      .map((session) => ({ hostId: session.hostId, sessionId: session.id }))
    : [], [foundDirectories, mutedPaths, sessions, terminalNotes]);
  useEffect(() => {
    void window.moshi.invoke(activityChannels.agentContext, {
      enabled: agentSessionNotify, language,
      exposedSessions: shown ? exposed.map((session) => ({ hostId: session.hostId, sessionId: session.id })) : [],
      mutedSessions, mutedWorktreePaths: mutedPaths,
    }).catch(() => undefined);
  }, [agentSessionNotify, exposed, language, mutedPaths, mutedSessions, shown]);
  useEffect(() => {
    if (shown && frontTerminalIds.size) acknowledgeVisibleSessions(exposed);
  }, [exposed, frontTerminalIds, shown]);
  useEffect(() => {
    if (shown && visibleChat) acknowledgeVisibleChat(visibleChat);
  }, [shown, visibleChat]);
  useEffect(() => {
    if (windowFocused && windowVisible && !paletteOpen && dailyReadId && unreadDailyChatSeq !== undefined) {
      void markDailyChatRead(dailyReadId, unreadDailyChatSeq).catch(() => undefined);
    }
  }, [dailyReadId, markDailyChatRead, paletteOpen, unreadDailyChatSeq, windowFocused, windowVisible]);
  return null;
}
