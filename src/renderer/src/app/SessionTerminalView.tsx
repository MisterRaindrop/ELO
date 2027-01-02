import { memo, useLayoutEffect, useRef, type RefObject } from "react";
import { ipcChannels, type OpenTerminalInput, type TerminalOpenReply } from "../../../shared/contracts";
import { TERMINAL_SCROLLBACK_MIN, validateTerminalApprovalAnswer } from "../terminal/terminal-keep-alive";
import { TerminalView } from "../terminal";
import type { ScrollIntent } from "../terminal/scroll-intent";
import type { TerminalWorkspacePaneProps } from "./TerminalWorkspacePane";
import { isTransientTerminalError, terminalRetryDelay } from "./terminal-reconnect";
import { terminalOpenFailureMessage } from "./workspace-helpers";

interface SessionTerminalViewProps
  extends Pick<
    TerminalWorkspacePaneProps,
    "colorScheme" | "displaySettings" | "language" | "subscribeData" | "subscribeExit" | "terminalSkinAppearance"
  > {
  sessionId: string;
  parked?: boolean;
  deliveryParked?: boolean;
  onTerminalApprovalWriter?: TerminalWorkspacePaneProps["onTerminalApprovalWriter"];
  hostId: string;
  hostName?: string;
  isRemoteHost?: boolean;
  connectionId: string | null;
  subscriptionGeneration?: number;
  recoveryActive: boolean;
  fileLinkCwd?: string;
  canSplit: boolean;
  reconnectPaused: boolean;
  retryRequest?: { sessionId: string };
  hasHistory: boolean;
  active: boolean;
  takeFocus: boolean;
  actions: RefObject<TerminalWorkspacePaneProps>;
}

// Visual inputs are per pane. Event handlers read the current workspace actions even
// when a background terminal has kept the same screen through several tab switches.
export const SessionTerminalView = memo(function SessionTerminalView({
  sessionId,
  hostId,
  hostName,
  isRemoteHost,
  connectionId,
  subscriptionGeneration,
  recoveryActive,
  fileLinkCwd,
  canSplit,
  reconnectPaused,
  retryRequest,
  hasHistory,
  active,
  takeFocus,
  actions,
  colorScheme,
  displaySettings,
  language,
  subscribeData,
  subscribeExit,
  terminalSkinAppearance,
  parked,
  deliveryParked,
  onTerminalApprovalWriter,
}: SessionTerminalViewProps) {
  // Retain just the reading anchor when the parking policy evicts the grid.
  const parkedScroll = useRef<{ connectionId: string; intent: ScrollIntent } | undefined>(undefined);
  // Remember the last grid sent for this connection across park/unpark so remounting
  // at the same pane geometry does not send a redundant PTY resize (SIGWINCH).
  const lastReportedGrid = useRef<{ connectionId: string; columns: number; rows: number } | undefined>(undefined);
  // TerminalView still measures the grid and initiates reconnect after an exit.
  // While an open is backing off, its periodic ready calls only refresh the grid.
  const retry = useRef<{
    grid?: [number, number];
    timer?: number;
    attempt: number;
    open?: (columns: number, rows: number) => void;
  }>({ attempt: 0 }).current;
  const cancelRetry = (): void => {
    window.clearTimeout(retry.timer);
    retry.timer = undefined;
    retry.attempt = 0;
  };
  const scheduleRetry = (): void => {
    if (!retry.open || retry.timer !== undefined) return;
    retry.timer = window.setTimeout(
      () => {
        retry.timer = undefined;
        if (retry.grid) retry.open?.(...retry.grid);
      },
      terminalRetryDelay(retry.attempt++),
    );
  };
  const openTerminal = (columns: number, rows: number): void => {
    retry.grid = [columns, rows];
    const {
      activityTracker,
      clearTerminalNotes,
      connectionGenerations,
      connectionIdsRef,
      hostTerminalChanges,
      invoke,
      openingSessions,
      pendingTerminalStartups,
      sessionCatalogRef,
      setConnectionIds,
      setEndedSessions,
      setTerminalErrors,
      terminalOwnerMounted,
      terminalSubscriptionGenerations,
    } = actions.current;
    if (
      reconnectPaused ||
      retry.timer !== undefined ||
      connectionIdsRef.current[sessionId] ||
      openingSessions.current.has(sessionId) ||
      hostTerminalChanges.current.has(hostId)
    )
      return;
    openingSessions.current.add(sessionId);
    activityTracker.connecting(sessionId);
    const openGeneration = connectionGenerations.current.get(sessionId) ?? 0;
    const payload: OpenTerminalInput = {
      hostId,
      sessionId,
      columns,
      rows,
      viewNonce: window.crypto.randomUUID(),
    };
    void invoke<TerminalOpenReply>(ipcChannels.terminalOpen, payload)
      .then((result) => {
        if (
          !terminalOwnerMounted.current ||
          (connectionGenerations.current.get(sessionId) ?? 0) !== openGeneration ||
          !sessionCatalogRef.current.some((candidate) => candidate.id === sessionId)
        ) {
          if ("connectionId" in result)
            void invoke(ipcChannels.terminalClose, { connectionId: result.connectionId }).catch(() => undefined);
          return;
        }
        if (result.status === "retry" || result.status === "ended") {
          activityTracker.disconnected(sessionId);
          if (result.status === "retry") {
            scheduleRetry();
            return;
          }
          clearTerminalNotes(sessionId);
          setEndedSessions((current) => new Set([...current, sessionId]));
          return;
        }
        if (result.generation !== undefined)
          terminalSubscriptionGenerations.current.set(result.connectionId, result.generation);
        lastReportedGrid.current = { connectionId: result.connectionId, columns, rows };
        setConnectionIds((current) => ({
          ...current,
          [sessionId]: result.connectionId,
        }));
        const startupCmd = pendingTerminalStartups.current.get(sessionId);
        if (startupCmd) {
          pendingTerminalStartups.current.delete(sessionId);
          window.setTimeout(() => {
            if (connectionIdsRef.current[sessionId] !== result.connectionId) return;
            window.moshi?.send(ipcChannels.terminalWrite, {
              connectionId: result.connectionId,
              data: startupCmd,
            });
          }, 250);
        }
        activityTracker.connected(sessionId);
        setTerminalErrors((current) => {
          if (!(sessionId in current)) return current;
          const next = { ...current };
          delete next[sessionId];
          return next;
        });
      })
      .catch((reason: unknown) => {
        if (
          !terminalOwnerMounted.current ||
          (connectionGenerations.current.get(sessionId) ?? 0) !== openGeneration ||
          !sessionCatalogRef.current.some((candidate) => candidate.id === sessionId)
        )
          return;
        activityTracker.disconnected(sessionId);
        const message = terminalOpenFailureMessage(reason, language);
        if (isTransientTerminalError(message)) scheduleRetry();
        setTerminalErrors((current) =>
          current[sessionId] === message ? current : { ...current, [sessionId]: message },
        );
      })
      .finally(() => openingSessions.current.delete(sessionId));
  };

  useLayoutEffect(() => {
    retry.open = reconnectPaused || connectionId ? undefined : openTerminal;
  });
  useLayoutEffect(() => {
    if (!connectionId || (lastReportedGrid.current && lastReportedGrid.current.connectionId !== connectionId)) {
      lastReportedGrid.current = undefined;
    }
  }, [connectionId]);
  useLayoutEffect(
    () => () => {
      retry.open = undefined;
      cancelRetry();
    },
    [sessionId, hostId, reconnectPaused, connectionId],
  );
  useLayoutEffect(() => {
    if (!retryRequest) return;
    cancelRetry();
    if (retry.grid) retry.open?.(...retry.grid);
  }, [retryRequest]);

  function writeInput(activeConnectionId: string, data: string, options?: { binary?: boolean }): boolean {
    if (actions.current.connectionIdsRef.current[sessionId] !== activeConnectionId) return false;
    if (!actions.current.takeoverGuard.allowInput(sessionId, data)) return false;
    actions.current.onTerminalInput(sessionId);
    actions.current.activityTracker.input(sessionId, data);
    window.moshi.send(ipcChannels.terminalWrite, {
      connectionId: activeConnectionId,
      data,
      ...(options?.binary ? { binary: true } : {}),
    });
    return true;
  }

  useLayoutEffect(() => {
    if (!onTerminalApprovalWriter || !connectionId || !takeFocus || parked || deliveryParked) return;
    let live = true;
    onTerminalApprovalWriter(sessionId, (request, text) => {
      const current =
        live && actions.current.connectionIdsRef.current[sessionId] === connectionId
          ? { terminalId: sessionId, runId: connectionId }
          : null;
      return validateTerminalApprovalAnswer(request, current, text, (data) => writeInput(connectionId, data), language);
    });
    return () => {
      live = false;
      onTerminalApprovalWriter(sessionId, null);
    };
  }, [actions, connectionId, deliveryParked, language, onTerminalApprovalWriter, parked, sessionId, takeFocus]);

  if (parked) return <div className="terminal-parked" aria-hidden="true" />;

  // New connections arrive after onReady. A connection already present at mount
  // belongs to a prior view, including views lost to an error boundary.
  return (
    <TerminalView
      restoreFromMirror="park-first"
      deliveryParked={deliveryParked ?? false}
      scrollback={Math.max(TERMINAL_SCROLLBACK_MIN, displaySettings.terminalScrollback ?? 0)}
      parkedScroll={parkedScroll}
      recoveryActive={recoveryActive}
      subscriptionGeneration={subscriptionGeneration}
      fileLinkHostId={hostId}
      fileLinkCwd={fileLinkCwd}
      fileLinkSessionId={sessionId}
      onOpenFile={(link) => {
        if (/\.(?:md|markdown|mdx)$/iu.test(link.absolutePath)) {
          actions.current.triggerSurfaceIntent({
            kind: "markdown",
            hostId,
            filePath: link.absolutePath,
            line: link.line,
          });
        } else if (/\.html?$/iu.test(link.absolutePath)) {
          actions.current.triggerSurfaceIntent({
            kind: "browser",
            hostId,
            filePath: link.absolutePath,
            line: link.line,
          });
        } else {
          actions.current.openFileAtLine(hostId, link.absolutePath, link.line, link.column);
        }
      }}
      onOpenWebLink={(url) => actions.current.triggerSurfaceIntent({ kind: "browser", hostId, url })}
      onSplitRight={canSplit ? () => void actions.current.splitTerminalPane("vertical", sessionId) : undefined}
      onSplitDown={canSplit ? () => void actions.current.splitTerminalPane("horizontal", sessionId) : undefined}
      pasteImageHostId={hostId}
      isRemoteHost={isRemoteHost}
      hostName={hostName}
      onBeforePasteImage={() => actions.current.takeoverGuard.allowInput(sessionId, "\x16")}
      reconnectPaused={reconnectPaused}
      historySource={hasHistory ? { hostId, sessionId } : undefined}
      onPasteCapability={(reader) => {
        if (reader) actions.current.terminalPasteCapabilities.current.set(sessionId, reader);
        else actions.current.terminalPasteCapabilities.current.delete(sessionId);
      }}
      onContextReader={(reader) => {
        if (reader) actions.current.terminalContextReaders.current.set(sessionId, reader);
        else actions.current.terminalContextReaders.current.delete(sessionId);
      }}
      connectionId={connectionId}
      onPageWheelProbe={
        hasHistory ? () => actions.current.invoke<boolean>(ipcChannels.tmuxPageWheel, { hostId, sessionId }) : undefined
      }
      active={active}
      takeFocus={takeFocus}
      colorScheme={colorScheme}
      terminalSettings={displaySettings}
      terminalTheme={displaySettings.terminalTheme}
      terminalThemeDark={displaySettings.terminalThemeDark}
      terminalThemeLight={displaySettings.terminalThemeLight}
      terminalUseSeparateLightTheme={displaySettings.terminalUseSeparateLightTheme}
      terminalCustomThemes={displaySettings.terminalCustomThemes}
      terminalColorOverrides={displaySettings.terminalColorOverrides}
      terminalColorOverridesLight={displaySettings.terminalColorOverridesLight}
      terminalFont={displaySettings.terminalFont}
      terminalFontFamily={displaySettings.terminalFontFamily}
      terminalFontSize={displaySettings.terminalFontSize}
      terminalGpu={displaySettings.terminalGpu}
      terminalLigatures={displaySettings.terminalLigatures}
      terminalInlineImages={displaySettings.terminalInlineImages}
      skinAppearance={terminalSkinAppearance}
      language={language}
      subscribeData={subscribeData}
      subscribeExit={subscribeExit}
      closeOnUnmount={false}
      onReady={openTerminal}
      onInput={writeInput}
      onResize={(activeConnectionId, columns, rows) => {
        retry.grid = [columns, rows];
        if (actions.current.connectionIdsRef.current[sessionId] !== activeConnectionId) return;
        const last = lastReportedGrid.current;
        if (last?.connectionId === activeConnectionId && last.columns === columns && last.rows === rows) return;
        lastReportedGrid.current = { connectionId: activeConnectionId, columns, rows };
        window.moshi.send(ipcChannels.terminalResize, {
          connectionId: activeConnectionId,
          columns,
          rows,
        });
      }}
      onExit={(exitedConnectionId) => {
        if (lastReportedGrid.current?.connectionId === exitedConnectionId) lastReportedGrid.current = undefined;
        actions.current.retireTerminalConnection(sessionId, exitedConnectionId);
      }}
    />
  );
});
