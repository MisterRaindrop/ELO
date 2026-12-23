import { describe, expect, it, vi } from "vitest";
import { ACTIVITY_REDACTED } from "../../shared/activity";
import { DEFAULT_PR_WATCH_TRIGGERS, type PrWatchRecord } from "../../shared/pr-review";
import {
  createMobilePrFlywheelHandlers,
  type MobilePrDistillResult,
  type MobilePrFlywheelDependencies,
  type MobilePrWatchRecord,
} from "./mobile-pr-flywheel";

const target = { hostId: "mac-01", repositoryPath: "/Users/test/Projects/Moshi Hub", prNumber: 42 };
const watchInput = { ...target, branch: "feature/mobile", forge: "github", mode: "notify" } as const;
const updatedAt = "2026-12-14T08:00:00.000Z";
const lastPollAt = "2026-12-14T07:58:00.000Z";
const internalError = new Error("Bearer fake-internal-token at /Users/private/.moshi/records\n    at read (service.ts:6:1)");

const desktopWatch: PrWatchRecord = {
  id: "watch-42",
  target: {
    ...target, branch: watchInput.branch, forge: watchInput.forge,
    prUrl: "https://github.com/example/moshi/pull/42", sessionId: "private-session",
  },
  active: true,
  mode: "notify",
  triggers: [...DEFAULT_PR_WATCH_TRIGGERS],
  pollIntervalMs: 60_000,
  maxAutoRuns: 3,
  autoRunsUsed: 0,
  cooldownMs: 120_000,
  lastPollAt,
  lastHeadSha: "private-sha",
  events: [
    { id: "event-1", kind: "review_comment", summary: "Earlier comment", at: lastPollAt },
    { id: "event-2", kind: "check_failed", summary: "secret: internal-test-log", at: lastPollAt },
  ],
  createdAt: lastPollAt,
  updatedAt,
};

const mobileWatch: MobilePrWatchRecord = {
  id: desktopWatch.id,
  ...watchInput,
  enabled: true,
  lastStatus: "check_failed",
  lastCheckedAt: lastPollAt,
  updatedAt,
};
const distillResult: MobilePrDistillResult = { ok: true, createdCount: 1, titles: ["Check cache invalidation"], message: null };

function fixture() {
  const deps = {
    listWatches: vi.fn<MobilePrFlywheelDependencies["listWatches"]>().mockReturnValue([desktopWatch]),
    upsertWatch: vi.fn<MobilePrFlywheelDependencies["upsertWatch"]>().mockImplementation(async (input) => {
      const { enabled, mode, ...pr } = input;
      return { ...desktopWatch, mode, active: enabled ?? desktopWatch.active, target: { ...desktopWatch.target, ...pr } };
    }),
    setWatchEnabled: vi.fn<MobilePrFlywheelDependencies["setWatchEnabled"]>().mockResolvedValue({
      ...desktopWatch, active: false, target: { ...desktopWatch.target, branch: undefined, prNumber: undefined },
    }),
    removeWatch: vi.fn<MobilePrFlywheelDependencies["removeWatch"]>().mockResolvedValue(true),
    distillPr: vi.fn<MobilePrFlywheelDependencies["distillPr"]>().mockResolvedValue(distillResult),
    getProviderSecrets: vi.fn(async () => ["custom-private-value"]),
  };
  return { deps, handlers: createMobilePrFlywheelHandlers(deps) };
}

describe("mobile PR watch list", () => {
  it("projects only the requested fields and uses a fresh list each time", async () => {
    const { deps, handlers } = fixture();
    expect(await handlers.listWatches()).toStrictEqual({ watches: [mobileWatch] });
    deps.listWatches.mockResolvedValueOnce([]);
    expect(await handlers.listWatches()).toStrictEqual({ watches: [] });
    expect(deps.listWatches).toHaveBeenCalledTimes(2);
  });

  it("handles legacy records, stopped watches, and poll errors without exposing diagnostics", async () => {
    const { deps, handlers } = fixture();
    const legacy = {
      ...desktopWatch, id: "legacy", target: { ...desktopWatch.target, prNumber: undefined, branch: undefined },
      lastPollAt: undefined, events: [],
    };
    deps.listWatches.mockReturnValueOnce([
      legacy,
      { ...desktopWatch, id: "merged", stoppedReason: "merged", active: false },
      { ...desktopWatch, id: "unreachable", lastError: internalError.message, target: { ...desktopWatch.target, branch: "custom-private-value" } },
    ]);

    expect(await handlers.listWatches()).toStrictEqual({ watches: [
      { ...mobileWatch, id: "legacy", prNumber: null, branch: null, lastStatus: null, lastCheckedAt: null },
      { ...mobileWatch, id: "merged", enabled: false, lastStatus: "merged" },
      { ...mobileWatch, id: "unreachable", lastStatus: "error", branch: ACTIVITY_REDACTED },
    ] });
  });

  it("returns a public error when the watch service fails", async () => {
    const { deps, handlers } = fixture();
    deps.listWatches.mockImplementationOnce(() => { throw internalError; });
    await expect(handlers.listWatches()).rejects.toThrow(/^Could not list PR watches on the Mac\.$/u);
  });
});

describe("mobile PR watch changes", () => {
  it("leaves enabled omitted so upserts preserve existing state", async () => {
    const { deps, handlers } = fixture();
    deps.upsertWatch.mockResolvedValueOnce({ ...desktopWatch, active: false });
    expect(await handlers.upsertWatch(watchInput)).toStrictEqual({ ok: true, watch: { ...mobileWatch, enabled: false } });
    expect(deps.upsertWatch).toHaveBeenCalledExactlyOnceWith(watchInput);
  });

  it.each([
    { forge: "github", mode: "fill", enabled: true },
    { forge: "gitlab", mode: "auto-send", enabled: false },
  ] as const)("forwards $forge $mode and an explicit enabled value", async (settings) => {
    const { deps, handlers } = fixture();
    expect(await handlers.upsertWatch({ ...watchInput, ...settings })).toStrictEqual({
      ok: true, watch: { ...mobileWatch, ...settings },
    });
    expect(deps.upsertWatch).toHaveBeenCalledExactlyOnceWith({ ...watchInput, ...settings });
  });

  it.each([
    null, [], {}, { ...watchInput, hostId: 3 }, { ...watchInput, hostId: " " }, { ...watchInput, hostId: "mac\nother" },
    { ...watchInput, repositoryPath: "" }, { ...watchInput, repositoryPath: false }, { ...watchInput, repositoryPath: "/repo\0path" },
    ...["42", 0, -1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1].map((prNumber) => ({ ...watchInput, prNumber })),
    { ...watchInput, branch: null }, { ...watchInput, branch: " " }, { ...watchInput, forge: "bitbucket" },
    { ...watchInput, mode: "auto" }, { ...watchInput, enabled: 1 }, { ...watchInput, prUrl: "https://example.test" },
  ].map((input) => ({ input })))("rejects invalid watch input $input before upsert", async ({ input }) => {
    const { deps, handlers } = fixture();
    await expect(handlers.upsertWatch(input)).rejects.toThrow("Invalid PR watch request.");
    expect(deps.upsertWatch).not.toHaveBeenCalled();
  });

  it("removes a watch by ID and succeeds when it is already gone", async () => {
    const { deps, handlers } = fixture();
    const id = "w".repeat(128);
    deps.removeWatch.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await handlers.removeWatch({ id })).toStrictEqual({ ok: true, id });
    expect(await handlers.removeWatch({ id })).toStrictEqual({ ok: true, id });
    expect(deps.removeWatch.mock.calls).toEqual([[id], [id]]);
  });

  it.each([null, [], {}, { id: 1 }, { id: "" }, { id: "  " }, { id: "bad\0id" }, { id: "w".repeat(129) },
    { id: "watch-42", hostId: "mac-01" },
  ].map((input) => ({ input })))("rejects invalid removal input $input before any deletion", async ({ input }) => {
    const { deps, handlers } = fixture();
    await expect(handlers.removeWatch(input)).rejects.toThrow("Invalid PR watch removal request.");
    expect(deps.removeWatch).not.toHaveBeenCalled();
  });

  it("toggles a legacy watch using only its stored identity", async () => {
    const { deps, handlers } = fixture();
    const input = { id: desktopWatch.id, enabled: false };
    expect(await handlers.upsertWatch(input)).toMatchObject({
      ok: true, watch: { id: desktopWatch.id, enabled: false, prNumber: null, branch: null },
    });
    expect(deps.setWatchEnabled).toHaveBeenCalledExactlyOnceWith(input);
    expect(deps.upsertWatch).not.toHaveBeenCalled();
  });

  it("uses public errors when watch changes fail", async () => {
    const { deps, handlers } = fixture();
    deps.upsertWatch.mockRejectedValueOnce(internalError);
    deps.removeWatch.mockRejectedValueOnce(internalError);
    await expect(handlers.upsertWatch(watchInput)).rejects.toThrow(/^Could not save the PR watch on the Mac\.$/u);
    await expect(handlers.removeWatch({ id: desktopWatch.id })).rejects.toThrow(/^Could not remove the PR watch on the Mac\.$/u);
  });
});

describe("mobile PR distillation", () => {
  it("forwards optional metadata, inclusive text limits, and minimal requests", async () => {
    const { deps, handlers } = fixture();
    const minimal = { repositoryPath: target.repositoryPath, prNumber: target.prNumber };
    const full = { ...target, title: "t".repeat(300), summary: "Context\n".padEnd(4000, "s") };
    const rawResult = { ...distillResult, accountKey: "private-value", drafts: [{ body: "private-draft" }] };
    deps.distillPr.mockResolvedValueOnce(rawResult);
    expect(await handlers.distillPr(full)).toStrictEqual(distillResult);
    expect(await handlers.distillPr(minimal)).toStrictEqual(distillResult);
    expect(deps.distillPr.mock.calls.map(([input]) => input)).toEqual([full, minimal]);
  });

  it.each([
    null, [], {}, { ...target, repositoryPath: "  " }, { ...target, hostId: 7 }, { ...target, hostId: "" },
    { ...target, prNumber: "42" }, { ...target, prNumber: -42 }, { ...target, prNumber: 2.5 }, { ...target, prNumber: NaN },
    { ...target, title: "t".repeat(301) }, { ...target, title: null }, { ...target, summary: "s".repeat(4001) },
    { ...target, summary: false }, { ...target, rawDraft: "private-draft" },
  ].map((input) => ({ input })))("rejects invalid distill input $input before calling knowledge", async ({ input }) => {
    const { deps, handlers } = fixture();
    await expect(handlers.distillPr(input)).rejects.toThrow("Invalid PR distillation request.");
    expect(deps.distillPr).not.toHaveBeenCalled();
  });

  it("redacts provider secrets, encoded credentials, and credential lines in the result", async () => {
    const { deps, handlers } = fixture();
    deps.distillPr.mockResolvedValueOnce({
      ok: true,
      createdCount: 4,
      titles: ["Keep safe title", "Found custom-private-value", "keychain%3A%2F%2Faccount/key", "sk-12345678901234567890"],
      message: "Saved drafts.\npassword: fake-test-password",
    });
    expect(await handlers.distillPr(target)).toStrictEqual({
      ok: true, createdCount: 4, titles: ["Keep safe title", ACTIVITY_REDACTED, ACTIVITY_REDACTED, ACTIVITY_REDACTED],
      message: `Saved drafts.\n${ACTIVITY_REDACTED}`,
    });
  });

  it("redacts review notes before writing and rejects traversal paths", async () => {
    const { deps, handlers } = fixture();
    await expect(handlers.distillPr({ ...target, repositoryPath: "/repo/../private" })).rejects.toThrow("Invalid PR distillation request.");
    expect(deps.distillPr).not.toHaveBeenCalled();
    await handlers.distillPr({ ...target, title: "custom-private-value", summary: "Context\rpassword: test-value" });
    expect(deps.distillPr).toHaveBeenCalledExactlyOnceWith({
      ...target, title: ACTIVITY_REDACTED, summary: `Context\n${ACTIVITY_REDACTED}`,
    }, expect.any(Function));
  });

  it("preserves clean no-op and failure results, and replaces thrown internal errors", async () => {
    const { deps, handlers } = fixture();
    const noOp = { ok: true, createdCount: 0, titles: [], message: "Lessons already exist." };
    const failure = { ok: false, createdCount: 0, titles: [], message: "Knowledge base is unavailable." };
    deps.distillPr.mockResolvedValueOnce(noOp).mockResolvedValueOnce(failure).mockRejectedValueOnce(internalError);
    expect(await handlers.distillPr(target)).toStrictEqual(noOp);
    expect(await handlers.distillPr(target)).toStrictEqual(failure);
    expect(await handlers.distillPr(target)).toStrictEqual({
      ok: false, createdCount: 0, titles: [], message: "Could not distill the PR on the Mac.",
    });
  });

  it("fails safely before writing drafts when the secret lookup fails", async () => {
    const { deps, handlers } = fixture();
    deps.getProviderSecrets.mockRejectedValueOnce(internalError);
    expect(await handlers.distillPr(target)).toStrictEqual({
      ok: false, createdCount: 0, titles: [], message: "Could not distill the PR on the Mac.",
    });
    expect(deps.distillPr).not.toHaveBeenCalled();
  });
});
