import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import type { MarkdownAppearance, MarkdownPopoutBridge, MarkdownPopoutState } from "../../../../shared/markdown-popout";
import { MarkdownDocumentView, type MarkdownFlush } from "../../markdown/MarkdownDocumentView";
import type { MarkdownDocumentClient } from "../../markdown/document-controller";
import { fromWindowTransfer, toWindowTransfer } from "../../markdown/transfer";
import { HoverTooltip } from "../../components/HoverTooltip";
import { MarkdownTransferBoundary } from "./MarkdownTransferBoundary";
import "./StandaloneMarkdownPopoutApp.css";

function documentClient(bridge: MarkdownPopoutBridge): MarkdownDocumentClient {
  // The controller uses a fresh local subscription id on every mount. The
  // bridge always addresses the single main-owned subscription for this window.
  let current: string | undefined;
  return {
    read: () => bridge.readDocument(),
    save: ({ content, expectedDiskVersion, forceOverwrite }) => bridge.saveDocument({ content, expectedDiskVersion, forceOverwrite }),
    asset: ({ src, allowRemote }) => bridge.readAsset({ src, allowRemote }),
    watchStart: request => { current = request.subscriberId; return bridge.watchStart(); },
    watchStop: async request => {
      if (current !== request.subscriberId) return;
      current = undefined;
      await bridge.watchStop();
    },
    onChange: listener => bridge.onEvent(event => {
      if (event.type === "markdown-doc-changed" && current) listener({ ...event, subscriberId: current });
    }),
  };
}

export function StandaloneMarkdownPopoutApp() {
  const bridge = window.moshiMarkdownPopout;
  const [state, setState] = useState<MarkdownPopoutState>();
  const [appearance, setAppearance] = useState<MarkdownAppearance>();
  const fail = useCallback(() => { void bridge?.ready({ restored: false }).catch(() => undefined); }, [bridge]);
  useEffect(() => {
    if (!bridge) return;
    let disposed = false;
    const remove = bridge.onEvent(event => {
      if (event.type === "appearance") setAppearance(event.appearance);
    });
    void bridge.getState().then(initial => {
      if (disposed) return;
      setState(initial);
      setAppearance(current => current ?? initial.appearance);
    }).catch(() => { if (!disposed) fail(); });
    return () => { disposed = true; remove(); };
  }, [bridge, fail]);
  useLayoutEffect(() => {
    if (!appearance) return;
    document.documentElement.dataset.theme = appearance.theme;
    document.documentElement.style.colorScheme = appearance.theme;
  }, [appearance]);
  if (!state || !appearance || !bridge) return null;
  return <MarkdownTransferBoundary onFailure={fail}>
    <DocumentWindow state={state} appearance={appearance} bridge={bridge} />
  </MarkdownTransferBoundary>;
}

function DocumentWindow({ state, appearance, bridge }: {
  state: MarkdownPopoutState; appearance: MarkdownAppearance; bridge: MarkdownPopoutBridge;
}) {
  const [client] = useState(() => documentClient(bridge));
  const [initial] = useState(() => fromWindowTransfer(state.transfer));
  const flush = useRef<MarkdownFlush | null>(null);
  const acknowledged = useRef(false);
  const returning = useRef<symbol | undefined>(undefined);
  const [pending, setPending] = useState(false);
  const [closeId, setCloseId] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const [target, setTarget] = useState<{ line: number; nonce: number }>();
  const en = state.language === "en";
  const register = useCallback((value: MarkdownFlush | null) => {
    flush.current = value;
    if (!value) return;
    // React StrictMode can tear down the first mount before the commit ends.
    queueMicrotask(() => {
      if (flush.current !== value || acknowledged.current) return;
      acknowledged.current = true;
      void bridge.ready({ restored: true }).catch(() => {
        setError(true);
        void bridge.ready({ restored: false }).catch(() => undefined);
      });
    });
  }, [bridge]);

  const cancel = useCallback(() => {
    returning.current = undefined;
    setPending(false);
    setError(true);
  }, []);
  const confirm = useCallback(async (requestId: string, close: boolean) => {
    try {
      await bridge.confirmClose({ requestId, close });
      setCloseId(undefined);
    } catch {
      // A failed clean-close confirmation must not leave the editor inert.
      setPending(false);
      setError(true);
    }
  }, [bridge]);
  useLayoutEffect(() => bridge.onEvent(event => {
    if (event.type === "markdown-popout-cancel") cancel();
    if (event.type === "target-line") setTarget(prev => ({ line: event.line, nonce: (prev?.nonce ?? 0) + 1 }));
    if (event.type !== "close-request") return;
    const current = flush.current;
    if (returning.current || !current || current.busy()) {
      void confirm(event.requestId, false);
      setError(true);
    } else if (current().dirty) {
      setCloseId(event.requestId);
    } else {
      setPending(true);
      void confirm(event.requestId, true);
    }
  }), [bridge, cancel, confirm]);

  const onReturn = () => {
    if (pending || returning.current || closeId) return;
    if (!flush.current || flush.current.busy()) return setError(true);
    const transfer = toWindowTransfer(flush.current());
    const request = returning.current = Symbol();
    setPending(true);
    setError(false);
    const failed = () => { if (returning.current === request) cancel(); };
    void bridge.returnToSidebar({ transfer }).then(success => { if (!success) failed(); }).catch(failed);
  };
  const saveAndClose = async () => {
    if (!closeId || !flush.current || saving) return;
    setSaving(true);
    try {
      const saved = await flush.current.save();
      await confirm(closeId, saved);
    } finally { setSaving(false); }
  };

  return <main className="standalone-markdown" data-platform={state.platform} data-skin={appearance.skin}
    data-theme={appearance.theme} style={appearance.palette as CSSProperties}>
    <HoverTooltip />
    {error && <button type="button" role="alert" className="md-window-error" onClick={() => setError(false)}>
      {en ? "Could not move or close the document. Your edits are here. Try again." : "无法移交或关闭文档，修改已保留，请重试。"}
    </button>}
    <MarkdownDocumentView hostId={state.hostId} filePath={state.filePath} client={client} initialTransfer={initial}
      targetLine={target?.line} targetNonce={target?.nonce} language={state.language} colorScheme={appearance.theme}
      onOpenExternal={url => bridge.openExternal(url)}
      onRegisterFlushState={register} transferring={pending || !!closeId} standalone={{ hostName: state.hostName, onReturn }} />
    {closeId && <div className="md-close-cover">
      <div role="alertdialog" aria-modal="true" aria-labelledby="md-close-title" className="md-close-prompt"
        onKeyDown={event => { if (event.key === "Escape" && !saving) void confirm(closeId, false); }}>
        <strong id="md-close-title">{en ? "Save changes before closing?" : "关闭前保存修改吗？"}</strong>
        <p>{state.filePath.split("/").pop()}</p>
        <div>
          <button type="button" disabled={saving} onClick={() => void confirm(closeId, true)}>{en ? "Discard" : "放弃修改"}</button>
          <button type="button" autoFocus disabled={saving} onClick={() => void confirm(closeId, false)}>{en ? "Cancel" : "取消"}</button>
          <button type="button" disabled={saving} onClick={() => void saveAndClose()}>{en ? "Save and Close" : "保存并关闭"}</button>
        </div>
      </div>
    </div>}
  </main>;
}
