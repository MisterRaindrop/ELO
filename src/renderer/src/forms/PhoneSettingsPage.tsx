import { useEffect, useState } from "react";
import type { Language } from "../../../shared/contracts";
import {
  mobileSettingsChannels,
  type MobilePairedDevice,
  type MobileRelayInput,
  type MobileSettingsStatus,
  type RelayConnectionTest,
} from "../../../shared/mobile-settings";
import { confirmAction } from "../components/ConfirmSheet";

type Invoke = <T>(channel: string, payload?: unknown) => Promise<T>;
type ConnectionMode = "tailscale" | "relay";

export type MobilePairingAccessMode = "full" | "read-only";

export interface MobilePairingProjectOption {
  id: string;
  label: string;
  path?: string;
  hostLabel?: string;
}

export interface MobilePairingScope {
  accessMode: MobilePairingAccessMode;
  restrictProjects?: boolean;
  allowedProjectIds?: string[];
}

export interface PhoneSettingsPageProps {
  language: Language;
  invoke?: Invoke;
  /** Optional projects that can be selected to restrict mobile pairing scope. */
  availableProjects?: readonly MobilePairingProjectOption[];
  /** Optional initial pairing scope configuration. */
  initialPairingScope?: Partial<MobilePairingScope>;
  /** Optional callback fired when the user updates the pairing scope controls. */
  onPairingScopeChange?: (scope: MobilePairingScope) => void;
}

type ScopedPairedDevice = MobilePairedDevice & Partial<MobilePairingScope>;

const bridgeInvoke: Invoke = async (channel, payload) => window.moshi.invoke(channel, payload);
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "");

const copy = {
  "zh-CN": {
    connection: "手机连接",
    reading: "正在读取…",
    on: (n: number) => `已开启 · ${n} 台已配对设备`,
    waiting: "已开启，正在等 Tailscale",
    off: "未开启",
    unavailable: "这个窗口没有手机连接服务。",
    recovery: "请在 ELO 主窗口打开「设置 → 手机端配对与共享」重试。如果服务仍不可用，请重新启动 ELO。",
    retry: "重试",
    mode: "连接方式",
    modeTailscale: "Tailscale 直连",
    modeRelay: "自建中继",
    modeTailscaleHint: "Mac 和 iPhone 登录同一 Tailscale 网络，点对点直连。",
    modeRelayHint: "无需 Tailscale，两端通过你自建的加密中继服务器连接。",
    activeBadge: (mode: string) => `当前生效：${mode}`,
    tailscaleStatus: "Tailscale 网络状态",
    tailscaleReady: "已就绪",
    tailscaleMissing: "未检测到 Tailscale 地址",
    noTailscale: "这台 Mac 没有 Tailscale 地址。请先在 Mac 和 iPhone 登录同一 Tailscale 网络，或在上方切换为「自建中继」。",
    tailscaleNote: "使用此方式配对时，Mac 与 iPhone 需同时开启 Tailscale；不需要配置中继服务器。",
    tailscalePendingEnable: "尚未切换生效：当前仍在使用「自建中继」。点击下方「保存并切换为 Tailscale 直连」后才会切换；已保存的中继地址与密钥会完整保留。",
    saveTailscaleMode: "保存并切换为 Tailscale 直连",
    relayStatus: "中继连接状态",
    relayPendingEnable: "尚未切换生效：当前仍在使用「Tailscale 直连」。确认下方配置后点击「保存并启用自建中继」才会切换生效。",
    relayRepairHint: "当前已生效为自建中继；原有通过 Tailscale 配对的手机需点击「连接 iPhone…」重新扫码切换到中继连接。",
    tailscaleRepairHint: "当前已生效为 Tailscale 直连；原有通过自建中继配对的手机需点击「连接 iPhone…」重新扫码切换。",
    pair: "连接 iPhone…",
    pairHintTailscale: "生成 Tailscale 直连配对二维码（Mac 和 iPhone 均需开启 Tailscale）。二维码 10 分钟内有效，只能用一次。",
    pairHintRelay: "生成自建中继配对二维码（不依赖 Tailscale）。二维码 10 分钟内有效，只能用一次。",
    pairHintUnsavedMode: (target: string) => `当前正在编辑「${target}」且尚未保存；请先在下方点击保存切换，再生成对应的配对二维码。`,
    pairingScopeTitle: "配对权限范围",
    accessMode: "访问权限",
    accessModeFull: "完全访问",
    accessModeReadOnly: "只读",
    accessModeFullHint: "完全访问：手机可查看并控制终端、会话、任务与文件。",
    accessModeReadOnlyHint: "只读：手机仅可查看会话、任务与文件，禁止发送输入或执行写入操作。",
    restrictProjects: "限制允许访问的项目",
    restrictProjectsHintOff: "允许访问所有项目（默认）。开启后可按最小权限原则仅勾选指定项目。",
    restrictProjectsHintOn: (n: number) => `已限制为 ${n} 个允许访问的项目。`,
    projectAllowlistLabel: "允许访问的项目",
    noProjectsAvailable: "暂无可选项目。请先打开至少一个项目，或关闭「限制允许访问的项目」后再开始配对。",
    selectAtLeastOneProject: "请至少勾选一个允许访问的项目，或关闭项目限制。",
    deviceScopeProjects: (n: number) => `${n} 个项目`,
    turnOff: "关闭手机连接",
    turnOffHint: "停止监听；手机连不上，重新打开 ELO 也不会自动开启。已配对的手机不会被撤销。",
    devices: "已配对设备",
    noDevices: "还没有配对的手机。",
    until: (date: string) => `授权到 ${date}`,
    revoke: "撤销所有手机授权",
    retryRevoke: "重试撤销所有手机授权",
    authorizationBlocked: "手机授权数据无法读取或保存，受影响的连接已暂停。请重试撤销所有手机授权以恢复连接，然后重新配对。",
    revokeHint: "手机终端连接会断开，远端会话继续运行。再用要重新配对。",
    revokeConfirm: "撤销所有已配对手机的访问权限？手机终端连接将断开，远端 tmux 会话继续运行。再次使用需要重新配对。",
    revokeOne: "撤销",
    confirmOne: (name: string) => `撤销「${name}」的手机授权？`,
    relay: "自建中继",
    quickImport: "快速导入连接串",
    quickImportPlaceholder: "粘贴 moshi-relay://... 一键填入全部 4 项",
    quickImported: "已导入中继配置，点击「测试连接」或「保存并启用自建中继」",
    quickImportInvalid: "连接串格式无效，应为 moshi-relay://?url=...&fp=...&id=...&secret=...",
    url: "中继地址",
    fingerprint: "TLS 证书 SHA-256 指纹",
    secret: "Server Secret",
    savedSecret: "已保存 · 留空继续使用",
    serverId: "Server ID",
    copyId: "复制 Server ID",
    copied: "已复制 Server ID",
    test: "测试连接",
    save: "保存中继设置",
    saveAndEnable: "保存并启用自建中继",
    savedMode: (mode: string) => `已切换并保存为「${mode}」`,
    result: (ms: number) => `连接成功 · ${ms} 毫秒`,
    relayState: { off: "未连接", connecting: "正在连接", connected: "已连接", reconnecting: "正在重连", error: "连接出错" },
  },
  en: {
    connection: "Phone connection",
    reading: "Reading…",
    on: (n: number) => `On · ${n} paired device${n === 1 ? "" : "s"}`,
    waiting: "On, waiting for Tailscale",
    off: "Off",
    unavailable: "This window has no phone service.",
    recovery: "Open phone pairing in Settings in the main ELO window and retry. If the service is still unavailable, restart ELO.",
    retry: "Retry",
    mode: "Connection mode",
    modeTailscale: "Tailscale direct",
    modeRelay: "Self-hosted relay",
    modeTailscaleHint: "Direct connection over your shared Tailscale network.",
    modeRelayHint: "No Tailscale required; connects through your own encrypted relay server.",
    activeBadge: (mode: string) => `Active: ${mode}`,
    tailscaleStatus: "Tailscale network status",
    tailscaleReady: "Ready",
    tailscaleMissing: "No Tailscale address detected",
    noTailscale: "This Mac has no Tailscale address. Join your Tailscale network on both devices, or switch to “Self-hosted relay” above.",
    tailscaleNote: "Both Mac and iPhone must be signed in to the same Tailscale network. No relay server is needed in this mode.",
    tailscalePendingEnable: "Not applied yet: “Self-hosted relay” is still active. Click “Save & switch to Tailscale direct” below to switch; your saved relay settings and secret will be preserved.",
    saveTailscaleMode: "Save & switch to Tailscale direct",
    relayStatus: "Relay connection status",
    relayPendingEnable: "Not applied yet: “Tailscale direct” is still active. Review the fields below and click “Save & enable relay” to switch.",
    relayRepairHint: "Self-hosted relay is now active. Phones previously paired via Tailscale need to scan a new QR code from “Pair an iPhone…” to switch.",
    tailscaleRepairHint: "Tailscale direct is now active. Phones previously paired via relay need to scan a new QR code from “Pair an iPhone…” to switch.",
    pair: "Pair an iPhone…",
    pairHintTailscale: "Generates a Tailscale direct pairing QR code (both devices must have Tailscale connected). Valid once for 10 minutes.",
    pairHintRelay: "Generates a self-hosted relay pairing QR code (no Tailscale required). Valid once for 10 minutes.",
    pairHintUnsavedMode: (target: string) => `Viewing unsaved “${target}” settings. Save the switch below before generating a pairing QR code.`,
    pairingScopeTitle: "Pairing permissions",
    accessMode: "Access mode",
    accessModeFull: "Full Access",
    accessModeReadOnly: "Read-Only",
    accessModeFullHint: "Full Access: The paired phone can view and control terminals, sessions, tasks, and files.",
    accessModeReadOnlyHint: "Read-Only: The paired phone can inspect sessions, tasks, and files, but cannot send input or make changes.",
    restrictProjects: "Restrict allowed projects",
    restrictProjectsHintOff: "All projects are accessible by default. Enable to grant least-privilege access to selected projects only.",
    restrictProjectsHintOn: (n: number) => `Restricted to ${n} selected project${n === 1 ? "" : "s"}.`,
    projectAllowlistLabel: "Allowed projects",
    noProjectsAvailable: "No projects available yet. Open at least one project, or turn off “Restrict allowed projects” before pairing.",
    selectAtLeastOneProject: "Select at least one allowed project, or turn off project restriction.",
    deviceScopeProjects: (n: number) => `${n} project${n === 1 ? "" : "s"}`,
    turnOff: "Turn off",
    turnOffHint: "Stops listening; phones cannot connect, and it stays off when ELO opens again. Paired phones are not revoked.",
    devices: "Paired devices",
    noDevices: "No phone is paired yet.",
    until: (date: string) => `Access until ${date}`,
    revoke: "Revoke all phones",
    retryRevoke: "Retry revoking all phones",
    authorizationBlocked: "Phone authorization data could not be read or saved. Affected connections are suspended. Retry revoking all phones to restore access, then pair again.",
    revokeHint: "Phone terminal connections close; remote sessions keep running. Each phone has to pair again.",
    revokeConfirm: "Revoke access for every paired phone? Phone terminal connections close and remote tmux sessions keep running. Each phone has to pair again.",
    revokeOne: "Revoke",
    confirmOne: (name: string) => `Revoke phone access for “${name}”?`,
    relay: "Self-hosted relay",
    quickImport: "Quick import link",
    quickImportPlaceholder: "Paste moshi-relay://... to fill all 4 fields",
    quickImported: "Relay settings imported. Click Test connection or Save & enable relay.",
    quickImportInvalid: "Invalid relay link. Expected moshi-relay://?url=...&fp=...&id=...&secret=...",
    url: "Relay URL",
    fingerprint: "TLS certificate SHA-256 fingerprint",
    secret: "Server Secret",
    savedSecret: "Saved · Leave blank to keep",
    serverId: "Server ID",
    copyId: "Copy Server ID",
    copied: "Server ID copied",
    test: "Test connection",
    save: "Save relay settings",
    saveAndEnable: "Save & enable relay",
    savedMode: (mode: string) => `Switched and saved to “${mode}”`,
    result: (ms: number) => `Connected · ${ms} ms`,
    relayState: { off: "Disconnected", connecting: "Connecting", connected: "Connected", reconnecting: "Reconnecting", error: "Connection error" },
  },
} as const;

/** 设置 › 手机: the same state and actions as the macOS menu 「手机连接」, plus the paired phones. */
export function PhoneSettingsPage({
  language,
  invoke = bridgeInvoke,
  availableProjects = [],
  initialPairingScope,
  onPairingScopeChange,
}: PhoneSettingsPageProps): React.JSX.Element {
  const t = copy[language];
  const [status, setStatus] = useState<MobileSettingsStatus>();
  const [retry, setRetry] = useState(0);
  const [readError, setReadError] = useState("");
  const [retrying, setRetrying] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  const [relayDraft, setRelayDraft] = useState<MobileRelayInput>();
  const [selectedMode, setSelectedMode] = useState<ConnectionMode>();
  const [accessMode, setAccessMode] = useState<MobilePairingAccessMode>(
    initialPairingScope?.accessMode === "read-only" ? "read-only" : "full",
  );
  const [restrictProjects, setRestrictProjects] = useState<boolean>(
    Array.isArray(initialPairingScope?.allowedProjectIds),
  );
  const [allowedProjectIds, setAllowedProjectIds] = useState<string[]>(
    () => (Array.isArray(initialPairingScope?.allowedProjectIds) ? [...initialPairingScope.allowedProjectIds] : []),
  );

  const emitScopeChange = (
    nextAccessMode: MobilePairingAccessMode,
    nextRestrict: boolean,
    nextProjectIds: string[],
  ): void => {
    onPairingScopeChange?.({
      accessMode: nextAccessMode,
      ...(nextRestrict ? { allowedProjectIds: [...nextProjectIds] } : {}),
    });
  };

  const handleAccessModeChange = (nextMode: MobilePairingAccessMode): void => {
    setAccessMode(nextMode);
    emitScopeChange(nextMode, restrictProjects, allowedProjectIds);
  };

  const handleRestrictProjectsChange = (nextRestrict: boolean): void => {
    setRestrictProjects(nextRestrict);
    let nextIds = allowedProjectIds;
    if (nextRestrict && nextIds.length === 0 && availableProjects.length > 0) {
      nextIds = [availableProjects[0].id];
      setAllowedProjectIds(nextIds);
    }
    emitScopeChange(accessMode, nextRestrict, nextIds);
  };

  const toggleProjectAllowed = (projectId: string): void => {
    const nextIds = allowedProjectIds.includes(projectId)
      ? allowedProjectIds.filter((id) => id !== projectId)
      : [...allowedProjectIds, projectId];
    setAllowedProjectIds(nextIds);
    emitScopeChange(accessMode, restrictProjects, nextIds);
  };

  useEffect(() => {
    let cancelled = false;
    let pending = false;
    const read = (): void => {
      if (pending) return;
      pending = true;
      void invoke<MobileSettingsStatus>(mobileSettingsChannels.status).then((next) => {
        if (cancelled) return;
        if (!next || !Array.isArray(next.devices)) { setReadError(t.unavailable); return; }
        setReadError("");
        setStatus(next);
      }).catch((reason: unknown) => { if (!cancelled) setReadError(errorText(reason)); })
        .finally(() => { pending = false; if (!cancelled) setRetrying(false); });
    };
    read();
    // A phone pairs on its side; keep the count current while the page is open.
    const timer = window.setInterval(read, 3_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [invoke, retry, t]);

  const act = (channel: string, payload?: unknown, successFeedback?: string): void => {
    setBusy(true);
    setError("");
    setFeedback("");
    const result = payload === undefined ? invoke<MobileSettingsStatus>(channel) : invoke<MobileSettingsStatus>(channel, payload);
    void result.then((next) => {
      if (channel === mobileSettingsChannels.saveRelay) {
        setRelayDraft(undefined);
        setSelectedMode(undefined);
      }
      if (next && Array.isArray(next.devices)) setStatus(next);
      if (successFeedback) setFeedback(successFeedback);
    }).catch((reason: unknown) => setError(errorText(reason))).finally(() => setBusy(false));
  };

  if (!status && !readError) return <p className="settings-hint">{t.reading}</p>;
  if (!status?.available) return (
    <div className="settings-box">
      <div className="settings-row">
        <span role="status" title={readError || undefined}><strong>{t.unavailable}</strong><small>{t.recovery}</small></span>
        <button type="button" className="settings-button" disabled={retrying}
          onClick={() => { setRetrying(true); setRetry((value) => value + 1); }}>{retrying ? t.reading : t.retry}</button>
      </div>
    </div>
  );

  const relay = status.relay;
  const activeMode: ConnectionMode = relay?.enabled ? "relay" : "tailscale";
  const viewMode: ConnectionMode = selectedMode ?? activeMode;
  const draft: MobileRelayInput | undefined = relayDraft ?? (relay && {
    enabled: true,
    url: relay.url,
    serverId: relay.serverId,
    fingerprint: relay.fingerprint,
  });

  const editRelay = (value: Partial<MobileRelayInput>) => {
    if (draft) setRelayDraft({ ...draft, ...value, enabled: true });
    setFeedback("");
  };

  // Pure UI tab switch: never disconnects or mutates active transport until the user explicitly clicks Save.
  // Any unsaved relayDraft (including serverSecret) is preserved across tab switches.
  const selectMode = (nextMode: ConnectionMode) => {
    if (busy || nextMode === viewMode) return;
    setError("");
    setFeedback("");
    setSelectedMode(nextMode);
  };

  const saveTailscaleMode = () => {
    if (!relay) return;
    // Preserve persisted relay URL, fingerprint, serverId and keychain serverSecret while disabling relay.
    act(
      mobileSettingsChannels.saveRelay,
      {
        enabled: false,
        url: relay.url,
        serverId: relay.serverId,
        fingerprint: relay.fingerprint,
      },
      t.savedMode(t.modeTailscale),
    );
  };

  const saveRelayMode = () => {
    if (!draft) return;
    act(
      mobileSettingsChannels.saveRelay,
      { ...draft, enabled: true },
      relay?.enabled ? undefined : t.savedMode(t.modeRelay),
    );
  };

  const importRelayLink = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "moshi-relay:") throw new Error("invalid protocol");
      const url = parsed.searchParams.get("url")?.trim() ?? "";
      const fingerprint = (parsed.searchParams.get("fp") ?? parsed.searchParams.get("fingerprint") ?? "").trim().replace(/:/g, "").toLowerCase();
      const serverId = (parsed.searchParams.get("id") ?? parsed.searchParams.get("serverId") ?? "").trim();
      const serverSecret = (parsed.searchParams.get("secret") ?? parsed.searchParams.get("serverSecret") ?? "").trim();
      if (!url) throw new Error("missing url");
      setRelayDraft({
        enabled: true,
        url,
        ...(fingerprint ? { fingerprint } : {}),
        ...(serverId ? { serverId } : {}),
        ...(serverSecret ? { serverSecret } : {}),
      });
      setError("");
      setFeedback(t.quickImported);
    } catch {
      setError(t.quickImportInvalid);
    }
  };

  const testRelay = () => {
    setBusy(true);
    setError("");
    setFeedback("");
    void invoke<RelayConnectionTest>(mobileSettingsChannels.testRelay, draft).then((result) => {
      if (result.ok) setFeedback(t.result(result.latencyMs));
      else setError(result.error);
    }).catch((reason: unknown) => setError(errorText(reason))).finally(() => setBusy(false));
  };

  const hasUnsavedModeSwitch = viewMode !== activeMode;
  const activeModeLabel = activeMode === "relay" ? t.modeRelay : t.modeTailscale;
  const viewModeLabel = viewMode === "relay" ? t.modeRelay : t.modeTailscale;
  const activeEndpoint = activeMode === "relay" ? (relay?.url || undefined) : status.url;
  const state = status.running ? t.on(status.devices.length)
    : relay?.enabled && status.enabled ? t.relayState[relay.state] : status.enabled ? t.waiting : t.off;
  const hasOnlyOppositeDevices = !hasUnsavedModeSwitch && status.devices.length > 0 && status.devices.every((device) => device.transport !== activeMode);
  const pairHint = hasUnsavedModeSwitch
    ? t.pairHintUnsavedMode(viewModeLabel)
    : activeMode === "relay" ? t.pairHintRelay : t.pairHintTailscale;
  const missingProjectSelection = restrictProjects && allowedProjectIds.length === 0;
  const pairingPayload: MobilePairingScope = {
    accessMode,
    ...(restrictProjects
      ? { restrictProjects: true, allowedProjectIds: [...allowedProjectIds] }
      : {}),
  };
  const pairDisabled = busy || hasUnsavedModeSwitch || missingProjectSelection || Boolean(relay?.enabled && status.enabled && relay.state !== "connected");
  const date = (iso: string): string => new Date(iso).toLocaleDateString(language === "zh-CN" ? "zh-CN" : "en-US");

  return (
    <>
      <div className="settings-box">
        <div className="settings-row">
          <span>
            <strong>{t.connection}</strong>
            <small>
              <span className={`settings-chip${status.running ? " settings-chip--ok" : ""}`}>
                <i className={`settings-dot settings-dot--${status.running ? "ok" : status.enabled ? "busy" : "off"}`} />
                {state}
              </span>
              <span className="settings-chip">
                {t.activeBadge(activeModeLabel)}
              </span>
              {activeEndpoint ? <span className="settings-chip mono">{activeEndpoint}</span> : null}
            </small>
          </span>
        </div>

        {status.authorizationBlocked ? <p role="alert" className="dialog-warning settings-box__note">{t.authorizationBlocked}</p> : null}
        {hasOnlyOppositeDevices ? (
          <p className="dialog-warning settings-box__note">
            {activeMode === "relay" ? t.relayRepairHint : t.tailscaleRepairHint}
          </p>
        ) : null}

        <div className="settings-row">
          <span><strong>{t.pair}</strong><small>{pairHint}</small></span>
          <button
            type="button"
            className="settings-button settings-button--primary"
            disabled={pairDisabled}
            onClick={() => {
              if (!pairDisabled) act(mobileSettingsChannels.pair, pairingPayload);
            }}
          >
            {t.pair}
          </button>
        </div>

        {status.enabled ? (
          <div className="settings-row">
            <span><strong>{t.turnOff}</strong><small>{t.turnOffHint}</small></span>
            <button type="button" className="settings-button" disabled={busy} onClick={() => act(mobileSettingsChannels.disable)}>{t.turnOff}</button>
          </div>
        ) : null}
      </div>

      <h3 className="settings-section-title">{t.pairingScopeTitle}</h3>
      <div className="settings-box">
        <label className="settings-row">
          <span>
            <strong>{t.accessMode}</strong>
            <small>{accessMode === "read-only" ? t.accessModeReadOnlyHint : t.accessModeFullHint}</small>
          </span>
          <select
            aria-label={t.accessMode}
            className="settings-select--compact"
            value={accessMode}
            disabled={busy}
            onChange={(event) => handleAccessModeChange(event.currentTarget.value as MobilePairingAccessMode)}
          >
            <option value="full">{t.accessModeFull}</option>
            <option value="read-only">{t.accessModeReadOnly}</option>
          </select>
        </label>

        <label className="settings-row settings-row--switch">
          <span>
            <strong>{t.restrictProjects}</strong>
            <small>{restrictProjects ? t.restrictProjectsHintOn(allowedProjectIds.length) : t.restrictProjectsHintOff}</small>
          </span>
          <input
            type="checkbox"
            role="switch"
            aria-label={t.restrictProjects}
            checked={restrictProjects}
            disabled={busy}
            onChange={(event) => handleRestrictProjectsChange(event.currentTarget.checked)}
          />
        </label>

        {restrictProjects ? (
          availableProjects.length > 0 ? (
            <div className="phone-project-allowlist" role="group" aria-label={t.projectAllowlistLabel}>
              {availableProjects.map((project) => {
                const checked = allowedProjectIds.includes(project.id);
                const detail = project.hostLabel
                  ? project.path ? `${project.hostLabel} · ${project.path}` : project.hostLabel
                  : project.path;
                return (
                  <label key={project.id} className="phone-project-allowlist__item">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={busy}
                      onChange={() => toggleProjectAllowed(project.id)}
                    />
                    <span className="phone-project-allowlist__text">
                      <strong>{project.label}</strong>
                      {detail ? <small className="mono">{detail}</small> : null}
                    </span>
                  </label>
                );
              })}
              {missingProjectSelection ? (
                <p role="alert" className="dialog-warning settings-box__note">{t.selectAtLeastOneProject}</p>
              ) : null}
            </div>
          ) : (
            <p role="alert" className="dialog-warning settings-box__note">{t.noProjectsAvailable}</p>
          )
        ) : null}
      </div>

      <h3 className="settings-section-title">{t.mode}</h3>
      <div className="settings-box">
        <label className="settings-row">
          <span>
            <strong>{t.mode}</strong>
            <small>{viewMode === "relay" ? t.modeRelayHint : t.modeTailscaleHint}</small>
          </span>
          <select
            aria-label={t.mode}
            className="settings-select--compact"
            value={viewMode}
            disabled={busy}
            onChange={(event) => selectMode(event.currentTarget.value as ConnectionMode)}
          >
            <option value="tailscale">{t.modeTailscale}</option>
            {relay ? <option value="relay">{t.modeRelay}</option> : null}
          </select>
        </label>
        {viewMode === "relay" && relay && draft ? (
          <form className="settings-box__form" onSubmit={(event) => { event.preventDefault(); saveRelayMode(); }}>
            <div className="settings-row">
              <span><strong>{t.relayStatus}</strong></span>
              <span className={`settings-chip${relay.state === "connected" ? " settings-chip--ok" : ""}`}>
                <i className={`settings-dot settings-dot--${relay.state === "connected" ? "ok" : relay.state === "connecting" || relay.state === "reconnecting" ? "busy" : "off"}`} />
                {t.relayState[relay.state]}
              </span>
            </div>
            {hasUnsavedModeSwitch ? <p className="dialog-warning settings-box__note">{t.relayPendingEnable}</p> : null}
            <label className="settings-row settings-row--stack settings-core__field"><strong>{t.quickImport}</strong>
              <input type="text" className="mono" value="" placeholder={t.quickImportPlaceholder}
                disabled={busy} onChange={(e) => importRelayLink(e.target.value)} />
            </label>
            <label className="settings-row settings-row--stack settings-core__field"><strong>{t.url}</strong>
              <input type="url" value={draft.url} required placeholder="wss://1.2.3.4:8443/ws"
                disabled={busy} onChange={(e) => editRelay({ url: e.target.value.trim() })} />
            </label>
            <label className="settings-row settings-row--stack settings-core__field"><strong>{t.fingerprint}</strong>
              <input type="text" className="mono" value={draft.fingerprint ?? ""} maxLength={95}
                disabled={busy} onChange={(e) => editRelay({ fingerprint: e.target.value.trim().replace(/:/g, "").toLowerCase() })} />
            </label>
            <label className="settings-row settings-row--stack settings-core__field"><strong>{t.secret}</strong>
              <input type="password" autoComplete="new-password" maxLength={512} value={draft.serverSecret ?? ""}
                placeholder={relay.hasSecret ? t.savedSecret : undefined} disabled={busy}
                onChange={(e) => editRelay({ serverSecret: e.target.value.trim() })} />
            </label>
            <div className="settings-row">
              <label className="settings-core__field">{t.serverId}<input className="mono" value={draft.serverId ?? ""} maxLength={128}
                disabled={busy} onChange={(e) => editRelay({ serverId: e.target.value.trim() })} /></label>
              <button type="button" className="settings-button" disabled={busy || !(draft.serverId || relay.serverId)}
                onClick={() => {
                  void navigator.clipboard.writeText(draft.serverId || relay.serverId).then(() => setFeedback(t.copied))
                    .catch((reason: unknown) => setError(errorText(reason)));
                }}>{t.copyId}</button>
            </div>
            <div className="settings-row">
              <button type="button" className="settings-button" disabled={busy || !draft.url} onClick={testRelay}>{t.test}</button>
              <button type="submit" className="settings-button settings-button--primary" disabled={busy}>
                {relay.enabled ? t.save : t.saveAndEnable}
              </button>
            </div>
            {relay.error ? <p className="dialog-warning settings-box__note">{relay.error}</p> : null}
            {feedback ? <p role="status" className="settings-box__note">{feedback}</p> : null}
          </form>
        ) : (
          <>
            <div className="settings-row">
              <span>
                <strong>{t.tailscaleStatus}</strong>
                <small>{t.tailscaleNote}</small>
              </span>
              <span className={`settings-chip${status.tailscale ? " settings-chip--ok" : ""}`}>
                <i className={`settings-dot settings-dot--${status.tailscale ? "ok" : "off"}`} />
                {status.tailscale ? t.tailscaleReady : t.tailscaleMissing}
              </span>
            </div>
            {hasUnsavedModeSwitch ? <p className="dialog-warning settings-box__note">{t.tailscalePendingEnable}</p> : null}
            {!status.tailscale ? <p className="dialog-warning settings-box__note">{t.noTailscale}</p> : null}
            {hasUnsavedModeSwitch ? (
              <div className="settings-row">
                <span />
                <button type="button" className="settings-button settings-button--primary" disabled={busy} onClick={saveTailscaleMode}>
                  {t.saveTailscaleMode}
                </button>
              </div>
            ) : null}
            {feedback ? <p role="status" className="settings-box__note">{feedback}</p> : null}
          </>
        )}
      </div>

      <h3 className="settings-section-title">{t.devices}</h3>
      <div className="settings-box">
        {status.devices.length === 0 ? <p className="settings-list__empty">{t.noDevices}</p> : status.devices.map((rawDevice) => {
          const device = rawDevice as ScopedPairedDevice;
          const isReadOnly = device.accessMode === "read-only";
          const scopedProjectCount = Array.isArray(device.allowedProjectIds) ? device.allowedProjectIds.length : null;
          return (
            <div key={device.id} className="settings-row">
              <span>
                <strong>{device.name}</strong>
                <small>
                  {device.transport === "relay" ? t.relay : "Tailscale"} · {t.until(date(device.expiresAt))}
                  {device.accessMode ? (
                    <>
                      {" "}
                      <span className={`settings-chip${isReadOnly ? " settings-chip--warn" : ""}`}>
                        {isReadOnly ? t.accessModeReadOnly : t.accessModeFull}
                      </span>
                    </>
                  ) : null}
                  {scopedProjectCount !== null ? (
                    <>
                      {" "}
                      <span className="settings-chip">{t.deviceScopeProjects(scopedProjectCount)}</span>
                    </>
                  ) : null}
                </small>
              </span>
              <button type="button" className="settings-button settings-button--danger" disabled={busy}
                aria-label={`${t.revokeOne} ${device.name}`}
                onClick={() => {
                  void (async () => {
                    if (await confirmAction({ message: t.confirmOne(device.name), danger: true })) {
                      act(mobileSettingsChannels.revokeDevice, device.id);
                    }
                  })();
                }}>{t.revokeOne}</button>
            </div>
          );
        })}
        <div className="settings-row">
          <span><strong>{t.revoke}</strong><small>{t.revokeHint}</small></span>
          <button type="button" className="settings-button settings-button--danger" disabled={busy || (!status.authorizationBlocked && status.devices.length === 0)}
            onClick={() => {
              void (async () => {
                if (await confirmAction({ message: t.revokeConfirm, danger: true })) {
                  act(mobileSettingsChannels.revoke);
                }
              })();
            }}>{status.authorizationBlocked ? t.retryRevoke : t.revoke}</button>
        </div>
      </div>
      {error || readError ? <p className="dialog-error" role="alert">{error || readError}</p> : null}
    </>
  );
}
