import { useCallback, useEffect, useState } from "react";
import type { Language } from "../../../shared/contracts";
import { uplinkChannels } from "../../../shared/uplink/channels";
import type { UplinkSpaceConfig } from "../../../shared/uplink/contracts";
import { parseUplinkPairingUri } from "../../../shared/uplink/pairing-uri";
import { ChevronSymbol } from "../workbench/symbols";
import { SettingsIcon } from "./settings-icons";
import { missingUpCapabilities } from "./UplinkAddHostModal";
import { UplinkDevicesModal } from "./UplinkDevicesModal";
import "./uplink-settings.css";

type Invoke = <T>(channel: string, payload?: unknown) => Promise<T>;
const bridgeInvoke: Invoke = (channel, payload) => window.moshi.invoke(channel, payload);

export interface UplinkSpaceSaveInput {
  relayUrl: string;
  spaceId: string;
  spaceKey?: string;
  fingerprint?: string;
  customCaCertPath?: string;
  bypassSystemProxy: boolean;
  enabled: boolean;
}

export interface UplinkSpaceTestResult {
  ok: boolean;
  latencyMs?: number;
  uplinkV?: number;
  capabilities?: string[];
  error?: string;
}

/**
 * Parse a quick-import `elo-uplink://v1?...` or legacy `elo-uplink://?...` pairing URI.
 */
export function parseUplinkQuickImportLink(raw: string): Partial<UplinkSpaceSaveInput> | undefined {
  const parsed = parseUplinkPairingUri(raw);
  if (parsed) {
    return {
      relayUrl: parsed.relayUrl,
      spaceId: parsed.spaceId,
      ...(parsed.spaceKey ? { spaceKey: parsed.spaceKey } : {}),
      ...(parsed.fingerprint ? { fingerprint: parsed.fingerprint } : {}),
    };
  }
  // Legacy Phase 1 links allowed `elo-uplink://?url=wss://...` without the `v1` host.
  const trimmed = raw.trim();
  if (!trimmed.startsWith("elo-uplink://?")) return undefined;
  try {
    const legacy = new URL(trimmed);
    const url = legacy.searchParams.get("url")?.trim();
    const spaceId = legacy.searchParams.get("space")?.trim();
    const spaceKey = legacy.searchParams.get("key")?.trim();
    const fingerprint = legacy.searchParams.get("fp")?.trim().toLowerCase();
    if (!url || !spaceId) return undefined;
    return {
      relayUrl: url,
      spaceId,
      ...(spaceKey ? { spaceKey } : {}),
      ...(fingerprint ? { fingerprint } : {}),
    };
  } catch {
    return undefined;
  }
}

function formatRelayHost(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    return parsed.host || trimmed;
  } catch {
    return trimmed;
  }
}

/**
 * Private Space configuration card for Settings -> SSH Hosts / Relay.
 */
export function UplinkSpaceSettingsCard({
  language,
  invoke = bridgeInvoke,
}: {
  language: Language;
  invoke?: Invoke;
}): React.JSX.Element {
  const zh = language === "zh-CN";
  const [relayUrl, setRelayUrl] = useState("");
  const [spaceId, setSpaceId] = useState("");
  const [spaceKey, setSpaceKey] = useState("");
  const [fingerprint, setFingerprint] = useState("");
  const [customCaCertPath, setCustomCaCertPath] = useState("");
  const [bypassSystemProxy, setBypassSystemProxy] = useState(true);
  const [enabled, setEnabled] = useState(false);
  const [enrolledClientId, setEnrolledClientId] = useState<string>();
  const [quickLink, setQuickLink] = useState("");
  const [quickLinkError, setQuickLinkError] = useState<string>();
  const [showManual, setShowManual] = useState(false);
  const [devicesModalOpen, setDevicesModalOpen] = useState(false);
  const [busy, setBusy] = useState<"loading" | "testing" | "saving">();
  const [notice, setNotice] = useState<{ kind: "ok" | "error"; text: string }>();

  const load = useCallback(async () => {
    setBusy("loading");
    try {
      const config = await invoke<UplinkSpaceConfig | undefined>(uplinkChannels.getSpace);
      if (config && typeof config === "object" && typeof config.relayUrl === "string" && typeof config.spaceId === "string") {
        setRelayUrl(config.relayUrl);
        setSpaceId(config.spaceId);
        setFingerprint(config.fingerprint ?? "");
        setCustomCaCertPath(config.customCaCertPath ?? "");
        setBypassSystemProxy(Boolean(config.bypassSystemProxy));
        setEnabled(Boolean(config.enabled));
        setEnrolledClientId(config.clientId);
      }
    } catch (caught) {
      setNotice({ kind: "error", text: caught instanceof Error ? caught.message : String(caught) });
    } finally {
      setBusy(undefined);
    }
  }, [invoke]);

  useEffect(() => {
    void load();
  }, [load]);

  const applyQuickLink = (value: string): void => {
    setQuickLink(value);
    const trimmed = value.trim();
    if (!trimmed) {
      setQuickLinkError(undefined);
      return;
    }
    const parsed = parseUplinkQuickImportLink(trimmed);
    if (!parsed) {
      setQuickLinkError(
        zh
          ? "无法识别该链接，请粘贴完整的 elo-uplink://v1?... 配对链接（需包含 url 与 space 参数）。"
          : "Unrecognized link. Paste a complete elo-uplink://v1?... link with url and space parameters.",
      );
      return;
    }
    setQuickLinkError(undefined);
    if (parsed.relayUrl) setRelayUrl(parsed.relayUrl);
    if (parsed.spaceId) setSpaceId(parsed.spaceId);
    if (parsed.spaceKey) setSpaceKey(parsed.spaceKey);
    if (parsed.fingerprint) setFingerprint(parsed.fingerprint);
    setEnabled(true);
    setNotice({ kind: "ok", text: zh ? "已解析快速导入链接，请点击测试或保存。" : "Quick import link applied." });
  };

  const payload = (): UplinkSpaceSaveInput => ({
    relayUrl: relayUrl.trim(),
    spaceId: spaceId.trim(),
    ...(spaceKey.trim() ? { spaceKey: spaceKey.trim() } : {}),
    ...(fingerprint.trim() ? { fingerprint: fingerprint.trim().toLowerCase() } : {}),
    ...(customCaCertPath.trim() ? { customCaCertPath: customCaCertPath.trim() } : {}),
    bypassSystemProxy,
    enabled,
  });

  const handleTest = async (): Promise<void> => {
    setBusy("testing");
    setNotice(undefined);
    try {
      const res = await invoke<UplinkSpaceTestResult>(uplinkChannels.testSpace, payload());
      if (res.ok) {
        const missing = missingUpCapabilities(res.capabilities ?? []);
        const supportsUp = res.uplinkV === 2 && missing.length === 0;
        setNotice({
          kind: "ok",
          text: zh
            ? `中继连通正常（${res.latencyMs ?? 0} ms）${supportsUp ? "" : "。请升级 moshi-relay 以支持一行 up 接入。"}`
            : `Relay reachable (${res.latencyMs ?? 0} ms)${supportsUp ? "" : ". Upgrade moshi-relay to enable one-line up onboarding."}`,
        });
      } else {
        setNotice({ kind: "error", text: res.error || (zh ? "无法连接中继服务" : "Unable to reach relay") });
      }
    } catch (caught) {
      setNotice({ kind: "error", text: caught instanceof Error ? caught.message : String(caught) });
    } finally {
      setBusy(undefined);
    }
  };

  const handleSave = async (): Promise<void> => {
    setBusy("saving");
    setNotice(undefined);
    try {
      const saved = await invoke<UplinkSpaceConfig>(uplinkChannels.saveSpace, payload());
      setEnrolledClientId(saved.clientId);
      setSpaceKey("");
      setQuickLink("");
      setQuickLinkError(undefined);
      setShowManual(false);
      setNotice({ kind: "ok", text: zh ? "中继空间配置已保存。" : "Relay Space configuration saved." });
    } catch (caught) {
      setNotice({ kind: "error", text: caught instanceof Error ? caught.message : String(caught) });
    } finally {
      setBusy(undefined);
    }
  };

  const relayHost = formatRelayHost(relayUrl);
  const hasSpaceSummary = Boolean(relayHost || spaceId.trim());

  return (
    <section className="settings-list" aria-label={zh ? "主机中继平台（Space）" : "Host Relay Space"}>
      <header className="settings-list__header uplink-space-card__header">
        <div className="uplink-space-card__heading">
          <strong className="uplink-space-card__title">
            {zh ? "主机中继平台（私有 Space）" : "Host Relay Platform (Private Space)"}
          </strong>
          <p className="uplink-space-card__subtitle">
            {zh
              ? "通过自建加密中继访问内网 Linux / macOS 主机，代理或 VPN 不可用时自动切换。"
              : "Reach intranet Linux and macOS hosts through your self-hosted encrypted relay with automatic failover."}
          </p>
        </div>
        {enrolledClientId ? (
          enabled ? (
            <span className="settings-chip settings-chip--ok">
              <i className="settings-dot settings-dot--ok" aria-hidden="true" />
              {zh ? "已接入" : "Enrolled"}
            </span>
          ) : (
            <span className="settings-chip">
              {zh ? "已停用" : "Disabled"}
            </span>
          )
        ) : null}
      </header>

      <div className="uplink-space-card__body">
        <div className="uplink-quick-import">
          <div className="uplink-quick-import__head">
            <span className="uplink-quick-import__title">
              <SettingsIcon name="link" size={14} />
              {zh ? "一键导入配置（推荐）" : "One-Click Import (Recommended)"}
            </span>
            <button
              type="button"
              className="uplink-section-toggle"
              aria-expanded={showManual}
              onClick={() => setShowManual((open) => !open)}
            >
              <ChevronSymbol expanded={showManual} size={11} />
              {showManual
                ? (zh ? "收起手动参数" : "Hide manual fields")
                : (zh ? "手动填写 / 修改参数" : "Manual / Edit fields")}
            </button>
          </div>
          <p className="uplink-quick-import__hint">
            {zh
              ? "直接粘贴一条 elo-uplink://v1?... 链接即可自动填好中继地址、Space ID、密钥与 TLS 指纹，无需逐项复制。"
              : "Paste a single elo-uplink://v1?... link to auto-fill relay URL, Space ID, key, and TLS fingerprint."}
          </p>
          <div className="uplink-field">
            <label htmlFor="uplink-quick-import-input" className="uplink-field">
              <span>{zh ? "快速导入链接" : "Quick import link"}</span>
            </label>
            <div className="uplink-quick-import__input-row">
              <input
                id="uplink-quick-import-input"
                type="text"
                className="uplink-input--mono"
                value={quickLink}
                aria-invalid={Boolean(quickLinkError)}
                aria-describedby={quickLinkError ? "uplink-quick-import-error" : undefined}
                placeholder="elo-uplink://v1?url=https%3A%2F%2Frelay.example.com%3A8443&space=...&key=...&fp=..."
                onChange={(event) => applyQuickLink(event.target.value)}
              />
              {quickLink ? (
                <button
                  type="button"
                  className="settings-button settings-button--small settings-button--ghost"
                  onClick={() => applyQuickLink("")}
                >
                  {zh ? "清除" : "Clear"}
                </button>
              ) : null}
            </div>
            {quickLinkError ? (
              <p id="uplink-quick-import-error" className="uplink-field__error" role="alert">
                {quickLinkError}
              </p>
            ) : null}
          </div>
        </div>

        {hasSpaceSummary ? (
          <div className="uplink-summary-bar" aria-label={zh ? "当前中继摘要" : "Current relay summary"}>
            <div className="uplink-summary-bar__items">
              {relayHost ? (
                <span className="uplink-summary-bar__item">
                  <span className="uplink-summary-bar__label">{zh ? "中继" : "Relay"}</span>
                  <code title={relayUrl.trim()}>{relayHost}</code>
                </span>
              ) : null}
              {spaceId.trim() ? (
                <span className="uplink-summary-bar__item">
                  <span className="uplink-summary-bar__label">Space</span>
                  <code>{spaceId.trim()}</code>
                </span>
              ) : null}
            </div>
            <div className="uplink-summary-bar__pills">
              {fingerprint.trim() ? (
                <span className="settings-chip settings-chip--ok" title={fingerprint.trim()}>
                  {zh ? "TLS 指纹已锁定" : "TLS pinned"}
                </span>
              ) : null}
              {spaceKey.trim() ? (
                <span className="settings-chip settings-chip--blue">
                  {zh ? "Space Key 已载入" : "Space Key loaded"}
                </span>
              ) : enrolledClientId ? (
                <span className="settings-chip">
                  {zh ? "凭据已注册" : "Key enrolled"}
                </span>
              ) : null}
            </div>
          </div>
        ) : null}

        {showManual ? (
          <div className="uplink-manual-panel">
            <div className="uplink-field-grid">
              <label className="uplink-field">
                <span>{zh ? "中继地址（HTTPS / WSS）" : "Relay URL (HTTPS / WSS)"}</span>
                <input
                  type="url"
                  className="uplink-input--mono"
                  value={relayUrl}
                  placeholder="https://relay.example.com:8443"
                  onChange={(event) => setRelayUrl(event.target.value)}
                />
              </label>

              <label className="uplink-field">
                <span>Space ID</span>
                <input
                  type="text"
                  className="uplink-input--mono"
                  value={spaceId}
                  placeholder="space_..."
                  onChange={(event) => setSpaceId(event.target.value)}
                />
              </label>

              <label className="uplink-field">
                <span>{zh ? "Space Key（首次接入或轮换时填写）" : "Space Key (for initial enroll or rotation)"}</span>
                <input
                  type="password"
                  className="uplink-input--mono"
                  value={spaceKey}
                  placeholder={enrolledClientId ? (zh ? "已注册，留空保持不变" : "Enrolled; leave blank to keep") : ""}
                  onChange={(event) => setSpaceKey(event.target.value)}
                />
              </label>

              <label className="uplink-field">
                <span>{zh ? "自签名 TLS 证书指纹（IP 直连部署必填）" : "Self-signed TLS SHA-256 fingerprint (IP-only relays)"}</span>
                <input
                  type="text"
                  className="uplink-input--mono"
                  value={fingerprint}
                  placeholder="64-hex SHA-256"
                  onChange={(event) => setFingerprint(event.target.value)}
                />
              </label>

              <label className="uplink-field uplink-field--full">
                <span>{zh ? "自定义企业 CA 证书路径（可选）" : "Custom enterprise CA bundle path (optional)"}</span>
                <input
                  type="text"
                  className="uplink-input--mono"
                  value={customCaCertPath}
                  placeholder="/path/to/corp-ca.pem"
                  onChange={(event) => setCustomCaCertPath(event.target.value)}
                />
              </label>
            </div>
          </div>
        ) : null}

        <div className="uplink-switch-group">
          <label className="uplink-switch-row">
            <span>
              <strong>{zh ? "中继直连（绕过本机系统代理）" : "Bypass system proxy for relay connections"}</strong>
              <small>
                {zh
                  ? "推荐开启：防止公司/本地代理波动或断线导致中继同时不可用。"
                  : "Recommended: prevents local or corporate proxy failures from breaking relay tunnels."}
              </small>
            </span>
            <input
              type="checkbox"
              role="switch"
              checked={bypassSystemProxy}
              onChange={(event) => setBypassSystemProxy(event.target.checked)}
            />
          </label>

          <label className="uplink-switch-row">
            <span>
              <strong>{zh ? "启用远端主机加密中继（Uplink）" : "Enable Remote Host Uplink"}</strong>
              <small>
                {zh
                  ? "开启后即可为内网主机一键入网、自动切换中继，以及配对多台设备。"
                  : "Enables zero-touch onboarding for Linux and macOS hosts, automatic relay failover, and multi-device access."}
              </small>
            </span>
            <input
              type="checkbox"
              role="switch"
              checked={enabled}
              onChange={(event) => setEnabled(event.target.checked)}
            />
          </label>
        </div>

        {notice ? (
          <p
            className={notice.kind === "error" ? "dialog-error" : "uplink-callout--ok"}
            role={notice.kind === "error" ? "alert" : "status"}
          >
            {notice.text}
          </p>
        ) : null}

        <div className="uplink-card-footer">
          <div className="uplink-actions">
            <button
              type="button"
              className="settings-button"
              disabled={Boolean(busy)}
              onClick={() => setDevicesModalOpen(true)}
            >
              <SettingsIcon name="phone" size={14} />
              {zh ? "管理多设备 / 配对 iPhone" : "Manage Devices / Pair iPhone"}
            </button>
          </div>
          <div className="uplink-actions uplink-actions--end">
            <button
              type="button"
              className="settings-button"
              disabled={Boolean(busy) || !relayUrl.trim()}
              onClick={() => void handleTest()}
            >
              <SettingsIcon name="pulse" size={14} />
              {busy === "testing" ? (zh ? "正在测试…" : "Testing…") : (zh ? "测试中继连通" : "Test relay")}
            </button>
            <button
              type="button"
              className="settings-button settings-button--primary"
              disabled={Boolean(busy) || !relayUrl.trim() || !spaceId.trim()}
              onClick={() => void handleSave()}
            >
              {busy === "saving" ? (zh ? "正在保存…" : "Saving…") : (zh ? "保存空间配置" : "Save Space")}
            </button>
          </div>
        </div>
      </div>

      <UplinkDevicesModal
        open={devicesModalOpen}
        language={language}
        onClose={() => setDevicesModalOpen(false)}
        onSpaceChanged={() => void load()}
        invoke={invoke}
      />
    </section>
  );
}
