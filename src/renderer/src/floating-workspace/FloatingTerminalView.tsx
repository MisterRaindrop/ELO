// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { FLOATING_LOCAL_HOST_ID } from "../../../shared/floating-workspace";
import type { ResolvedFileLink } from "../terminal/FileLinkProvider";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Language, TerminalChunk } from "../../../shared/contracts";
import { floatingWorkspaceChannels as ch } from "../../../shared/settings/floating-workspace-channels";
import { TerminalView } from "../terminal/TerminalView";
import type { ColorScheme, DisplaySettings } from "../display-settings";
import { invokeFloating } from "./client";
import { floatingCopy } from "./copy";

export function FloatingTerminalView({ id, active, focused, language, settings, colorScheme, onOpenFile, onOpenWebLink }: { id: string; active: boolean; focused: boolean; language: Language; settings?: DisplaySettings; colorScheme?: ColorScheme; onOpenFile?: (link: ResolvedFileLink) => void; onOpenWebLink?: (url: string) => void }): React.JSX.Element {
  const [connectionId, setConnectionId] = useState<string | null>(null); const [error, setError] = useState(false); const [ended, setEnded] = useState(false);
  const [cwd, setCwd] = useState<string>();
  const connection = useRef<string | null>(null); const opening = useRef(false); const alive = useRef(true); const t = floatingCopy[language];
  useEffect(() => { alive.current = true; return () => { alive.current = false; if (connection.current) void invokeFloating(ch.terminalDetach, { connectionId: connection.current }).catch(() => undefined); }; }, [id]);
  const open = useCallback((columns = 80, rows = 24): void => {
    if (opening.current || connection.current) return;
    opening.current = true; setError(false); setEnded(false);
    void invokeFloating<{ connectionId: string; cwd?: string }>(ch.terminalOpen, { id, columns, rows }).then(async (result) => {
      if (!alive.current) { await invokeFloating(ch.terminalDetach, result).catch(() => undefined); return; }
      connection.current = result.connectionId; setConnectionId(result.connectionId); setCwd(result.cwd);
    }).catch(() => { if (alive.current) setError(true); }).finally(() => { opening.current = false; });
  }, [id]);
  // The child must have committed its connection id before main releases the buffered screen.
  useEffect(() => { if (connectionId) void invokeFloating(ch.terminalReady, { connectionId }).catch(() => setError(true)); }, [connectionId]);
  const subscribeData = useCallback((listener: (chunk: TerminalChunk) => void) => window.moshi.onFloatingWorkspace?.((event) => { if (event.type === "terminal-data") listener(event); }) ?? (() => undefined), []);
  const subscribeExit = useCallback((listener: (id: string) => void) => window.moshi.onFloatingWorkspace?.((event) => { if (event.type === "terminal-exit") listener(event.connectionId); }) ?? (() => undefined), []);
  return <div className="floating-terminal">
    <TerminalView fileLinkHostId={FLOATING_LOCAL_HOST_ID} fileLinkCwd={cwd} fileLinkSessionId={id} onOpenFile={onOpenFile} onOpenWebLink={onOpenWebLink} connectionId={connectionId} active={active} takeFocus={active && focused} closeOnUnmount={false} reconnectPaused={ended}
      subscribeData={subscribeData} subscribeExit={subscribeExit} onReady={open}
      onInput={(id, data, options) => { void invokeFloating(ch.terminalWrite, { connectionId: id, data, binary: options?.binary }).catch(() => setError(true)); }}
      onResize={(id, columns, rows) => { void invokeFloating(ch.terminalResize, { connectionId: id, columns, rows }).catch(() => undefined); }}
      onExit={() => { connection.current = null; setConnectionId(null); setEnded(true); }}
      terminalSettings={settings} colorScheme={colorScheme} language={language} terminalTheme={settings?.terminalTheme} terminalFont={settings?.terminalFont} terminalFontSize={settings?.terminalFontSize} terminalGpu={settings?.terminalGpu} terminalLigatures={settings?.terminalLigatures} terminalInlineImages={settings?.terminalInlineImages}
    />
    {(error || ended) && <div className="floating-terminal__notice" role="status"><span>{ended ? t.terminalEnded : t.error}</span><button type="button" onClick={() => open()}>{t.reconnect}</button></div>}
  </div>;
}
