import { useCallback, useEffect, useRef, useState } from "react";
import type { Language } from "../../../shared/contracts";
import { uplinkChannels } from "../../../shared/uplink/channels";
import {
  isSyntheticUplinkAddress,
  type HostBinding,
  type HostRoutePolicy,
  type HostSummarySyncStatus,
  type HostUplinkRuntimeState,
  type UplinkDeployCoreInput,
  type UplinkDeployCoreResult,
  type UplinkCapabilityReport,
  type UplinkOnboardingOperation,
  type UplinkOnboardingStage,
} from "../../../shared/uplink/contracts";
import { confirmAction } from "../components/ConfirmSheet";
import { activeLanguage } from "../locale";
import "./uplink-settings.css";

type Invoke = <T>(channel: string, payload?: unknown) => Promise<T>;
const bridgeInvoke: Invoke = (channel, payload) => window.moshi.invoke(channel, payload);

export interface HostUplinkStatusResponse {
  spaceConfigured: boolean;
  binding?: HostBinding;
  runtime?: HostUplinkRuntimeState;
  operation?: UplinkOnboardingOperation;
  summarySyncStatus?: HostSummarySyncStatus;
}

function summarySyncLabel(status: HostSummarySyncStatus, enabled: boolean, en: boolean): string {
  const labels: Record<HostSummarySyncStatus, [string, string]> = {
    off: ["", ""],
    pending: enabled ? ["正在同步…", "Syncing…"] : ["正在移除远端配置…", "Removing remote settings…"],
    waiting: enabled ? ["连接后将自动同步", "Will sync on connection"] : ["连接后将移除远端密钥", "Will remove the key on connection"],
    synced: ["模型配置已同步", "Model settings synced"],
    removed: ["已移除远端配置", "Remote settings removed"],
    unconfigured: ["AI 总结未启用或配置不完整，已移除远端配置", "AI summaries are off or incomplete. Remote settings removed."],
    failed: ["同步失败，重新连接后将重试", "Sync failed. Will retry on reconnect."],
  };
  return labels[status]?.[en ? 1 : 0] ?? "";
}

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "");
}

function stageLabel(stage: UplinkOnboardingStage, en: boolean): string {
  const labels: Record<UplinkOnboardingStage, [string, string]> = {
    preflight: ["检查远端环境…", "Checking remote host…"],
    staged: ["上传 elo-uplink 二进制…", "Uploading elo-uplink binary…"],
    "identity-persisted": ["生成并持久化远端身份…", "Persisting host identity…"],
    registered: ["向中继平台登记主机…", "Registering host on relay…"],
    authorized: ["写入本机公钥白名单…", "Authorizing this Mac…"],
    "service-started": ["启动远端守护服务…", "Starting remote service…"],
    "control-online": ["等待中继控制信道上线…", "Waiting for relay control…"],
    "ssh-verified": ["端到端验证 SSH 与能力…", "Verifying end-to-end SSH…"],
    committed: ["已提交配置", "Committed"],
    failed: ["上次开启中断（可续接重试）", "Interrupted (resumable)"],
  };
  const pair = labels[stage];
  return en ? pair[1] : pair[0];
}

function persistenceNote(capabilities: UplinkCapabilityReport | undefined, en: boolean): string | undefined {
  switch (capabilities?.persistence) {
    case "systemd-linger":
    case "launchd":
    case "unknown":
    case undefined:
      return undefined;
    case "systemd-no-linger":
      return en
        ? "systemd user linger is disabled on this host. Ask an administrator to run `sudo loginctl enable-linger <user>`, otherwise uplink will stop after your last SSH session exits."
        : "远端未开启 systemd Linger。请执行 `sudo loginctl enable-linger <用户>`，否则最后一个 SSH 会话断开后中继服务会随之退出。";
    case "ephemeral-nohup":
      return en
        ? "No user systemd or launchd session detected; running in ephemeral background mode (will need re-enabling after host reboot)."
        : "未检测到用户态 systemd 或 launchd 会话，当前以非常驻后台模式运行（主机重启后需重新开启）。";
  }
}

function statusBadge(data: HostUplinkStatusResponse | undefined, loading: boolean, en: boolean): { text: string; on: boolean; warn?: boolean } {
  if (loading && !data) return { text: en ? "Checking…" : "检查中…", on: false };
  if (!data?.spaceConfigured) return { text: en ? "Relay not configured" : "未配置中继空间", on: false };
  const rt = data.runtime;
  if (targetChanged(data)) return { text: en ? "Target changed" : "目标已变更", on: false, warn: true };
  if (!data.binding) return { text: en ? "Not enabled" : "未开启", on: false };
  if (rt?.identityConflict) return { text: en ? "Identity conflict" : "身份冲突", on: false, warn: true };
  if (rt?.credentialState === "locked") return { text: en ? "Keychain locked" : "钥匙串已锁定", on: false, warn: true };
  if (rt?.activeRoute === "uplink" && rt.relayHostOnline) return { text: en ? "Active · Uplink" : "运行中 · 中继", on: true };
  if (rt?.relayHostOnline) {
    return isSyntheticUplinkAddress(data.binding.boundTarget.address)
      ? { text: en ? "Ready · Relay" : "就绪 · 中继", on: true }
      : { text: en ? "Ready · Direct" : "就绪 · 直连", on: true };
  }
  return { text: en ? "Offline" : "离线", on: false, warn: true };
}

// hostStatus only returns valid bindings. The resolver reports a prior binding
// on a different target separately from the normal "not-bound" state.
function targetChanged(data?: HostUplinkStatusResponse): boolean {
  return !!data?.spaceConfigured && data.runtime?.bindingValid === false
    && data.runtime.bindingInvalidReason === "target-changed";
}

/**
 * Per-host Remote Host Uplink management panel (RFC 0001 v2.3).
 * Embeds cleanly inside HostEditor right alongside HostHooksPanel.
 */
export function HostUplinkPanel({
  hostId,
  language,
  invoke = bridgeInvoke,
}: {
  hostId: string;
  language?: Language;
  invoke?: Invoke;
}): React.JSX.Element {
  const en = activeLanguage(language) === "en";
  const [data, setData] = useState<HostUplinkStatusResponse>();
  const [busy, setBusy] = useState<"loading" | "enable" | "policy" | "revoke" | "decommission" | "attach" | "core" | "summary" | undefined>("loading");
  const [enableHooks, setEnableHooks] = useState(true);
  const [core, setCore] = useState<UplinkDeployCoreResult>();
  const [directAddress, setDirectAddress] = useState("");
  const [directPort, setDirectPort] = useState("");
  const [error, setError] = useState<string>();
  const request = useRef(0);

  const load = useCallback(async () => {
    const id = ++request.current;
    setBusy("loading");
    setError(undefined);
    try {
      const next = await invoke<HostUplinkStatusResponse | undefined>(uplinkChannels.hostStatus, { hostId });
      if (id === request.current && next && typeof next === "object" && typeof next.spaceConfigured === "boolean") {
        setData(next);
      }
    } catch (caught) {
      if (id === request.current) setError(errorText(caught));
    } finally {
      if (id === request.current) setBusy(undefined);
    }
  }, [hostId, invoke]);

  useEffect(() => {
    setData(undefined);
    setCore(undefined);
    setEnableHooks(true);
    void load();
    return () => { request.current++; };
  }, [load]);

  const deployCore = async () => {
    const id = ++request.current;
    setBusy("core");
    setCore(undefined);
    setError(undefined);
    try {
      const input: UplinkDeployCoreInput = { hostId, enableHooks };
      const result = await invoke<UplinkDeployCoreResult>(uplinkChannels.hostDeployCore, input);
      if (id === request.current) setCore(result);
    } catch (caught) {
      if (id === request.current) setError(errorText(caught));
    } finally {
      if (id === request.current) setBusy(undefined);
    }
  };

  const runAction = async (
    kind: "enable" | "policy" | "revoke" | "decommission" | "attach" | "summary",
    channel: string,
    payload: unknown,
  ): Promise<void> => {
    const id = ++request.current;
    setBusy(kind);
    setError(undefined);
    try {
      const res = await invoke<HostUplinkStatusResponse | unknown>(channel, payload);
      if (id !== request.current) return;
      if (res && typeof res === "object" && typeof (res as HostUplinkStatusResponse).spaceConfigured === "boolean") {
        setData(res as HostUplinkStatusResponse);
      } else {
        const refreshed = await invoke<HostUplinkStatusResponse | undefined>(uplinkChannels.hostStatus, { hostId });
        if (id === request.current && refreshed && typeof refreshed === "object" && typeof refreshed.spaceConfigured === "boolean") {
          setData(refreshed);
        }
      }
    } catch (caught) {
      if (id === request.current) setError(errorText(caught));
    } finally {
      if (id === request.current) setBusy(undefined);
    }
  };

  const badge = statusBadge(data, busy === "loading", en);
  const binding = data?.binding;
  const summaryEnabled = binding?.summarySyncEnabled === true;
  const summaryLabel = en ? "Sync AI summary model to this host (offline auto-titles & summaries)" : "同步 AI 总结模型到该主机（离线自动总结标题与进展）";
  const syncStatus = data?.summarySyncStatus ?? (summaryEnabled ? "pending" : "off");
  useEffect(() => {
    if (!binding || busy || (!summaryEnabled && (syncStatus === "off" || syncStatus === "removed"))) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    // Poll only the local sync state. Refreshing hostStatus would also probe the relay.
    const poll = async () => {
      try {
        const status = await invoke<HostSummarySyncStatus>(uplinkChannels.hostSummarySyncStatus, { hostId });
        if (!cancelled) setData((previous) => previous && { ...previous, summarySyncStatus: status });
      } catch { /* The binding may have just changed. */ }
      if (!cancelled) timer = setTimeout(poll, 2000);
    };
    timer = setTimeout(poll, syncStatus === "pending" ? 750 : 2000);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [binding, busy, hostId, invoke, summaryEnabled, syncStatus]);
  const synthetic = binding && isSyntheticUplinkAddress(binding.boundTarget.address);
  const runtime = data?.runtime;
  const caps = runtime?.capabilities ?? binding?.capabilities;
  const policy: HostRoutePolicy = runtime?.routePolicy ?? binding?.routePolicy ?? "auto";
  const persistWarn = persistenceNote(caps, en);
  const hasResumableOp = Boolean(data?.operation && data.operation.stage !== "committed");

  return (
    <section className="host-hooks host-uplink" aria-label={en ? "Remote host uplink" : "加密中继通道"}>
      <div className="host-hooks__header">
        <strong>{en ? "Encrypted Relay Backup (Uplink)" : "加密中继备份（Uplink）"}</strong>
        <span
          className={`host-hooks__badge${badge.on ? " host-hooks__badge--on" : badge.warn ? " host-uplink__badge--warn" : ""}`}
        >
          {badge.text}
        </span>
      </div>

      <p className="host-hooks__hint">
        {synthetic
          ? en
            ? "This host uses the encrypted relay. Attach a direct address to enable direct SSH and automatic switching."
            : "这台主机通过加密中继连接。绑定直连地址后即可使用 SSH 直连和智能切换。"
          : en
            ? "Deploys standalone elo-uplink on this remote Linux or macOS host over SSH so ELO automatically switches to an end-to-end encrypted 443/WSS relay whenever your VPN or proxy drops."
            : "通过现有 SSH 在远端 Linux / macOS 主机部署独立二进制 elo-uplink；当代理抽风或 VPN 断连时，自动切换至端到端加密的 443/WSS 中继通道，不影响正在运行的终端与 Agent 会话。"}
      </p>

      {!data?.spaceConfigured && data ? (
        <p className="uplink-callout--warn">
          {en
            ? "Configure your Relay Space URL and Space Key in Settings first to enable one-click relay backup."
            : "请先在设置中配置自建中继地址与 Space Key，再为单台主机一键开启中继备份。"}
        </p>
      ) : null}

      {runtime?.identityConflict ? (
        <p className="dialog-error" role="alert">
          {en
            ? "Host identity conflict detected (possible cloned VM sharing the same uplink identity). Run `elo-uplink reset-identity` on the cloned host and re-enable."
            : "检测到远端主机身份冲突（可能是磁盘克隆机共用了同一份中继身份）。请在克隆机上执行 `elo-uplink reset-identity` 后重新开启。"}
        </p>
      ) : null}

      {targetChanged(data) ? (
        <p className="uplink-callout--warn" role="alert">
          {en
            ? "The host address, port, or username changed after uplink was enabled. Re-enable uplink to verify and bind the updated target."
            : "主机的地址、端口或用户名已变更，旧中继绑定已自动失效。请重新开启中继以核验并绑定新目标。"}
        </p>
      ) : null}

      {hasResumableOp && data?.operation ? (
        <p className="uplink-callout--warn" role="status">
          {en
            ? `Onboarding status: ${stageLabel(data.operation.stage, true)}${data.operation.lastError ? ` — ${data.operation.lastError}` : ""}`
            : `开启进度：${stageLabel(data.operation.stage, false)}${data.operation.lastError ? ` — ${data.operation.lastError}` : ""}`}
        </p>
      ) : null}

      {binding ? (
        <div className="host-uplink__policy">
          <label className="uplink-field">
            <span>{en ? "Route policy" : "连接路由策略"}</span>
            <select
              aria-label={en ? "Route policy" : "连接路由策略"}
              value={synthetic ? "uplink-only" : policy}
              disabled={synthetic || Boolean(busy)}
              onChange={(event) => {
                const nextPolicy = event.target.value as HostRoutePolicy;
                void runAction("policy", uplinkChannels.hostSetPolicy, { hostId, routePolicy: nextPolicy });
              }}
            >
              {!synthetic && <option value="auto">{en ? "Auto (Direct SSH first, fallback to Relay)" : "智能切换（优先直连 SSH，不通自动切中继）"}</option>}
              <option value="uplink-only">{en ? "Relay only (Always via Uplink)" : "仅走中继（始终经 443/WSS 加密隧道）"}</option>
              {!synthetic && <option value="ssh-only">{en ? "Direct SSH only (Pause relay)" : "仅直连 SSH（暂停使用中继）"}</option>}
            </select>
          </label>

          {synthetic ? (
            <div className="uplink-field">
              <span>{en ? "Attach direct LAN address (optional, enables Auto dual-path)" : "绑定局域网直连 IP（可选，开启智能双路径切换）"}</span>
              <div className="host-uplink__attach-row">
                <input
                  type="text"
                  className="uplink-input--mono"
                  aria-label={en ? "Direct LAN IP or hostname" : "局域网直连 IP 或主机名"}
                  placeholder="10.0.0.12"
                  value={directAddress}
                  disabled={Boolean(busy)}
                  onChange={(e) => setDirectAddress(e.target.value)}
                />
                <input
                  type="number"
                  className="uplink-input--mono"
                  aria-label={en ? "Direct SSH port" : "直连 SSH 端口"}
                  placeholder={String(binding.sshLoopbackPort)}
                  value={directPort}
                  disabled={Boolean(busy)}
                  onChange={(e) => setDirectPort(e.target.value)}
                />
                <button
                  type="button"
                  className="button-secondary"
                  disabled={Boolean(busy) || !directAddress.trim()}
                  onClick={() => {
                    const parsedPort = directPort.trim() ? Number(directPort.trim()) : undefined;
                    void runAction("attach", uplinkChannels.hostAttachDirectAddress, {
                      localHostId: hostId,
                      address: directAddress.trim(),
                      ...(parsedPort && Number.isInteger(parsedPort) ? { sshPort: parsedPort } : {}),
                      routePolicy: "auto",
                    });
                    setDirectAddress("");
                    setDirectPort("");
                  }}
                >
                  {busy === "attach" ? (en ? "Attaching…" : "正在绑定…") : (en ? "Attach Direct IP" : "绑定直连地址")}
                </button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {binding && (summaryEnabled || (data?.spaceConfigured && !runtime?.identityConflict && !targetChanged(data))) ? (
        <div className="uplink-switch-group">
          <label className="uplink-switch-row">
            <span>
              <strong>{summaryLabel}</strong>
              <small>{en
                ? "This saves the provider API key on the host. Enable only for a host you trust."
                : "开启后会在远端保存模型 API 密钥。请仅为信任的主机开启。"}</small>
              <small aria-live="polite">{summarySyncLabel(syncStatus, summaryEnabled, en)}</small>
            </span>
            <input type="checkbox" role="switch" aria-label={summaryLabel} checked={summaryEnabled}
              disabled={Boolean(busy)}
              onChange={(event) => void runAction("summary", uplinkChannels.hostSetSummarySync, {
                hostId, enabled: event.target.checked,
              })} />
          </label>
        </div>
      ) : null}

      {caps ? (
        <ul className="host-uplink__caps" aria-label={en ? "Uplink capabilities" : "中继能力诊断"}>
          <li className={caps.controlOnline ? "host-uplink__cap--ok" : "host-uplink__cap--no"}>
            {(caps.controlOnline ? "✓ " : "✕ ") + (en ? "Relay control online" : "中继控制在线")}
          </li>
          <li className={caps.sshLogin ? "host-uplink__cap--ok" : "host-uplink__cap--no"}>
            {(caps.sshLogin ? "✓ " : "✕ ") + (en ? "SSH login over uplink" : "SSH 登录")}
          </li>
          <li className={caps.remoteExec ? "host-uplink__cap--ok" : "host-uplink__cap--no"}>
            {(caps.remoteExec ? "✓ " : "✕ ") + (en ? "Remote command execution" : "远程命令执行")}
          </li>
          <li className={caps.daemonSocketForward ? "host-uplink__cap--ok" : "host-uplink__cap--no"}>
            {(caps.daemonSocketForward ? "✓ " : "✕ ") + (en ? "Daemon socket forwarding" : "Daemon 套接字转发")}
          </li>
          <li className={caps.previewForward ? "host-uplink__cap--ok" : "host-uplink__cap--no"}>
            {(caps.previewForward ? "✓ " : "✕ ") + (en ? "Web preview / TCP forward" : "网页预览与端口转发")}
          </li>
        </ul>
      ) : null}

      {persistWarn ? <p className="uplink-callout--warn">{persistWarn}</p> : null}
      {caps?.warnings.map((warning) => <p key={warning} className="uplink-callout--warn">{warning}</p>)}
      {runtime?.lastError ? <p className="dialog-error" role="alert">{runtime.lastError}</p> : null}
      {error ? <p className="dialog-error" role="alert">{error}</p> : null}

      {binding && data?.spaceConfigured && !runtime?.identityConflict && !targetChanged(data) ? (
        <div className="host-uplink__core">
          <div className="host-uplink__core-row">
            <button
              type="button"
              className="button-secondary"
              disabled={Boolean(busy)}
              onClick={() => void deployCore()}
            >
              {busy === "core"
                ? (en ? "Deploying Core…" : "正在部署 Core…")
                : (en ? "Deploy / upgrade mobile Core" : "一键部署 / 升级手机直连 Core")}
            </button>
            <label className="uplink-checkbox">
              <input type="checkbox" checked={enableHooks} disabled={Boolean(busy)}
                onChange={(event) => setEnableHooks(event.target.checked)} />
              {en ? "Install Claude / Codex wake hooks" : "安装 Claude / Codex 唤醒钩子"}
            </label>
          </div>
          <p className="host-hooks__hint">
            {en
              ? "Shares this host’s projects, home, /workspace and /data with authorized phones. Relay may briefly reconnect."
              : "已授权的手机可访问本机项目、主目录、/workspace 和 /data。部署期间中继可能短暂重连。"}
          </p>
          <div role="status" aria-live="polite" className="host-hooks__hint">
            {busy === "core" && (en ? "Checking the host, installing Core and verifying the mobile socket…" : "正在检查主机、安装 Core 并验证手机直连套接字…")}
            {core?.socketReady && (
              <details>
                <summary>
                  {en ? `Core ${core.coreVersion} · Socket ready · ${core.roots.length} roots` : `Core ${core.coreVersion} · 套接字就绪 · ${core.roots.length} 个根目录`}
                  {core.hooksInstalled && (en ? " · Hooks installed" : " · 钩子已安装")}
                </summary>
                {core.roots.map((dir) => <div key={dir}>{dir}</div>)}
              </details>
            )}
          </div>
          {core && !core.ok && <p role="alert" className="dialog-error">{core.error || (en ? "Core deployment failed" : "Core 部署失败")}</p>}
        </div>
      ) : null}

      <div className="host-hooks__actions">
        {data?.spaceConfigured && !synthetic ? (
          <button
            type="button"
            className="button-secondary"
            disabled={Boolean(busy)}
            onClick={() => void runAction("enable", uplinkChannels.hostEnable, { hostId })}
          >
            {busy === "enable"
              ? (en ? "Enabling…" : "正在开启…")
              : hasResumableOp
                ? (en ? "Resume setup" : "继续完成开启")
                : binding
                  ? (en ? "Re-verify / Repair" : "重新校验 / 修复")
                  : (en ? "Enable relay backup" : "一键开启中继备份")}
          </button>
        ) : null}

        {binding ? (
          <>
            <button
              type="button"
              className="button-secondary"
              disabled={Boolean(busy)}
              onClick={() => {
                const msg = en
                  ? "Revoke this Mac's uplink access to this host? Other authorized Macs will keep working."
                  : "取消本台 Mac 对这台主机的中继授权？其他已授权 Mac 不受影响。";
                void (async () => {
                  if (await confirmAction({ message: msg, danger: true })) {
                    await runAction("revoke", uplinkChannels.hostRevokeThisDevice, { hostId });
                  }
                })();
              }}
            >
              {busy === "revoke" ? (en ? "Revoking…" : "正在取消…") : (en ? "Unbind this Mac" : "取消本机授权")}
            </button>
            <button
              type="button"
              className="button-secondary button-danger"
              disabled={Boolean(busy)}
              onClick={() => {
                const msg = en
                  ? "Decommission uplink globally on this remote host? ALL Macs in your Space will lose relay access to this host."
                  : "彻底退役这台远端主机的中继服务？同空间内的所有 Mac 都将失去该主机的中继连接。";
                void (async () => {
                  if (await confirmAction({ message: msg, danger: true })) {
                    await runAction("decommission", uplinkChannels.hostDecommission, { hostId });
                  }
                })();
              }}
            >
              {busy === "decommission" ? (en ? "Decommissioning…" : "正在退役…") : (en ? "Decommission host" : "彻底退役远端中继")}
            </button>
          </>
        ) : null}
      </div>
    </section>
  );
}
