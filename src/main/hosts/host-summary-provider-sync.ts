import { createHash } from "node:crypto";
import type { ActivityAiSummarySettings } from "../../shared/activity";
import type { HostSnapshot, Language } from "../../shared/contracts";
import { pluginModelProviderInfo, type PluginModelSettings } from "../../shared/plugins/plugin-model-settings";
import type { HostBinding, HostSummarySyncStatus } from "../../shared/uplink/contracts";
import { resolveActivityAiSummaryTarget } from "../activity/activity-ai-summary";
import { pluginModelTarget } from "../plugins/plugin-model";
import { BoundHostSync, type HostSyncTransport } from "./bound-host-sync";

const configDirectory = `set -eu
umask 077
dir="$HOME/.config/elo-uplink"
test ! -L "$HOME/.config" && test ! -L "$dir" || exit 1`;

export const removeSummaryProviderScript = `${configDirectory}
rm -f "$dir/summary-provider.json"`;

export const writeSummaryProviderScript = `${configDirectory}
mkdir -p "$dir"
chmod 0700 "$dir"
tmp=$(mktemp "$dir/.summary-provider.XXXXXXXX")
trap 'rm -f "$tmp"' EXIT
cat > "$tmp"
test "$(wc -c < "$tmp")" -eq "$1"
chmod 0600 "$tmp"
test ! -d "$dir/summary-provider.json"
mv -f "$tmp" "$dir/summary-provider.json"`;

export interface SummaryProviderSettings {
  settings(): ActivityAiSummarySettings;
  pluginModelSettings(): PluginModelSettings;
  apiKey(secretId: string): Promise<string | null>;
}

async function resolveConfig(source: SummaryProviderSettings, language: Language) {
  const settings = source.settings();
  if (!settings.enabled) return;
  const plugin = source.pluginModelSettings();
  const provider = settings.provider === "follow-default" ? plugin.provider : settings.provider;
  // Missing keys mean remove the file. A Keychain error, e.g. while locked, is retryable.
  const apiKey = (await source.apiKey(pluginModelProviderInfo[provider].secretId))?.trim();
  const resolved = resolveActivityAiSummaryTarget(settings, plugin, { [provider]: Boolean(apiKey) });
  if (!resolved.ready || !apiKey) return;
  const { endpoint, model, tokenField, reasoningEffort } = pluginModelTarget({
    ...plugin, provider, models: { ...plugin.models, [provider]: resolved.model },
  });
  // Core accepts HTTPS or loopback HTTP and a single printable bearer value.
  const url = new URL(endpoint);
  if ((url.protocol === "http:" && !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) ||
      !/^[!-~]{1,4096}$/u.test(apiKey) || endpoint.includes(apiKey)) return;
  return {
    v: 1, enabled: true, provider, endpoint, model, apiKey, tokenField,
    reasoningEffort: reasoningEffort ?? null, language: language === "en" ? "en" : "zh",
  };
}

export class HostSummaryProviderSync extends BoundHostSync {
  private readonly results = new Map<string, { revision: number; hash: string; status: HostSummarySyncStatus }>();
  private readonly changed = new Map<string, number>();

  constructor(transport: HostSyncTransport, private readonly source: SummaryProviderSettings) {
    super(transport);
  }

  status(binding: HostBinding): HostSummarySyncStatus {
    if (binding.summarySyncEnabled === undefined) return "off";
    const id = binding.localHostId;
    const result = this.results.get(id);
    if (result?.revision === binding.bindingRevision && result.status !== "pending") return result.status;
    return this.transport.available() && this.transport.snapshot()?.hosts.some((e) =>
      e.host.id === id && e.runtimeState === "online") ? "pending" : "waiting";
  }

  override schedule(onlyHostId?: string) {
    // Also invalidate an in-flight Keychain lookup or SSH connection before it gets any bytes.
    for (const [id, result] of this.results) {
      if (onlyHostId && onlyHostId !== id) continue;
      result.status = "pending";
      this.changed.set(id, (this.changed.get(id) ?? 0) + 1);
    }
    super.schedule(onlyHostId);
  }

  protected override failed(id: string) {
    const result = this.results.get(id);
    if (result) {
      result.hash = "";
      result.status = "failed";
    }
  }

  protected async sync({ host }: HostSnapshot, binding: HostBinding, current: () => boolean) {
    // Never touch a host that has not participated, even to remove a different Mac's configuration.
    if (binding.summarySyncEnabled === undefined) return;
    const id = host.id;
    const version = this.changed.get(id);
    const active = () => current() && version === this.changed.get(id);
    const result = this.results.get(id) ?? { revision: binding.bindingRevision, hash: "", status: "pending" };
    result.revision = binding.bindingRevision;
    result.status = "pending";
    this.results.set(id, result);
    const config = binding.summarySyncEnabled === true
      ? await resolveConfig(this.source, this.transport.snapshot()!.language) : undefined;
    if (!active()) return;
    const hash = createHash("sha256").update(JSON.stringify([
      binding.bindingId, binding.bindingRevision, config,
    ])).digest("hex");
    if (result.hash !== hash) {
      const remote = await this.transport.connect(host, binding, active);
      if (!active()) return;
      const json = config ? JSON.stringify({ ...config, updatedAt: new Date().toISOString() }) : "";
      // A failed/partial write or an opt-out racing a write must force the next reconciliation.
      result.hash = "";
      await remote.run(["sh", "-c", config ? writeSummaryProviderScript : removeSummaryProviderScript,
        "summary-provider", String(Buffer.byteLength(json))], json);
      if (!active()) return;
      result.hash = hash;
    }
    result.status = config ? "synced" : binding.summarySyncEnabled ? "unconfigured" : "removed";
  }
}
