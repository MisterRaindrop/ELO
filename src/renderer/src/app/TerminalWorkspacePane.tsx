import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import {
  cloudDisplayLabel,
  ipcChannels,
  sessionCapabilities,
  type HostRecord,
  type Language,
  type NewSessionEffort,
  type NewSessionPermission,
  type SessionRecord,
  type TerminalChunk,
  type TerminalExitListener,
  type TerminalSplitDirection,
  type TerminalSplitLayout,
} from "../../../shared/contracts";
import { isStructuredChatAgentId, type StructuredChatAgentId } from "../../../shared/agent-catalog";
import { withTerminalActivity } from "../../../shared/session-turn-state";
import { isKeptSession, isLocalHost } from "../../../shared/session-keeper";
import { TakeoverBanner, type useTakeoverGuard } from "../bot/takeover-guard";
import type { DisplaySettings } from "../display-settings";
import type { TerminalActivityTracker } from "../session";
import { sessionAgent, sessionDirectory, type TerminalNotes } from "../session/projects";
import { runtimeLabel } from "../session/SessionHub";
import {
  AgentGlyph,
  ChatIcon,
  CloseIcon,
  CloudIcon,
  HomeIcon,
  PlugIcon,
  SplitDownIcon,
  SplitIcon,
} from "../shell/icons";
import { showToast } from "../Toasts";
import { CloudSessionBadge } from "./WorkspaceTitlebar";
import { SessionTerminalView } from "./SessionTerminalView";
import { PageBoundary } from "./PageBoundary";
import {
  createTerminalKeepPolicy,
  type TerminalApproval,
  type TerminalApprovalResult,
} from "../terminal/terminal-keep-alive";
import { useRuntimeSession, useRuntimeSnapshot } from "./session-runtime";
import { isTransientTerminalError } from "./terminal-reconnect";
import { paneRects, type PaneDirection, type TerminalSplitNode } from "../terminal/split-layout";
import { TerminalSessionDropLayer } from "../terminal/TerminalSessionDropLayer";
import { paneStyle, TerminalSplitDividers } from "../terminal/TerminalSplitDividers";
import type { TerminalSkinAppearance } from "../terminal/terminal-skin";
import type { SurfaceOpenIntent } from "../workbench/surfaces/RightSurfacePanel";
import { type AppCopyStrings, type WorkspaceMode } from "./workspace-helpers";

export interface TerminalWorkspacePaneProps {
  openedSessions: SessionRecord[];
  sessionsById: ReadonlyMap<string, SessionRecord>;
  sessionNames: ReadonlyMap<string, string>;
  hostsById: ReadonlyMap<string, HostRecord>;
  paneTabs: Record<string, string>;
  terminalLayouts: Record<string, TerminalSplitLayout>;
  setTerminalLayouts: Dispatch<SetStateAction<Record<string, TerminalSplitLayout>>>;
  mode: WorkspaceMode;
  activeTerminalSessionId?: string;
  endedSessions: ReadonlySet<string>;
  setEndedSessions: Dispatch<SetStateAction<ReadonlySet<string>>>;
  connectionIds: Record<string, string>;
  connectionIdsRef: MutableRefObject<Record<string, string>>;
  setConnectionIds: (update: (current: Record<string, string>) => Record<string, string>) => void;
  terminalErrors: Record<string, string>;
  setTerminalErrors: Dispatch<SetStateAction<Record<string, string>>>;
  terminalNotices?: Readonly<Record<string, string>>;
  terminalNotes: TerminalNotes;
  foundDirectories: Record<string, string>;
  switching: ReadonlySet<string>;
  settingsOpen: boolean;
  onReconnectCloud?(session: SessionRecord): void;
  launchWarnings?: Readonly<Record<string, { title: string; detail: string; prompt?: string }>>;
  onDismissLaunchWarning?(sessionId: string): void;
  onContinueInChat?: (
    session: SessionRecord,
    options?: {
      targetAgentType?: StructuredChatAgentId;
      model?: string;
      effort?: NewSessionEffort | "auto";
      permission?: NewSessionPermission;
    },
  ) => void | Promise<void>;
  displaySettings: DisplaySettings;
  colorScheme: "dark" | "light";
  language: Language;
  copy: AppCopyStrings;
  splitTerminalPane: (direction: TerminalSplitDirection, paneId?: string) => Promise<void>;
  requestClosePane: (paneId?: string) => void;
  discardGoneSession: (session: SessionRecord) => void;
  takeoverGuard: ReturnType<typeof useTakeoverGuard>;
  parkedTerminals: Record<string, string>;
  onTerminalInput(sessionId: string): void;
  /** Only the focused pane can accept an answer for its current connection. */
  onTerminalApprovalWriter?(
    sessionId: string,
    writer: ((request: TerminalApproval, text: string) => TerminalApprovalResult) | null,
  ): void;
  terminalSubscriptionGenerations: MutableRefObject<Map<string, number>>;
  terminalPasteCapabilities: MutableRefObject<Map<string, () => boolean>>;
  terminalContextReaders: MutableRefObject<Map<string, () => string>>;
  openingSessions: MutableRefObject<Set<string>>;
  hostTerminalChanges: MutableRefObject<Map<string, number>>;
  connectionGenerations: MutableRefObject<Map<string, number>>;
  terminalOwnerMounted: MutableRefObject<boolean>;
  sessionCatalogRef: MutableRefObject<SessionRecord[]>;
  pendingTerminalStartups: MutableRefObject<Map<string, string>>;
  layoutDragging: MutableRefObject<boolean>;
  activityTracker: TerminalActivityTracker;
  clearTerminalNotes: (sessionId: string) => void;
  invoke: <T>(channel: string, payload?: unknown) => Promise<T>;
  triggerSurfaceIntent: (next: Omit<SurfaceOpenIntent, "nonce">, options?: { allowFallbackScope?: boolean }) => void;
  openFileAtLine: (hostId: string, path: string, line?: number, column?: number) => void;
  terminalSkinAppearance?: TerminalSkinAppearance;
  subscribeData: (listener: (chunk: TerminalChunk) => void, connectionId: string | null) => () => void;
  subscribeExit: (listener: TerminalExitListener) => () => void;
  retireTerminalConnection: (sessionId: string, connectionId: string) => void;
  frontTerminalSessionId?: string;
  frontLayout?: TerminalSplitLayout;
  loading: boolean;
  detachPane: (sessionId: string) => boolean;
  canDropSessionOnPane: (sessionId: string, paneId: string, side: PaneDirection) => boolean;
  dropSessionOnPane: (sessionId: string, paneId: string, side: PaneDirection) => void;
}

function PaneRuntimeLabel({
  session,
  language,
  connected,
}: {
  session: SessionRecord;
  language: Language;
  connected: boolean;
}) {
  const liveSession = useRuntimeSession(session);
  return <small>{runtimeLabel(liveSession, language, connected)}</small>;
}

// App parks output delivery to the mirror for every hidden pane. Its
// performance-mode eviction hint can arrive before our deadline, and standard
// mode has no count limit. Decide when to drop the actual grid independently.
function useEvictedGrids(props: TerminalWorkspacePaneProps) {
  const { openedSessions, paneTabs, terminalLayouts, frontTerminalSessionId, mode, connectionIds, terminalErrors } =
    props;
  const { states } = useRuntimeSnapshot(openedSessions.length > 0);
  const [evicted, setEvicted] = useState<ReadonlyMap<string, string>>(new Map());
  const protectedIds = useRef(new Set<string>());
  const visible = useRef(new Set<string>());
  const runs = useRef<Record<string, string>>({});
  const policy = useMemo(
    () =>
      createTerminalKeepPolicy({
        busy: (id) => protectedIds.current.has(id),
        dispose: (id) => {
          const run = runs.current[id];
          setEvicted((previous) => new Map(previous).set(id, run));
        },
      }),
    [],
  );
  useLayoutEffect(() => {
    const open = new Set(openedSessions.map((s) => s.id));
    const known = new Set(policy.ids);
    for (const id of known) if (!open.has(id)) policy.forget(id);
    const nextVisible = new Set<string>();
    const keep = new Set<string>();
    for (const session of openedSessions) {
      const { id } = session;
      const tab = paneTabs[id] ?? id;
      const expanded = terminalLayouts[tab]?.expandedLeafId;
      const shown = mode === "terminal" && tab === frontTerminalSessionId && (!expanded || expanded === id);
      if (shown) nextVisible.add(id);
      if (!shown && connectionIds[id] && evicted.get(id) === connectionIds[id]) continue;
      const live = withTerminalActivity(session, states[id]);
      const idle = ["ready", "idle", "completed", "failed"].includes(live.runtimeState);
      // Disconnected or exited sessions may have no mirror to recover from.
      if (shown || !connectionIds[id] || terminalErrors[id] || !idle) keep.add(id);
      if (!known.has(id) || runs.current[id] !== connectionIds[id] || shown || visible.current.has(id))
        policy.touch(id);
    }
    runs.current = connectionIds;
    visible.current = nextVisible;
    protectedIds.current = keep;
    if (evicted.size) {
      const next = new Map(
        [...evicted].filter(([id, run]) => open.has(id) && !nextVisible.has(id) && connectionIds[id] === run),
      );
      if (next.size !== evicted.size) setEvicted(next);
    }
    const delay = policy.sweep();
    if (!Number.isFinite(delay)) return;
    const timer = window.setTimeout(() => policy.sweep(), delay);
    return () => window.clearTimeout(timer);
  }, [
    connectionIds,
    evicted,
    frontTerminalSessionId,
    mode,
    openedSessions,
    paneTabs,
    policy,
    states,
    terminalErrors,
    terminalLayouts,
  ]);
  return evicted;
}

export function TerminalWorkspacePane(props: TerminalWorkspacePaneProps): React.JSX.Element {
  const actions = useRef(props);
  const evicted = useEvictedGrids(props);
  const [retryRequest, setRetryRequest] = useState<{ sessionId: string }>();
  const [preview, setPreview] = useState<{ base: TerminalSplitNode; root: TerminalSplitNode }>();
  useLayoutEffect(() => {
    actions.current = props;
  }, [props]);
  const {
    openedSessions,
    sessionsById,
    sessionNames,
    hostsById,
    paneTabs,
    terminalLayouts,
    setTerminalLayouts,
    mode,
    activeTerminalSessionId,
    endedSessions,
    connectionIds,
    terminalErrors,
    setTerminalErrors,
    terminalNotes,
    foundDirectories,
    onContinueInChat,
    displaySettings,
    colorScheme,
    language,
    copy: t,
    splitTerminalPane,
    requestClosePane,
    discardGoneSession,
    takeoverGuard,
    parkedTerminals,
    terminalSubscriptionGenerations,
    layoutDragging,
    terminalSkinAppearance,
    subscribeData,
    subscribeExit,
    frontTerminalSessionId,
    frontLayout,
    loading,
    detachPane,
    canDropSessionOnPane,
    dropSessionOnPane,
  } = props;
  const activeLayout = activeTerminalSessionId ? terminalLayouts[activeTerminalSessionId] : undefined;
  const root = activeLayout && !activeLayout.expandedLeafId ? activeLayout.root : undefined;
  const displayedRoot = preview && preview.base === root ? preview.root : root;
  const rects = useMemo(() => (displayedRoot ? paneRects(displayedRoot) : undefined), [displayedRoot]);
  const zh = language === "zh-CN";
  const reconnectLabel = zh ? "重新连接云端" : "Reconnect to cloud";
  return (
    <>
      {openedSessions.map((session) => {
        // A pane of a split tab shows with its tab, placed by the split; one pane may be
        // expanded over the whole tab.
        const tabId = paneTabs[session.id] ?? session.id;
        const layout = terminalLayouts[tabId];
        const expandedPane = layout?.expandedLeafId;
        const active =
          mode === "terminal" &&
          tabId === activeTerminalSessionId &&
          frontTerminalSessionId === tabId &&
          (!expandedPane || expandedPane === session.id);
        const paneRect = layout && active && !expandedPane ? rects?.[session.id] : undefined;
        const paneFocused = !layout || (expandedPane ?? layout.activeLeafId) === session.id;
        const takeFocus = active && paneFocused && !props.settingsOpen;
        const switching = props.switching.has(`terminal:${session.id}`);
        const focusPane = layout
          ? (): void =>
              setTerminalLayouts((current) => {
                const latest = current[tabId];
                return !latest || latest.activeLeafId === session.id
                  ? current
                  : { ...current, [tabId]: { ...latest, activeLeafId: session.id } };
              })
          : undefined;
        // Removed elsewhere (ended on its host, deleted on the phone): the last screen stays
        // to read, nothing asks tmux about it any more. Hosts that go offline keep theirs.
        const gone = endedSessions.has(session.id) || !sessionsById.has(session.id);
        const connectionId = connectionIds[session.id] ?? null;
        const paneHost = hostsById.get(session.hostId);
        const error = terminalErrors[session.id];
        const notice = props.terminalNotices?.[session.id];
        const reconnectPaused = gone || (!!error && !isTransientTerminalError(error));
        const paneName = sessionNames.get(session.id) ?? session.remoteSessionId;
        const paneDirectory = sessionDirectory(session, terminalNotes, foundDirectories);
        const cloudMeta = session.cloud && session.cloud.provider !== "unknown" ? session.cloud : undefined;
        const cloudLocation = cloudMeta?.repo
          ? cloudMeta.projectName && cloudMeta.projectName !== cloudMeta.repo.split("/")[1]
            ? `${cloudMeta.projectName} · ${cloudMeta.repo}`
            : cloudMeta.repo
          : cloudMeta?.projectName;
        const paneLocation = session.cloud
          ? (cloudLocation ?? cloudDisplayLabel(session.cloud.provider, language))
          : paneDirectory;
        const agent = sessionAgent(session);
        const capabilities = sessionCapabilities(session);
        const canContinueInChat = Boolean(
          capabilities.canHandoffToChat &&
            onContinueInChat &&
            !gone &&
            isKeptSession(session) &&
            isStructuredChatAgentId(agent),
        );
        const warning = props.launchWarnings?.[session.id];
        return (
          <section
            className={`terminal-workspace terminal-workspace--cached${active ? " terminal-workspace--active" : ""}${paneRect ? " terminal-workspace--pane" : ""}${paneRect && paneFocused ? " terminal-workspace--pane-focused" : ""}`}
            key={session.id}
            aria-hidden={!active}
            style={
              {
                ...(paneRect ? paneStyle(paneRect, displaySettings.terminalDividerThickness) : {}),
                "--mh-terminal-inactive-opacity": 1 - displaySettings.terminalInactivePaneDim,
              } as CSSProperties
            }
            onMouseEnter={() => {
              if (displaySettings.terminalFocusFollowsMouse && paneRect && !paneFocused) focusPane?.();
            }}
            onMouseDownCapture={focusPane}
            onFocusCapture={focusPane}
          >
            <header className={layout ? "pane-head pane-head--split" : "terminal-workspace__tools"} title={paneName}>
              <div className="pane-head__details">
                {layout && session.cloud ? <CloudSessionBadge cloud={session.cloud} language={language} /> : null}
                {layout ? (
                  <>
                    <AgentGlyph agent={agent} />
                    <strong className="pane-head__name" title={paneName}>
                      {paneName}
                    </strong>
                    <span
                      className="pane-head__host"
                      title={paneHost ? `${paneHost.username}@${paneHost.address}` : undefined}
                    >
                      {paneHost && isLocalHost(paneHost, window.moshi?.localUser) ? (
                        <span role="img" aria-label={t.localHost}>
                          <HomeIcon size={11} />
                        </span>
                      ) : (
                        <span role="img" aria-label={t.remoteHost}>
                          <PlugIcon size={11} />
                        </span>
                      )}
                      <span>{paneHost?.displayName ?? session.hostId}</span>
                    </span>
                  </>
                ) : null}
                {paneLocation ? (
                  <span className="pane-head__path" title={paneLocation}>
                    {paneLocation}
                  </span>
                ) : null}
              </div>
              {layout &&
                (gone ? (
                  <small>{language === "zh-CN" ? "已结束" : "Ended"}</small>
                ) : (
                  <PaneRuntimeLabel session={session} language={language} connected={Boolean(connectionId)} />
                ))}
              <div className="terminal-workspace__pane-actions">
                <span data-terminal-history-slot="" />
                {capabilities.isCloud && props.onReconnectCloud && !gone ? (
                  <button
                    type="button"
                    title={reconnectLabel}
                    aria-label={reconnectLabel}
                    disabled={capabilities.cloudProvider === "unknown"}
                    onClick={() => props.onReconnectCloud?.(session)}
                  >
                    <CloudIcon size={15} />
                  </button>
                ) : null}
                {layout && canContinueInChat ? (
                  <button
                    type="button"
                    title={language === "zh-CN" ? "在聊天里继续 (⇧⌘J)" : "Continue in chat (⇧⌘J)"}
                    aria-label={language === "zh-CN" ? "在聊天里继续" : "Continue in chat"}
                    disabled={switching}
                    aria-busy={switching || undefined}
                    onClick={() => void onContinueInChat?.(session)}
                  >
                    <ChatIcon size={14} />
                  </button>
                ) : null}
                {layout ? (
                  <button
                    type="button"
                    title={t.splitRight}
                    aria-label={language === "zh-CN" ? "向右分屏" : "Split right"}
                    disabled={gone}
                    onClick={() => void splitTerminalPane("vertical", session.id)}
                  >
                    <SplitIcon size={14} />
                  </button>
                ) : null}
                <button
                  type="button"
                  title={t.splitDown}
                  aria-label={language === "zh-CN" ? "向下分屏" : "Split down"}
                  disabled={gone}
                  onClick={() => void splitTerminalPane("horizontal", session.id)}
                >
                  <SplitDownIcon size={14} />
                </button>
                {layout ? (
                  <button
                    type="button"
                    title={t.closePane}
                    aria-label={language === "zh-CN" ? "关闭分格" : "Close pane"}
                    onClick={() => requestClosePane(session.id)}
                  >
                    <CloseIcon size={13} />
                  </button>
                ) : null}
              </div>
            </header>
            {warning ? (
              <div
                className="terminal-error"
                role="alert"
                style={{
                  position: "static",
                  margin: "4px 8px",
                  flexWrap: "wrap",
                  gap: 6,
                  maxHeight: "40%",
                  overflow: "auto",
                }}
              >
                <span style={{ flex: "1 1 240px", overflowWrap: "anywhere" }}>
                  <strong>{warning.title}</strong> {warning.detail}
                  {session.cloud?.provider === "agy" && warning.prompt ? (
                    <span>
                      {zh
                        ? " 请先在终端确认云端项目，再粘贴并发送。"
                        : " Verify the cloud project in the terminal before pasting and sending."}
                    </span>
                  ) : null}
                </span>
                {warning.prompt ? (
                  <button
                    type="button"
                    onClick={() => {
                      void props.invoke(ipcChannels.clipboardWriteText, { text: warning.prompt }).then(
                        () => showToast(zh ? "已复制首条消息" : "First message copied"),
                        () => showToast(zh ? "未能复制首条消息" : "Could not copy the first message"),
                      );
                    }}
                  >
                    {zh ? "复制首条消息" : "Copy first message"}
                  </button>
                ) : null}
                <button type="button" onClick={() => props.onDismissLaunchWarning?.(session.id)}>
                  {zh ? "关闭提示" : "Dismiss"}
                </button>
              </div>
            ) : null}
            {gone ? (
              <div className="terminal-error terminal-error--gone" role="status">
                <span>
                  {language === "zh-CN"
                    ? "这个会话已不存在：它在别处被结束或移除了。下面是它最后的画面。"
                    : "This session no longer exists: it was ended or removed elsewhere. Its last screen is below."}
                </span>
                <button type="button" onClick={() => discardGoneSession(session)}>
                  {language === "zh-CN" ? "关闭" : "Close"}
                </button>
              </div>
            ) : error ? (
              <div className="terminal-error" role={reconnectPaused ? "alert" : "status"}>
                <span>
                  {error}
                  {!reconnectPaused &&
                    !connectionId &&
                    (language === "zh-CN" ? " · 正在自动重连…" : " · Reconnecting…")}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    if (connectionId && props.connectionIdsRef.current[session.id] === connectionId) {
                      props.retireTerminalConnection(session.id, connectionId);
                      void props.invoke(ipcChannels.terminalClose, { connectionId }).catch(() => undefined);
                    }
                    setTerminalErrors((current) => {
                      const next = { ...current };
                      delete next[session.id];
                      return next;
                    });
                    setRetryRequest({ sessionId: session.id });
                  }}
                >
                  {language === "zh-CN" ? "重试连接" : "Retry connection"}
                </button>
              </div>
            ) : notice ? (
              <div className="terminal-error" role="status">
                <span>{notice}</span>
              </div>
            ) : null}
            {takeoverGuard.takeover(session.id) ? (
              <TakeoverBanner
                execution={takeoverGuard.warning(session.id) ?? takeoverGuard.takeover(session.id)!}
                warning={Boolean(takeoverGuard.warning(session.id))}
                error={takeoverGuard.error(session.id)}
                pausing={takeoverGuard.pausing(session.id)}
                onPause={() => takeoverGuard.pause(session.id)}
                onContinue={() => takeoverGuard.continueTyping(session.id)}
              />
            ) : null}
            <PageBoundary language={language} label={paneName} resetKey={connectionId ?? session.id}>
              <SessionTerminalView
                parked={!!connectionId && evicted.get(session.id) === connectionId && !active}
                deliveryParked={!!connectionId && parkedTerminals[session.id] === connectionId}
                onTerminalApprovalWriter={props.onTerminalApprovalWriter}
                sessionId={session.id}
                hostId={session.hostId}
                hostName={paneHost?.displayName}
                isRemoteHost={Boolean(paneHost && !isLocalHost(paneHost, window.moshi?.localUser))}
                connectionId={connectionId}
                subscriptionGeneration={
                  connectionId ? terminalSubscriptionGenerations.current.get(connectionId) : undefined
                }
                recoveryActive={active}
                fileLinkCwd={terminalNotes[session.id]?.cwd ?? session.cwd}
                canSplit={!gone && active}
                reconnectPaused={reconnectPaused}
                retryRequest={retryRequest?.sessionId === session.id ? retryRequest : undefined}
                hasHistory={isKeptSession(session) && !gone}
                active={active}
                takeFocus={takeFocus}
                colorScheme={colorScheme}
                displaySettings={displaySettings}
                language={language}
                subscribeData={subscribeData}
                subscribeExit={subscribeExit}
                terminalSkinAppearance={terminalSkinAppearance}
                actions={actions}
              />
            </PageBoundary>
          </section>
        );
      })}
      {frontTerminalSessionId && frontLayout && displayedRoot && rects
        ? (() => {
            // A pane whose session went before Moshi started has no record left to show.
            const lost = loading
              ? []
              : Object.keys(rects).filter((id) => !sessionsById.has(id) && !sessionNames.has(id));
            return (
              <>
                {lost.map((id) => (
                  <section
                    key={`lost:${id}`}
                    className="terminal-workspace terminal-workspace--active terminal-workspace--pane"
                    style={paneStyle(rects[id], displaySettings.terminalDividerThickness)}
                  >
                    <header>
                      <div>
                        <strong>{language === "zh-CN" ? "会话已不存在" : "Session gone"}</strong>
                      </div>
                    </header>
                    <div className="terminal-error terminal-error--gone" role="status">
                      <span>
                        {language === "zh-CN"
                          ? "这个分格的会话已不存在：它在别处被结束或移除了。"
                          : "This pane's session no longer exists: it was ended or removed elsewhere."}
                      </span>
                      <button type="button" onClick={() => detachPane(id)}>
                        {language === "zh-CN" ? "关闭" : "Close"}
                      </button>
                    </div>
                  </section>
                ))}
                <TerminalSplitDividers
                  key={frontTerminalSessionId}
                  thickness={displaySettings.terminalDividerThickness}
                  root={displayedRoot}
                  onChange={(nextRoot, done) => {
                    layoutDragging.current = !done;
                    if (!done) {
                      setPreview({ base: frontLayout.root, root: nextRoot });
                      return;
                    }
                    setPreview(undefined);
                    setTerminalLayouts((current) => {
                      const latest = current[frontTerminalSessionId];
                      if (!latest || latest.root !== frontLayout.root || nextRoot === latest.root) return current;
                      return { ...current, [frontTerminalSessionId]: { ...latest, root: nextRoot } };
                    });
                  }}
                />
              </>
            );
          })()
        : null}
      {frontTerminalSessionId ? (
        <TerminalSessionDropLayer
          tabId={frontTerminalSessionId}
          layout={frontLayout}
          rects={rects}
          canDrop={canDropSessionOnPane}
          onDrop={dropSessionOnPane}
        />
      ) : null}
    </>
  );
}
