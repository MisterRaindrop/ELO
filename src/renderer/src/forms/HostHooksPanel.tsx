import { useCallback, useEffect, useRef, useState } from "react";
import type { Language } from "../../../shared/contracts";
import { hookChannels, type AgentHookStatus, type HostHookStatus } from "../../../shared/hook-contracts";
import { confirmAction } from "../components/ConfirmSheet";
import { activeLanguage } from "../locale";

type Invoke = <T>(channel: string, payload?: unknown) => Promise<T>;

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^Error invoking remote method '[^']+': (Error: )?/u, "");
}

function agentLine(name: string, status: AgentHookStatus, en: boolean): string {
  if (!status.available) return en ? `${name}: Not installed` : `${name}：未安装`;
  if (!status.complete) {
    return status.installedEvents.length
      ? (en ? `${name}: Hooks incomplete` : `${name}：钩子不完整`)
      : (en ? `${name}: Not connected` : `${name}：未接入`);
  }
  if (status.untrustedEvents.length) {
    return en
      ? `${name}: Connected (${status.untrustedEvents.length} hook(s) awaiting trust in Codex)`
      : `${name}：已接入，需在 Codex 中信任 ${status.untrustedEvents.length} 个钩子`;
  }
  return en ? `${name}: Connected` : `${name}：已接入`;
}

const bridgeInvoke: Invoke = (channel, payload) => window.moshi.invoke(channel, payload);

/** Install or remove ELO's agent hooks on one host (B-3). */
export function HostHooksPanel({
  hostId,
  language,
  invoke = bridgeInvoke,
}: {
  hostId: string;
  language?: Language;
  invoke?: Invoke;
}): React.JSX.Element {
  const en = activeLanguage(language) === "en";
  const [status, setStatus] = useState<HostHookStatus>();
  const [busy, setBusy] = useState<"loading" | "install" | "uninstall" | undefined>("loading");
  const [error, setError] = useState<string>();
  // Agents read their hook settings at launch; the ones already running keep the old ones.
  const [justInstalled, setJustInstalled] = useState(false);

  // Only the latest request may update the panel (the dialog can switch hosts).
  const request = useRef(0);
  const run = useCallback(async (kind: "loading" | "install" | "uninstall", channel: string) => {
    const id = ++request.current;
    setBusy(kind);
    setError(undefined);
    try {
      const next = await invoke<HostHookStatus>(channel, hostId);
      if (id === request.current) {
        setStatus(next);
        setJustInstalled(kind === "install" && next.installed);
      }
    } catch (caught) {
      if (id === request.current) {
        if (kind === "loading") setStatus(undefined);
        setError(errorText(caught));
      }
    } finally {
      if (id === request.current) setBusy(undefined);
    }
  }, [hostId, invoke]);

  useEffect(() => {
    setStatus(undefined);
    setJustInstalled(false);
  }, [hostId]);

  useEffect(() => {
    void run("loading", hookChannels.status);
  }, [run]);

  const installed = Boolean(status?.installed);
  return (
    <section className="host-hooks" aria-label={en ? "Agent hooks" : "Agent 钩子"}>
      <div className="host-hooks__header">
        <strong>{en ? "Agent hooks" : "Agent 钩子"}</strong>
        <span className={`host-hooks__badge${installed ? " host-hooks__badge--on" : ""}`}>
          {busy === "loading" && !status
            ? (en ? "Checking…" : "检查中…")
            : !status ? (en ? "Status unknown" : "状态未知")
            : installed
              ? (en ? "Installed" : "已安装")
              : status?.scriptVersion && !status.scriptCurrent
                ? (en ? "Update needed" : "需要更新")
                : (en ? "Not installed" : "未安装")}
        </span>
      </div>
      <p className="host-hooks__hint">
        {en
          ? "Lets ELO accurately track whether Codex / Claude / Antigravity sessions are working, waiting for approval, or idle — required for Bot takeover. Appends only ELO's own entries without modifying existing hooks (including ccmux and Orca)."
          : "让 ELO 准确知道 Codex / Claude / Antigravity 会话是在工作、等待批准还是空闲，Bot 接管会话时需要它。只追加 ELO 自己的条目，不改动已有钩子（包括 ccmux 与 Orca）。"}
      </p>
      {status ? (
        <ul className="host-hooks__agents">
          <li>{agentLine("Claude Code", status.claude, en)}</li>
          <li>{agentLine("Codex", status.codex, en)}</li>
          {status.antigravity ? <li>{agentLine("Antigravity", status.antigravity, en)}</li> : null}
        </ul>
      ) : null}
      {status?.codex.untrustedEvents.length ? (
        <p className="dialog-warning">
          {en
            ? "Codex will prompt \"Hooks need review\" on next launch — confirm trust inside Codex. This is a Codex security control that ELO does not bypass."
            : "Codex 下次启动时会提示“Hooks need review”，请在 Codex 中确认信任。这是 Codex 的安全机制，ELO 不会绕过。"}
        </p>
      ) : null}
      {status?.scriptVersion && !status.scriptCurrent ? (
        <p className="dialog-warning">
          {en
            ? `The hook script on this host is outdated (v${status.scriptVersion}) and needs an update to v${status.expectedScriptVersion ?? "latest"}: click "Update hooks".`
            : `主机上的钩子脚本是旧版本（v${status.scriptVersion}），需要更新到 v${status.expectedScriptVersion ?? "新版"}：点“更新钩子”。`}
        </p>
      ) : null}
      {status?.scriptVersion && status.expectedScriptVersion && status.scriptVersion > status.expectedScriptVersion ? (
        <p className="dialog-warning">
          {en
            ? `The hook script on this host (v${status.scriptVersion}) is newer than this ELO build and may have been installed by a newer version; reinstalling will not downgrade it.`
            : `主机上的钩子脚本（v${status.scriptVersion}）比当前 ELO 的版本新，可能由更新的 ELO 安装；重新安装不会降级脚本。`}
        </p>
      ) : null}
      {status && !status.tmuxSupported ? (
        <p className="dialog-warning">
          {en
            ? `Hooks require tmux 3.0 or newer; this host has ${status.tmuxVersion || "tmux not installed"}.`
            : `钩子需要 tmux 3.0 或更新版本，这台主机是 ${status.tmuxVersion || "未安装 tmux"}。`}
        </p>
      ) : null}
      {justInstalled ? (
        <p className="dialog-warning">
          {en
            ? "Already-running Codex / Claude Code sessions must be restarted for hooks to take effect; Bots can only take over restarted sessions."
            : "已经在运行的 Codex / Claude Code 要退出后重新启动，钩子才会生效；Bot 只能接管重新启动后的会话。"}
        </p>
      ) : null}
      {status?.notes?.map((note) => <p key={note} className="dialog-warning">{note}</p>)}
      {error ? <p className="dialog-error" role="alert" title={error}>{status ? error
        : en ? "Could not check hooks. Check the host connection and retry." : "无法获取钩子状态，请检查主机连接后重试。"}</p> : null}
      <div className="host-hooks__actions">
        {installed ? (
          <button
            type="button"
            className="button-secondary"
            disabled={Boolean(busy)}
            onClick={() => {
              const promptText = en
                ? "Uninstall ELO hooks on this host? Other existing hooks will not be affected."
                : "卸载这台主机上的 ELO 钩子？已有的其他钩子不受影响。";
              void (async () => {
                if (await confirmAction({ message: promptText, danger: true })) {
                  await run("uninstall", hookChannels.uninstall);
                }
              })();
            }}
          >{busy === "uninstall" ? (en ? "Uninstalling…" : "正在卸载…") : (en ? "Uninstall hooks" : "卸载钩子")}</button>
        ) : null}
        {status ? <button
          type="button"
          className="button-secondary"
          disabled={Boolean(busy)}
          onClick={() => void run("install", hookChannels.install)}
        >{busy === "install"
          ? (en ? "Installing…" : "正在安装…")
          : installed
            ? (en ? "Reinstall" : "重新安装")
            : status?.scriptVersion && !status.scriptCurrent
              ? (en ? "Update hooks" : "更新钩子")
              : (en ? "Install hooks" : "一键安装")}</button> : error ? (
          <button type="button" className="button-secondary" disabled={Boolean(busy)}
            onClick={() => void run("loading", hookChannels.status)}>{en ? "Retry" : "重试"}</button>
        ) : null}
      </div>
    </section>
  );
}
