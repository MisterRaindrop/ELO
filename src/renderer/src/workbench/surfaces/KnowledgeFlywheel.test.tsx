// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prReviewChannels, type ReviewGuideResult } from "../../../../shared/pr-review";
import type { Invoke } from "../git-actions/git-actions-client";
import { DistillToKnowledgeButton } from "./DistillToKnowledgeButton";
import { KnowledgeRecallBanner } from "./KnowledgeRecallBanner";
import { ReviewGuidePanel } from "./ReviewGuidePanel";
import { PrWatchControl } from "../git-actions/PrWatchControl";
import {
  KNOWLEDGE_FLYWHEEL_IPC_CHANNELS,
  type DistilledLessonDraft,
  type RecalledLesson,
} from "./knowledge-flywheel-types";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const sampleDrafts: DistilledLessonDraft[] = [
  {
    id: "draft-1",
    fingerprint: "fp-1",
    title: "Clear reconnect timer on unmount",
    category: "bug-pattern",
    severity: "high",
    summary: "Reconnect timers leaked when component unmounted early.",
    ruleMarkdown: "Always clear retry timeouts inside effect cleanup.",
    repoScope: "/repo",
    fileGlobs: ["src/session.ts"],
    sourcePrUrl: "https://github.com/acme/app/pull/42",
    createdAt: 1734000000000,
    status: "pending_review",
  },
  {
    id: "draft-2",
    fingerprint: "fp-2",
    title: "CI failure in vitest",
    category: "ci-fix",
    severity: "medium",
    summary: "Stub window.localStorage in jsdom tests before rendering.",
    ruleMarkdown: "Configure localStorage mock in beforeEach.",
    repoScope: "/repo",
    fileGlobs: ["src/session.test.ts"],
    sourcePrUrl: "https://github.com/acme/app/pull/42",
    createdAt: 1734000000001,
    status: "pending_review",
  },
];

const sampleRecalledLessons: RecalledLesson[] = [
  {
    id: "lesson-1",
    title: "Sanitize SQL identifiers before query execution",
    category: "security",
    severity: "high",
    summary: "Never interpolate table names directly from user parameters.",
    ruleMarkdown: "Use allowlisted table identifiers and bound parameters for values.",
    score: 9.4,
    matchedFiles: ["src/db/query.ts", "src/db/migrations.ts"],
  },
  {
    id: "lesson-2",
    title: "Debounce resize observer callbacks",
    category: "architecture",
    severity: "low",
    summary: "Prevent layout thrashing in split terminal panes.",
    ruleMarkdown: "Coalesce ResizeObserver events with requestAnimationFrame.",
    score: 6.1,
    matchedFiles: ["src/terminal/pane.ts"],
  },
];

describe("Knowledge Base x PR Review Flywheel UI", () => {
  it("distills PR findings, CI failures, and inline comments and shows summary with dedupe count", async () => {
    const onDistill = vi.fn(async () => sampleDrafts);
    const onDistilled = vi.fn();

    render(
      <DistillToKnowledgeButton
        repoPath="/repo"
        prNumber={42}
        prUrl="https://github.com/acme/app/pull/42"
        branch="feat/session-fix"
        language="en"
        reviewFindings={[
          {
            title: "Clear reconnect timer on unmount",
            category: "bug-pattern",
            severity: "high",
            path: "src/session.ts",
            summary: "Reconnect timers leaked when component unmounted early.",
          },
        ]}
        ciFailures={[
          {
            job: "vitest",
            severity: "medium",
            path: "src/session.test.ts",
            summary: "Stub window.localStorage in jsdom tests before rendering.",
          },
        ]}
        inlineComments={[
          {
            category: "review-rule",
            severity: "low",
            path: "src/session.ts",
            body: "Duplicate timer cleanup comment.",
          },
        ]}
        onDistill={onDistill}
        onDistilled={onDistilled}
      />,
    );

    // Drawer is initially closed
    expect(screen.queryByTestId("distill-drawer")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Distill to Knowledge" }));
    const drawer = screen.getByTestId("distill-drawer");
    expect(drawer).toHaveTextContent("1 review findings");
    expect(drawer).toHaveTextContent("1 CI failures");
    expect(drawer).toHaveTextContent("1 inline comments");

    // Submit 3 selected items; backend returns 2 new drafts -> 1 duplicate skipped
    fireEvent.click(within(drawer).getByRole("button", { name: "Distill Selected (3)" }));

    await waitFor(() => expect(onDistill).toHaveBeenCalledTimes(1));
    expect(onDistill).toHaveBeenCalledWith(
      expect.objectContaining({
        repoPath: "/repo",
        prNumber: 42,
        prUrl: "https://github.com/acme/app/pull/42",
        branch: "feat/session-fix",
      }),
    );
    expect(onDistilled).toHaveBeenCalledWith(sampleDrafts);

    const summary = await screen.findByTestId("distill-result-summary");
    expect(summary).toHaveTextContent("Saved to Knowledge Review Queue");
    expect(summary).toHaveTextContent("2 new drafts created");
    expect(summary).toHaveTextContent("1 duplicates skipped");
    expect(summary).toHaveTextContent("bug-pattern");
    expect(summary).toHaveTextContent("ci-fix");
    expect(summary).toHaveTextContent("HIGH");
    expect(summary).toHaveTextContent("MED");
  });

  it("renders KnowledgeRecallBanner, expands/collapses rules and banner, and copies/injects formatted context", async () => {
    const onInjectContext = vi.fn(async (_prompt: string) => undefined);

    render(
      <KnowledgeRecallBanner
        lessons={sampleRecalledLessons}
        language="en"
        onInjectContext={onInjectContext}
      />,
    );

    const banner = screen.getByTestId("knowledge-recall-banner");
    expect(banner).toHaveTextContent("Recalled Repository Knowledge");
    expect(banner).toHaveTextContent("2");

    const firstItem = screen.getByTestId("recalled-lesson-lesson-1");
    expect(firstItem).toHaveTextContent("Sanitize SQL identifiers before query execution");
    expect(firstItem).toHaveTextContent("security");
    expect(firstItem).toHaveTextContent("HIGH");
    expect(firstItem).toHaveTextContent("src/db/query.ts");
    expect(firstItem).toHaveTextContent("src/db/migrations.ts");

    // Rule markdown is collapsed until expanded
    expect(screen.queryByTestId("recalled-rule-lesson-1")).toBeNull();
    fireEvent.click(within(firstItem).getByRole("button", { name: "Show Rule" }));
    expect(screen.getByTestId("recalled-rule-lesson-1")).toHaveTextContent(
      "Use allowlisted table identifiers and bound parameters for values.",
    );

    // Copy / Inject full context
    fireEvent.click(within(banner).getByRole("button", { name: "Copy / Inject Context" }));
    await waitFor(() => expect(onInjectContext).toHaveBeenCalledTimes(1));
    const injected = onInjectContext.mock.calls[0]?.[0] ?? "";
    expect(injected).toContain("## Relevant approved knowledge");
    expect(injected).toContain("Sanitize SQL identifiers before query execution (security · high)");
    expect(injected).toContain("Matched files: src/db/query.ts, src/db/migrations.ts");
    expect(injected).toContain("Use allowlisted table identifiers and bound parameters for values.");

    // Collapse the entire banner
    fireEvent.click(within(banner).getByRole("button", { name: /Recalled Repository Knowledge/i }));
    expect(screen.queryByTestId("recalled-lesson-lesson-1")).toBeNull();
  });

  it("mounts KnowledgeRecallBanner and DistillToKnowledgeButton inside ReviewGuidePanel when provided", async () => {
    const guide: ReviewGuideResult = {
      id: "guide-1",
      hostId: "host-1",
      repositoryPath: "/repo",
      diffHash: "h1",
      overview: "Database query cleanup",
      riskSummary: "Check SQL interpolation",
      walkthroughOrder: [
        {
          id: "stop-1",
          title: "Query builder",
          risk: "high",
          focusReason: "Dynamic table name passed to SQL query",
          filePath: "src/db/query.ts",
          startLine: 10,
        },
      ],
      checklist: [],
      truncated: false,
      agentLabel: "Claude Code",
      generatedAt: "2026-01-01T00:00:00.000Z",
    };

    const invoke = vi.fn(async (channel: string) => {
      if (channel === prReviewChannels.reviewGuideGet) return guide;
      return null;
    });
    const onSendToSession = vi.fn(async () => undefined);
    const onDistill = vi.fn(async () => [sampleDrafts[0]!]);

    render(
      <ReviewGuidePanel
        hostId="host-1"
        repositoryPath="/repo"
        language="en"
        invoke={invoke as unknown as Invoke}
        onSendToSession={onSendToSession}
        recalledLessons={sampleRecalledLessons}
        onDistillToKnowledge={onDistill}
      />,
    );

    expect(await screen.findByTestId("knowledge-recall-banner")).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Distill to Knowledge" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Copy / Inject Context" }));
    await waitFor(() => expect(onSendToSession).toHaveBeenCalledTimes(1));
  });

  it("falls back to knowledge:recall and knowledge:pr-distill IPC in ReviewGuidePanel and PrWatchControl when explicit props are omitted", async () => {
    const guide: ReviewGuideResult = {
      id: "guide-ipc",
      hostId: "host-1",
      repositoryPath: "/repo",
      diffHash: "h2",
      overview: "IPC fallback test",
      riskSummary: "Check SQL interpolation",
      walkthroughOrder: [
        {
          id: "stop-1",
          title: "Query builder",
          risk: "high",
          focusReason: "Dynamic table name passed to SQL query",
          filePath: "src/db/query.ts",
          startLine: 10,
        },
      ],
      checklist: [],
      truncated: false,
      agentLabel: "Claude Code",
      generatedAt: "2026-01-01T00:00:00.000Z",
    };

    const moshiInvoke = vi.fn(async (channel: string) => {
      if (channel === prReviewChannels.reviewGuideGet) return guide;
      if (channel === prReviewChannels.prWatchList) {
        return [
          {
            id: "watch-ipc",
            target: {
              hostId: "host-1",
              repositoryPath: "/repo",
              forge: "github",
              prUrl: "https://github.com/acme/app/pull/42",
              prNumber: 42,
              prTitle: "PR Review Suite",
            },
            active: true,
            mode: "notify",
            triggers: ["check_failed"],
            pollIntervalMs: 60_000,
            maxAutoRuns: 3,
            autoRunsUsed: 0,
            cooldownMs: 120_000,
            events: [
              { id: "ev-1", kind: "check_failed", summary: "CI check failed: vitest", at: "2026-01-01T00:00:00.000Z" },
            ],
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ];
      }
      // As elo-core answers; see "recall" in crates/elo-knowledge/src/module.rs.
      if (channel === KNOWLEDGE_FLYWHEEL_IPC_CHANNELS.recall) return { lessons: sampleRecalledLessons, promptMarkdown: "" };
      if (channel === KNOWLEDGE_FLYWHEEL_IPC_CHANNELS.prDistill) return [sampleDrafts[0]!];
      return null;
    });
    vi.stubGlobal("moshi", { invoke: moshiInvoke });

    const { unmount } = render(
      <ReviewGuidePanel hostId="host-1" repositoryPath="/repo" language="en" />,
    );

    expect(await screen.findByTestId("knowledge-recall-banner")).toBeInTheDocument();
    expect(moshiInvoke).toHaveBeenCalledWith(
      "knowledge:recall",
      expect.objectContaining({ repoPath: "/repo" }),
    );

    fireEvent.click(await screen.findByRole("button", { name: "Distill to Knowledge" }));
    const drawer = screen.getByTestId("distill-drawer");
    fireEvent.click(within(drawer).getByRole("button", { name: "Distill Selected (1)" }));
    await waitFor(() => {
      expect(moshiInvoke).toHaveBeenCalledWith(
        "knowledge:pr-distill",
        expect.objectContaining({ repoPath: "/repo" }),
      );
    });
    unmount();

    render(
      <PrWatchControl
        hostId="host-1"
        repositoryPath="/repo"
        forge="github"
        prUrl="https://github.com/acme/app/pull/42"
        prNumber={42}
        prTitle="PR Review Suite"
        language="en"
      />,
    );

    expect(await screen.findByTestId("knowledge-recall-banner")).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "Distill to Knowledge" }));
    const watchDrawer = screen.getByTestId("distill-drawer");
    fireEvent.click(within(watchDrawer).getByRole("button", { name: "Distill Selected (1)" }));
    await waitFor(() => {
      expect(moshiInvoke).toHaveBeenCalledWith(
        "knowledge:pr-distill",
        expect.objectContaining({ prUrl: "https://github.com/acme/app/pull/42" }),
      );
    });
  });
});
