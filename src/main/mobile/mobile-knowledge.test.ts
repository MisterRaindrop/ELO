import { describe, expect, it, vi } from "vitest";
import { ACTIVITY_REDACTED } from "../../shared/activity";
import { PluginCallError } from "../../shared/plugins/plugin-protocol";
import {
  createMobileKnowledgeHandlers,
  type MobileKnowledgeDependencies as Deps,
  type MobileKnowledgeEntry,
  type MobileKnowledgeStatus,
} from "./mobile-knowledge";

const timestamp = "2026-12-12T08:00:00.000Z";
const available: MobileKnowledgeStatus = {
  available: true, pluginEnabled: true, workerRunning: true, pendingCount: 2, entryCount: 4,
  lastReportAt: timestamp, reason: null,
};
const unavailable: MobileKnowledgeStatus = {
  available: false, pluginEnabled: false, workerRunning: false, pendingCount: 0, entryCount: 0,
  lastReportAt: null, reason: "Knowledge base is unavailable.",
};
const draft: MobileKnowledgeEntry = {
  id: "b65164df-de30-4ac1-a9a2-71a337ff9b79", kind: "experience", title: "Verify a backup",
  summary: "Restore it in an isolated database.", body: "Run a test restore.\nCompare row counts.",
  status: "pending", tags: ["backups"], updatedAt: timestamp, source: "nightly run",
};
const saved: MobileKnowledgeEntry = {
  id: "experience/db/恢复", kind: "experience", title: "Restore a database", summary: "Use the latest snapshot.",
  status: "active", tags: ["backups"],
};
const report = { ok: true, title: "Work report", summary: "Validated backups.", generatedAt: timestamp };
const apiKey = `sk-${"a1".repeat(12)}`;
const opaqueSecret = "custom-provider-credential";

function fixture() {
  const deps = {
    getStatus: vi.fn<Deps["getStatus"]>().mockResolvedValue(available),
    getEntry: vi.fn<Deps["getEntry"]>().mockResolvedValue(draft),
    listPending: vi.fn<Deps["listPending"]>().mockResolvedValue([draft]),
    searchEntries: vi.fn<Deps["searchEntries"]>().mockResolvedValue([saved]),
    reviewEntry: vi.fn<Deps["reviewEntry"]>().mockImplementation(async ({ decision }) => ({
      status: decision === "approve" ? "approved" : "rejected",
    })),
    generateReport: vi.fn<Deps["generateReport"]>().mockResolvedValue(report),
    getProviderSecrets: vi.fn<NonNullable<Deps["getProviderSecrets"]>>().mockResolvedValue([]),
  };
  return { deps, handlers: createMobileKnowledgeHandlers(deps) };
}

describe("mobile knowledge status", () => {
  it("returns exact status fields and supports a worker that starts on demand", async () => {
    const { deps, handlers } = fixture();
    deps.getStatus.mockResolvedValue({ ...available, settingValues: { apiKey } } as MobileKnowledgeStatus);
    await expect(handlers.status()).resolves.toStrictEqual(available);
    const idle = { ...available, workerRunning: false, lastReportAt: null };
    deps.getStatus.mockReturnValue(idle);
    await expect(handlers.status()).resolves.toStrictEqual(idle);
    await expect(handlers.pending()).resolves.toStrictEqual({ entries: [draft] });
  });

  it("reports disabled status and avoids the operation dependencies", async () => {
    const { deps, handlers } = fixture();
    deps.getStatus.mockResolvedValue({ ...available, pluginEnabled: false, workerRunning: false });
    await expect(handlers.status()).resolves.toStrictEqual({ ...unavailable, reason: "Knowledge base plugin is disabled." });
    await expect(handlers.pending()).resolves.toStrictEqual({ entries: [] });
    await expect(handlers.search({ query: "backup" })).resolves.toStrictEqual({ entries: [] });
    await expect(handlers.review({ id: draft.id, decision: "approve", expectedRevision: 1 })).rejects.toThrow(unavailable.reason!);
    await expect(handlers.generateReport()).resolves.toStrictEqual({ ok: false });
    for (const operation of [deps.listPending, deps.searchEntries, deps.reviewEntry, deps.generateReport]) {
      expect(operation).not.toHaveBeenCalled();
    }
  });

  it("returns unavailable status for a missing plugin, failed probe, and stopped worker", async () => {
    const { deps, handlers } = fixture();
    deps.getStatus.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error(apiKey)).mockResolvedValueOnce({
      ...available, available: false, workerRunning: false, reason: `API key: ${apiKey}`,
    });
    await expect(handlers.status()).resolves.toStrictEqual(unavailable);
    await expect(handlers.status()).resolves.toStrictEqual(unavailable);
    await expect(handlers.status()).resolves.toStrictEqual({ ...unavailable, pluginEnabled: true, reason: ACTIVITY_REDACTED });
  });
});

describe("mobile knowledge reads", () => {
  it("projects pending drafts to exact JSON fields and redacts text and metadata", async () => {
    const { deps, handlers } = fixture();
    const sensitive = {
      ...draft, title: `Backups using ${apiKey}`, summary: "password: backup-password",
      body: "Use safe mode.\nAuthorization: Bearer bearer-value\nCompare row counts.",
      tags: ["backups", opaqueSecret], source: "https://user:credential@repo.example", revision: 123,
    };
    deps.getProviderSecrets.mockResolvedValue([opaqueSecret]);
    deps.listPending.mockResolvedValue([
      sensitive,
      { ...draft, id: "experience/../private" },
      { ...draft, id: "experience/%2e%2e/private" },
      { ...draft, id: opaqueSecret },
    ]);
    await expect(handlers.pending()).resolves.toStrictEqual({
      entries: [{
        ...draft, title: ACTIVITY_REDACTED, summary: ACTIVITY_REDACTED, tags: ["backups", ACTIVITY_REDACTED],
        body: `Use safe mode.\n${ACTIVITY_REDACTED}\nCompare row counts.`, source: ACTIVITY_REDACTED, revision: 123,
      }],
    });
  });

  it("strips NULs from draft bodies and validates detail IDs before asking the worker", async () => {
    const { deps, handlers } = fixture();
    deps.getEntry.mockResolvedValue({ ...draft, body: "safe\nprivate\0line", revision: 9 });
    const result = await handlers.entry({ id: draft.id });
    expect(result).toMatchObject({ id: draft.id, body: `safe\n${ACTIVITY_REDACTED}`, revision: 9 });
    for (const id of ["experience/../private", "experience/%2e%2e/private", "nul\0draft"]) {
      await expect(handlers.entry({ id })).rejects.toThrow("Invalid knowledge entry request.");
    }
    expect(deps.getEntry).toHaveBeenCalledExactlyOnceWith(draft.id);
  });

  it("forwards normalized search options, omits drafts by default and caps output", async () => {
    const { deps, handlers } = fixture();
    const draftHit = { ...draft, id: `draft:${draft.id}`, summary: `https://repo.example?%74oken=${opaqueSecret}` };
    const hits = Array.from({ length: 51 }, (_, index) => ({ ...saved, id: `${saved.id}-${index}` }));
    deps.searchEntries.mockResolvedValue([draft, draftHit, ...hits]);
    deps.getProviderSecrets.mockResolvedValue([opaqueSecret]);

    await expect(handlers.search({ query: "  backup  " })).resolves.toStrictEqual({ entries: hits.slice(0, 25) });
    expect(deps.searchEntries).toHaveBeenLastCalledWith({ query: "backup", includeDrafts: false, limit: 25 });
    await expect(handlers.search({ query: "a".repeat(200), includeDrafts: true, limit: 1 })).resolves.toStrictEqual({ entries: [draft] });
    expect(deps.searchEntries).toHaveBeenLastCalledWith({ query: "a".repeat(200), includeDrafts: true, limit: 1 });
    await expect(handlers.search({ query: "backup", includeDrafts: true, limit: 50 })).resolves.toStrictEqual({
      entries: [draft, { ...draftHit, summary: ACTIVITY_REDACTED }, ...hits.slice(0, 48)],
    });
  });

  it.each([
    undefined, null, [], {}, { query: 3 }, { query: " " }, { query: "nul\0text" }, { query: "a".repeat(201) },
    { query: "a".repeat(200) + " " }, { query: "backup", limit: 0 }, { query: "backup", limit: 51 },
    { query: "backup", limit: 1.5 }, { query: "backup", limit: "25" }, { query: "backup", limit: Infinity },
    { query: "backup", includeDrafts: "true" }, { query: "backup", includeDrafts: null }, { query: "backup", command: apiKey },
  ])("rejects invalid search input %# before calling the plugin", async (input) => {
    const { deps, handlers } = fixture();
    await expect(handlers.search(input)).rejects.toThrow("Invalid knowledge search request.");
    expect(deps.getStatus).not.toHaveBeenCalled();
    expect(deps.searchEntries).not.toHaveBeenCalled();
  });

  it("handles the worker becoming unavailable after the status probe", async () => {
    const { deps, handlers } = fixture();
    const stopped = new PluginCallError("unavailable", `Worker stopped with ${apiKey}`);
    deps.listPending.mockRejectedValue(stopped);
    deps.searchEntries.mockRejectedValue(stopped);
    await expect(handlers.pending()).resolves.toStrictEqual({ entries: [] });
    await expect(handlers.search({ query: "backup" })).resolves.toStrictEqual({ entries: [] });
  });

  it("keeps dependency diagnostics out of read errors and fails closed if secret lookup fails", async () => {
    const { deps, handlers } = fixture();
    deps.listPending.mockRejectedValue(new Error(opaqueSecret));
    deps.searchEntries.mockRejectedValue(new Error(apiKey));
    await expect(handlers.pending()).rejects.toThrow(/^Could not load pending knowledge drafts\.$/u);
    await expect(handlers.search({ query: "backup" })).rejects.toThrow(/^Could not search the knowledge base\.$/u);

    deps.listPending.mockClear();
    deps.getProviderSecrets.mockRejectedValue(new Error(opaqueSecret));
    await expect(handlers.pending()).rejects.toThrow(/^Could not load pending knowledge drafts\.$/u);
    expect(deps.listPending).not.toHaveBeenCalled();
  });
});

describe("mobile knowledge review", () => {
  it("delegates approval and rejection, unwrapping search draft IDs for the queue", async () => {
    const { deps, handlers } = fixture();
    const approval = { id: `draft:${draft.id}`, decision: "approve", expectedRevision: 3 };
    await expect(handlers.review(approval)).resolves.toStrictEqual({ ok: true, id: approval.id, status: "approved" });
    expect(deps.reviewEntry).toHaveBeenLastCalledWith({ ...approval, id: draft.id });

    const rejection = { id: "a".repeat(200), decision: "reject", expectedRevision: 7 };
    await expect(handlers.review(rejection)).resolves.toStrictEqual({ ok: true, id: rejection.id, status: "rejected" });
    expect(deps.reviewEntry).toHaveBeenLastCalledWith(rejection);
  });

  it.each([
    "", " ", ".", "..", "../draft", "draft/../secret", "draft\\..\\secret", "/tmp/draft", "C:\\tmp\\draft", "C:draft",
    "draft:../secret", "draft:", "draft/other", "%2e%2e%2fsecret", "%252e%252e%252fsecret", "nul\0draft", "with\nnewline",
    "contains spaces", "trailing-space ", "a".repeat(201), null, 123,
  ])("rejects invalid draft ID %# before calling the plugin", async (id) => {
    const { deps, handlers } = fixture();
    await expect(handlers.review({ id, decision: "approve", expectedRevision: 1 })).rejects.toThrow("Invalid knowledge review request.");
    expect(deps.reviewEntry).not.toHaveBeenCalled();
  });

  it.each([
    null, {}, { id: draft.id }, { id: draft.id, decision: "publish" }, { id: draft.id, decision: "reject", note: 0 },
    { id: draft.id, decision: "approve", note: "a".repeat(501) }, { id: draft.id, decision: "approve", edits: {} },
  ])("rejects invalid review input %# before calling the plugin", async (input) => {
    const { deps, handlers } = fixture();
    await expect(handlers.review(input)).rejects.toThrow("Invalid knowledge review request.");
    expect(deps.reviewEntry).not.toHaveBeenCalled();
  });

  it("rejects an ID containing a credential and redacts review status and errors", async () => {
    const { deps, handlers } = fixture();
    deps.getProviderSecrets.mockResolvedValue([opaqueSecret]);
    await expect(handlers.review({ id: opaqueSecret, decision: "approve", expectedRevision: 1 })).rejects.toThrow(/^Invalid knowledge review request\.$/u);
    expect(deps.reviewEntry).not.toHaveBeenCalled();

    deps.reviewEntry.mockResolvedValueOnce({ status: apiKey }).mockRejectedValueOnce(new Error(opaqueSecret));
    const input = { id: draft.id, decision: "approve", expectedRevision: 1 };
    await expect(handlers.review(input)).resolves.toStrictEqual({ ok: true, id: draft.id, status: ACTIVITY_REDACTED });
    await expect(handlers.review(input)).rejects.toThrow(/^Could not review the knowledge draft\.$/u);
  });
});

describe("mobile knowledge work reports", () => {
  it.each([
    [undefined, undefined], [{}, undefined], [{ range: "1d" }, "1d"], [{ range: "7d" }, "7d"],
  ])("delegates the optional range %#", async (input, range) => {
    const { deps, handlers } = fixture();
    await expect(handlers.generateReport(input)).resolves.toStrictEqual(report);
    expect(deps.generateReport).toHaveBeenCalledExactlyOnceWith(range);
  });

  it.each([null, [], "1d", { range: "3d" }, { range: null }, { range: "7d", from: 0 }])("rejects invalid report input %#", async (input) => {
    const { deps, handlers } = fixture();
    await expect(handlers.generateReport(input)).rejects.toThrow("Invalid work report request.");
    expect(deps.generateReport).not.toHaveBeenCalled();
  });

  it("redacts report text, strips backend metadata, and returns a safe report failure", async () => {
    const { deps, handlers } = fixture();
    const sensitive = { ...report, title: `Report with ${apiKey}`, summary: opaqueSecret, error: apiKey };
    deps.getProviderSecrets.mockResolvedValue([opaqueSecret]);
    deps.generateReport.mockResolvedValueOnce(sensitive).mockRejectedValueOnce(new Error(apiKey));
    await expect(handlers.generateReport()).resolves.toStrictEqual({
      ...report, title: ACTIVITY_REDACTED, summary: ACTIVITY_REDACTED,
    });
    await expect(handlers.generateReport()).resolves.toStrictEqual({ ok: false });
  });
});
