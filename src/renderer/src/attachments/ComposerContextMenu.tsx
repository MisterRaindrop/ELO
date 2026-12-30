import { useMemo, useState, type ReactNode } from "react";
import type { Language, TmuxSessionInfo } from "../../../shared/contracts";
import { listedSessionLabel, listedSessionTarget } from "../../../shared/session-keeper";
import { ChevronIcon, FolderIcon, TerminalIcon } from "../shell/icons";
import { ComposerSubmenu } from "./ComposerSubmenu";
import "./attachments.css";

export interface AttachableSessionsConfig {
  hostDisplayName: string;
  daemonHost: boolean;
  sessions?: readonly TmuxSessionInfo[];
  error?: string;
  busy?: boolean;
  onAttach(session: TmuxSessionInfo): void;
}

export interface ComposerContextMenuProps {
  language: Language;
  disabled?: boolean;
  /** Disables only file/folder attachment items (e.g. when shell agent is selected). */
  attachmentsDisabled?: boolean;
  cloudTarget?: "Codex" | "AGY";
  onPickFiles(): void;
  onPickFolders?(): void;
  onMention?(): void;
  onSlashCommand?(): void;
  onAttachBrowserContext?(): void | Promise<void>;
  /** Shown only on NewSessionPage when not in cloud mode, nested inside ComposerSubmenu. */
  attachableSessions?: AttachableSessionsConfig;
  /** Additional footer items (e.g. dictation / context ring in ChatView). */
  extraFooter?: ReactNode;
  onClose(): void;
}

const menuCopy = {
  "zh-CN": {
    heading: "添加上下文",
    files: "文件",
    filesHint: "图片、视频、音频、文档等任意文件",
    imagesOnly: "图片文件",
    folders: "文件夹",
    foldersHint: "选择整个目录作为上下文",
    mention: "提及",
    slash: "操作",
    browser: "浏览器",
    attachExisting: "接入已有会话",
    searchSessions: "筛选会话…",
    attach: "接入",
    background: "后台进程",
    windows: (count: number) => `tmux · ${count} 个窗口`,
    inUse: "使用中",
    loadingSessions: (daemon: boolean) => `${daemon ? "后台进程和 tmux 会话" : "tmux 会话"}，正在读取…`,
    sessionCount: (daemon: boolean, count: number) =>
      `${daemon ? "后台进程和 tmux 会话" : "tmux 会话"}，还没接入 Hub 的有 ${count} 个`,
    noneToAttach: "没有还没接入的会话",
    noMatchingSessions: "没有匹配的会话",
    attachTitle: (host: string) => `接入 ${host} 上已有的会话`,
  },
  en: {
    heading: "Add context",
    files: "Files",
    filesHint: "Images, videos, audio, documents, or any file",
    imagesOnly: "Image files",
    folders: "Folders",
    foldersHint: "Attach an entire directory",
    mention: "Mentions",
    slash: "Actions",
    browser: "Browser",
    attachExisting: "Attach existing session",
    searchSessions: "Filter sessions…",
    attach: "Attach",
    background: "Background process",
    windows: (count: number) => `tmux · ${count} ${count === 1 ? "window" : "windows"}`,
    inUse: "In use",
    loadingSessions: (daemon: boolean) => `${daemon ? "Background and tmux sessions" : "tmux sessions"}, loading…`,
    sessionCount: (daemon: boolean, count: number) =>
      `${daemon ? "Background and tmux sessions" : "tmux sessions"}, ${count} not in the Hub yet`,
    noneToAttach: "Every session here is in the Hub already",
    noMatchingSessions: "No matching sessions",
    attachTitle: (host: string) => `Attach a session already on ${host}`,
  },
} as const;

function PaperclipGlyph(): React.JSX.Element {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m21.44 11.05-8.49 8.49a6 6 0 0 1-8.49-8.49l8.57-8.57a4 4 0 0 1 5.66 5.66l-8.57 8.57a2 2 0 0 1-2.83-2.83l7.78-7.78" />
    </svg>
  );
}

function GlobeGlyph(): React.JSX.Element {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <path d="M3.6 9h16.8M3.6 15h16.8M12 3a13 13 0 0 0 0 18M12 3a13 13 0 0 1 0 18" />
    </svg>
  );
}

export function ComposerContextMenu({
  language,
  disabled = false,
  attachmentsDisabled = false,
  cloudTarget,
  onPickFiles,
  onPickFolders,
  onMention,
  onSlashCommand,
  onAttachBrowserContext,
  attachableSessions,
  extraFooter,
  onClose,
}: ComposerContextMenuProps): React.JSX.Element {
  const t = menuCopy[language === "en" ? "en" : "zh-CN"];
  const [attachSubmenuOpen, setAttachSubmenuOpen] = useState(false);
  const [sessionFilter, setSessionFilter] = useState("");

  const filteredSessions = useMemo(() => {
    const list = attachableSessions?.sessions;
    if (!list) return undefined;
    const query = sessionFilter.trim().toLowerCase();
    if (!query) return list;
    return list.filter((item) => {
      const label = listedSessionLabel(item).toLowerCase();
      const cwd = (item.cwd ?? "").toLowerCase();
      return label.includes(query) || cwd.includes(query);
    });
  }, [attachableSessions?.sessions, sessionFilter]);

  const attachCount = attachableSessions?.sessions?.length;
  const contextDisabled = disabled || attachmentsDisabled;

  return (
    <div className="composer-context-menu" data-testid="composer-context-menu">
      <div className="composer-context-menu__heading">{t.heading}</div>

      <button
        type="button"
        role="menuitem"
        className="composer-context-menu__item"
        disabled={contextDisabled}
        title={cloudTarget ? t.imagesOnly : t.filesHint}
        onMouseEnter={() => setAttachSubmenuOpen(false)}
        onClick={() => {
          onClose();
          onPickFiles();
        }}
      >
        <span className="composer-context-menu__icon"><PaperclipGlyph /></span>
        <span className="composer-context-menu__label">{cloudTarget ? t.imagesOnly : t.files}</span>
      </button>

      {onPickFolders && !cloudTarget ? (
        <button
          type="button"
          role="menuitem"
          className="composer-context-menu__item"
          disabled={contextDisabled}
          title={t.foldersHint}
          onMouseEnter={() => setAttachSubmenuOpen(false)}
          onClick={() => {
            onClose();
            onPickFolders();
          }}
        >
          <span className="composer-context-menu__icon"><FolderIcon size={15} /></span>
          <span className="composer-context-menu__label">{t.folders}</span>
        </button>
      ) : null}

      {onMention ? (
        <button
          type="button"
          role="menuitem"
          className="composer-context-menu__item"
          disabled={contextDisabled}
          onMouseEnter={() => setAttachSubmenuOpen(false)}
          onClick={() => {
            onClose();
            onMention();
          }}
        >
          <span className="composer-context-menu__icon composer-context-menu__glyph">@</span>
          <span className="composer-context-menu__label">{t.mention}</span>
        </button>
      ) : null}

      {onSlashCommand ? (
        <button
          type="button"
          role="menuitem"
          className="composer-context-menu__item"
          disabled={contextDisabled}
          onMouseEnter={() => setAttachSubmenuOpen(false)}
          onClick={() => {
            onClose();
            onSlashCommand();
          }}
        >
          <span className="composer-context-menu__icon composer-context-menu__glyph">/</span>
          <span className="composer-context-menu__label">{t.slash}</span>
        </button>
      ) : null}

      {onAttachBrowserContext ? (
        <button
          type="button"
          role="menuitem"
          className="composer-context-menu__item"
          disabled={contextDisabled}
          onMouseEnter={() => setAttachSubmenuOpen(false)}
          onClick={() => {
            onClose();
            void onAttachBrowserContext();
          }}
        >
          <span className="composer-context-menu__icon"><GlobeGlyph /></span>
          <span className="composer-context-menu__label">{t.browser}</span>
        </button>
      ) : null}

      {attachableSessions && !cloudTarget ? (
        <>
          <hr className="composer-context-menu__sep" />
          <div
            className="env-menu__submenu-wrap composer-context-menu__submenu-wrap"
            onMouseEnter={() => setAttachSubmenuOpen(true)}
          >
            <button
              type="button"
              role="menuitem"
              aria-haspopup="menu"
              aria-expanded={attachSubmenuOpen}
              className="composer-context-menu__item"
              disabled={disabled}
              onClick={(event) => {
                setAttachSubmenuOpen((cur) => (event.detail > 0 ? true : !cur));
              }}
            >
              <span className="composer-context-menu__icon"><TerminalIcon size={15} /></span>
              <span className="composer-context-menu__label">{t.attachExisting}</span>
              {attachCount !== undefined && attachCount > 0 ? (
                <span className="composer-context-menu__count">{attachCount}</span>
              ) : null}
              <span className="composer-context-menu__arrow"><ChevronIcon size={13} /></span>
            </button>

            {attachSubmenuOpen ? (
              <ComposerSubmenu
                label={t.attachExisting}
                className="composer-context-menu__attach-submenu"
                onClose={() => setAttachSubmenuOpen(false)}
              >
                <div className="composer-attach-submenu">
                  <div className="composer-attach-submenu__head">
                    <div className="composer-attach-submenu__title">
                      {t.attachTitle(attachableSessions.hostDisplayName)}
                    </div>
                    <div className="composer-attach-submenu__note">
                      {attachableSessions.error
                        ? attachableSessions.error
                        : attachCount === undefined
                          ? t.loadingSessions(attachableSessions.daemonHost)
                          : t.sessionCount(attachableSessions.daemonHost, attachCount)}
                    </div>
                  </div>
                  {(attachCount ?? 0) > 3 ? (
                    <input
                      type="search"
                      className="composer-attach-submenu__search"
                      placeholder={t.searchSessions}
                      aria-label={t.searchSessions}
                      value={sessionFilter}
                      onChange={(event) => setSessionFilter(event.target.value)}
                    />
                  ) : null}
                  {attachCount === 0 ? (
                    <div className="composer-attach-submenu__empty">{t.noneToAttach}</div>
                  ) : filteredSessions && filteredSessions.length === 0 ? (
                    <div className="composer-attach-submenu__empty">{t.noMatchingSessions}</div>
                  ) : (
                    <div className="composer-attach-submenu__list">
                      {filteredSessions?.map((item) => {
                        const label = listedSessionLabel(item);
                        return (
                          <div
                            className="new-session__attach-row composer-attach-submenu__row"
                            key={`${item.backend ?? "tmux"}:${listedSessionTarget(item)}`}
                          >
                            <TerminalIcon size={14} />
                            <div className="composer-attach-submenu__meta">
                              <strong>{label}</strong>
                              <span className="new-session__muted">
                                {item.backend === "moshi" ? t.background : t.windows(item.windows)}
                              </span>
                            </div>
                            {item.attachedClients > 0 ? (
                              <span className="new-session__chip">{t.inUse}</span>
                            ) : null}
                            <button
                              type="button"
                              className="new-session__small-button"
                              aria-label={`${t.attach} ${label}`}
                              disabled={attachableSessions.busy}
                              onClick={() => attachableSessions.onAttach(item)}
                            >
                              {t.attach}
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </ComposerSubmenu>
            ) : null}
          </div>
        </>
      ) : null}

      {extraFooter ? (
        <>
          <hr className="composer-context-menu__sep" />
          <div className="composer-context-menu__extra">{extraFooter}</div>
        </>
      ) : null}
    </div>
  );
}
