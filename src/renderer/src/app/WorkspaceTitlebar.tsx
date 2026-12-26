import { useId, type ReactNode } from "react";
import type {
  HostRecord,
  Language,
  SessionRecord,
  TerminalSplitDirection,
  TerminalSplitLayout,
} from "../../../shared/contracts";
import { getRuntimePathBasename } from "../../../shared/orca/file-access/cross-platform-path";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import { ChatModeIcon, CloseIcon, EloBrandIcon, FloatingChatIcon, PanelRightIcon, SplitIcon, TerminalPromptIcon } from "../shell/icons";
import type { AppCopyStrings, WorkspaceMode } from "./workspace-helpers";
import "../shell/app-shell.css";

export interface WorkspaceTitlebarProps {
  language: Language;
  copy: AppCopyStrings;
  showSidebarToggle: boolean;
  sidebarToggle?: ReactNode;
  sidebarVisible?: boolean;
  activeSessionName?: string;
  onCloseActiveSession?(sessionId: string): void;
  voiceButton?: ReactNode;
  sessionsById: ReadonlyMap<string, SessionRecord>;
  sessionNames: ReadonlyMap<string, string>;
  selectedSessionId?: string;
  activeChatId?: string;
  hostsById: ReadonlyMap<string, HostRecord>;
  structuredChats: readonly StructuredChatSummary[];
  boardShown: boolean;
  activeTerminalSessionId?: string;
  surfacePanelOpen: boolean;
  onSplitTerminalPane(direction: TerminalSplitDirection): void;
  onToggleSurfacePanel(): void;
  activeHostName?: string;
  activeRepoName?: string;
  activeBranch?: string;
  diffStats?: { added: number; removed: number };
  surfaceViewMode?: "chat" | "terminal";
  canFlipSurface?: boolean;
  flipBusy?: boolean;
  onFlipSurface?(): void;
  floatingChatOpen?: boolean;
  onToggleFloatingChat?(): void;
  splitActive?: boolean;

  // Accepted while callers migrate from the tab strip.
  terminalTabs?: SessionRecord[];
  terminalLayouts?: Record<string, TerminalSplitLayout>;
  mode?: WorkspaceMode;
  chatTabs?: string[];
  onSelectSession?(session: SessionRecord): void;
  onCloseTab?(tabId: string): void;
  onOpenStructuredChat?(chat: StructuredChatSummary): void;
  onCloseChatTab?(chatId: string): void;
  onOpenNewSession?(): void;
  onToggleBoard?(): void;
}

function buttonClass(active?: boolean): string {
  return `workspace__titlebar-button${active ? " workspace__titlebar-button--on" : ""}`;
}

export function WorkspaceTitlebar({
  language,
  copy: t,
  showSidebarToggle,
  sidebarToggle,
  sidebarVisible = !sidebarToggle,
  activeSessionName,
  onCloseActiveSession,
  voiceButton,
  sessionsById,
  sessionNames,
  selectedSessionId,
  activeChatId,
  hostsById,
  structuredChats,
  boardShown,
  activeTerminalSessionId,
  surfacePanelOpen,
  onSplitTerminalPane,
  onToggleSurfacePanel,
  activeHostName,
  activeRepoName,
  activeBranch,
  diffStats,
  surfaceViewMode,
  canFlipSurface,
  flipBusy,
  onFlipSurface,
  floatingChatOpen,
  onToggleFloatingChat,
  splitActive,
}: WorkspaceTitlebarProps): React.JSX.Element {
  const chat = activeChatId ? structuredChats.find((item) => item.id === activeChatId) : undefined;
  const session = selectedSessionId ? sessionsById.get(selectedSessionId) : undefined;
  const context = chat ?? session;
  const hostLabel = activeHostName ?? (context && hostsById.get(context.hostId)?.displayName);
  const repoLabel = activeRepoName ?? (context && (getRuntimePathBasename(context.cwd?.trim() ?? "") || chat?.title));
  const rawSessionLabel = chat || splitActive || !selectedSessionId ? undefined
    : activeSessionName ?? sessionNames.get(selectedSessionId) ?? session?.displayName ?? session?.remoteSessionId;
  const sessionLabel = rawSessionLabel && rawSessionLabel !== repoLabel ? rawSessionLabel : undefined;
  const separator = <span className="workspace-breadcrumb__sep" aria-hidden="true">/</span>;
  const zh = language === "zh-CN";
  const isChatView = surfaceViewMode ? surfaceViewMode === "chat" : Boolean(activeChatId);
  const flipLabel = isChatView ? (zh ? "切到终端" : "Switch to terminal") : (zh ? "切回对话" : "Switch to chat");
  const floatingLabelId = useId();
  const floatingLabel = zh ? "浮动 Chat 窗口" : "Floating Chat window";
  const closeLabel = zh ? "关闭会话视图" : "Close session view";
  const closeHint = zh ? "关闭视图，保留会话 (⌘W)" : "Close view and keep session running (⌘W)";
  const surfaceLabel = zh ? "右侧 Surface 工作台" : "Right Surface Workbench";

  return (
    <header className="workspace__titlebar workspace__titlebar--v6">
      <div className="workspace__titlebar-left">
        {showSidebarToggle ? sidebarToggle : null}
        <div className="workspace-breadcrumb">
          {hostLabel ? <span className="workspace-breadcrumb__host" title={hostLabel}>{hostLabel}</span> : null}
          {hostLabel && repoLabel ? separator : null}
          {repoLabel ? <span className="workspace-breadcrumb__repo" title={repoLabel}>{repoLabel}</span> : null}
          {(hostLabel || repoLabel) && activeBranch ? separator : null}
          {activeBranch ? <span className="workspace-breadcrumb__branch" title={activeBranch}>⎇ {activeBranch}</span> : null}
          {sessionLabel && (hostLabel || repoLabel || activeBranch) ? separator : null}
          {sessionLabel && <span className="workspace-breadcrumb__session" title={sessionLabel}>{sessionLabel}</span>}
          {!sidebarVisible && !hostLabel && !repoLabel && !activeBranch && !sessionLabel ? (
            <span className="workspace-breadcrumb__placeholder">
              <EloBrandIcon size={16} />
              <span>ELO</span>
            </span>
          ) : null}
          {diffStats && (diffStats.added > 0 || diffStats.removed > 0) ? (
            <span className="workspace-breadcrumb__diff">+{diffStats.added} / -{diffStats.removed}</span>
          ) : null}
        </div>
      </div>
      <span id={floatingLabelId} hidden>{floatingLabel}</span>
      <div className="workspace__titlebar-actions">
        {onCloseActiveSession && activeTerminalSessionId && !splitActive && !isChatView && !boardShown && (
          <button type="button" className={buttonClass()} aria-label={closeLabel} title={closeHint}
            onClick={() => onCloseActiveSession(activeTerminalSessionId)}>
            <CloseIcon size={15} />
          </button>
        )}
        <button
          type="button"
          className="workspace__titlebar-button"
          aria-label={flipLabel}
          title={`${flipLabel} (⇧⌘J)`}
          disabled={!onFlipSurface || canFlipSurface === false || flipBusy}
          aria-busy={flipBusy || undefined}
          onClick={() => onFlipSurface?.()}
        >
          {isChatView ? <TerminalPromptIcon size={15} /> : <ChatModeIcon size={15} />}
        </button>
        {/* Keep the legacy Chat selector while giving the floating window its own accessible name. */}
        <button
          type="button"
          className={buttonClass(floatingChatOpen)}
          aria-pressed={Boolean(floatingChatOpen)}
          aria-label="Chat"
          aria-labelledby={floatingLabelId}
          title={`${floatingLabel} (⌘;)`}
          onClick={() => onToggleFloatingChat?.()}
        >
          <FloatingChatIcon size={15} />
        </button>
        <button
          type="button"
          className={buttonClass(splitActive)}
          data-testid="titlebar-split-right"
          aria-label={t.splitRight}
          title={t.splitRight.includes("⌘D") ? t.splitRight : `${t.splitRight} (⌘D)`}
          disabled={!activeTerminalSessionId}
          onClick={() => onSplitTerminalPane("vertical")}
        >
          <SplitIcon size={15} />
        </button>
        <button
          type="button"
          className={buttonClass(surfacePanelOpen)}
          aria-pressed={surfacePanelOpen}
          aria-label={surfaceLabel}
          title={surfaceLabel}
          onClick={onToggleSurfacePanel}
        >
          <PanelRightIcon size={16} />
        </button>
        {!boardShown && voiceButton ? voiceButton : null}
      </div>
    </header>
  );
}
