import { useCallback, useEffect, useRef, useState } from "react";
import { type Language, ipcChannels } from "../../../shared/contracts";
import { uplinkChannels } from "../../../shared/uplink/channels";
import type {
  UplinkCreateUpCommandInput,
  UplinkCreateUpCommandResult,
  UplinkUpTicketStage,
  UplinkUpTicketSummary,
} from "../../../shared/uplink/contracts";
import { CheckSymbol, ChevronSymbol, CloseSymbol } from "../workbench/symbols";
import "./dialogs.css";
import "./uplink-settings.css";

type Invoke = <T>(channel: string, payload?: unknown) => Promise<T>;
const bridgeInvoke: Invoke = (channel, payload) => window.moshi.invoke(channel, payload);

export interface UplinkAddHostModalProps {
  open: boolean;
  language: Language;
  onClose(): void;
  onHostReady?(localHostId: string): void;
  invoke?: Invoke;
  /** Override poll interval in ms (used by tests). */
  pollIntervalMs?: number;
}

const ORDERED_STAGES: readonly UplinkUpTicketStage[] = [
  "waiting-remote",
  "discovered",
  "verified",
  "relay-online",
  "ssh-ready",
  "ready",
];

function stageLabel(stage: UplinkUpTicketStage, zh: boolean): string {
  switch (stage) {
    case "waiting-remote":
      return zh ? "等待远端执行" : "Waiting for remote host";
    case "discovered":
      return zh ? "已发现" : "Discovered";
    case "verified":
      return zh ? "已验证" : "Verified";
    case "relay-online":
      return zh ? "中继在线" : "Relay online";
    case "ssh-ready":
      return zh ? "SSH 就绪" : "SSH ready";
    case "ready":
      return zh ? "完全可用" : "Fully ready";
    case "partial":
      return zh ? "部分可用" : "Partially ready";
    case "failed":
      return zh ? "失败" : "Failed";
    case "cancelled":
      return zh ? "已取消" : "Cancelled";
  }
}

function stageIndex(stage: UplinkUpTicketStage): number {
  if (stage === "partial") return ORDERED_STAGES.length - 1;
  return ORDERED_STAGES.indexOf(stage);
}

function isTerminalStage(stage: UplinkUpTicketStage): boolean {
  return stage === "ready" || stage === "partial" || stage === "failed" || stage === "cancelled";
}

export function missingUpCapabilities(capabilities: readonly string[]): string[] {
  return ["artifacts_v1", "by_token_v1", "reattest_v1"].filter((cap) => !capabilities.includes(cap));
}

function isTicketSummary(value: unknown): value is UplinkUpTicketSummary {
  return Boolean(
    value &&
      typeof value === "object" &&
      typeof (value as UplinkUpTicketSummary).ticketId === "string" &&
      typeof (value as UplinkUpTicketSummary).command === "string" &&
      typeof (value as UplinkUpTicketSummary).stage === "string",
  );
}

/**
 * Zero-touch remote host onboarding via `elo-uplink up` (RFC 0002 v1.4 §3.2 / §3.5).
 */
export function UplinkAddHostModal({
  open,
  language,
  onClose,
  onHostReady,
  invoke = bridgeInvoke,
  pollIntervalMs = 2500,
}: UplinkAddHostModalProps): React.JSX.Element | null {
  const zh = language === "zh-CN";
  const [autoSshKey, setAutoSshKey] = useState(true);
  const [withCore, setWithCore] = useState(true);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [sshPort, setSshPort] = useState("");
  const [customCaCertPath, setCustomCaCertPath] = useState("");
  const [ticket, setTicket] = useState<UplinkUpTicketSummary>();
  const [missingRelayCapabilities, setMissingRelayCapabilities] = useState<string[]>([]);
  const [expiredAt, setExpiredAt] = useState<number>();
  const [busy, setBusy] = useState<"loading" | "creating" | "polling" | "cancelling">();
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string>();
  const notifiedHostId = useRef<string | undefined>(undefined);
  const requestGen = useRef(0);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const loadExisting = useCallback(async () => {
    const gen = ++requestGen.current;
    setBusy("loading");
    setError(undefined);
    try {
      const list = await invoke<unknown>(uplinkChannels.upListTickets);
      if (gen !== requestGen.current) return;
      if (Array.isArray(list)) {
        const active = list.find(
          (item): item is UplinkUpTicketSummary =>
            isTicketSummary(item) && !isTerminalStage(item.stage),
        );
        setTicket(active);
      } else {
        setTicket(undefined);
      }
    } catch (caught) {
      if (gen === requestGen.current) setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      if (gen === requestGen.current) setBusy(undefined);
    }
  }, [invoke]);

  useEffect(() => {
    if (!open) {
      requestGen.current += 1;
      if (copyTimer.current) clearTimeout(copyTimer.current);
      return;
    }
    setCopied(false);
    setError(undefined);
    setMissingRelayCapabilities([]);
    void loadExisting();
    return () => {
      if (copyTimer.current) clearTimeout(copyTimer.current);
    };
  }, [open, loadExisting]);

  const pollOnce = useCallback(
    async (ticketId: string) => {
      const gen = requestGen.current;
      try {
        const updated = await invoke<unknown>(uplinkChannels.upPollTicket, { ticketId });
        if (gen !== requestGen.current) return;
        if (isTicketSummary(updated)) {
          setTicket(updated);
          if (
            (updated.stage === "ready" || updated.stage === "partial") &&
            updated.localHostId &&
            notifiedHostId.current !== updated.localHostId
          ) {
            notifiedHostId.current = updated.localHostId;
            onHostReady?.(updated.localHostId);
          }
        }
      } catch (caught) {
        if (gen === requestGen.current) setError(caught instanceof Error ? caught.message : String(caught));
      }
    },
    [invoke, onHostReady],
  );

  useEffect(() => {
    if (!open || busy || !ticket || isTerminalStage(ticket.stage)) return;
    const timer = window.setInterval(() => {
      void pollOnce(ticket.ticketId);
    }, pollIntervalMs);
    return () => window.clearInterval(timer);
  }, [open, busy, ticket, pollIntervalMs, pollOnce]);

  // Expiration prevents a new registration, but a host that already ran the command can still be discovered.
  const expiresAt = ticket?.stage === "waiting-remote" ? Date.parse(ticket.registrationExpiresAt) : NaN;
  const expired = expiresAt === expiredAt || expiresAt <= Date.now();
  useEffect(() => {
    if (!open || expired || !Number.isFinite(expiresAt)) return;
    const delay = expiresAt - Date.now();
    // Very distant deadlines overflow browser timers. Regular polling will recheck the date.
    if (delay > 2_147_483_647) return;
    const timer = window.setTimeout(() => setExpiredAt(expiresAt), delay);
    return () => window.clearTimeout(timer);
  }, [open, expiresAt, expired]);

  if (!open) return null;

  const handleCreate = async (): Promise<void> => {
    const gen = ++requestGen.current;
    setBusy("creating");
    setError(undefined);
    setCopied(false);
    try {
      const parsedPort = sshPort.trim() ? Number(sshPort.trim()) : undefined;
      if (parsedPort !== undefined && (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535)) {
        throw new Error(zh ? "SSH 端口必须是 1–65535 之间的整数。" : "SSH port must be an integer between 1 and 65535.");
      }
      const input: UplinkCreateUpCommandInput = {
        autoSshKey: ticket?.autoSshKey ?? autoSshKey,
        withCore: ticket?.withCore ?? withCore,
        ...(parsedPort !== undefined ? { sshPort: parsedPort } : {}),
        ...(customCaCertPath.trim() ? { customCaCertPath: customCaCertPath.trim() } : {}),
      };
      if (ticket && expired) {
        await invoke(uplinkChannels.upCancelTicket, { ticketId: ticket.ticketId });
        if (gen !== requestGen.current) return;
        setTicket(undefined);
      }
      const result = await invoke<UplinkCreateUpCommandResult>(uplinkChannels.upCreateCommand, input);
      if (gen !== requestGen.current) return;
      if (result && typeof result === "object") {
        setMissingRelayCapabilities(missingUpCapabilities(result.relayCapabilities ?? []));
        if (isTicketSummary(result.ticket)) setTicket(result.ticket);
      }
    } catch (caught) {
      if (gen === requestGen.current) setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      if (gen === requestGen.current) setBusy(undefined);
    }
  };

  const handleCopy = async (): Promise<void> => {
    if (!ticket?.command || expiresAt <= Date.now()) return;
    let wrote = false;
    try {
      await invoke(ipcChannels.clipboardWriteText, { text: ticket.command });
      wrote = true;
    } catch {
      // Fall back to browser clipboard API when Electron IPC is unavailable.
    }
    if (!wrote && typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(ticket.command);
        wrote = true;
      } catch {
        wrote = false;
      }
    }
    if (wrote) {
      setError(undefined);
      setCopied(true);
      if (copyTimer.current) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(false), 2000);
    } else {
      setError(zh ? "复制失败，请手动选中命令复制。" : "Could not copy automatically. Please copy the command manually.");
    }
  };

  const handleCancelTicket = async (): Promise<void> => {
    if (!ticket) return;
    const gen = ++requestGen.current;
    setBusy("cancelling");
    setError(undefined);
    try {
      await invoke(uplinkChannels.upCancelTicket, { ticketId: ticket.ticketId });
      if (gen !== requestGen.current) return;
      setTicket(undefined);
      setCopied(false);
      setMissingRelayCapabilities([]);
    } catch (caught) {
      if (gen === requestGen.current) setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      if (gen === requestGen.current) setBusy(undefined);
    }
  };

  const activeIdx = ticket ? stageIndex(ticket.stage) : -1;
  const showCommand = Boolean(ticket?.command) && !expired;

  return (
    <div className="dialog-backdrop" role="presentation">
      <div
        className="dialog-card dialog-card--wide"
        role="dialog"
        aria-modal="true"
        aria-labelledby="uplink-up-dialog-title"
        onKeyDown={(event) => {
          if (event.key !== "Escape" || busy) return;
          event.preventDefault();
          onClose();
        }}
      >
        <header>
          <div>
            <span>{zh ? "零配置中继入网" : "Zero-Touch Uplink"}</span>
            <h2 id="uplink-up-dialog-title">
              {zh ? "通过 up 命令添加 Linux / macOS 主机" : "Add Linux / macOS host via up command"}
            </h2>
          </div>
          <button type="button" onClick={onClose} aria-label={zh ? "关闭" : "Close"}>
            <CloseSymbol size={11} />
          </button>
        </header>

        <div className="uplink-modal-body">
          <p className="uplink-subcard__hint">
            {zh
              ? "在目标 Linux / macOS 主机的终端粘贴并执行一行命令，即可安装 elo-uplink、验证主机身份并接入 ELO。要通过 ELO 使用终端，请先启用 SSH 服务。在 macOS 上，请打开「远程登录」并允许当前用户访问。"
              : "Paste and run one command in a terminal on your Linux or macOS host to install elo-uplink, verify the host’s identity, and add it to ELO. Terminal access requires SSH. On macOS, enable Remote Login and allow access for your user."}
          </p>

          {missingRelayCapabilities.length > 0 ? (
            <p className="uplink-callout--warn" role="alert">
              {zh
                ? `当前中继缺少能力（${missingRelayCapabilities.join(", ")}），请先升级 moshi-relay 后再使用一键 up 接入。`
                : `Your relay is missing required capabilities (${missingRelayCapabilities.join(", ")}). Please upgrade moshi-relay to use one-line up onboarding.`}
            </p>
          ) : null}

          {!ticket ? (
            <>
              <div className="uplink-toggle-list">
                <label className="uplink-checkbox">
                  <input
                    type="checkbox"
                    checked={autoSshKey}
                    onChange={(event) => setAutoSshKey(event.target.checked)}
                  />
                  <span className="uplink-checkbox__text">
                    <span>
                      {zh
                        ? "自动写入本机免密 SSH 公钥到 ~/.ssh/authorized_keys（推荐）"
                        : "Automatically add this Mac's ELO SSH public key to ~/.ssh/authorized_keys (recommended)"}
                    </span>
                    <span className="uplink-checkbox__desc">
                      {zh
                        ? "启用 SSH 服务后，可使用此密钥免密登录终端。"
                        : "Allows passwordless terminal login when SSH is enabled."}
                    </span>
                  </span>
                </label>
                <label className="uplink-checkbox">
                  <input
                    type="checkbox"
                    checked={withCore}
                    onChange={(event) => setWithCore(event.target.checked)}
                  />
                  <span className="uplink-checkbox__text">
                    <span>
                      {zh
                        ? "启用手机中继直连（--with-core，推荐）"
                        : "Enable direct iPhone relay access (--with-core, recommended)"}
                    </span>
                    <span className="uplink-checkbox__desc">
                      {zh
                        ? "开启后 iOS 端可自动发现并直连此主机（配合远端 elo-core serve --uplink-uds），Mac 离线也能继续访问。"
                        : "Allows iOS to auto-discover and connect directly through the relay (with elo-core serve --uplink-uds), even while your Mac is offline."}
                    </span>
                  </span>
                </label>
              </div>

              <div>
                <button
                  type="button"
                  className="uplink-section-toggle"
                  aria-expanded={showAdvanced}
                  onClick={() => setShowAdvanced((v) => !v)}
                >
                  <ChevronSymbol expanded={showAdvanced} size={11} />
                  {showAdvanced
                    ? zh ? "收起高级选项" : "Hide advanced options"
                    : zh ? "高级选项（自定义端口 / 企业 CA）" : "Advanced options (custom SSH port / CA)"}
                </button>
              </div>

              {showAdvanced ? (
                <div className="uplink-manual-panel">
                  <div className="uplink-field-grid">
                    <label className="uplink-field">
                      <span>{zh ? "远端 SSH 端口（留空自动探测）" : "Remote SSH port (auto-detect if blank)"}</span>
                      <input
                        type="number"
                        className="uplink-input--mono"
                        min={1}
                        max={65535}
                        value={sshPort}
                        onChange={(event) => setSshPort(event.target.value)}
                        placeholder="22"
                      />
                    </label>
                    <label className="uplink-field">
                      <span>{zh ? "远端企业 CA 路径（可选）" : "Remote enterprise CA path (optional)"}</span>
                      <input
                        type="text"
                        className="uplink-input--mono"
                        value={customCaCertPath}
                        onChange={(event) => setCustomCaCertPath(event.target.value)}
                        placeholder="/etc/ssl/certs/corp-ca.pem"
                      />
                    </label>
                  </div>
                </div>
              ) : null}
            </>
          ) : (
            <>
              {expired ? (
                <p className="uplink-callout--warn" role="alert">
                  {zh
                    ? "接入命令已过期。如果已在远端执行，请检查状态。否则请重新生成命令。"
                    : "This command has expired. If you already ran it on the host, check its status. Otherwise, regenerate the command."}
                </p>
              ) : null}
              {showCommand ? (
                <div className="uplink-subcard">
                  <span className="uplink-subcard__title">
                    {zh ? "在远端 Linux / macOS 终端执行以下命令：" : "Run this command on your Linux or macOS host:"}
                  </span>
                  <pre className="uplink-code-block" data-testid="uplink-up-command">
                    {ticket.command}
                  </pre>
                </div>
              ) : null}
              {showCommand || !isTerminalStage(ticket.stage) ? (
                <div className="uplink-actions">
                  {showCommand ? (
                    <button type="button" className="button-primary" onClick={() => void handleCopy()}>
                      {copied ? <CheckSymbol size={12} /> : null}
                      {copied ? (zh ? "已复制命令" : "Copied") : (zh ? "复制命令" : "Copy command")}
                    </button>
                  ) : null}
                  {!isTerminalStage(ticket.stage) ? (
                    <button
                      type="button"
                      className="button-secondary"
                      disabled={busy !== undefined}
                      onClick={() => void pollOnce(ticket.ticketId)}
                    >
                      {zh ? "立即检查状态" : "Check status now"}
                    </button>
                  ) : null}
                  {!isTerminalStage(ticket.stage) ? (
                    <button
                      type="button"
                      className="button-secondary"
                      disabled={busy !== undefined}
                      onClick={() => void handleCancelTicket()}
                    >
                      {zh ? "取消此次接入" : "Cancel ticket"}
                    </button>
                  ) : null}
                </div>
              ) : null}

              <div className="uplink-stage-chips" role="status" aria-label={zh ? "接入进度" : "Onboarding progress"}>
                {ORDERED_STAGES.map((stage, idx) => {
                  const isFinalPartial = idx === ORDERED_STAGES.length - 1 && ticket.stage === "partial";
                  const done = stage === "ssh-ready"
                    ? ticket.capabilities?.sshLogin === true
                    : activeIdx > idx || (activeIdx === idx && ticket.stage === "ready");
                  const current = activeIdx === idx && !done && !isFinalPartial;
                  const label = isFinalPartial ? stageLabel("partial", zh) : stageLabel(stage, zh);
                  const chipTone = isFinalPartial
                    ? " uplink-stage-chip--warn"
                    : done
                      ? " uplink-stage-chip--done"
                      : current
                        ? " uplink-stage-chip--current"
                        : "";
                  return (
                    <span key={stage} className={`uplink-stage-chip${chipTone}`}>
                      {done ? (
                        <CheckSymbol size={10} />
                      ) : current || isFinalPartial ? (
                        <i className="uplink-stage-chip__dot" aria-hidden="true" />
                      ) : null}
                      {label}
                    </span>
                  );
                })}
              </div>

              {ticket.hostname || ticket.uplinkHostId ? (
                <p
                  className={`uplink-status-note${ticket.stage === "ready" ? " uplink-status-note--ok" : ""}`}
                  role="status"
                >
                  {zh
                    ? `主机：${ticket.hostname ?? ticket.uplinkHostId}${ticket.stage === "ready" ? " — 已就绪，可直接打开终端。" : ticket.stage === "partial" ? " — 已接入，但部分能力受限。" : ""}`
                    : `Host: ${ticket.hostname ?? ticket.uplinkHostId}${ticket.stage === "ready" ? " — ready for terminal access." : ticket.stage === "partial" ? " — connected with partial capabilities." : ""}`}
                </p>
              ) : null}

              {ticket.capabilities?.warnings?.length ? (
                <ul className="settings-list__notes">
                  {ticket.capabilities.warnings.map((warning) => (
                    <li key={warning}>{warning}</li>
                  ))}
                </ul>
              ) : null}

              {ticket.lastError ? (
                <p className="dialog-error" role="alert">{ticket.lastError}</p>
              ) : null}
            </>
          )}

          {error ? <p className="dialog-error" role="alert">{error}</p> : null}
        </div>

        <footer>
          <button type="button" className="button-secondary" onClick={onClose}>
            {ticket && (ticket.stage === "ready" || ticket.stage === "partial")
              ? zh ? "完成" : "Done"
              : zh ? "关闭" : "Close"}
          </button>
          {!ticket || expired ? (
            <button
              type="button"
              className="button-primary"
              disabled={busy !== undefined}
              onClick={() => void handleCreate()}
            >
              {busy === "creating"
                ? zh ? "正在生成命令…" : "Generating…"
                : expired ? (zh ? "重新生成" : "Regenerate")
                  : zh ? "生成一行接入命令" : "Generate one-line command"}
            </button>
          ) : ticket.stage === "failed" || ticket.stage === "cancelled" ? (
            <button
              type="button"
              className="button-primary"
              disabled={busy !== undefined}
              onClick={() => {
                setTicket(undefined);
                setError(undefined);
              }}
            >
              {zh ? "重新生成" : "Start over"}
            </button>
          ) : null}
        </footer>
      </div>
    </div>
  );
}
