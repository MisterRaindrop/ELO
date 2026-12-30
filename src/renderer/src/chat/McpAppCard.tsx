import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ipcChannels, type Language } from "../../../shared/contracts";
import {
  buildSandboxedMcpAppHtml,
  MCP_APP_SANDBOX_ATTR,
  parseMcpAppBridgeMessage,
  requiresMcpAppApproval,
  type McpAppBridgeRequest,
  type McpAppBridgeResponse,
  type McpAppDescriptor,
} from "../../../shared/mcp-apps";
import "./mcp-app-card.css";

const DEFAULT_HEIGHT = 360;
const MIN_HEIGHT = 120;
const MAX_HEIGHT = 2000;
const NONCE_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
const NONCE_LENGTH = 16;

export type McpAppActionBridgeRequest = Exclude<McpAppBridgeRequest, { kind: "resize" }>;

export type McpAppHostResponseMessage = McpAppBridgeResponse & {
  type: "mcp-app:response";
};

export interface McpAppToolCallContext {
  serverName: string;
  toolName: string;
  args: Record<string, unknown>;
  isReadOnly: boolean;
}

export interface McpAppSaveFileRequest {
  filename: string;
  mimeType: string;
  sizeBytes: number;
}

export interface McpAppCardProps {
  descriptor: McpAppDescriptor;
  language?: Language;
  /** Optional explicit color theme; defaults to the live document theme. */
  theme?: "light" | "dark";
  /**
   * Optional host-verified list of read-only tools for this MCP server.
   * When provided, a tool must appear in BOTH `descriptor.declaredReadOnlyTools`
   * and `verifiedReadOnlyTools` to bypass inline approval.
   */
  verifiedReadOnlyTools?: readonly string[];
  /** Optional fetcher invoked when `descriptor.html` is empty. */
  onFetchHtml?: (descriptor: McpAppDescriptor) => Promise<string>;
  /** Invoked for approved or read-only `call-tool` bridge requests. */
  onCallTool?: (request: McpAppToolCallContext) => Promise<unknown> | unknown;
  /** Invoked after explicit user approval of a `post-message` bridge request. */
  onPostMessage?: (text: string) => Promise<unknown> | unknown;
  /** Invoked after explicit user approval of an `open-link` bridge request. */
  onOpenLink?: (url: string) => Promise<unknown> | unknown;
  /** Invoked after explicit user approval of a `save-file` bridge request. */
  onSaveFile?: (request: McpAppSaveFileRequest) => Promise<unknown> | unknown;
}

interface PendingApproval {
  queueKey: string;
  request: McpAppActionBridgeRequest;
  targetWindow: Window;
  nonce: string;
}

function generateMcpAppNonce(): string {
  const bytes = new Uint8Array(NONCE_LENGTH);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let index = 0; index < NONCE_LENGTH; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  let nonce = "";
  for (let index = 0; index < NONCE_LENGTH; index += 1) {
    nonce += NONCE_ALPHABET[bytes[index]! & 63]!;
  }
  return nonce;
}

function clampInitialHeight(height: number | undefined): number {
  if (typeof height !== "number" || !Number.isFinite(height)) return DEFAULT_HEIGHT;
  return Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, height));
}

function detectDocumentTheme(): "light" | "dark" {
  if (typeof document !== "undefined") {
    const root = document.documentElement;
    const body = document.body;
    const attr = (root?.getAttribute("data-theme") ?? body?.getAttribute("data-theme"))?.trim().toLowerCase();
    if (attr === "light") return "light";
    if (attr === "dark") return "dark";
    if (
      root?.classList.contains("light")
      || root?.classList.contains("theme-light")
      || body?.classList.contains("light")
      || body?.classList.contains("theme-light")
    ) {
      return "light";
    }
    if (
      root?.classList.contains("dark")
      || root?.classList.contains("theme-dark")
      || body?.classList.contains("dark")
      || body?.classList.contains("theme-dark")
    ) {
      return "dark";
    }
  }
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    if (window.matchMedia("(prefers-color-scheme: light)").matches) return "light";
    if (window.matchMedia("(prefers-color-scheme: dark)").matches) return "dark";
  }
  return "dark";
}

function useDocumentTheme(): "light" | "dark" {
  const [theme, setTheme] = useState<"light" | "dark">(detectDocumentTheme);

  useEffect(() => {
    const update = (): void => {
      setTheme(detectDocumentTheme());
    };
    update();

    let observer: MutationObserver | undefined;
    if (typeof MutationObserver !== "undefined" && typeof document !== "undefined") {
      observer = new MutationObserver(update);
      if (document.documentElement) {
        observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class"] });
      }
      if (document.body) {
        observer.observe(document.body, { attributes: true, attributeFilter: ["data-theme", "class"] });
      }
    }

    const mediaQuery = typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: light)")
      : undefined;
    mediaQuery?.addEventListener?.("change", update);

    return () => {
      observer?.disconnect();
      mediaQuery?.removeEventListener?.("change", update);
    };
  }, []);

  return theme;
}

function formatError(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  if (typeof error === "string" && error.trim()) return error;
  return "MCP app action failed";
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function postBridgeResponse(target: Window | null | undefined, response: McpAppBridgeResponse): void {
  if (!target || typeof target.postMessage !== "function") return;
  const payload: McpAppHostResponseMessage = {
    type: "mcp-app:response",
    ...response,
  };
  target.postMessage(payload, "*");
}

const copy = {
  en: {
    sandboxedBadge: "Sandboxed MCP App",
    reload: "Reload",
    fullscreen: "Fullscreen",
    close: "Close",
    approve: "Approve",
    deny: "Deny",
    approving: "Running…",
    loadingHtml: "Loading MCP app resource…",
    emptyHtml: "No MCP app HTML content available.",
    queueBadge: (count: number) => `${count} pending`,
    approvalTitle: {
      "call-tool": "Approve MCP Tool Call",
      "post-message": "Approve Chat Message",
      "open-link": "Approve External Link",
      "save-file": "Approve File Save",
    },
    serverLabel: "Server",
    toolLabel: "Tool",
    fileLabel: "File",
    typeLabel: "Type",
    sizeLabel: "Size",
    urlLabel: "URL",
    messageLabel: "Message",
    deniedError: "User denied MCP app request",
    reloadedError: "MCP app reloaded",
  },
  "zh-CN": {
    sandboxedBadge: "沙箱 MCP 应用",
    reload: "重新加载",
    fullscreen: "全屏",
    close: "关闭",
    approve: "批准",
    deny: "拒绝",
    approving: "执行中…",
    loadingHtml: "正在加载 MCP 应用资源…",
    emptyHtml: "暂无 MCP 应用 HTML 内容。",
    queueBadge: (count: number) => `待处理 ${count} 项`,
    approvalTitle: {
      "call-tool": "确认 MCP 工具调用",
      "post-message": "确认发送对话消息",
      "open-link": "确认打开外部链接",
      "save-file": "确认保存文件",
    },
    serverLabel: "服务器",
    toolLabel: "工具",
    fileLabel: "文件",
    typeLabel: "类型",
    sizeLabel: "大小",
    urlLabel: "链接",
    messageLabel: "消息",
    deniedError: "用户拒绝了 MCP 应用请求",
    reloadedError: "MCP 应用已重新加载",
  },
} as const;

export const McpAppCard = memo(function McpAppCard({
  descriptor: input,
  language = "en",
  theme: themeProp,
  verifiedReadOnlyTools,
  onFetchHtml,
  onCallTool,
  onPostMessage,
  onOpenLink,
  onSaveFile,
}: McpAppCardProps): React.JSX.Element {
  const t = copy[language] ?? copy.en;
  const documentTheme = useDocumentTheme();
  const theme = themeProp ?? documentTheme;
  // Parsing a closed fence again creates fresh objects, including its tool declarations.
  const descriptor = useMemo(() => input, [
    input.id, input.serverName, input.toolName, input.resourceUri, input.html,
    input.title, input.height, JSON.stringify(input.declaredReadOnlyTools),
  ]);

  const [nonce, setNonce] = useState<string>(() => generateMcpAppNonce());
  const [modalNonce, setModalNonce] = useState<string>(() => generateMcpAppNonce());
  const [reloadCount, setReloadCount] = useState(0);
  const [height, setHeight] = useState<number>(() => clampInitialHeight(descriptor.height));
  const [expanded, setExpanded] = useState(false);
  const [pendingApprovals, setPendingApprovals] = useState<PendingApproval[]>([]);
  const [executingApproval, setExecutingApproval] = useState(false);

  const [fetchedHtml, setFetchedHtml] = useState<string>("");
  const [fetchingHtml, setFetchingHtml] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);

  const iframeRef = useRef<HTMLIFrameElement>(null);
  const modalIframeRef = useRef<HTMLIFrameElement>(null);
  const expandButtonRef = useRef<HTMLButtonElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const approvalSeqRef = useRef(0);

  const displayTitle = descriptor.title.trim() || descriptor.toolName;
  const resolvedHtml = descriptor.html || fetchedHtml;

  const effectiveDescriptor = useMemo<McpAppDescriptor>(() => {
    if (!verifiedReadOnlyTools) return descriptor;
    const verifiedSet = new Set(verifiedReadOnlyTools);
    return {
      ...descriptor,
      declaredReadOnlyTools: descriptor.declaredReadOnlyTools.filter((tool) => verifiedSet.has(tool)),
    };
  }, [descriptor, verifiedReadOnlyTools]);

  useEffect(() => {
    setHeight(clampInitialHeight(descriptor.height));
  }, [descriptor.height, descriptor.id]);

  // Use the latest handler and metadata on reload without restarting an in-flight read
  // for every trailing Markdown token.
  const needsHtml = !descriptor.html && !!onFetchHtml;
  useEffect(() => {
    setFetchedHtml("");
    if (!needsHtml || !onFetchHtml) {
      setFetchingHtml(false);
      setFetchError(null);
      return;
    }
    let active = true;
    setFetchingHtml(true);
    setFetchError(null);
    void onFetchHtml(descriptor)
      .then((html) => {
        if (!active) return;
        setFetchedHtml(html);
      })
      .catch((error: unknown) => {
        if (!active) return;
        setFetchError(formatError(error));
      })
      .finally(() => {
        if (active) setFetchingHtml(false);
      });
    return () => {
      active = false;
    };
  }, [descriptor.resourceUri, descriptor.serverName, descriptor.toolName, needsHtml, reloadCount]);

  const srcDoc = useMemo(
    () => (resolvedHtml ? buildSandboxedMcpAppHtml(resolvedHtml, { theme, nonce }) : ""),
    [resolvedHtml, theme, nonce],
  );

  const modalSrcDoc = useMemo(
    () => (expanded && resolvedHtml ? buildSandboxedMcpAppHtml(resolvedHtml, { theme, nonce: modalNonce }) : ""),
    [expanded, resolvedHtml, theme, modalNonce],
  );

  const executeBridgeAction = useCallback(
    async (
      request: McpAppActionBridgeRequest,
      targetWindow: Window,
      responseNonce: string,
    ): Promise<void> => {
      try {
        let result: unknown;
        switch (request.kind) {
          case "call-tool": {
            if (!onCallTool) {
              postBridgeResponse(targetWindow, {
                kind: "response",
                id: request.id,
                nonce: responseNonce,
                ok: false,
                error: "Tool handler unavailable",
              });
              return;
            }
            result = await onCallTool({
              serverName: descriptor.serverName,
              toolName: request.toolName,
              args: request.args,
              isReadOnly: request.isReadOnly,
            });
            break;
          }
          case "post-message": {
            if (!onPostMessage) {
              postBridgeResponse(targetWindow, {
                kind: "response",
                id: request.id,
                nonce: responseNonce,
                ok: false,
                error: "Message handler unavailable",
              });
              return;
            }
            result = await onPostMessage(request.text);
            break;
          }
          case "open-link": {
            if (onOpenLink) {
              result = await onOpenLink(request.url);
            } else if (typeof window !== "undefined" && window.moshi?.invoke) {
              result = await window.moshi.invoke(ipcChannels.externalOpen, { url: request.url });
            } else {
              postBridgeResponse(targetWindow, {
                kind: "response",
                id: request.id,
                nonce: responseNonce,
                ok: false,
                error: "Link handler unavailable",
              });
              return;
            }
            break;
          }
          case "save-file": {
            if (!onSaveFile) {
              postBridgeResponse(targetWindow, {
                kind: "response",
                id: request.id,
                nonce: responseNonce,
                ok: false,
                error: "File save handler unavailable",
              });
              return;
            }
            result = await onSaveFile({
              filename: request.filename,
              mimeType: request.mimeType,
              sizeBytes: request.sizeBytes,
            });
            break;
          }
        }
        postBridgeResponse(targetWindow, {
          kind: "response",
          id: request.id,
          nonce: responseNonce,
          ok: true,
          result,
        });
      } catch (error) {
        postBridgeResponse(targetWindow, {
          kind: "response",
          id: request.id,
          nonce: responseNonce,
          ok: false,
          error: formatError(error),
        });
      }
    },
    [descriptor.serverName, onCallTool, onPostMessage, onOpenLink, onSaveFile],
  );

  // CRITICAL SECURITY: Validate event.source against the exact sandboxed iframe
  // contentWindow AND verify the per-instance nonce via parseMcpAppBridgeMessage.
  useEffect(() => {
    const handleMessage = (event: MessageEvent): void => {
      const inlineSource = iframeRef.current?.contentWindow ?? null;
      const modalSource = expanded ? (modalIframeRef.current?.contentWindow ?? null) : null;

      let activeSource: Window | null = null;
      let activeNonce: string | null = null;
      if (inlineSource && event.source === inlineSource) {
        activeSource = inlineSource;
        activeNonce = nonce;
      } else if (modalSource && event.source === modalSource) {
        activeSource = modalSource;
        activeNonce = modalNonce;
      }
      if (!activeSource || !activeNonce) return;

      const parsed = parseMcpAppBridgeMessage(event.data, activeNonce, effectiveDescriptor);
      if (!parsed) return;

      if (parsed.kind === "resize") {
        if (activeSource === inlineSource) {
          setHeight(parsed.height);
        }
        return;
      }

      if (!requiresMcpAppApproval(parsed)) {
        void executeBridgeAction(parsed, activeSource, activeNonce);
        return;
      }

      approvalSeqRef.current += 1;
      const queueKey = `${activeNonce}:${parsed.id}:${approvalSeqRef.current}`;
      setPendingApprovals((prev) => [
        ...prev,
        {
          queueKey,
          request: parsed,
          targetWindow: activeSource,
          nonce: activeNonce,
        },
      ]);
    };

    window.addEventListener("message", handleMessage);
    return () => {
      window.removeEventListener("message", handleMessage);
    };
  }, [nonce, modalNonce, expanded, effectiveDescriptor, executeBridgeAction]);

  const handleReload = useCallback((): void => {
    setPendingApprovals((prev) => {
      for (const item of prev) {
        postBridgeResponse(item.targetWindow, {
          kind: "response",
          id: item.request.id,
          nonce: item.nonce,
          ok: false,
          error: t.reloadedError,
        });
      }
      return [];
    });
    setNonce(generateMcpAppNonce());
    setModalNonce(generateMcpAppNonce());
    setReloadCount((count) => count + 1);
  }, [t.reloadedError]);

  const closeModal = useCallback((): void => {
    setExpanded(false);
    expandButtonRef.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (!expanded) return;
    closeButtonRef.current?.focus({ preventScroll: true });
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeModal();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [expanded, closeModal]);

  const currentApproval = pendingApprovals[0] ?? null;

  const handleApproveCurrent = useCallback(async (): Promise<void> => {
    if (!currentApproval || executingApproval) return;
    setExecutingApproval(true);
    try {
      await executeBridgeAction(
        currentApproval.request,
        currentApproval.targetWindow,
        currentApproval.nonce,
      );
    } finally {
      setPendingApprovals((prev) => prev.filter((item) => item.queueKey !== currentApproval.queueKey));
      setExecutingApproval(false);
    }
  }, [currentApproval, executingApproval, executeBridgeAction]);

  const handleDenyCurrent = useCallback((): void => {
    if (!currentApproval || executingApproval) return;
    postBridgeResponse(currentApproval.targetWindow, {
      kind: "response",
      id: currentApproval.request.id,
      nonce: currentApproval.nonce,
      ok: false,
      error: t.deniedError,
    });
    setPendingApprovals((prev) => prev.filter((item) => item.queueKey !== currentApproval.queueKey));
  }, [currentApproval, executingApproval, t.deniedError]);

  const renderApprovalBanner = (): React.JSX.Element | null => {
    if (!currentApproval) return null;
    const { request } = currentApproval;
    return (
      <div className="mcp-app-card__approval" role="alertdialog" aria-label={t.approvalTitle[request.kind]}>
        <div className="mcp-app-card__approval-head">
          <span className="mcp-app-card__approval-title">
            <span aria-hidden="true">⚠</span>
            <span>{t.approvalTitle[request.kind]}</span>
          </span>
          {pendingApprovals.length > 1 ? (
            <span className="mcp-app-card__approval-queue">{t.queueBadge(pendingApprovals.length)}</span>
          ) : null}
        </div>

        {request.kind === "call-tool" ? (
          <>
            <div className="mcp-app-card__approval-meta">
              <span>{t.serverLabel}:</span>
              <code className="mcp-app-card__approval-code">{descriptor.serverName}</code>
              <span>{t.toolLabel}:</span>
              <code className="mcp-app-card__approval-code">{request.toolName}</code>
            </div>
            <pre className="mcp-app-card__approval-pre">{JSON.stringify(request.args, null, 2)}</pre>
          </>
        ) : null}

        {request.kind === "post-message" ? (
          <>
            <div className="mcp-app-card__approval-meta">
              <span>{t.messageLabel}:</span>
            </div>
            <pre className="mcp-app-card__approval-pre">{request.text}</pre>
          </>
        ) : null}

        {request.kind === "open-link" ? (
          <div className="mcp-app-card__approval-meta">
            <span>{t.urlLabel}:</span>
            <code className="mcp-app-card__approval-code">{request.url}</code>
          </div>
        ) : null}

        {request.kind === "save-file" ? (
          <div className="mcp-app-card__approval-meta">
            <span>{t.fileLabel}:</span>
            <code className="mcp-app-card__approval-code">{request.filename}</code>
            <span>{t.typeLabel}:</span>
            <code className="mcp-app-card__approval-code">{request.mimeType}</code>
            <span>{t.sizeLabel}:</span>
            <code className="mcp-app-card__approval-code">{formatByteSize(request.sizeBytes)}</code>
          </div>
        ) : null}

        <div className="mcp-app-card__approval-actions">
          <button
            type="button"
            className="mcp-app-card__approval-btn mcp-app-card__approval-btn--deny"
            disabled={executingApproval}
            onClick={handleDenyCurrent}
          >
            {t.deny}
          </button>
          <button
            type="button"
            className="mcp-app-card__approval-btn mcp-app-card__approval-btn--approve"
            disabled={executingApproval}
            onClick={() => void handleApproveCurrent()}
          >
            {executingApproval ? t.approving : t.approve}
          </button>
        </div>
      </div>
    );
  };

  const sandboxBadge = (
    <span className="mcp-app-card__sandbox-badge">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M12 3l7 3v5c0 4.5-3 8.4-7 10-4-1.6-7-5.5-7-10V6l7-3z" />
      </svg>
      <span>{t.sandboxedBadge}</span>
    </span>
  );

  const modalElement = expanded ? (
    <div
      className="mcp-app-modal__backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) closeModal();
      }}
    >
      <div
        className="mcp-app-modal"
        role="dialog"
        aria-modal="true"
        aria-label={displayTitle}
      >
        <div className="mcp-app-modal__header">
          <div className="mcp-app-card__title-group">
            <span className="mcp-app-card__server-badge">{descriptor.serverName}</span>
            <h2 className="mcp-app-modal__title">{displayTitle}</h2>
            {sandboxBadge}
          </div>
          <div className="mcp-app-card__actions">
            <button
              type="button"
              className="mcp-app-card__action"
              onClick={handleReload}
            >
              {t.reload}
            </button>
            <button
              ref={closeButtonRef}
              type="button"
              className="mcp-app-modal__close"
              onClick={closeModal}
            >
              {t.close}
            </button>
          </div>
        </div>
        {renderApprovalBanner()}
        <div className="mcp-app-modal__body">
          {modalSrcDoc ? (
            <iframe
              key={`modal-${reloadCount}-${modalNonce}`}
              ref={modalIframeRef}
              className="mcp-app-modal__frame"
              title={displayTitle}
              sandbox={MCP_APP_SANDBOX_ATTR}
              srcDoc={modalSrcDoc}
              referrerPolicy="no-referrer"
            />
          ) : (
            <div className="mcp-app-card__placeholder">{t.emptyHtml}</div>
          )}
        </div>
      </div>
    </div>
  ) : null;

  return (
    <section
      className="mcp-app-card"
      aria-label={displayTitle}
      data-mcp-app-id={descriptor.id}
      data-mcp-server={descriptor.serverName}
    >
      <header className="mcp-app-card__header">
        <div className="mcp-app-card__title-group">
          <span className="mcp-app-card__server-badge">{descriptor.serverName}</span>
          <span className="mcp-app-card__title">{displayTitle}</span>
          {sandboxBadge}
        </div>
        <div className="mcp-app-card__actions">
          <button
            type="button"
            className="mcp-app-card__action"
            onClick={handleReload}
          >
            {t.reload}
          </button>
          <button
            ref={expandButtonRef}
            type="button"
            className="mcp-app-card__action"
            onClick={() => setExpanded(true)}
          >
            {t.fullscreen}
          </button>
        </div>
      </header>

      {!expanded ? renderApprovalBanner() : null}

      <div className="mcp-app-card__body">
        {fetchingHtml ? (
          <div className="mcp-app-card__placeholder">{t.loadingHtml}</div>
        ) : fetchError ? (
          <div className="mcp-app-card__placeholder mcp-app-card__placeholder--error" role="alert">
            {fetchError}
          </div>
        ) : srcDoc ? (
          <iframe
            key={`inline-${reloadCount}-${nonce}`}
            ref={iframeRef}
            className="mcp-app-card__frame"
            title={displayTitle}
            sandbox={MCP_APP_SANDBOX_ATTR}
            srcDoc={srcDoc}
            referrerPolicy="no-referrer"
            style={{ height: `${height}px` }}
          />
        ) : (
          <div className="mcp-app-card__placeholder">{t.emptyHtml}</div>
        )}
      </div>

      {modalElement
        ? (typeof document !== "undefined" && document.body ? createPortal(modalElement, document.body) : modalElement)
        : null}
    </section>
  );
});
