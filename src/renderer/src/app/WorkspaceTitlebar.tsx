import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { cloudDisplayLabel, sessionCapabilities, type CloudSessionRef } from "../../../shared/cloud-sessions";
import type {
  HostRecord,
  Language,
  SessionRecord,
  TerminalSplitDirection,
  TerminalSplitLayout,
} from "../../../shared/contracts";
import { getRuntimePathBasename } from "../../../shared/orca/file-access/cross-platform-path";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import { useFocusScope } from "../focus-scope";
import { ChatModeIcon, CloseIcon, EloBrandIcon, FloatingChatIcon, MicroBranchIcon, MoreVerticalIcon, PanelRightIcon, SplitIcon, TerminalPromptIcon } from "../shell/icons";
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
  activeCloud?: CloudSessionRef;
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

const cloudBadgeStyle: CSSProperties = {
  display: "inline-block", flex: "none", padding: "1px 5px", borderRadius: 5,
  fontSize: 10.5, lineHeight: "15px", fontWeight: 550, whiteSpace: "nowrap",
  color: "var(--mac-accent-text)", background: "var(--mac-accent-soft)",
};

/** Shared by the project rows, board and terminal headers. */
export function CloudSessionBadge({ cloud, language }: { cloud: CloudSessionRef; language: Language }) {
  const label = cloudDisplayLabel(cloud.provider, language);
  return <span className="cloud-session-badge" title={label} style={cloudBadgeStyle}>{label}</span>;
}

export function cloudProjectLabel(cloud?: CloudSessionRef): string | undefined {
  return cloud && cloud.provider !== "unknown" ? cloud.projectName ?? cloud.repo : undefined;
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
  activeCloud,
  activeRepoName,
  activeBranch: localBranch,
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
  const moreButtonRef = useRef<HTMLButtonElement | null>(null);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);

  useFocusScope(moreMenuRef, {
    kind: "menu",
    enabled: moreOpen,
    initialFocus: "first",
    returnFocus: moreButtonRef,
    onEscape: () => setMoreOpen(false),
  });

  useEffect(() => {
    if (!moreOpen) return;
    const onPointerDown = (event: PointerEvent): void => {
      if (moreRef.current && !moreRef.current.contains(event.target as Node)) {
        setMoreOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [moreOpen]);

  const chat = activeChatId ? structuredChats.find((item) => item.id === activeChatId) : undefined;
  const session = selectedSessionId ? sessionsById.get(selectedSessionId) : undefined;
  const context = chat ?? session;
  const cloud = chat ? undefined : activeCloud ?? session?.cloud;
  const activeBranch = cloud ? undefined : localBranch;
  const host = context && hostsById.get(context.hostId)?.displayName;
  const hostLabel = activeHostName ?? (cloud ? [host, cloudDisplayLabel(cloud.provider, language)].filter(Boolean).join(" · ") : host);
  const target = cloud?.provider === "codex" ? cloud.envId
    : cloud?.provider === "agy" ? cloud.confirmedProject ?? cloud.requestedProject : undefined;
  const requestedOnly = cloud?.provider === "agy" && !cloud.confirmedProject;
  const repoLabel = cloud ? cloudProjectLabel(cloud)
    : activeRepoName ?? (context && (getRuntimePathBasename(context.cwd?.trim() ?? "") || chat?.title));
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
          {hostLabel ? (
            <span className="workspace-breadcrumb__host" title={hostLabel}
              style={cloud ? { display: "inline-block", maxWidth: "50%", flexShrink: 0 } : undefined}>{hostLabel}</span>
          ) : null}
          {target && target !== repoLabel ? (
            <span className="workspace-breadcrumb__cloud-target" title={target}
              style={{ ...cloudBadgeStyle, flex: "0 1 auto", maxWidth: "22%", overflow: "hidden", textOverflow: "ellipsis" }}>
              {requestedOnly ? (zh ? "目标 " : "Requested ") : null}{target}
            </span>
          ) : null}
          {hostLabel && repoLabel ? separator : null}
          {repoLabel ? <span className="workspace-breadcrumb__repo" title={repoLabel}>{repoLabel}</span> : null}
          {(hostLabel || repoLabel) && activeBranch ? separator : null}
          {activeBranch ? (
            <span className="workspace-breadcrumb__branch" title={activeBranch}>
              <MicroBranchIcon size={12} />
              <span className="workspace-breadcrumb__branch-name">{activeBranch}</span>
            </span>
          ) : null}
          {sessionLabel && (hostLabel || repoLabel || activeBranch) ? separator : null}
          {sessionLabel && <span className="workspace-breadcrumb__session" title={sessionLabel}>{sessionLabel}</span>}
          {!sidebarVisible && !hostLabel && !repoLabel && !activeBranch && !sessionLabel ? (
            <span className="workspace-breadcrumb__placeholder">
              <EloBrandIcon size={16} />
              <span>ELO</span>
            </span>
          ) : null}
          {diffStats && (diffStats.added > 0 || diffStats.removed > 0) ? (
            <span className="workspace-breadcrumb__diff">
              <span className="workspace-breadcrumb__diff-add">+{diffStats.added}</span>
              <span className="workspace-breadcrumb__diff-del">−{diffStats.removed}</span>
            </span>
          ) : null}
        </div>
      </div>
      <div className="workspace__titlebar-actions">
        <div className="workspace__titlebar-menu-wrap" ref={moreRef}>
          <button
            ref={moreButtonRef}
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
            <div
              ref={moreMenuRef}
              className="workspace__titlebar-menu"
              role="menu"
              aria-label={moreLabel}
              onKeyDown={(event) => {
                if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
                const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
                if (!items.length) return;
                event.preventDefault();
                if (event.key === "Home") {
                  items[0]?.focus();
                  return;
                }
                if (event.key === "End") {
                  items.at(-1)?.focus();
                  return;
                }
                const current = items.indexOf(document.activeElement as HTMLButtonElement);
                const step = event.key === "ArrowDown" ? 1 : -1;
                items[(current + step + items.length) % items.length]?.focus();
              }}
            >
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
        {sessionCapabilities({ cloud }).canHandoffToChat ? (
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
        ) : null}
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
