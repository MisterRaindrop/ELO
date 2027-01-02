import React, { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ipcChannels } from "../../../../shared/contracts";
import type { RemoteDirectoryListing } from "../../../../shared/contracts";
import {
  surfaceWorkbenchChannels as ch,
  type CodePopoutPayload,
  type CodeSurfaceTransfer,
  type CodeTransferReceipt,
  type CodeSendToAgentRequest,
  type GitLabLogTarget,
  type SurfaceSnapEdge,
  type SurfaceWorkbenchEvent,
} from "../../../../shared/surface-workbench";
import { LazyCodeSurface } from "./LazyCodeSurface";
import { readRemoteDirectory } from "../read-remote-directory";
import type { MonacoCodeOpenTarget } from "./monaco/types";
import { HoverTooltip } from "../../components/HoverTooltip";
import "./RightSurfacePanel.css";

interface PopoutStateResponse {
  open: boolean;
  payload?: CodePopoutPayload;
}

const popoutCopy = {
  "zh-CN": {
    agentTarget: "目标 Agent 终端",
    dockBack: "返回侧边栏",
    dragHint: "拖向主窗口边缘可自动吸附停靠",
    snapTop: "松手停靠到主窗口顶部",
    snapBottom: "松手停靠到主窗口底部",
    snapLeft: "松手停靠到主窗口左侧",
    snapRight: "松手停靠到主窗口右侧",
    loading: "正在加载 Code 工作区…",
    unavailable: "独立窗口状态不可用，请关闭后从主窗口重新打开。",
  },
  en: {
    agentTarget: "Target Agent terminal",
    dockBack: "Return to Sidebar",
    dragHint: "Drag toward main window edge to snap & dock",
    snapTop: "Drop to dock to Main Window Top",
    snapBottom: "Drop to dock to Main Window Bottom",
    snapLeft: "Drop to dock to Main Window Left",
    snapRight: "Drop to dock to Main Window Right",
    loading: "Loading Code workspace…",
    unavailable: "Standalone window state unavailable. Close and reopen from the main window.",
  },
} as const;

function folderBaseName(workspacePath?: string): string {
  if (!workspacePath) return "Workspace";
  const trimmed = workspacePath.replace(/\/+$/u, "");
  if (!trimmed) return "/";
  return trimmed.split("/").pop() || trimmed;
}

export function StandaloneCodePopoutApp(): React.JSX.Element {
  const [payload, setPayload] = useState<CodePopoutPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [snapEdge, setSnapEdge] = useState<SurfaceSnapEdge | null>(null);
  const flushCodeDirtyRef = useRef<(() => Promise<CodeSurfaceTransfer>) | null>(null);
  const [docking, setDocking] = useState(false);
  const [dockFailed, setDockFailed] = useState(false);
  const dockingRef = useRef(false);

  const handleRegisterFlushCodeDirty = useCallback((flush: () => Promise<CodeSurfaceTransfer>): void => {
    flushCodeDirtyRef.current = flush;
  }, []);

  useEffect(() => {
    const bridge = window.moshi;
    if (!bridge) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    const channel = window.BroadcastChannel ? new BroadcastChannel(ch.codePopoutState) : null;
    if (channel) {
      channel.onmessage = ({ data }) => {
        if (data?.type !== "target-session") return;
        const { targetSessionName } = data;
        if (targetSessionName !== undefined && typeof targetSessionName !== "string") return;
        setPayload(current => current && current.targetSessionName !== targetSessionName
          ? { ...current, targetSessionName } : current);
      };
    }
    void bridge
      .invoke<PopoutStateResponse>(ch.codePopoutState)
      .then((res) => {
        if (cancelled) return;
        if (res?.payload) {
          setPayload(res.payload);
          channel?.postMessage({ type: "request-target" });
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      channel?.close();
    };
  }, []);

  const language = payload?.language ?? "zh-CN";
  const snapDockingEnabled = payload?.snapDockingEnabled === true;
  const colorScheme = payload?.colorScheme ?? "dark";
  const folderName = folderBaseName(payload?.workspacePath);
  const t = popoutCopy[language];

  useEffect(() => {
    document.documentElement.dataset.theme = colorScheme;
    document.documentElement.style.colorScheme = colorScheme;
  }, [colorScheme]);

  useEffect(() => {
    document.title = `Code · ${folderName}`;
  }, [folderName]);

  const openTarget = useMemo<MonacoCodeOpenTarget | null>(() => {
    if (!payload?.activeFilePath) return null;
    return {
      nonce: 1,
      path: payload.activeFilePath,
      line: payload.activeLine,
      mode: "source",
    };
  }, [payload?.activeFilePath, payload?.activeLine]);

  const handleReadRemoteDirectory = useCallback(
    async (path: string, signal?: AbortSignal): Promise<RemoteDirectoryListing> => {
      if (!payload?.hostId) {
        throw new Error("No active Host");
      }
      return readRemoteDirectory(payload.hostId, path, signal);
    },
    [payload?.hostId],
  );

  const sendToMain = useCallback(async (request: CodeSendToAgentRequest): Promise<void> => {
    const res = await window.moshi.invoke<{ ok: boolean; error?: string }>(ch.codeSendToAgent, {
      ...request,
      focusMain: false,
    });
    if (!res?.ok) {
      throw new Error(res?.error || "Failed to paste into Agent terminal");
    }
  }, []);

  const handleSendToSession = useCallback(
    (prompt: string, reviewReceiptId?: string) => sendToMain({ prompt, ...(reviewReceiptId ? { reviewReceiptId } : {}) }),
    [sendToMain],
  );
  const fillGitLabLog = useCallback(
    (prompt: string, gitLabLogTarget: GitLabLogTarget) => sendToMain({ prompt, gitLabLogTarget }),
    [sendToMain],
  );

  const handleOpenInVSCode = useCallback(
    async (remotePath: string): Promise<void> => {
      if (!payload?.hostId) {
        throw new Error("No active Host");
      }
      await window.moshi.invoke(ipcChannels.remoteVsCodeOpen, {
        hostId: payload.hostId,
        remotePath,
      });
    },
    [payload?.hostId],
  );

  const handleDockBack = useCallback((dockEdge = payload?.dockEdge ?? "right"): void => {
    if (dockingRef.current || !flushCodeDirtyRef.current) return;
    dockingRef.current = true;
    setDocking(true);
    setDockFailed(false);
    const prepare = flushCodeDirtyRef.current;
    void (async () => {
      try {
        const transfer = await prepare();
        const closed = await window.moshi.invoke<boolean>(ch.codePopoutDock, snapDockingEnabled
          ? { dockEdge, transfer } : { transfer });
        if (!closed) setDockFailed(true);
      } catch {
        setDockFailed(true);
      } finally {
        dockingRef.current = false;
        setDocking(false);
      }
    })();
  }, [payload?.dockEdge, snapDockingEnabled]);

  // Keep one IPC subscription while the initial payload and dock handler change.
  const handleSurfaceEvent = useEffectEvent((event: SurfaceWorkbenchEvent) => {
    if (snapDockingEnabled && event.type === "code-popout-snap-preview") setSnapEdge(event.edge);
    if (event.type === "code-popout-dock-request") handleDockBack(event.dockEdge);
  });
  useLayoutEffect(() => window.moshi?.onSurfaceWorkbench?.(event => handleSurfaceEvent(event)), []);

  const handleTransferResult = useCallback((receipt: CodeTransferReceipt) => {
    void window.moshi.invoke(ch.codePopoutReady, receipt).then(() => {
      setPayload(current => current?.transfer?.id === receipt.id ? { ...current, transfer: undefined } : current);
    }).catch(() => undefined);
  }, []);

  const handleOpenSettings = useCallback((page: "codeEditor" | "shortcuts"): void => {
    void window.moshi?.invoke(ch.codeOpenSettings, { page });
  }, []);

  const snapLabel = (edge: SurfaceSnapEdge): string => {
    switch (edge) {
      case "top":
        return t.snapTop;
      case "bottom":
        return t.snapBottom;
      case "left":
        return t.snapLeft;
      case "right":
        return t.snapRight;
    }
  };

  return (
    <div className={`standalone-code-popout${snapDockingEnabled && snapEdge ? " standalone-code-popout--snapping" : ""}`}>
      <HoverTooltip />
      <header className="standalone-code-popout__titlebar">
        <div className="standalone-code-popout__left">
          <span className="standalone-code-popout__title" title={payload?.workspacePath ?? folderName}>
            Code · {folderName}
          </span>
          {payload?.hostName ? (
            <span className="standalone-code-popout__host" title={payload.hostName}>{payload.hostName}</span>
          ) : null}
          {payload?.targetSessionName ? (
            <span className="standalone-code-popout__target" title={`${t.agentTarget} · ${payload.targetSessionName}`}>
              <span aria-hidden="true">→</span> {payload.targetSessionName}
            </span>
          ) : null}
        </div>
        <div className="standalone-code-popout__right">
          {snapDockingEnabled && (snapEdge ? (
            <span className="standalone-code-popout__snap-pill" role="status" aria-live="polite">
              {snapLabel(snapEdge)}
            </span>
          ) : (
            <span className="standalone-code-popout__hint">{t.dragHint}</span>
          ))}
          <button
            type="button"
            className="standalone-code-popout__dock-btn"
            disabled={docking || loading || !payload}
            onClick={() => handleDockBack()}
            title={t.dockBack}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <rect x="3" y="4" width="18" height="16" rx="2.5" />
              <line x1="14.5" y1="4" x2="14.5" y2="20" />
              <polyline points="9.5 9 12.5 12 9.5 15" />
              <line x1="6.5" y1="12" x2="12.5" y2="12" />
            </svg>
            <span>{t.dockBack}</span>
          </button>
        </div>
      </header>

      {dockFailed && <div role="alert">{language === "zh-CN" ? "返回侧边栏失败，更改仍在此窗口。" : "Could not return to the sidebar. Your edits are still here."}</div>}
      <main className="standalone-code-popout__body" inert={docking}>
        {loading ? (
          <div className="right-surface-placeholder">
            <div className="right-surface-spinner" />
            <p>{t.loading}</p>
          </div>
        ) : payload ? (
          <LazyCodeSurface
            transfer={payload.transfer}
            transferring={docking}
            autoSaveOnUnload
            onTransferResult={handleTransferResult}
            active={!docking}
            hostId={payload.hostId}
            hostName={payload.hostName}
            targetSessionName={payload.targetSessionName}
            gitLabPopout={{ source: payload.gitLabLogSource, fill: fillGitLabLog }}
            workspacePath={payload.workspacePath}
            language={language}
            colorScheme={colorScheme}
            openTarget={openTarget}
            onReadRemoteDirectory={handleReadRemoteDirectory}
            onSendToSession={handleSendToSession}
            onOpenInVSCode={handleOpenInVSCode}
            onOpenSettings={handleOpenSettings}
            onRegisterFlushDirty={handleRegisterFlushCodeDirty}
          />
        ) : (
          <div className="right-surface-placeholder">
            <p>{t.unavailable}</p>
          </div>
        )}
      </main>
    </div>
  );
}
