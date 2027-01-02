import { useCallback, useEffect, useRef, useState } from "react";
import { type Language, ipcChannels } from "../../../shared/contracts";
import { uplinkChannels } from "../../../shared/uplink/channels";
import type {
  UplinkAcceptOobPairingResult,
  UplinkAppleKeychainStatus,
  UplinkDeviceRevocationReport,
  UplinkDeviceType,
  UplinkInitOwnerResult,
  UplinkMobileScope,
  UplinkOobPairingSession,
  UplinkOwnerStatus,
  UplinkRecoverOwnerFromAppleKeychainInput,
  UplinkRecoverOwnerResult,
  UplinkSaveRecoveryKitResult,
  UplinkRecoveryKitBundle,
} from "../../../shared/uplink/contracts";
import { parseOobDevicePairingUri } from "../../../shared/uplink/pairing-uri";
import { isValidRecoveryKitCode } from "../../../shared/uplink/recovery-kit";
import { confirmAction } from "../components/ConfirmSheet";
import { activeLanguage } from "../locale";
import { CheckSymbol, CloseSymbol } from "../workbench/symbols";
import { QrCodeSvg } from "./QrCodeSvg";
import "./dialogs.css";
import "./uplink-settings.css";

type Invoke = <T>(channel: string, payload?: unknown) => Promise<T>;
const bridgeInvoke: Invoke = (channel, payload) => window.moshi.invoke(channel, payload);

function cleanError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "");
}

function stepLabel(status: string, en: boolean): string {
  switch (status) {
    case "done":
      return en ? "Done" : "已完成";
    case "pending":
      return en ? "Pending (applies when host reconnects)" : "待生效（主机重连后自动应用）";
    case "failed":
      return en ? "Failed" : "失败";
    default:
      return en ? "Outside Uplink boundary" : "超出中继边界";
  }
}

function keychainHint(reason: UplinkAppleKeychainStatus["reason"], en: boolean) {
  switch (reason) {
    case "missing-entitlement":
      return en
        ? "Apple Keychain needs a signed Mac build with a provisioning profile. You can still copy and save the full Recovery Kit."
        : "当前构建缺少钥匙串权限。请使用包含 Mac Provisioning Profile 的签名版，或复制完整 Recovery Kit 手动保存。";
    case "unsupported-platform":
      return en
        ? "Apple Keychain is available on macOS. Copy the full Recovery Kit to save it manually."
        : "仅 macOS 支持苹果钥匙串。请复制完整 Recovery Kit 手动保存。";
    case "addon-unavailable":
      return en
        ? "This build can’t load Apple Keychain support. Copy the full Recovery Kit to save it manually."
        : "当前构建无法加载苹果钥匙串组件。请复制完整 Recovery Kit 手动保存。";
    default:
      return en
        ? "Apple Keychain is unavailable. Unlock your Mac and try again, or copy the full Recovery Kit."
        : "苹果钥匙串暂时不可用。请解锁 Mac 后重试，或复制完整 Recovery Kit 手动保存。";
  }
}

export function UplinkDevicesModal({
  open,
  language,
  onClose,
  onSpaceChanged,
  invoke = bridgeInvoke,
}: {
  open: boolean;
  language?: Language;
  onClose: () => void;
  onSpaceChanged?: () => void;
  invoke?: Invoke;
}): React.JSX.Element | null {
  const en = activeLanguage(language) === "en";
  const [tab, setTab] = useState<"devices" | "join" | "recover">("devices");
  const [status, setStatus] = useState<UplinkOwnerStatus>();
  const [recoveryKit, setRecoveryKit] = useState<UplinkRecoveryKitBundle>();
  const [keychainStatus, setKeychainStatus] = useState<UplinkAppleKeychainStatus>();
  const [migrationNote, setMigrationNote] = useState<string>();
  const [pairDeviceType, setPairDeviceType] = useState<UplinkDeviceType>("ios");
  const [pairDeviceName, setPairDeviceName] = useState("");
  const [pairMobileScope, setPairMobileScope] = useState<UplinkMobileScope>("full-control");
  const [session, setSession] = useState<UplinkOobPairingSession>();
  const [revocation, setRevocation] = useState<UplinkDeviceRevocationReport>();
  const [joinUri, setJoinUri] = useState("");
  const [joinDeviceName, setJoinDeviceName] = useState("");
  const [joinResult, setJoinResult] = useState<UplinkAcceptOobPairingResult>();
  const [recoveryCode, setRecoveryCode] = useState("");
  const [busy, setBusy] = useState<string>();
  const [copied, setCopied] = useState<string>();
  const [error, setError] = useState<string>();
  const pollTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const loadStatus = useCallback(async () => {
    setBusy("loading");
    setError(undefined);
    try {
      const next = await invoke<UplinkOwnerStatus>(uplinkChannels.rosterGetStatus);
      setStatus(next);
    } catch (caught) {
      setError(cleanError(caught));
    } finally {
      setBusy(undefined);
    }
  }, [invoke]);

  useEffect(() => {
    if (!open) return;
    void loadStatus();
    return () => {
      if (pollTimer.current) clearTimeout(pollTimer.current);
      if (copyTimer.current) clearTimeout(copyTimer.current);
    };
  }, [open, loadStatus]);

  useEffect(() => {
    if (!open || tab !== "devices") setRecoveryKit(undefined);
    if (!open) setRecoveryCode("");
    setKeychainStatus(undefined);
    if (!open || (tab !== "recover" && !recoveryKit)) return;
    let active = true;
    void invoke<UplinkAppleKeychainStatus>(uplinkChannels.rosterAppleKeychainStatus).then(
      (result) => { if (active) setKeychainStatus(result); },
      () => { if (active) setKeychainStatus({ available: false, reason: "keychain-error", savedKits: [] }); },
    );
    return () => { active = false; };
  }, [open, tab, recoveryKit, invoke]);

  useEffect(() => {
    if (!open || !session) return;
    if (session.stage !== "waiting-device" && session.stage !== "proof-verified") return;

    let active = true;
    const poll = async (): Promise<void> => {
      try {
        const updated = await invoke<UplinkOobPairingSession>(uplinkChannels.pairPollSession, {
          sessionId: session.sessionId,
        });
        if (!active) return;
        setSession(updated);
        if (updated.stage === "roster-published") {
          void loadStatus();
          onSpaceChanged?.();
          return;
        }
        if (updated.stage === "waiting-device" || updated.stage === "proof-verified") {
          pollTimer.current = setTimeout(() => void poll(), 2000);
        }
      } catch (caught) {
        if (!active) return;
        setError(cleanError(caught));
        // Retry transient polling failures with backoff instead of permanently stopping.
        pollTimer.current = setTimeout(() => void poll(), 4000);
      }
    };
    pollTimer.current = setTimeout(() => void poll(), 2000);
    return () => {
      active = false;
      if (pollTimer.current) clearTimeout(pollTimer.current);
    };
  }, [open, session, invoke, loadStatus, onSpaceChanged]);

  if (!open) return null;

  const copyText = async (label: string, text: string): Promise<void> => {
    let wrote = false;
    try {
      await invoke(ipcChannels.clipboardWriteText, { text });
      wrote = true;
    } catch {
      // Fall back to browser clipboard API when Electron IPC is unavailable.
    }
    if (!wrote && typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        wrote = true;
      } catch {
        wrote = false;
      }
    }
    if (wrote) {
      setError(undefined);
      setCopied(label);
      if (copyTimer.current) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied((prev) => (prev === label ? undefined : prev)), 2000);
    } else {
      setError(en ? "Unable to copy to clipboard." : "无法复制到剪贴板。");
    }
  };

  const handleInitOwner = async (): Promise<void> => {
    setBusy("init-owner");
    setError(undefined);
    try {
      const res = await invoke<UplinkInitOwnerResult>(uplinkChannels.rosterInitOwner);
      setStatus(res.ownerStatus);
      setRecoveryKit(res.recoveryKit);
      if (res.failedHostMigrations.length > 0) {
        setMigrationNote(
          en
            ? `Anchored ${res.migratedHostIds.length} host(s); ${res.failedHostMigrations.length} host(s) could not be reached and can be migrated later.`
            : `已迁移 ${res.migratedHostIds.length} 台主机，另有 ${res.failedHostMigrations.length} 台暂时离线，稍后可在同步时重试。`,
        );
      } else if (res.migratedHostIds.length > 0) {
        setMigrationNote(
          en
            ? `Migrated ${res.migratedHostIds.length} existing host(s) to Owner-managed DeviceRoster.`
            : `已将 ${res.migratedHostIds.length} 台已有主机迁移为 Owner 签名 DeviceRoster 管理。`,
        );
      }
    } catch (caught) {
      setError(cleanError(caught));
    } finally {
      setBusy(undefined);
    }
  };

  const handleExportRecoveryKit = async (): Promise<void> => {
    setBusy("export-kit");
    setError(undefined);
    setMigrationNote(undefined);
    try {
      setRecoveryKit(await invoke<UplinkRecoveryKitBundle>(uplinkChannels.rosterExportRecoveryKit));
    } catch (caught) {
      setError(cleanError(caught));
    } finally {
      setBusy(undefined);
    }
  };

  const handleSaveToKeychain = async (): Promise<void> => {
    setBusy("save-kit");
    setError(undefined);
    try {
      const saved = await invoke<UplinkSaveRecoveryKitResult>(uplinkChannels.rosterSaveRecoveryKitToAppleKeychain);
      setStatus(saved.ownerStatus);
      setKeychainStatus(saved.keychainStatus);
    } catch (caught) {
      setError(cleanError(caught));
    } finally {
      setBusy(undefined);
    }
  };

  const handleAckRecoveryKit = async (): Promise<void> => {
    setBusy("ack-kit");
    setError(undefined);
    try {
      const next = await invoke<UplinkOwnerStatus>(uplinkChannels.rosterAckRecoveryKit);
      setStatus(next);
      setRecoveryKit(undefined);
    } catch (caught) {
      setError(cleanError(caught));
    } finally {
      setBusy(undefined);
    }
  };

  const handleCreatePairSession = async (): Promise<void> => {
    setBusy("create-pair");
    setError(undefined);
    try {
      const allowedTargets = pairDeviceType === "ios" ? ["core"] : ["ssh", "core"];
      const created = await invoke<UplinkOobPairingSession>(uplinkChannels.pairCreateSession, {
        deviceType: pairDeviceType,
        ...(pairDeviceName.trim() ? { deviceName: pairDeviceName.trim() } : {}),
        allowedTargets,
        mobileScope: pairMobileScope,
      });
      setSession(created);
    } catch (caught) {
      setError(cleanError(caught));
    } finally {
      setBusy(undefined);
    }
  };

  const handleCancelPairSession = async (): Promise<void> => {
    if (!session) return;
    setBusy("cancel-pair");
    try {
      await invoke(uplinkChannels.pairCancelSession, { sessionId: session.sessionId });
      setSession(undefined);
    } catch (caught) {
      setError(cleanError(caught));
    } finally {
      setBusy(undefined);
    }
  };

  const handleRevokeDevice = async (clientId: string, deviceName: string): Promise<void> => {
    const confirmed = await confirmAction({
      message: en
        ? `Revoke "${deviceName}"? Its Relay access and Uplink tunnels will be terminated and its managed SSH key removed from online hosts.`
        : `确认撤销设备「${deviceName}」？该设备在中继上的凭据与活跃隧道将被立即切断，在线主机上的托管 SSH 公钥也会同步移除。`,
      danger: true,
    });
    if (!confirmed) return;
    setBusy(`revoke:${clientId}`);
    setError(undefined);
    try {
      const report = await invoke<UplinkDeviceRevocationReport>(uplinkChannels.rosterRevokeDevice, { clientId });
      setRevocation(report);
      await loadStatus();
      onSpaceChanged?.();
    } catch (caught) {
      setError(cleanError(caught));
    } finally {
      setBusy(undefined);
    }
  };

  const handleAcceptPairing = async (): Promise<void> => {
    setBusy("accept-pair");
    setError(undefined);
    try {
      const res = await invoke<UplinkAcceptOobPairingResult>(uplinkChannels.pairAcceptUri, {
        pairingUri: joinUri.trim(),
        ...(joinDeviceName.trim() ? { deviceName: joinDeviceName.trim() } : {}),
      });
      setJoinResult(res);
      setJoinUri("");
      onSpaceChanged?.();
      await loadStatus();
    } catch (caught) {
      setError(cleanError(caught));
    } finally {
      setBusy(undefined);
    }
  };

  const handleSyncRoster = async (): Promise<void> => {
    setBusy("sync-roster");
    setError(undefined);
    try {
      await invoke(uplinkChannels.rosterSync);
      await loadStatus();
      onSpaceChanged?.();
    } catch (caught) {
      setError(cleanError(caught));
    } finally {
      setBusy(undefined);
    }
  };

  const handleRecoverOwner = async (saved?: UplinkRecoverOwnerFromAppleKeychainInput): Promise<void> => {
    setBusy("recover-owner");
    setError(undefined);
    try {
      const res = saved
        ? await invoke<UplinkRecoverOwnerResult>(uplinkChannels.rosterRecoverOwnerFromAppleKeychain, saved)
        : await invoke<UplinkRecoverOwnerResult>(uplinkChannels.rosterRecoverOwner, { recoveryCode: recoveryCode.trim() });
      setStatus(res.ownerStatus);
      setRecoveryCode("");
      setTab("devices");
      onSpaceChanged?.();
    } catch (caught) {
      setError(cleanError(caught));
    } finally {
      setBusy(undefined);
    }
  };

  const joinUriTrimmed = joinUri.trim();
  const joinUriValid = Boolean(parseOobDevicePairingUri(joinUriTrimmed, { allowLoopbackHttp: true }));
  const joinUriInvalid = Boolean(joinUriTrimmed) && !joinUriValid;
  const recoveryCodeTrimmed = recoveryCode.trim();
  const recoveryCodeValid = (() => {
    if (isValidRecoveryKitCode(recoveryCodeTrimmed)) return true;
    if (recoveryCodeTrimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(recoveryCodeTrimmed) as { code?: unknown };
        return typeof parsed.code === "string" && isValidRecoveryKitCode(parsed.code);
      } catch {
        return false;
      }
    }
    return false;
  })();
  const recoveryCodeInvalid = Boolean(recoveryCodeTrimmed) && !recoveryCodeValid;
  const savedToKeychain = recoveryKit && keychainStatus?.available && keychainStatus.savedKits.some((kit) =>
    kit.spaceId === recoveryKit.spaceId && kit.relayUrl === recoveryKit.relayUrl &&
    kit.rootEpoch === recoveryKit.rootEpoch && kit.ownerPubDigest === recoveryKit.ownerPubDigest &&
    kit.fingerprint?.toLowerCase() === recoveryKit.fingerprint?.toLowerCase());
  const needsOwnerInit = Boolean(status && (!status.anchored || (status.isPrimaryOwner && status.rosterVersion === 0)));
  const relaySupportsRoster =
    !status?.relayCapabilities?.length ||
    (status.relayCapabilities.includes("roster_v1") && status.relayCapabilities.includes("oob_pair_v1"));

  return (
    <div className="dialog-backdrop" role="presentation">
      <div
        className="dialog-card dialog-card--wide"
        role="dialog"
        aria-modal="true"
        aria-labelledby="uplink-devices-dialog-title"
        onKeyDown={(event) => {
          if (event.key !== "Escape" || busy) return;
          event.preventDefault();
          onClose();
        }}
      >
        <header>
          <div>
            <span>{en ? "Device Roster" : "多设备安全管理"}</span>
            <h2 id="uplink-devices-dialog-title">
              {en ? "Multi-Device & iPhone Access" : "多设备管理与 iPhone 配对"}
            </h2>
            <p className="uplink-dialog__subtitle">
              {en
                ? "Single Primary Owner Mac + independent personal devices via Owner-signed DeviceRoster."
                : "单一主控 Mac + 独立设备密钥：通过 Owner 签名 DeviceRoster 统一管理第 2 台 Mac 与 iPhone 接入与撤销。"}
            </p>
          </div>
          <button type="button" onClick={onClose} aria-label={en ? "Close" : "关闭"}>
            <CloseSymbol size={11} />
          </button>
        </header>

        <div className="uplink-modal-body">
          <div className="uplink-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={tab === "devices"}
              className="uplink-tab"
              onClick={() => setTab("devices")}
            >
              {en ? "Devices & Pair" : "设备列表与配对"}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "join"}
              className="uplink-tab"
              onClick={() => setTab("join")}
            >
              {en ? "Join with Link" : "粘贴配对链接加入"}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "recover"}
              className="uplink-tab"
              onClick={() => setTab("recover")}
            >
              {en ? "Recovery Kit" : "Recovery Kit 接管"}
            </button>
          </div>

          {!relaySupportsRoster ? (
            <p className="uplink-callout--warn" role="alert">
              {en
                ? "Your moshi-relay server does not advertise roster_v1 / oob_pair_v1 yet. Upgrade moshi-relay before pairing additional devices."
                : "当前 moshi-relay 尚未声明 roster_v1 / oob_pair_v1 能力，请先升级中继服务后再进行多设备配对。"}
            </p>
          ) : null}

          {error ? (
            <p className="dialog-error" role="alert">
              {error}
            </p>
          ) : null}

          {tab === "devices" ? (
            <>
              {needsOwnerInit ? (
                <section className="uplink-subcard">
                  <p className="uplink-subcard__hint">
                    {status?.anchored
                      ? (en
                          ? "Owner initialization was interrupted before publishing DeviceRoster v1. Click below to finish setup and view your Recovery Kit."
                          : "多设备初始化在发布 DeviceRoster v1 前中断。点击下方按钮续接完成并获取 Recovery Kit。")
                      : (en
                          ? "Single-Mac setups do not need an Owner key. Initialize multi-device management when you are ready to pair a 2nd Mac or iPhone."
                          : "单台 Mac 使用无需初始化 Owner 根密钥。准备好接入第 2 台 Mac 或 iPhone 时，再点击下方按钮初始化并备份 Recovery Kit。")}
                  </p>
                  <div className="uplink-actions">
                    <button
                      type="button"
                      className="button-primary"
                      disabled={Boolean(busy) || !relaySupportsRoster}
                      onClick={() => void handleInitOwner()}
                    >
                      {busy === "init-owner"
                        ? (en ? "Initializing…" : "正在初始化…")
                        : status?.anchored
                          ? (en ? "Resume Owner Initialization" : "续接完成多设备初始化")
                          : (en ? "Initialize Multi-Device Owner & Recovery Kit" : "初始化多设备管理并生成 Recovery Kit")}
                    </button>
                  </div>
                </section>
              ) : null}

              {recoveryKit && status?.isPrimaryOwner ? (
                <section className="uplink-subcard" aria-label="Recovery Kit">
                  <div className="uplink-subcard__head">
                    <strong className="uplink-subcard__title">Recovery Kit · {recoveryKit.spaceId}</strong>
                    {savedToKeychain ? (
                      <span className="settings-chip settings-chip--ok">{en ? "Saved to Apple Keychain" : "已保存到苹果钥匙串"}</span>
                    ) : null}
                    <button type="button" className="button-secondary" onClick={() => setRecoveryKit(undefined)}>
                      {en ? "Hide" : "隐藏"}
                    </button>
                  </div>
                  <p className="uplink-callout--warn">
                    {en
                      ? "Keep this code private. The full Recovery Kit includes the Space and relay details needed on a new Mac."
                      : "请勿分享恢复码。完整 Recovery Kit 包含在新 Mac 上接管所需的空间和中继信息。"}
                  </p>
                  <pre className="uplink-code-block" data-testid="recovery-kit-code">
                    {recoveryKit.code}
                  </pre>
                  {migrationNote ? <p className="uplink-status-note">{migrationNote}</p> : null}
                  <div className="uplink-actions">
                    <button
                      type="button"
                      className="button-secondary"
                      onClick={() => void copyText("kit", JSON.stringify(recoveryKit, null, 2))}
                    >
                      {copied === "kit" ? <CheckSymbol size={12} /> : null}
                      {copied === "kit" ? (en ? "Copied" : "已复制") : (en ? "Copy Full Recovery Kit" : "复制完整 Recovery Kit")}
                    </button>
                    <button
                      type="button"
                      className="button-primary"
                      disabled={Boolean(busy) || !keychainStatus?.available || savedToKeychain}
                      onClick={() => void handleSaveToKeychain()}
                    >
                      {busy === "save-kit" ? (en ? "Saving…" : "保存中…")
                        : (en ? "Save to Apple iCloud Keychain" : "保存到苹果 iCloud 钥匙串")}
                    </button>
                    {!status.recoveryKitAcknowledged ? (
                      <button
                        type="button"
                        className="button-secondary"
                        disabled={Boolean(busy)}
                        onClick={() => void handleAckRecoveryKit()}
                      >
                        {en ? "I have saved this Recovery Kit" : "我已妥善保存 Recovery Kit"}
                      </button>
                    ) : null}
                  </div>
                  {savedToKeychain ? (
                    <p className="uplink-callout--ok" role="status">
                      {en
                        ? "To sync this kit to your other Macs with end-to-end encryption, turn on Sync this Mac in System Settings → Apple Account → iCloud → Passwords & Keychain."
                        : "在「系统设置 → Apple 账户 → iCloud → 密码与钥匙串」中开启「同步此 Mac」，即可通过端到端加密同步到其他 Mac。"}
                    </p>
                  ) : keychainStatus && !keychainStatus.available ? (
                    <p className="uplink-subcard__hint">{keychainHint(keychainStatus.reason, en)}</p>
                  ) : null}
                </section>
              ) : null}

              {status?.anchored && status.rosterVersion > 0 ? (
                <>
                  <div className="uplink-summary-bar">
                    <div className="uplink-summary-bar__items">
                      <span className="uplink-summary-bar__item">
                        <span className="uplink-summary-bar__label">{en ? "Owner epoch" : "Owner 代次"}</span>
                        <code>{status.rootEpoch ?? 1}</code>
                      </span>
                      <span className="uplink-summary-bar__item">
                        <span className="uplink-summary-bar__label">{en ? "Roster" : "名单版本"}</span>
                        <code>v{status.rosterVersion}</code>
                      </span>
                      <span className={`settings-chip${status.isPrimaryOwner ? " settings-chip--ok" : ""}`}>
                        {status.isPrimaryOwner
                          ? (en ? "Primary Owner" : "当前为主控设备")
                          : (en ? "Secondary (read-only)" : "附属设备（仅同步）")}
                      </span>
                    </div>
                    {status.isPrimaryOwner && !recoveryKit ? (
                      <button
                        type="button"
                        className="button-secondary"
                        disabled={Boolean(busy)}
                        onClick={() => void handleExportRecoveryKit()}
                      >
                        {en ? "View / Backup Recovery Kit" : "查看 / 备份 Recovery Kit"}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="button-secondary"
                      disabled={Boolean(busy)}
                      onClick={() => void handleSyncRoster()}
                    >
                      {busy === "sync-roster" ? (en ? "Syncing…" : "同步中…") : (en ? "Sync Roster" : "立即同步名单")}
                    </button>
                  </div>

                  {status.isPrimaryOwner ? (
                    <section className="uplink-subcard" aria-label={en ? "Pair new device" : "配对新设备"}>
                      <strong className="uplink-subcard__title">{en ? "Add Another Device (Mac / iPhone)" : "添加新设备（第 2 台 Mac / iPhone）"}</strong>
                      <div className="uplink-field-grid uplink-field-grid--three">
                        <label className="uplink-field">
                          <span>{en ? "Device type" : "设备类型"}</span>
                          <select
                            aria-label={en ? "Device type" : "设备类型"}
                            value={pairDeviceType}
                            onChange={(e) => setPairDeviceType(e.target.value as UplinkDeviceType)}
                          >
                            <option value="ios">iPhone / iPad (iOS)</option>
                            <option value="macos">Mac (macOS)</option>
                          </select>
                        </label>
                        <label className="uplink-field">
                          <span>{en ? "Label (optional)" : "设备备注名（可选）"}</span>
                          <input
                            type="text"
                            value={pairDeviceName}
                            placeholder={pairDeviceType === "ios" ? "My iPhone" : "Work MacBook"}
                            onChange={(e) => setPairDeviceName(e.target.value)}
                          />
                        </label>
                        <label className="uplink-field">
                          <span>{en ? "Mobile scope" : "移动端权限"}</span>
                          <select
                            aria-label={en ? "Mobile scope" : "移动端权限"}
                            value={pairMobileScope}
                            onChange={(e) => setPairMobileScope(e.target.value as UplinkMobileScope)}
                          >
                            <option value="full-control">{en ? "Full control" : "完全控制"}</option>
                            <option value="terminal-only">{en ? "Terminal only" : "仅终端"}</option>
                            <option value="read-only">{en ? "Read-only" : "只读观察"}</option>
                          </select>
                        </label>
                      </div>
                      <div className="uplink-actions">
                        <button
                          type="button"
                          className="button-primary"
                          disabled={Boolean(busy)}
                          onClick={() => void handleCreatePairSession()}
                        >
                          {busy === "create-pair"
                            ? (en ? "Generating…" : "生成中…")
                            : (en ? "Generate One-Time Pairing Link / QR Payload" : "生成一次性配对链接 / App 内扫码载荷")}
                        </button>
                      </div>

                      {session ? (
                        <div className="uplink-qr-stage" data-testid="oob-pairing-session">
                          <p
                            className={`uplink-qr-stage__status ${
                              session.stage === "expired" || session.stage === "failed"
                                ? "dialog-error"
                                : session.stage === "roster-published"
                                  ? "uplink-callout--ok"
                                  : "uplink-status-note"
                            }`}
                            role={session.stage === "expired" || session.stage === "failed" ? "alert" : "status"}
                          >
                            {session.stage === "roster-published"
                              ? (en
                                  ? `Paired & published DeviceRoster v${session.rosterVersion ?? ""}!`
                                  : `配对完成，已自动签发 DeviceRoster v${session.rosterVersion ?? ""}！`)
                              : session.stage === "expired"
                                ? (en
                                    ? "This one-time pairing link has expired. Generate a new link to pair."
                                    : "本次一次性配对链接已过期，请重新生成。")
                                : session.stage === "cancelled"
                                  ? (en ? "Pairing session cancelled." : "本次配对已取消。")
                                  : session.stage === "failed"
                                    ? (en
                                        ? `Pairing failed: ${session.lastError ?? "unknown error"}`
                                        : `配对失败：${session.lastError ?? "未知错误"}`)
                                    : (en
                                        ? "Waiting for the new device to enroll and prove possession (expires in 10 min)…"
                                        : "等待新设备完成注册与带外校验（10 分钟内有效，单次使用）…")}
                          </p>
                          {(session.stage === "waiting-device" || session.stage === "proof-verified") &&
                          session.pairingUri.trim().length > 0 ? (
                            <>
                              <p className="uplink-subcard__hint">
                                {session.deviceType === "ios"
                                  ? (en
                                      ? "Scan this QR strictly inside the ELO iOS app (never open via external system URL handlers)."
                                      : "请在 ELO iOS App 内扫描下方二维码或粘贴配对载荷（勿通过系统外部 URL 协议打开）。")
                                  : (en
                                      ? "Paste this link into Settings -> Devices -> Join with Link on your 2nd Mac."
                                      : "在第 2 台 Mac 的「多设备管理 → 粘贴配对链接加入」中粘贴下方链接。")}
                              </p>
                              <div className="uplink-qr-frame">
                                <QrCodeSvg
                                  value={session.pairingUri}
                                  pixelSize={196}
                                  label={en ? "One-time OOB pairing QR code" : "一次性带外配对二维码"}
                                />
                              </div>
                              <pre className="uplink-code-block" data-testid="oob-pairing-uri">
                                {session.pairingUri}
                              </pre>
                              <div className="uplink-actions">
                                <button
                                  type="button"
                                  className="button-secondary"
                                  onClick={() => void copyText("pair", session.pairingUri)}
                                >
                                  {copied === "pair" ? <CheckSymbol size={12} /> : null}
                                  {copied === "pair"
                                    ? (en ? "Copied" : "已复制")
                                    : (en ? "Copy Pairing URI" : "复制配对链接")}
                                </button>
                                <button
                                  type="button"
                                  className="button-secondary"
                                  disabled={Boolean(busy)}
                                  onClick={() => void handleCancelPairSession()}
                                >
                                  {en ? "Cancel Pairing" : "取消本次配对"}
                                </button>
                              </div>
                            </>
                          ) : null}
                        </div>
                      ) : null}
                    </section>
                  ) : null}

                  <section className="uplink-subcard" aria-label={en ? "Authorized devices" : "已授权设备列表"}>
                    <div className="uplink-subcard__head">
                      <strong className="uplink-subcard__title">
                        {en
                          ? `Authorized Devices (${status.devices.length})`
                          : `已授权设备（${status.devices.length}）`}
                      </strong>
                    </div>
                    <ul className="uplink-device-list">
                      {status.devices.map((device) => (
                        <li key={device.grant_id} className="uplink-device-row">
                          <div className="uplink-device-row__info">
                            <div className="uplink-device-row__title">
                              <strong>{device.name}</strong>
                              {device.client_id === status.ownerClientId ? (
                                <span className="settings-chip settings-chip--ok">
                                  {en ? "Primary Owner" : "主控"}
                                </span>
                              ) : null}
                            </div>
                            <span className="uplink-device-row__meta">
                              {device.device_type.toUpperCase()} · {device.allowed_targets.join(" + ")}
                            </span>
                          </div>
                          {status.isPrimaryOwner && device.client_id !== status.ownerClientId ? (
                            <button
                              type="button"
                              className="button-secondary button-danger"
                              disabled={Boolean(busy)}
                              onClick={() => void handleRevokeDevice(device.client_id, device.name)}
                            >
                              {en ? "Revoke" : "撤销"}
                            </button>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  </section>

                  {revocation ? (
                    <section className="uplink-subcard" aria-label={en ? "Revocation status" : "撤销生效明细"}>
                      <strong className="uplink-subcard__title">
                        {en
                          ? `Revocation Report (Roster v${revocation.rosterVersion})`
                          : `撤销生效明细（名单 v${revocation.rosterVersion}）`}
                      </strong>
                      <ul className="uplink-revocation-list">
                        <li>
                          {en ? "1. Relay client revoked: " : "1. 中继平台已吊销："}
                          {stepLabel(revocation.steps.relayClientRevoked, en)}
                        </li>
                        <li>
                          {en ? "2. New DeviceRoster published: " : "2. 新版签名名单已发布："}
                          {stepLabel(revocation.steps.rosterPublished, en)}
                        </li>
                        <li>
                          {en ? "3. Hosts applying Noise & SSH key removal: " : "3. 主机移除 Noise 授权与托管 SSH 密钥："}
                          {revocation.steps.hostsAppliedRemoval.length === 0
                            ? (en ? "No hosts" : "暂无主机")
                            : revocation.steps.hostsAppliedRemoval
                                .map((h) => `${h.hostId} (${stepLabel(h.status, en)})`)
                                .join(", ")}
                        </li>
                        <li>
                          {en ? "4. Active Uplink tunnels terminated: " : "4. 中继活跃隧道已切断："}
                          {stepLabel(revocation.steps.uplinkTunnelsTerminated, en)}
                        </li>
                        <li>
                          {en ? "5. Direct LAN SSH boundary: " : "5. 局域网直连 SSH 边界："}
                          {revocation.steps.directLanSshBoundaryNote}
                        </li>
                      </ul>
                    </section>
                  ) : null}
                </>
              ) : null}
            </>
          ) : null}

          {tab === "join" ? (
            <section className="uplink-subcard">
              <label className="uplink-field">
                <span>{en ? "One-time OOB pairing link" : "一次性带外配对链接（elo-uplink://pair/v1?...）"}</span>
                <textarea
                  className="uplink-input--mono"
                  rows={3}
                  value={joinUri}
                  aria-invalid={joinUriInvalid}
                  placeholder="elo-uplink://pair/v1?url=..."
                  onChange={(e) => setJoinUri(e.target.value)}
                />
                {joinUriInvalid ? (
                  <p className="uplink-field__error" role="alert">
                    {en
                      ? "Invalid pairing link. Paste a complete elo-uplink://pair/v1?... link generated by your Primary Owner Mac."
                      : "无法识别该配对链接，请粘贴主控 Mac 生成的完整 elo-uplink://pair/v1?... 链接。"}
                  </p>
                ) : null}
              </label>
              <label className="uplink-field">
                <span>{en ? "This Mac's name (optional)" : "本台 Mac 备注名（可选）"}</span>
                <input
                  type="text"
                  value={joinDeviceName}
                  placeholder="MacBook Air"
                  onChange={(e) => setJoinDeviceName(e.target.value)}
                />
              </label>
              <div className="uplink-actions">
                <button
                  type="button"
                  className="button-primary"
                  disabled={Boolean(busy) || !joinUriValid}
                  onClick={() => void handleAcceptPairing()}
                >
                  {busy === "accept-pair"
                    ? (en ? "Joining…" : "正在接入并同步主机…")
                    : (en ? "Join Space & Sync Hosts" : "加入空间并自动同步主机")}
                </button>
              </div>
              {joinResult ? (
                <p className="uplink-callout--ok" role="status">
                  {en
                    ? `Joined space ${joinResult.space.spaceId} and synced ${joinResult.syncedHostIds.length} host(s).`
                    : `已接入空间 ${joinResult.space.spaceId}，同步了 ${joinResult.syncedHostIds.length} 台主机。`}
                </p>
              ) : null}
            </section>
          ) : null}

          {tab === "recover" && keychainStatus?.available && keychainStatus.savedKits.length > 0 ? (
            <section className="uplink-subcard" aria-label={en ? "Apple iCloud Keychain" : "苹果 iCloud 钥匙串"}>
              <strong className="uplink-subcard__title">{en ? "Apple iCloud Keychain" : "苹果 iCloud 钥匙串"}</strong>
              <ul className="uplink-device-list">
                {keychainStatus.savedKits.map((kit) => {
                  const host = new URL(kit.relayUrl).host;
                  return (
                    <li className="uplink-device-row uplink-kit-row" key={kit.spaceId}>
                      <div className="uplink-device-row__info">
                        <strong>{kit.spaceId}</strong>
                        <span className="uplink-device-row__meta">{host}</span>
                        <span className="uplink-device-row__meta">
                          {en ? "Owner epoch" : "Owner 代次"} {kit.rootEpoch} · {kit.ownerPubDigest}
                        </span>
                      </div>
                      <form className="uplink-actions" onSubmit={async (event) => {
                        event.preventDefault();
                        if (busy) return;
                        const form = event.currentTarget;
                        const confirmed = await confirmAction({
                          message: en
                            ? `Make this Mac Primary Owner of ${kit.spaceId} on ${host} and revoke the previous Owner device?`
                            : `确认接管 ${host} 上的空间「${kit.spaceId}」并移除原主控设备？`,
                          danger: true,
                        });
                        if (!confirmed || !form.isConnected) return;
                        const spaceKey = String(new FormData(form).get("spaceKey") ?? "").trim();
                        await handleRecoverOwner({ spaceId: kit.spaceId, ...(spaceKey && { spaceKey }) });
                      }}>
                        <details>
                          <summary>{en ? "New Mac? Enter Space key" : "新 Mac？填写空间密钥"}</summary>
                          <label className="uplink-field">
                            <span>{en ? "Space key (only for enrollment)" : "空间密钥（仅首次注册需要）"}</span>
                            <input type="password" name="spaceKey" autoComplete="off" />
                          </label>
                        </details>
                        <button type="submit" className="button-primary" disabled={Boolean(busy)}>
                          {en ? "Recover from Apple Keychain" : "从苹果钥匙串校验并接管"}
                        </button>
                      </form>
                    </li>
                  );
                })}
              </ul>
            </section>
          ) : null}

          {tab === "recover" ? (
            <section className="uplink-subcard">
              <p className="uplink-subcard__hint">
                {en
                  ? "Use your offline Recovery Kit (`ELO-RK1-...`) only if your Primary Owner Mac is lost or broken. This promotes the current Mac to Primary Owner and revokes the previous Owner device."
                  : "仅当原主控 Mac 损坏或丢失时使用离线 Recovery Kit（ELO-RK1-...）。验证通过后，本台 Mac 将接管空间主控权并移除旧主控设备。"}
              </p>
              <label className="uplink-field">
                <span>{en ? "Recovery Kit code" : "Recovery Kit 恢复码"}</span>
                <input
                  type="text"
                  className="uplink-input--mono"
                  value={recoveryCode}
                  aria-invalid={recoveryCodeInvalid}
                  placeholder="ELO-RK1-XXXXX-..."
                  onChange={(e) => setRecoveryCode(e.target.value)}
                />
                {recoveryCodeInvalid ? (
                  <p className="uplink-field__error" role="alert">
                    {en
                      ? "Invalid Recovery Kit format. Paste the ELO-RK1-... code or full JSON bundle."
                      : "恢复码格式无效，请粘贴 ELO-RK1-... 恢复码或完整 Recovery Kit JSON。"}
                  </p>
                ) : null}
              </label>
              <div className="uplink-actions">
                <button
                  type="button"
                  className="button-primary"
                  disabled={Boolean(busy) || !recoveryCodeValid}
                  onClick={() => void handleRecoverOwner()}
                >
                  {busy === "recover-owner"
                    ? (en ? "Recovering…" : "正在校验并接管…")
                    : (en ? "Verify Recovery Kit & Promote This Mac" : "校验恢复码并接管主控权")}
                </button>
              </div>
            </section>
          ) : null}
        </div>

        <footer>
          <button type="button" className="button-secondary" onClick={onClose}>
            {en ? "Done" : "完成"}
          </button>
        </footer>
      </div>
    </div>
  );
}
