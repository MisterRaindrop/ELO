import type { KnowledgeEntry } from "../../../plugins/knowledge/src/knowledge/entries";
import { isPendingId, type PendingItem } from "../../../plugins/knowledge/src/knowledge/pending";
import type { KnowledgeSearchHit } from "../../../plugins/knowledge/src/knowledge/search";
import type { PluginSummary } from "../../shared/plugins/plugin-ipc";
import { PluginCallError } from "../../shared/plugins/plugin-protocol";
import type { PluginService } from "../plugins/plugin-service";
import type { MobileKnowledgeDependencies, MobileKnowledgeStatus } from "./mobile-knowledge";

export const knowledgePluginKey = "moshi.knowledge";

type PendingRow = Pick<PendingItem, "id" | "title" | "kind" | "tags" | "createdAt" | "origin">;
type KnowledgeList = { total: number; entries: Array<Pick<KnowledgeEntry, "updated">> };

export function mobileKnowledgeDependencies(
  plugins: Pick<PluginService, "executeHostCall" | "invokeCommand">,
  getPlugin: () => (Pick<PluginSummary, "enabled" | "workerState" | "badge"> & { hasWorker: boolean }) | undefined,
  getProviderSecrets: MobileKnowledgeDependencies["getProviderSecrets"],
): MobileKnowledgeDependencies {
  function getStatusBase(): MobileKnowledgeStatus {
    const plugin = getPlugin();
    return {
      available: false,
      pluginEnabled: plugin?.enabled === true,
      workerRunning: plugin?.workerState === "running",
      pendingCount: 0,
      entryCount: 0,
      lastReportAt: null,
      reason: plugin?.enabled === false ? "Knowledge base plugin is disabled." : "Knowledge base worker is unavailable.",
    };
  }

  // These fixed methods use the Wiki RPC path, including worker lifecycle, timeouts and payload limits.
  async function request<T>(name: string, input: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> {
    if (!getPlugin()?.enabled) throw new PluginCallError("unavailable", "Knowledge base plugin is unavailable.");
    const outcome = await plugins.executeHostCall(knowledgePluginKey, "panel", "plugin.request", { name, input, ...(timeoutMs === undefined ? {} : { timeoutMs }) }, new AbortController().signal);
    if (!outcome.ok) throw new PluginCallError(outcome.code, outcome.error);
    return outcome.value as T;
  }

  return {
    getProviderSecrets,
    canRequest() {
      const plugin = getPlugin();
      return !!plugin?.enabled && plugin.hasWorker && plugin.workerState !== "errored";
    },
    async getStatus() {
      const plugin = getPlugin();
      if (!plugin?.enabled || !plugin.hasWorker || plugin.workerState === "errored") return getStatusBase();
      try {
        // Knowledge workers start on demand. The service refuses requests during a stop or crash backoff.
        const [{ total }, { entries: [lastReport] }] = await Promise.all([
          request<KnowledgeList>("knowledge.list", { limit: 1 }),
          request<KnowledgeList>("knowledge.list", { kind: "report", limit: 1 }),
        ]);
        const current = getPlugin();
        if (!current?.enabled || current.workerState !== "running") return getStatusBase();
        return {
          available: true, pluginEnabled: true, workerRunning: true,
          pendingCount: current.badge, entryCount: total,
          lastReportAt: lastReport ? new Date(lastReport.updated).toISOString() : null,
          reason: null,
        };
      } catch {
        return getStatusBase();
      }
    },
    async listPending() {
      const { items } = await request<{ items: PendingRow[] }>("pending.list");
      return items.map(({ id, title, kind, tags, createdAt, origin }) => ({
        id, title, kind, tags, summary: "", status: "pending", source: origin,
        updatedAt: new Date(createdAt).toISOString(),
      }));
    },
    async getEntry(id) {
      const pendingId = id.startsWith("draft:") ? id.slice("draft:".length) : id;
      if (isPendingId(pendingId)) {
        const { item } = await request<{ item: PendingItem & { bodyTruncated: boolean } }>("pending.get", { id: pendingId, includeSources: false });
        return {
          id, title: item.title, kind: item.kind, tags: item.tags, summary: "", body: item.body,
          status: "pending", source: item.origin, updatedAt: new Date(item.updatedAt).toISOString(),
          ...(item.bodyTruncated ? {} : { revision: item.revision }),
        };
      }
      const { entry } = await request<{ entry: KnowledgeEntry }>("knowledge.get", { id, redactSaved: true });
      return {
        id, title: entry.title, kind: entry.kind, tags: entry.tags, summary: "", body: entry.body,
        status: "active", updatedAt: new Date(entry.updated).toISOString(),
      };
    },
    async searchEntries({ query, includeDrafts, limit }) {
      const { knowledge } = await request<{ knowledge: KnowledgeSearchHit[] }>("search", { query, scope: "knowledge", includeDrafts, limit });
      return knowledge.map(({ id, title, kind, tags, snippet, updated, isPending }) => ({
        id, title, kind, tags, summary: snippet, status: isPending ? "pending" : "active",
        updatedAt: new Date(updated).toISOString(),
      }));
    },
    async reviewEntry({ id, decision, expectedRevision }) {
      if (!isPendingId(id)) throw new PluginCallError("invalid_params", "Invalid draft ID.");
      await request(decision === "approve" ? "pending.approve" : "pending.reject", { id, expectedRevision }, 100_000);
      return { status: decision === "approve" ? "approved" : "rejected" };
    },
    async generateReport(range) {
      const { id } = await plugins.invokeCommand(knowledgePluginKey, "report.generate", { days: range === "7d" ? 7 : 1 }) as { id: string };
      const { entry } = await request<{ entry: KnowledgeEntry }>("knowledge.get", { id, redactSaved: true });
      return { ok: true, title: entry.title, summary: entry.body, generatedAt: new Date(entry.updated).toISOString() };
    },
  };
}
