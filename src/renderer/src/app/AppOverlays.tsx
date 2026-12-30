import { useRef, type Dispatch, type MutableRefObject, type ReactNode, type SetStateAction } from "react";
import type { TerminalAgentSpec } from "../../../shared/agent-catalog";
import {
  ipcChannels,
  type AppSnapshot,
  type CreateSessionInput,
  type HostRecord,
  type Language,
  type SessionRecord,
  type SetHostConnectionInput,
  type SidebarProjectsState,
} from "../../../shared/contracts";
import { FLOATING_LOCAL_HOST_ID } from "../../../shared/floating-workspace";
import type { PluginSummary } from "../../../shared/plugins/plugin-ipc";
import type { RateLimitsSnapshot } from "../../../shared/rate-limits";
import type { SkinResource } from "../../../shared/skins";
import { AgentCliUpdateFailedDialog, type useAgentCliUpdates } from "../agent-cli-update";
import type { HandToBotRequest } from "../bot/HandToBotDialog";
import type { PaletteCommand } from "../CommandPalette";
import { WorkspaceCommandPalette } from "./WorkspaceExposure";
import type { DailyChats } from "../daily-chat/use-daily-chats";
import type { DisplaySettings } from "../display-settings";
import { FloatingChatWindow, type FloatingChatContext } from "../floating-chat/FloatingChatWindow";
import { FloatingWorkspace } from "../floating-workspace/FloatingWorkspace";
import { HostDialog, type HostFormValue } from "../forms/HostDialog";
import type { SettingsPage } from "../forms/settings-catalog";
import { useFocusScope } from "../focus-scope";
import { lazyPage, PageBoundary } from "./PageBoundary";
import { TerminalSettingsContext } from "../forms/terminal-settings/context";
import { Presence } from "../Presence";
import type { NewSessionContext } from "../session";
import { sessionDisplayName } from "../session/labels";
import type { TerminalNotes } from "../session/projects";
import { SessionDeleteDialog } from "../session/SessionDeleteDialog";
import { cleanDeletedWorktreeState } from "../session/worktree-groups";
import type { useSkinLibrary } from "../skins/useSkinLibrary";
import { ClosePaneDialog } from "../terminal/ClosePaneDialog";
import { ConfirmSheetHost } from "../components/ConfirmSheet";
import { Toaster } from "../Toasts";
import type { useAppUpdater } from "../updater";
import type { SurfaceOpenIntent } from "../workbench/surfaces/RightSurfacePanel";
import type { AppCopyStrings } from "./workspace-helpers";

const LazyCoreSettingsPanel = lazyPage(() =>
  import("../bot/CoreSettingsPanel").then((m) => ({ default: m.CoreSettingsPanel })),
);
const LazyHandToBotDialog = lazyPage(() =>
  import("../bot/HandToBotDialog").then((m) => ({ default: m.HandToBotDialog })),
);
const LazyWorktreeCleanupDialog = lazyPage(() =>
  import("../cleanup/WorktreeCleanupDialog").then((m) => ({ default: m.WorktreeCleanupDialog })),
);
const LazySettingsWindow = lazyPage(() =>
  import("../forms/SettingsWindow").then((m) => ({ default: m.SettingsWindow })),
);
const LazySkinStudio = lazyPage(() =>
  import("../skins/SkinStudio").then((m) => ({ default: m.SkinStudio })),
);
const LazyUpdateDialog = lazyPage(() =>
  import("../updater").then((m) => ({ default: m.UpdateDialog })),
);
const LazyUpdateSettingsPanel = lazyPage(() =>
  import("../updater").then((m) => ({ default: m.UpdateSettingsPanel })),
);

interface OverlayProps {
  language: Language;
  label: string;
  onClose(): void;
  children: ReactNode;
  fullScreen?: boolean;
}

export function OverlayFeedback({ language, label, onClose, children, fullScreen }: OverlayProps) {
  const root = useRef<HTMLElement>(null);
  useFocusScope(root, { kind: "modal", onEscape: onClose });
  return (
    <section ref={root} tabIndex={-1} className={fullScreen ? "page-load-settings" : "page-load-dialog"}
      role="dialog" aria-modal="true" aria-label={language === "en" ? `${label} window` : `${label}窗口`}>
      <button type="button" className="secondary-btn" onClick={onClose}>
        {language === "en" ? "Back" : "返回"}
      </button>
      {children}
    </section>
  );
}

function OverlayBoundary({ children, ...props }: OverlayProps) {
  return (
    <PageBoundary language={props.language} label={props.label}
      frame={(content) => <OverlayFeedback {...props}>{content}</OverlayFeedback>}>
      {children}
    </PageBoundary>
  );
}

export interface AppOverlaysProps {
  language: Language;
  copy: AppCopyStrings;
  colorScheme: "dark" | "light";
  displaySettings: DisplaySettings;
  changeDisplaySettings: (next: DisplaySettings) => void;
  botsEnabled: boolean;
  handToBot?: HandToBotRequest & { key: number };
  setHandToBot: Dispatch<SetStateAction<(HandToBotRequest & { key: number }) | undefined>>;
  openBotConversation: (conversationId: string) => void;
  hostDialogOpen: boolean;
  setHostDialogOpen: Dispatch<SetStateAction<boolean>>;
  editingHost?: HostRecord;
  setEditingHost: Dispatch<SetStateAction<HostRecord | undefined>>;
  existingHostRecords: HostRecord[];
  hostDialogGeneration: MutableRefObject<number>;
  saveHost: (value: HostFormValue, edited?: HostRecord) => Promise<void>;
  getPaletteCommands(sessionTitlesById: ReadonlyMap<string, string>): PaletteCommand[];
  searchHistoryFromPalette: (query: string) => void;
  closePalette: () => void;
  floatingChatOpen: boolean;
  setFloatingChatOpen: Dispatch<SetStateAction<boolean>>;
  floatingChatPrefill?: { id: number; text: string };
  dailyChats: DailyChats;
  floatingChatContext?: FloatingChatContext;
  rightDrawerOpen?: boolean;
  displaySettingsOpen: boolean;
  openSettings: (page: SettingsPage) => void;
  setSettingsOpen: (open: boolean, page?: SettingsPage) => void;
  settingsPage: SettingsPage;
  settingsInitialPluginKey: string | null;
  settingsOpenRequest: number;
  rememberSettingsPage: (page: SettingsPage) => void;
  settingsBusyRef: MutableRefObject<boolean>;
  snapshotHosts: AppSnapshot["hosts"];
  displayHosts: AppSnapshot["hosts"];
  sessions: SessionRecord[];
  hasSkin: boolean;
  activeSkin: SkinResource;
  skinController: ReturnType<typeof useSkinLibrary>;
  skinStudioOpen: boolean;
  setSkinStudioOpen: Dispatch<SetStateAction<boolean>>;
  restoreSkinFocus: MutableRefObject<boolean>;
  invoke: <T>(channel: string, payload?: unknown) => Promise<T>;
  applySnapshot: (channel: string, payload?: unknown) => Promise<unknown>;
  createAndSelectConnection: (input: CreateSessionInput) => Promise<SessionRecord | undefined>;
  selectSession: (session: SessionRecord) => void;
  closePane: (sessionId: string, end: boolean) => Promise<void>;
  openVoiceAssistant: () => void;
  updater: ReturnType<typeof useAppUpdater>;
  cliUpdates: ReturnType<typeof useAgentCliUpdates>;
  plugins: PluginSummary[];
  applyPlugins: (next: PluginSummary[]) => void;
  setPluginView: (next: { pluginKey: string; panelId: string } | undefined) => void;
  deleteHost: (host: HostRecord) => Promise<void>;
  disconnectHost: (host: HostRecord) => Promise<void>;
  openSearchPage: () => void;
  installAgentInTerminal: (input: { hostId: string; agent: TerminalAgentSpec }) => Promise<void>;
  rateLimits?: RateLimitsSnapshot;
  refreshRateLimits: () => void;
  terminalNotes: TerminalNotes;
  openNewSession: (context?: NewSessionContext) => void;
  sidebarProjectsRef: MutableRefObject<SidebarProjectsState>;
  changeSidebarProjects: (nextOrUpdater: SidebarProjectsState | ((current: SidebarProjectsState) => SidebarProjectsState)) => void;
  refreshWorktrees: (hostId: string) => void;
  onWorktreesDeleted?: (removed: ReadonlyArray<{ hostId: string; path: string }>) => void;
  sessionDeleteRequest?: { name: string; warning: string; remove(): Promise<void> };
  setSessionDeleteRequest: Dispatch<SetStateAction<{ name: string; warning: string; remove(): Promise<void> } | undefined>>;
  closePaneRequest?: { session: SessionRecord; busy?: boolean };
  setClosePaneRequest: Dispatch<SetStateAction<{ session: SessionRecord; busy?: boolean } | undefined>>;
  refocusTerminalPane: () => void;
  worktreeCleanup?: { scope?: { hostId: string; directory?: string }; onClosed?(): void };
  setWorktreeCleanup: Dispatch<SetStateAction<{ scope?: { hostId: string; directory?: string }; onClosed?(): void } | undefined>>;
  triggerSurfaceIntent: (next: Omit<SurfaceOpenIntent, "nonce">, options?: { allowFallbackScope?: boolean }) => void;
}

export function AppOverlays({
  language,
  copy: t,
  colorScheme,
  displaySettings,
  changeDisplaySettings,
  botsEnabled,
  handToBot,
  setHandToBot,
  openBotConversation,
  hostDialogOpen,
  setHostDialogOpen,
  editingHost,
  setEditingHost,
  existingHostRecords,
  hostDialogGeneration,
  saveHost,
  getPaletteCommands,
  searchHistoryFromPalette,
  closePalette,
  floatingChatOpen,
  setFloatingChatOpen,
  floatingChatPrefill,
  dailyChats,
  floatingChatContext,
  rightDrawerOpen,
  displaySettingsOpen,
  openSettings,
  setSettingsOpen,
  settingsPage,
  settingsInitialPluginKey,
  settingsOpenRequest,
  rememberSettingsPage,
  settingsBusyRef,
  snapshotHosts,
  displayHosts,
  sessions,
  hasSkin,
  activeSkin,
  skinController,
  skinStudioOpen,
  setSkinStudioOpen,
  restoreSkinFocus,
  invoke,
  applySnapshot,
  createAndSelectConnection,
  selectSession,
  closePane,
  openVoiceAssistant,
  updater,
  cliUpdates,
  plugins,
  applyPlugins,
  setPluginView,
  deleteHost,
  disconnectHost,
  openSearchPage,
  installAgentInTerminal,
  rateLimits,
  refreshRateLimits,
  terminalNotes,
  openNewSession,
  sidebarProjectsRef,
  changeSidebarProjects,
  refreshWorktrees,
  onWorktreesDeleted,
  sessionDeleteRequest,
  setSessionDeleteRequest,
  closePaneRequest,
  setClosePaneRequest,
  refocusTerminalPane,
  worktreeCleanup,
  setWorktreeCleanup,
  triggerSurfaceIntent,
}: AppOverlaysProps): React.JSX.Element {
  const skinName = hasSkin
    ? (language === "zh-CN" ? activeSkin.name : activeSkin.nameEn ?? activeSkin.name)
    : undefined;

  const sessionCwds = Object.fromEntries(
    Object.entries(terminalNotes).flatMap(([sessionId, note]) => note.cwd ? [[sessionId, note.cwd]] : []),
  );

  const handleWorktreesRemoved = (removed: ReadonlyArray<{ hostId: string; path: string }>): void => {
    if (!removed.length) return;
    const current = sidebarProjectsRef.current;
    const next = removed.reduce(
      (state, entry) => cleanDeletedWorktreeState(state, entry.hostId, entry.path),
      current,
    );
    if (next !== current) changeSidebarProjects(next);
    for (const hostId of new Set(removed.map((entry) => entry.hostId))) {
      refreshWorktrees(hostId);
    }
    onWorktreesDeleted?.(removed);
  };

  return (
    <>
      {botsEnabled && handToBot ? (
        <OverlayBoundary language={language} label="Bot" onClose={() => setHandToBot(undefined)}>
          <LazyHandToBotDialog
            key={handToBot.key}
            request={handToBot}
            language={language}
            onClose={() => setHandToBot(undefined)}
            onHanded={(result) => {
              setHandToBot(undefined);
              openBotConversation(result.conversationId);
            }}
          />
        </OverlayBoundary>
      ) : null}

      <HostDialog
        open={hostDialogOpen}
        localUser={window.moshi?.localUser}
        host={editingHost}
        existingHosts={existingHostRecords}
        language={language}
        onCancel={() => {
          hostDialogGeneration.current += 1;
          setHostDialogOpen(false);
          setEditingHost(undefined);
        }}
        onSubmit={async (value: HostFormValue) => {
          const submitGeneration = hostDialogGeneration.current;
          await saveHost(value, editingHost);
          if (hostDialogGeneration.current === submitGeneration) {
            setHostDialogOpen(false);
            setEditingHost(undefined);
          }
        }}
      />
      {/* Kept on screen while it closes; the dialog itself renders only while open. */}
      <WorkspaceCommandPalette
        getCommands={getPaletteCommands}
        copy={{
          title: t.paletteTitle,
          placeholder: t.palettePlaceholder,
          empty: t.paletteEmpty,
          searchHistory: language === "zh-CN" ? "在历史对话中搜索" : "Search conversation history",
        }}
        onSearchHistory={searchHistoryFromPalette}
        onClose={closePalette}
      />
      <Toaster label={t.toasts} dismissLabel={t.toastDismiss} />
      <ConfirmSheetHost language={language} />
      <Presence open={displaySettingsOpen} ms={140}>
        <TerminalSettingsContext.Provider value={{
          hosts: snapshotHosts,
          skinName,
          invoke,
          onOpen: async (row) => {
            const target = row.terminalId ?? row.name;
            if (!row.sessionId && row.backend !== "plain") {
              const session = await createAndSelectConnection({ hostId: row.hostId, kind: row.backend, name: row.name, tmuxTarget: target });
              if (session) setSettingsOpen(false);
              return;
            }
            if (row.sessionId) {
              const session = sessions.find((s) => s.id === row.sessionId) ?? {
                id: row.sessionId,
                hostId: row.hostId,
                provider: row.backend === "plain" ? "shell" as const : row.backend,
                remoteSessionId: target,
                runtimeState: "unknown" as const,
              };
              setSettingsOpen(false);
              selectSession(session);
            }
          },
          onCloseView: async (row) => { if (row.sessionId) await closePane(row.sessionId, false); },
        }}>
          <OverlayBoundary fullScreen language={language} label={language === "en" ? "Settings" : "设置"}
            onClose={() => setSettingsOpen(false)}>
            <LazySettingsWindow
              language={language}
              value={displaySettings}
              onChange={changeDisplaySettings}
              onOpenSkinStudio={() => { setSettingsOpen(false); setSkinStudioOpen(true); }}
              onOpenVoice={openVoiceAssistant}
              skinName={skinName}
              onLanguageChange={(nextLanguage) => {
                void applySnapshot(ipcChannels.languageSet, nextLanguage);
              }}
              onClose={() => setSettingsOpen(false)}
              initialPage={settingsPage}
              initialPluginKey={settingsInitialPluginKey}
              openRequest={settingsOpenRequest}
              onPageChange={rememberSettingsPage}
              renderCorePage={(page) => (
                  <LazyCoreSettingsPanel
                    page={page}
                    language={language}
                    onOpenProviders={() => rememberSettingsPage("providerAccounts")}
                  />
              )}
              renderUpdatesPage={() => (
                  <LazyUpdateSettingsPanel
                    language={language}
                    state={updater.state}
                    onCheck={() => void updater.checkForUpdates()}
                    onDownload={() => void updater.downloadUpdate()}
                    onPause={() => void updater.pauseDownload()}
                    onResume={() => void updater.resumeDownload()}
                    onCancel={() => void updater.cancelDownload()}
                    onOpenInstallDialog={updater.openDialog}
                    onChangeAutoDownload={(enabled) => void updater.setPreferences({ autoDownload: enabled })}
                    onChangeUpdateDelayDays={(days) => void updater.setPreferences({ updateDelayDays: days })}
                    onScheduleInstallOnQuit={() => void updater.scheduleInstallOnQuit()}
                    onCancelInstallOnQuit={() => void updater.cancelInstallOnQuit()}
                    onSavePrivateToken={(token) => updater.setPrivateToken(token)}
                    onClearPrivateToken={() => updater.clearPrivateToken()}
                    onOpenReleases={updater.openReleases}
                  />
              )}
              plugins={{
                list: plugins,
                hosts: snapshotHosts,
                onChange: applyPlugins,
                onOpenPanel: (pluginKey, panelId) => { setSettingsOpen(false); setPluginView({ pluginKey, panelId }); },
              }}
              hosts={{
                hosts: displayHosts,
                localUser: window.moshi?.localUser,
                onSave: saveHost,
                onDelete: deleteHost,
                onConnect: (host) => applySnapshot(ipcChannels.hostConnect, { hostId: host.id } satisfies SetHostConnectionInput),
                onDisconnect: disconnectHost,
              }}
              onOpenBotConversation={(conversationId) => { setSettingsOpen(false); openBotConversation(conversationId); }}
              onOpenSessionSearch={() => { setSettingsOpen(false); openSearchPage(); }}
              onInstallAgent={installAgentInTerminal}
              onOpenWorktreeCleanup={() => new Promise<void>((resolve) => setWorktreeCleanup({ onClosed: resolve }))}
              onBusyChange={(busy) => { settingsBusyRef.current = busy; }}
              {...(rateLimits ? { rateLimits } : {})}
              onRefreshRateLimits={refreshRateLimits}
              worktreeCleanup={{
                sessionCwds,
                onOpenDirectory: (hostId, directory) => { setSettingsOpen(false); openNewSession({ hostId, directory }); },
                onRemoved: handleWorktreesRemoved,
              }}
            />
          </OverlayBoundary>
        </TerminalSettingsContext.Provider>
      </Presence>
      <Presence open={Boolean(updater.dialogOpen && updater.state)} ms={140}>
        {updater.state ? (
          <OverlayBoundary language={language} label={language === "en" ? "Update" : "更新"} onClose={() => void updater.dismissDialog()}>
            <LazyUpdateDialog
              open
              language={language}
              state={updater.state}
              confirmInfo={updater.confirmInfo}
              installError={updater.installError}
              onDismiss={() => void updater.dismissDialog()}
              onCheck={() => void updater.checkForUpdates({ openDialog: true })}
              onDownload={() => void updater.downloadUpdate()}
              onPause={() => void updater.pauseDownload()}
              onResume={() => void updater.resumeDownload()}
              onCancel={() => void updater.cancelDownload()}
              onInstall={(force) => void updater.installAndRestart(force)}
              onOpenReleases={updater.openReleases}
            />
          </OverlayBoundary>
        ) : null}
      </Presence>
      <AgentCliUpdateFailedDialog
        language={language}
        failure={cliUpdates.activeFailure}
        onRetry={(hostId, agent, installId) => void cliUpdates.runUpdate(hostId, agent, installId)}
        onClose={cliUpdates.closeFailure}
      />
      {skinStudioOpen && (
        <OverlayBoundary language={language} label={language === "en" ? "Skin Studio" : "外观工作室"} onClose={() => { restoreSkinFocus.current = true; setSkinStudioOpen(false); setSettingsOpen(true); }}>
          <LazySkinStudio
            controller={skinController}
            language={language}
            light={colorScheme === "light"}
            terminalSettings={displaySettings}
            onTerminalFollowSkinChange={(enabled) => changeDisplaySettings({ ...displaySettings, terminalFollowSkin: enabled })}
            onClose={(applied) => { restoreSkinFocus.current = true; setSkinStudioOpen(false); setSettingsOpen(!applied); }}
          />
        </OverlayBoundary>
      )}
      {sessionDeleteRequest ? (
        <SessionDeleteDialog
          language={language}
          name={sessionDeleteRequest.name}
          warning={sessionDeleteRequest.warning}
          onCancel={() => setSessionDeleteRequest(undefined)}
          onDelete={(dontAskAgain) => {
            const request = sessionDeleteRequest;
            setSessionDeleteRequest(undefined);
            if (dontAskAgain) changeDisplaySettings({ ...displaySettings, confirmDeleteSession: false });
            void request.remove();
          }}
        />
      ) : null}
      <ClosePaneDialog
        open={Boolean(closePaneRequest)}
        session={closePaneRequest?.session}
        name={closePaneRequest ? sessionDisplayName(closePaneRequest.session, sessions) : ""}
        language={language}
        busy={closePaneRequest?.busy}
        onCancel={() => {
          setClosePaneRequest(undefined);
          refocusTerminalPane();
        }}
        onKeep={() => {
          if (!closePaneRequest) return;
          const targetId = closePaneRequest.session.id;
          setClosePaneRequest(undefined);
          void closePane(targetId, false);
        }}
        onEnd={() => {
          if (!closePaneRequest) return;
          const targetId = closePaneRequest.session.id;
          setClosePaneRequest({ ...closePaneRequest, busy: true });
          // A session that would not end keeps its pane; the reason shows in the error line.
          void closePane(targetId, true)
            .catch(() => refocusTerminalPane())
            .finally(() => setClosePaneRequest(undefined));
        }}
      />
      {worktreeCleanup ? (
        <OverlayBoundary language={language} label={language === "en" ? "Worktree cleanup" : "清理工作树"} onClose={() => { worktreeCleanup.onClosed?.(); setWorktreeCleanup(undefined); }}>
          <LazyWorktreeCleanupDialog
            language={language}
            {...(worktreeCleanup.scope ? { scope: worktreeCleanup.scope } : {})}
            sessionCwds={sessionCwds}
            onClose={() => { worktreeCleanup.onClosed?.(); setWorktreeCleanup(undefined); }}
            onOpenDirectory={(hostId, directory) => { setSettingsOpen(false); openNewSession({ hostId, directory }); }}
            onRemoved={handleWorktreesRemoved}
          />
        </OverlayBoundary>
      ) : null}
      <FloatingChatWindow
        open={floatingChatOpen}
        suppressed={displaySettingsOpen}
        language={language}
        dailyChats={dailyChats}
        workContext={floatingChatContext}
        rightDrawerOpen={rightDrawerOpen}
        prefillRequest={floatingChatPrefill}
        onClose={() => setFloatingChatOpen(false)}
        onOpenSettings={(page) => {
          setFloatingChatOpen(false);
          openSettings(page);
        }}
      />
      <FloatingWorkspace
        language={language}
        terminalSettings={displaySettings}
        colorScheme={colorScheme}
        onOpenFile={(link) => triggerSurfaceIntent(
          {
            kind: /\.(?:md|markdown|mdx)$/iu.test(link.absolutePath) ? "markdown" : /\.html?$/iu.test(link.absolutePath) ? "browser" : "code",
            hostId: FLOATING_LOCAL_HOST_ID,
            filePath: link.absolutePath,
            line: link.line,
          },
          { allowFallbackScope: true },
        )}
        onOpenWebLink={(url) => triggerSurfaceIntent(
          { kind: "browser", hostId: FLOATING_LOCAL_HOST_ID, url },
          { allowFallbackScope: true },
        )}
      />
    </>
  );
}
