// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prReviewChannels, type ReviewGuideResult } from "../../../../shared/pr-review";
import type { Invoke } from "../git-actions/git-actions-client";
import { ReviewGuidePanel } from "./ReviewGuidePanel";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const sampleGuide: ReviewGuideResult = {
  id: "guide-1",
  hostId: "host-1",
  repositoryPath: "/repo",
  baseRef: "main",
  headSha: "abc123",
  diffHash: "hash-1",
  overview: "Refactored session timeout handling.",
  riskSummary: "Ensure timers are cleaned up on unmount.",
  walkthroughOrder: [
    {
      id: "stop-1",
      title: "Timer cleanup logic",
      risk: "high",
      focusReason: "Potential timer leak on reconnect",
      filePath: "src/session.ts",
      startLine: 42,
      endLine: 68,
      aiRatio: 0.78,
      summary: "Replaces setInterval with coalesced timeout.",
    },
  ],
  checklist: [
    { id: "chk-1", label: "Confirm reconnect clears timer", filePath: "src/session.ts", line: 50 },
  ],
  truncated: false,
  agentLabel: "Claude Code",
  generatedAt: "2026-01-01T00:00:00.000Z",
};

describe("ReviewGuidePanel", () => {
  it("generates a guide, opens diff stops, toggles checklist items, and asks agent", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === prReviewChannels.reviewGuideGet) return null;
      if (channel === prReviewChannels.reviewGuideGenerate) return sampleGuide;
      return null;
    });
    const onOpenStop = vi.fn();
    const onSendToSession = vi.fn(async (_prompt: string) => undefined);

    render(
      <ReviewGuidePanel
        hostId="host-1"
        repositoryPath="/repo"
        language="en"
        invoke={invoke as unknown as Invoke}
        onOpenStop={onOpenStop}
        onSendToSession={onSendToSession}
      />,
    );

    const genBtn = await screen.findByRole("button", { name: "Generate Review Guide" });
    fireEvent.click(genBtn);

    expect(await screen.findByText("Refactored session timeout handling.")).toBeInTheDocument();
    expect(screen.getByText("HIGH")).toBeInTheDocument();
    expect(screen.getByText("AI 78%")).toBeInTheDocument();

    fireEvent.click(screen.getByText("src/session.ts:42–68"));
    expect(onOpenStop).toHaveBeenCalledWith("src/session.ts", 42);

    const checkbox = screen.getByRole("checkbox");
    expect(checkbox).not.toBeChecked();
    fireEvent.click(checkbox);
    expect(checkbox).toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "Ask Agent about this stop" }));
    await waitFor(() => expect(onSendToSession).toHaveBeenCalledTimes(1));
    expect(onSendToSession.mock.calls[0]?.[0]).toContain("src/session.ts:42–68");
  });
});
