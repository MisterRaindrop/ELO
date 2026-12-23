import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Language } from "../../../shared/contracts";
import { mobileSettingsChannels, type MobileSettingsStatus } from "../../../shared/mobile-settings";

export interface GuestAttachmentMeta {
  name: string;
  sizeBytes: number;
  mimeType?: string;
}

export type GuestMessageStatus = "pending" | "approved" | "dismissed";

export interface PendingGuestMessage {
  id: string;
  linkId: string;
  threadId: string;
  authorName?: string;
  text: string;
  attachments: GuestAttachmentMeta[];
  receivedAt: number;
  status: GuestMessageStatus;
}

export interface CreatedGuestLink {
  id: string;
  token: string;
  sharePath: string;
  expiresAt: number;
}

export interface ActiveGuestLink {
  id: string;
  threadId: string;
  createdAt: number;
  expiresAt: number;
  revoked: boolean;
  viewerConnected: boolean;
  pendingMessages: PendingGuestMessage[];
}

export interface GuestLinkTransport {
  createLink(threadId: string): Promise<CreatedGuestLink>;
  listLinks(): Promise<ActiveGuestLink[]>;
  revokeLink(id: string): Promise<void>;
  approveMessage(messageId: string): Promise<PendingGuestMessage>;
  dismissMessage(messageId: string): Promise<PendingGuestMessage>;
}

export interface GuestGatewayConfig {
  baseUrl: string;
  token?: string;
}

interface EloGatewayWindow {
  __ELO_MOBILE_GATEWAY__?: { baseUrl?: string; token?: string };
  electronAPI?: {
    invoke?: <T = unknown>(channel: string, payload?: unknown) => Promise<T>;
  };
}

function resolveMobileStatusInvoke(): (<T = unknown>(channel: string, payload?: unknown) => Promise<T>) | undefined {
  if (typeof window === "undefined") return undefined;
  if (typeof window.moshi?.invoke === "function") {
    return (channel, payload) => window.moshi.invoke(channel, payload);
  }
  const electronApi = (window as unknown as EloGatewayWindow).electronAPI;
  if (typeof electronApi?.invoke === "function") {
    return (channel, payload) => electronApi.invoke!(channel, payload);
  }
  return undefined;
}

export function resolveConfiguredGuestGateway(): GuestGatewayConfig | null {
  if (typeof window === "undefined") return null;
  const injected = (window as unknown as EloGatewayWindow).__ELO_MOBILE_GATEWAY__;
  if (injected?.baseUrl) {
    return { baseUrl: injected.baseUrl.replace(/\/+$/u, ""), token: injected.token };
  }
  try {
    const rawSession = window.localStorage?.getItem("elo-web-remote:session");
    if (rawSession) {
      const parsed = JSON.parse(rawSession) as { serverUrl?: string; token?: string };
      if (typeof parsed.serverUrl === "string" && parsed.serverUrl.trim()) {
        return {
          baseUrl: parsed.serverUrl.trim().replace(/\/+$/u, ""),
          token: typeof parsed.token === "string" ? parsed.token : undefined,
        };
      }
    }
    const baseUrl = window.localStorage?.getItem("elo-mobile:gateway-url")?.trim();
    if (baseUrl) {
      const token = window.localStorage?.getItem("elo-mobile:gateway-token")?.trim() || undefined;
      return { baseUrl: baseUrl.replace(/\/+$/u, ""), token };
    }
  } catch {
    // Ignore storage access errors in restricted contexts.
  }
  return null;
}

export async function discoverGuestGateway(): Promise<GuestGatewayConfig | null> {
  const configured = resolveConfiguredGuestGateway();
  if (configured) return configured;
  const invoke = resolveMobileStatusInvoke();
  if (!invoke) return null;
  try {
    const status = await invoke<MobileSettingsStatus | null | undefined>(mobileSettingsChannels.status);
    if (!status || typeof status !== "object") return null;
    const directUrl = typeof status.url === "string" ? status.url.trim() : "";
    if (directUrl && (status.running || status.enabled)) {
      return { baseUrl: directUrl.replace(/\/+$/u, "") };
    }
    const relayUrl = typeof status.relay?.url === "string" ? status.relay.url.trim() : "";
    if (relayUrl && status.relay?.enabled) {
      return { baseUrl: relayUrl.replace(/\/+$/u, "") };
    }
    if (directUrl) {
      return { baseUrl: directUrl.replace(/\/+$/u, "") };
    }
  } catch {
    // Best-effort discovery: ignore unavailable IPC channel or host errors.
  }
  return null;
}

async function parseErrorMessage(response: Response, fallback: string): Promise<string> {
  try {
    const body = (await response.json()) as { error?: string };
    if (typeof body.error === "string" && body.error.trim().length > 0) {
      return body.error;
    }
  } catch {
    // Non-JSON error body
  }
  return `${fallback} (${response.status})`;
}

export function createHttpGuestLinkTransport(options: {
  baseUrl: string;
  token?: string;
  fetchImpl?: typeof fetch;
}): GuestLinkTransport {
  const baseUrl = options.baseUrl.replace(/\/+$/u, "");
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  const request = async <T,>(path: string, init: RequestInit = {}): Promise<T> => {
    const headers: Record<string, string> = {
      Accept: "application/json",
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
      ...(init.headers as Record<string, string> | undefined),
    };
    const response = await fetchFn(`${baseUrl}${path}`, { ...init, headers });
    if (!response.ok) {
      throw new Error(await parseErrorMessage(response, "Guest link request failed"));
    }
    if (response.status === 204) {
      return undefined as T;
    }
    return (await response.json()) as T;
  };

  return {
    createLink(threadId: string): Promise<CreatedGuestLink> {
      return request<CreatedGuestLink>("/v1/guest/links", {
        method: "POST",
        body: JSON.stringify({ threadId }),
      });
    },
    listLinks(): Promise<ActiveGuestLink[]> {
      return request<ActiveGuestLink[]>("/v1/guest/links", { method: "GET" });
    },
    async revokeLink(id: string): Promise<void> {
      await request<void>(`/v1/guest/links/${encodeURIComponent(id)}`, { method: "DELETE" });
    },
    approveMessage(messageId: string): Promise<PendingGuestMessage> {
      return request<PendingGuestMessage>(`/v1/guest/messages/${encodeURIComponent(messageId)}/approve`, {
        method: "POST",
      });
    },
    dismissMessage(messageId: string): Promise<PendingGuestMessage> {
      return request<PendingGuestMessage>(`/v1/guest/messages/${encodeURIComponent(messageId)}/dismiss`, {
        method: "POST",
      });
    },
  };
}

export function createDefaultGuestLinkTransport(): GuestLinkTransport {
  const resolveOrThrow = async (): Promise<GuestLinkTransport> => {
    const config = await discoverGuestGateway();
    if (!config) {
      throw new Error("Mobile/Remote gateway is not configured. Pair or start the ELO gateway to share guest links.");
    }
    return createHttpGuestLinkTransport(config);
  };

  return {
    async createLink(threadId) {
      return (await resolveOrThrow()).createLink(threadId);
    },
    async listLinks() {
      const config = await discoverGuestGateway();
      if (!config) return [];
      return createHttpGuestLinkTransport(config).listLinks();
    },
    async revokeLink(id) {
      return (await resolveOrThrow()).revokeLink(id);
    },
    async approveMessage(messageId) {
      return (await resolveOrThrow()).approveMessage(messageId);
    },
    async dismissMessage(messageId) {
      return (await resolveOrThrow()).dismissMessage(messageId);
    },
  };
}

export function formatGuestExpiryCountdown(expiresAt: number, now: number, language: Language): string {
  const remainingMs = expiresAt - now;
  if (remainingMs <= 0) {
    return language === "zh-CN" ? "已过期" : "Expired";
  }
  const totalMinutes = Math.floor(remainingMs / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 0) {
    return language === "zh-CN"
      ? `剩余 ${hours} 小时 ${minutes} 分钟`
      : `${hours}h ${minutes}m remaining`;
  }
  if (minutes > 0) {
    return language === "zh-CN" ? `剩余 ${minutes} 分钟` : `${minutes}m remaining`;
  }
  return language === "zh-CN" ? "不足 1 分钟" : "< 1m remaining";
}

export function buildGuestShareUrl(sharePath: string, shareBaseUrl?: string): string {
  const normalizedPath = sharePath.startsWith("/") ? sharePath : `/${sharePath}`;
  if (shareBaseUrl && shareBaseUrl.trim().length > 0) {
    return `${shareBaseUrl.trim().replace(/\/+$/u, "")}${normalizedPath}`;
  }
  const configured = resolveConfiguredGuestGateway();
  if (configured?.baseUrl) {
    return `${configured.baseUrl}${normalizedPath}`;
  }
  return normalizedPath;
}

const copy = {
  "zh-CN": {
    title: "分享访客链接",
    subtitle: "创建一个 24 小时有效的只读链接，邀请协作者查看当前对话。",
    close: "关闭",
    loading: "正在检查当前分享状态…",
    createBtn: "创建 24 小时访客链接",
    creating: "正在创建…",
    rotateBtn: "重新生成链接",
    revokeBtn: "撤销链接",
    revoking: "正在撤销…",
    copyBtn: "复制链接",
    copied: "已复制",
    shareUrlLabel: "访客访问链接",
    statusActive: "链接生效中",
    viewerConnected: "访客在线",
    viewerIdle: "等待访客加入",
    expiresAtLabel: (time: string) => `到期时间：${time}`,
    existingLinkNote: "该对话已有生效中的访客链接（出于安全原因，原始令牌仅在创建时显示一次）。如需复制完整地址，可重新生成链接，旧链接将自动失效。",
    pendingCount: (n: number) => `${n} 条待审核访客消息`,
    revokedNotice: "访客链接已撤销，外部访问立即失效。",
    privacyTitle: "隐私与安全保障",
    privacyItems: [
      "仅展示当前对话的实时只读文字记录，不包含其他会话。",
      "代码 Diff、本地文件树、工具详情与凭据会自动剥离。",
      "访客提交的任何消息都必须经你明确批准后才会发送。",
    ],
    copyFailed: "无法复制到剪贴板，请手动复制链接。",
  },
  en: {
    title: "Share Guest Link",
    subtitle: "Create a 24-hour read-only link so collaborators can follow this thread live.",
    close: "Close",
    loading: "Checking active guest link…",
    createBtn: "Create 24h Guest Link",
    creating: "Creating…",
    rotateBtn: "Rotate Link",
    revokeBtn: "Revoke Link",
    revoking: "Revoking…",
    copyBtn: "Copy Link",
    copied: "Copied",
    shareUrlLabel: "Guest share URL",
    statusActive: "Active link",
    viewerConnected: "Viewer connected",
    viewerIdle: "No viewer connected",
    expiresAtLabel: (time: string) => `Expires at ${time}`,
    existingLinkNote: "An active guest link already exists for this thread. Raw tokens are only shown once on creation — rotate to generate a new copyable URL (this revokes the previous link).",
    pendingCount: (n: number) => `${n} pending guest message${n === 1 ? "" : "s"}`,
    revokedNotice: "Guest link revoked. External access has ended immediately.",
    privacyTitle: "Privacy & Safety Guarantees",
    privacyItems: [
      "Read-only live transcript of this conversation only.",
      "Diffs, local files, tool outputs, and credentials are stripped automatically.",
      "Guest messages always require owner approval before sending.",
    ],
    copyFailed: "Could not copy automatically. Please copy the link manually.",
  },
} as const;

export interface GuestShareModalProps {
  open: boolean;
  threadId: string;
  language: Language;
  transport?: GuestLinkTransport;
  shareBaseUrl?: string;
  initialLink?: CreatedGuestLink | null;
  onClose(): void;
  onLinkCreated?(link: CreatedGuestLink): void;
  onLinkRevoked?(linkId: string): void;
  onPendingMessagesChange?(messages: PendingGuestMessage[]): void;
}

export function GuestShareModal({
  open,
  threadId,
  language,
  transport,
  shareBaseUrl,
  initialLink = null,
  onClose,
  onLinkCreated,
  onLinkRevoked,
  onPendingMessagesChange,
}: GuestShareModalProps): React.JSX.Element | null {
  const t = copy[language] ?? copy.en;
  const activeTransport = useMemo(
    () => transport ?? createDefaultGuestLinkTransport(),
    [transport],
  );

  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [revoking, setRevoking] = useState(false);
  const [activeLink, setActiveLink] = useState<ActiveGuestLink | null>(null);
  const [createdLink, setCreatedLink] = useState<CreatedGuestLink | null>(initialLink);
  const [copied, setCopied] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const [discoveredBaseUrl, setDiscoveredBaseUrl] = useState<string | undefined>(undefined);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    if (!open || shareBaseUrl) return;
    let cancelled = false;
    void discoverGuestGateway().then((config) => {
      if (!cancelled && config?.baseUrl) {
        setDiscoveredBaseUrl(config.baseUrl);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [open, shareBaseUrl]);

  useEffect(() => {
    setCreatedLink(initialLink);
  }, [initialLink, threadId]);

  useEffect(() => () => {
    if (copyTimer.current !== undefined) clearTimeout(copyTimer.current);
  }, []);

  // Refresh countdown clock while open
  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [open]);

  // Close on Escape
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  // Fetch active link status when opened
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setError("");
    setNotice("");
    void activeTransport
      .listLinks()
      .then((links) => {
        if (cancelled) return;
        const currentTime = Date.now();
        const found = links.find(
          (item) => item.threadId === threadId && !item.revoked && item.expiresAt > currentTime,
        ) ?? null;
        setActiveLink(found);
        onPendingMessagesChange?.(found?.pendingMessages ?? []);
        setCreatedLink((prev) => {
          if (!prev) return null;
          if (!found || prev.id !== found.id) return null;
          return prev;
        });
      })
      .catch((reason) => {
        if (cancelled) return;
        setError(reason instanceof Error ? reason.message : String(reason));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, threadId, activeTransport, onPendingMessagesChange]);

  const handleCreate = useCallback(async (): Promise<void> => {
    setCreating(true);
    setError("");
    setNotice("");
    try {
      const created = await activeTransport.createLink(threadId);
      const currentTime = Date.now();
      setCreatedLink(created);
      setActiveLink({
        id: created.id,
        threadId,
        createdAt: currentTime,
        expiresAt: created.expiresAt,
        revoked: false,
        viewerConnected: false,
        pendingMessages: [],
      });
      setNow(currentTime);
      onLinkCreated?.(created);
      onPendingMessagesChange?.([]);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setCreating(false);
    }
  }, [activeTransport, threadId, onLinkCreated, onPendingMessagesChange]);

  const activeId = createdLink?.id ?? activeLink?.id ?? null;
  const expiresAt = createdLink?.expiresAt ?? activeLink?.expiresAt ?? null;
  const effectiveShareBaseUrl = shareBaseUrl ?? discoveredBaseUrl;
  const shareUrl = createdLink ? buildGuestShareUrl(createdLink.sharePath, effectiveShareBaseUrl) : null;

  const handleRevoke = useCallback(async (): Promise<void> => {
    if (!activeId) return;
    setRevoking(true);
    setError("");
    try {
      await activeTransport.revokeLink(activeId);
      setActiveLink(null);
      setCreatedLink(null);
      setCopied(false);
      setNotice(t.revokedNotice);
      onLinkRevoked?.(activeId);
      onPendingMessagesChange?.([]);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setRevoking(false);
    }
  }, [activeId, activeTransport, onLinkRevoked, onPendingMessagesChange, t.revokedNotice]);

  const handleCopy = useCallback(async (): Promise<void> => {
    if (!shareUrl) return;
    setError("");
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(shareUrl);
      } else {
        throw new Error(t.copyFailed);
      }
      setCopied(true);
      if (copyTimer.current !== undefined) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      setError(t.copyFailed);
    }
  }, [shareUrl, t.copyFailed]);

  if (!open) return null;

  const hasActiveLink = Boolean(activeId && expiresAt && expiresAt > now);
  const formattedExpiryTime = expiresAt
    ? new Date(expiresAt).toLocaleString(language === "zh-CN" ? "zh-CN" : "en-US", {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "";

  return (
    <div
      className="guest-modal__backdrop"
      data-testid="guest-share-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="guest-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="guest-share-modal-title"
        data-testid="guest-share-modal"
      >
        <header className="guest-modal__header">
          <div>
            <h2 id="guest-share-modal-title" className="guest-modal__title">{t.title}</h2>
            <p className="guest-modal__subtitle">{t.subtitle}</p>
          </div>
          <button
            type="button"
            className="guest-modal__close"
            aria-label={t.close}
            onClick={onClose}
          >
            ×
          </button>
        </header>

        {error ? <p className="guest-modal__alert guest-modal__alert--error" role="alert">{error}</p> : null}
        {notice ? <p className="guest-modal__alert guest-modal__alert--info" role="status">{notice}</p> : null}

        <div className="guest-modal__body">
          {loading ? (
            <p className="guest-modal__loading" role="status">{t.loading}</p>
          ) : hasActiveLink && expiresAt ? (
            <div className="guest-modal__active-card" data-testid="guest-share-active">
              <div className="guest-modal__status-row">
                <span className="guest-modal__badge guest-modal__badge--active">{t.statusActive}</span>
                <span className="guest-modal__badge" data-testid="guest-share-countdown">
                  {formatGuestExpiryCountdown(expiresAt, now, language)}
                </span>
                <span className="guest-modal__badge">
                  {activeLink?.viewerConnected ? t.viewerConnected : t.viewerIdle}
                </span>
                {activeLink && activeLink.pendingMessages.length > 0 ? (
                  <span className="guest-modal__badge guest-modal__badge--warn">
                    {t.pendingCount(activeLink.pendingMessages.length)}
                  </span>
                ) : null}
              </div>

              <small className="guest-modal__expiry-meta">{t.expiresAtLabel(formattedExpiryTime)}</small>

              {shareUrl ? (
                <div className="guest-modal__url-row">
                  <input
                    type="text"
                    readOnly
                    className="guest-modal__url-input"
                    aria-label={t.shareUrlLabel}
                    value={shareUrl}
                    onFocus={(event) => event.currentTarget.select()}
                  />
                  <button
                    type="button"
                    className="guest-modal__btn guest-modal__btn--primary"
                    onClick={() => void handleCopy()}
                  >
                    {copied ? t.copied : t.copyBtn}
                  </button>
                </div>
              ) : (
                <p className="guest-modal__existing-note">{t.existingLinkNote}</p>
              )}

              <div className="guest-modal__actions">
                {!shareUrl ? (
                  <button
                    type="button"
                    className="guest-modal__btn"
                    disabled={creating || revoking}
                    onClick={() => void handleCreate()}
                  >
                    {creating ? t.creating : t.rotateBtn}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="guest-modal__btn guest-modal__btn--danger"
                  disabled={revoking || creating}
                  onClick={() => void handleRevoke()}
                >
                  {revoking ? t.revoking : t.revokeBtn}
                </button>
              </div>
            </div>
          ) : (
            <div className="guest-modal__empty">
              <button
                type="button"
                className="guest-modal__btn guest-modal__btn--primary"
                disabled={creating}
                onClick={() => void handleCreate()}
              >
                {creating ? t.creating : t.createBtn}
              </button>
            </div>
          )}

          <section className="guest-modal__privacy" aria-label={t.privacyTitle}>
            <strong className="guest-modal__privacy-title">{t.privacyTitle}</strong>
            <ul className="guest-modal__privacy-list">
              {t.privacyItems.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </section>
        </div>
      </div>
    </div>
  );
}
