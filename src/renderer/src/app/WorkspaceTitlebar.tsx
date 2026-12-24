import type { ReactNode } from "react";
import type {
  HostRecord,
  Language,
  SessionRecord,
  TerminalSplitDirection,
  TerminalSplitLayout,
} from "../../../shared/contracts";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import { sessionAgent } from "../session/projects";
import { AgentGlyph, CloseIcon, PlusIcon, SplitIcon, WorktreeBoardIcon } from "../shell/icons";
import { leafIds } from "../terminal/split-layout";
import type { AppCopyStrings, WorkspaceMode } from "./workspace-helpers";

export interface WorkspaceTitlebarProps {
  language: Language;
  copy: AppCopyStrings;
  showSidebarToggle: boolean;
  sidebarToggle?: ReactNode;
  voiceButton?: ReactNode;
  terminalTabs: SessionRecord[];
  sessionsById: ReadonlyMap<string, SessionRecord>;
  sessionNames: ReadonlyMap<string, string>;
  terminalLayouts: Record<string, TerminalSplitLayout>;
  selectedSessionId?: string;
  activeChatId?: string;
  mode: WorkspaceMode;
  hostsById: ReadonlyMap<string, HostRecord>;
  chatTabs: string[];
  structuredChats: readonly StructuredChatSummary[];
  boardShown: boolean;
  activeTerminalSessionId?: string;
  surfacePanelOpen: boolean;
  onSelectSession(session: SessionRecord): void;
  onCloseTab(tabId: string): void;
  onOpenStructuredChat(chat: StructuredChatSummary): void;
  onCloseChatTab(chatId: string): void;
  onOpenNewSession(): void;
  onToggleBoard(): void;
  onSplitTerminalPane(direction: TerminalSplitDirection): void;
  onToggleSurfacePanel(): void;
}

export function WorkspaceTitlebar({
  language,
  copy: t,
  showSidebarToggle,
  sidebarToggle,
  voiceButton,
  terminalTabs,
  sessionsById,
  sessionNames,
  terminalLayouts,
  selectedSessionId,
  activeChatId,
  mode,
  hostsById,
  chatTabs,
  structuredChats,
  boardShown,
  activeTerminalSessionId,
  surfacePanelOpen,
  onSelectSession,
  onCloseTab,
  onOpenStructuredChat,
  onCloseChatTab,
  onOpenNewSession,
  onToggleBoard,
  onSplitTerminalPane,
  onToggleSurfacePanel,
}: WorkspaceTitlebarProps): React.JSX.Element {
  return (
    <header className="workspace__titlebar">
      {showSidebarToggle ? sidebarToggle : null}
      <div className="workspace__tabs" role="tablist" aria-label={t.tabs}>
        {terminalTabs.map((tab) => {
          const name = sessionNames.get(tab.id) ?? tab.remoteSessionId;
          const layout = terminalLayouts[tab.id];
          const paneIds = layout ? leafIds(layout.root) : [tab.id];
          const waiting = paneIds.some((id) => sessionsById.get(id)?.runtimeState === "waiting");
          const selected = tab.id === selectedSessionId && !activeChatId;
          const hostName = hostsById.get(tab.hostId)?.displayName ?? tab.hostId;
          return (
            <div key={tab.id} className={`workspace-tab${selected ? " workspace-tab--active" : ""}`}>
              <button
                type="button"
                role="tab"
                className="workspace-tab__main"
                aria-selected={selected}
                title={`${name} · ${hostName}`}
                onClick={() => onSelectSession(tab)}
                onAuxClick={(event) => {
                  if (event.button !== 1) return;
                  event.preventDefault();
                  onCloseTab(tab.id);
                }}
              >
                <AgentGlyph agent={sessionAgent(tab)} />
                <span className="workspace-tab__label">{name}</span>
                {paneIds.length > 1 ? <span className="workspace-tab__split">+{paneIds.length - 1}</span> : null}
                {waiting ? <span className="workspace-tab__waiting" role="img" aria-label={t.waitingTab} title={t.waitingTab} /> : null}
              </button>
              <button
                type="button"
                className="workspace-tab__close"
                aria-label={`${t.closeTab}: ${name}`}
                title={t.closeTab}
                onClick={() => onCloseTab(tab.id)}
              >
                <CloseIcon size={11} />
              </button>
            </div>
          );
        })}
        {chatTabs.map((chatId) => {
          const chat = structuredChats.find((candidate) => candidate.id === chatId);
          if (!chat) return null;
          const selected = chatId === activeChatId && mode === "terminal";
          const hostName = hostsById.get(chat.hostId)?.displayName ?? "";
          return (
            <div key={`chat:${chatId}`} className={`workspace-tab${selected ? " workspace-tab--active" : ""}`}>
              <button
                type="button"
                role="tab"
                className="workspace-tab__main"
                aria-selected={selected}
                title={`${chat.title} · ${hostName}`}
                onClick={() => onOpenStructuredChat(chat)}
                onAuxClick={(event) => {
                  if (event.button !== 1) return;
                  event.preventDefault();
                  onCloseChatTab(chatId);
                }}
              >
                <AgentGlyph agent={chat.agent} />
                <span className="workspace-tab__label">{chat.title}</span>
                {chat.status === "waiting" ? <span className="workspace-tab__waiting" role="img" aria-label={t.waitingTab} title={t.waitingTab} /> : null}
              </button>
              <button
                type="button"
                className="workspace-tab__close"
                aria-label={`${t.closeTab}: ${chat.title}`}
                title={t.closeTab}
                onClick={() => onCloseChatTab(chatId)}
              >
                <CloseIcon size={11} />
              </button>
            </div>
          );
        })}
      </div>
      <button
        type="button"
        className="workspace__titlebar-button"
        data-testid="titlebar-new-session"
        aria-label={t.newSession}
        title={t.newSession}
        onClick={onOpenNewSession}
      >
        <PlusIcon size={15} />
      </button>
      <span className="workspace__titlebar-spacer" />
      <button
        type="button"
        className={`workspace__titlebar-button${boardShown ? " workspace__titlebar-button--on" : ""}`}
        data-testid="titlebar-workspace-board"
        aria-label={t.workspaceBoard}
        aria-pressed={boardShown}
        title={`${t.workspaceBoard}（⇧⌘B）`}
        onClick={onToggleBoard}
      >
        <WorktreeBoardIcon size={16} />
      </button>
      <button
        type="button"
        className="workspace__titlebar-button"
        data-testid="titlebar-split-right"
        aria-label={t.splitRight}
        title={t.splitRight}
        disabled={!activeTerminalSessionId}
        onClick={() => onSplitTerminalPane("vertical")}
      >
        <SplitIcon size={16} />
      </button>
      {!boardShown ? voiceButton : null}
      <button
        type="button"
        className={`workspace__titlebar-button${surfacePanelOpen ? " workspace__titlebar-button--on" : ""}`}
        aria-label={language === "zh-CN" ? "右侧 Surface 工作台 (Code / Browser / Files / MD)" : "Right Surface Workbench (Code / Browser / Files / MD)"}
        aria-pressed={surfacePanelOpen}
        title={language === "zh-CN" ? "右侧工作台" : "Right workbench"}
        onClick={onToggleSurfacePanel}
      >
        <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <polyline points="16 18 22 12 16 6" />
          <polyline points="8 6 2 12 8 18" />
        </svg>
      </button>
    </header>
  );
}
