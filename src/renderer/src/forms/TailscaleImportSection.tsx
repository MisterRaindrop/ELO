import { useCallback, useEffect, useState } from "react";
import type { HostRecord, Language } from "../../../shared/contracts";
import { tailscaleChannels } from "../../../shared/uplink/channels";
import type { TailscaleDiscoveryResult, TailscalePeerRecord } from "../../../shared/uplink/contracts";
import type { HostFormDraft } from "./HostDialog";
import { SettingsIcon } from "./settings-icons";

type Invoke = <T>(channel: string, payload?: unknown) => Promise<T>;
const bridgeInvoke: Invoke = (channel, payload) => window.moshi.invoke(channel, payload);

export function draftFromTailscalePeer(
  peer: TailscalePeerRecord,
  localUser: string | undefined,
): HostFormDraft {
  const address = peer.dnsName || peer.ipv4 || peer.tailscaleIps[0] || peer.hostName;
  return {
    displayName: peer.hostName || address,
    address,
    sshPort: 22,
    username: localUser ?? "",
    authKind: "ssh-agent",
    preferredTransport: "ssh",
  };
}

export function savedHostForTailscalePeer(
  peer: TailscalePeerRecord,
  hosts: readonly HostRecord[],
): HostRecord | undefined {
  const candidates = new Set(
    [peer.dnsName, peer.hostName, peer.ipv4, ...peer.tailscaleIps]
      .filter((v): v is string => Boolean(v))
      .map((v) => v.toLowerCase()),
  );
  return hosts.find((host) => candidates.has(host.address.toLowerCase()));
}

/**
 * M0: Read-only Tailscale peer import section for Settings -> SSH Hosts.
 */
export function TailscaleImportSection({
  hosts,
  localUser,
  language,
  filter = "",
  onAddDraft,
  invoke = bridgeInvoke,
}: {
  hosts: readonly HostRecord[];
  localUser?: string;
  language: Language;
  filter?: string;
  onAddDraft(draft: HostFormDraft): void;
  invoke?: Invoke;
}): React.JSX.Element {
  const zh = language === "zh-CN";
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<TailscaleDiscoveryResult>();
  const [error, setError] = useState<string>();

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      const next = await invoke<TailscaleDiscoveryResult | undefined>(tailscaleChannels.discover);
      if (next && typeof next === "object" && typeof next.available === "boolean" && Array.isArray(next.peers)) {
        setResult(next);
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setLoading(false);
    }
  }, [invoke]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const query = filter.trim().toLowerCase();
  const peers = (result?.peers ?? [])
    .filter((peer) => !peer.isSelf && !savedHostForTailscalePeer(peer, hosts))
    .filter((peer) =>
      !query ||
      [peer.hostName, peer.dnsName, peer.ipv4, peer.os, ...peer.tags]
        .filter(Boolean)
        .some((item) => item!.toLowerCase().includes(query)),
    );

  return (
    <section className="settings-list" aria-label={zh ? "来自本机 Tailscale" : "From Tailscale"}>
      <header className="settings-list__header">
        <strong>{zh ? "来自本机 Tailscale" : "From Tailscale"}</strong>
        {result?.available ? <span>· {peers.length} · {zh ? "可导入" : "available"}</span> : null}
        <span className="settings-list__spacer" />
        <button
          type="button"
          className="settings-button settings-button--small settings-button--ghost"
          disabled={loading}
          onClick={() => void refresh()}
        >
          <SettingsIcon name="sync" />
          {loading ? (zh ? "正在扫描…" : "Scanning…") : (zh ? "刷新 Tailscale" : "Refresh Tailscale")}
        </button>
      </header>

      {error ? <p className="settings-list__error">{error}</p> : null}
      {result && !result.available ? (
        <p className="settings-list__empty">
          {result.error || (zh ? "本机未检测到正在运行的 Tailscale 客户端。" : "No running Tailscale client detected on this Mac.")}
        </p>
      ) : null}
      {result?.available && peers.length === 0 ? (
        <p className="settings-list__empty">
          {zh ? "Tailnet 中的其他主机都已添加，或没有匹配项。" : "All Tailnet peers are already added, or none match."}
        </p>
      ) : null}

      {peers.map((peer) => {
        const address = peer.dnsName || peer.ipv4 || peer.tailscaleIps[0] || peer.hostName;
        return (
          <div key={peer.id} className="settings-list__row" role="group" aria-label={peer.hostName || address}>
            <i
              className={`settings-dot settings-dot--${peer.online ? "ok" : "off"}`}
              title={peer.online ? (zh ? "在线" : "Online") : (zh ? "离线" : "Offline")}
            />
            <div className="settings-list__main">
              <div className="settings-list__title">
                <span className="settings-list__name">{peer.hostName || address}</span>
                <span className="settings-list__meta">
                  {address}{peer.ipv4 && peer.dnsName ? ` · ${peer.ipv4}` : ""}
                </span>
              </div>
              <div className="settings-list__chips">
                {peer.os ? <span className="settings-chip">{peer.os}</span> : null}
                <span className={`settings-chip${peer.online ? " settings-chip--ok" : ""}`}>
                  {peer.online ? (zh ? "在线" : "Online") : (zh ? "离线" : "Offline")}
                </span>
                {peer.tags.map((tag) => <span key={tag} className="settings-chip">{tag}</span>)}
              </div>
            </div>
            <button
              type="button"
              className="settings-button settings-button--small"
              aria-label={`${zh ? "添加" : "Add"} ${peer.hostName || address}`}
              onClick={() => onAddDraft(draftFromTailscalePeer(peer, localUser))}
            >
              {zh ? "导入" : "Import"}
            </button>
          </div>
        );
      })}
    </section>
  );
}
