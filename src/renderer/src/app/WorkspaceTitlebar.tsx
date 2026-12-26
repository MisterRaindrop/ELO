import { useEffect, useRef, useState, type ReactNode } from "react";
import type {
  HostRecord,
  Language,
  SessionRecord,
  TerminalSplitDirection,
  TerminalSplitLayout,
} from "../../../shared/contracts";
import { getRuntimePathBasename } from "../../../shared/orca/file-access/cross-platform-path";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import { ChatModeIcon, CloseIcon, EloBrandIcon, FloatingChatIcon, MoreVerticalIcon, PanelRightIcon, SplitIcon, TerminalPromptIcon } from "../shell/icons";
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
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!moreOpen) return;
    const onPointerDown = (event: PointerEvent): void => {
      if (moreRef.current && !moreRef.current.contains(event.target as Node)) {
        setMoreOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setMoreOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [moreOpen]);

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
  const moreLabel = zh ? "更多操作" : "More actions";
  const floatingLabel = zh ? "浮动 Chat 窗口" : "Floating Chat window";
  const closeLabel = zh ? "关闭会话视图" : "Close session view";
  const closeHint = zh ? "关闭视图，保留会话 (⌘W)" : "Close view and keep session running (⌘W)";
  const surfaceLabel = zh ? "右侧 Surface 工作台" : "Right Surface Workbench";
  const canCloseActiveSession = Boolean(onCloseActiveSession && activeTerminalSessionId && !splitActive && !isChatView && !boardShown);
  const splitLabel = t.splitRight.replace(/\s*\(⌘D\)\s*$/u, "");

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
      <div className="workspace__titlebar-actions">
        <div className="workspace__titlebar-menu-wrap" ref={moreRef}>
          <button
            type="button"
            className={buttonClass(moreOpen)}
            aria-label={moreLabel}
            aria-haspopup="menu"
            aria-expanded={moreOpen}
            title={moreLabel}
            onClick={() => setMoreOpen((prev) => !prev)}
          >
            <MoreVerticalIcon size={15} />
          </button>
          {moreOpen ? (
            <div className="workspace__titlebar-menu" role="menu" aria-label={moreLabel}>
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={Boolean(floatingChatOpen)}
                className={`workspace__titlebar-menu-item${floatingChatOpen ? " workspace__titlebar-menu-item--active" : ""}`}
                title={`${floatingLabel} (⌘;)`}
                onClick={() => {
                  setMoreOpen(false);
                  onToggleFloatingChat?.();
                }}
              >
                <FloatingChatIcon size={14} />
                <span className="workspace__titlebar-menu-label">{floatingLabel}</span>
                <span className="workspace__titlebar-menu-kbd">⌘;</span>
              </button>
              <button
                type="button"
                role="menuitem"
                data-testid="titlebar-split-right"
                className={`workspace__titlebar-menu-item${splitActive ? " workspace__titlebar-menu-item--active" : ""}`}
                title={t.splitRight.includes("⌘D") ? t.splitRight : `${t.splitRight} (⌘D)`}
                disabled={!activeTerminalSessionId}
                onClick={() => {
                  setMoreOpen(false);
                  onSplitTerminalPane("vertical");
                }}
              >
                <SplitIcon size={14} />
                <span className="workspace__titlebar-menu-label">{splitLabel}</span>
                <span className="workspace__titlebar-menu-kbd">⌘D</span>
              </button>
              {canCloseActiveSession ? (
                <>
                  <div className="workspace__titlebar-menu-sep" role="separator" />
                  <button
                    type="button"
                    role="menuitem"
                    className="workspace__titlebar-menu-item workspace__titlebar-menu-item--danger"
                    title={closeHint}
                    onClick={() => {
                      setMoreOpen(false);
                      onCloseActiveSession?.(activeTerminalSessionId!);
                    }}
                  >
                    <CloseIcon size={14} />
                    <span className="workspace__titlebar-menu-label">{closeLabel}</span>
                    <span className="workspace__titlebar-menu-kbd">⌘W</span>
                  </button>
                </>
              ) : null}
            </div>
          ) : null}
        </div>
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
        {!surfacePanelOpen ? (
          <button
            type="button"
            className={buttonClass(false)}
            aria-pressed={false}
            aria-label={surfaceLabel}
            title={surfaceLabel}
            onClick={onToggleSurfacePanel}
          >
            <PanelRightIcon size={16} />
          </button>
        ) : null}
        {!boardShown && voiceButton ? voiceButton : null}
      </div>
    </header>
  );
}
