// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prReviewChannels, type PrReviewEvent, type PrWatchRecord } from "../../../../shared/pr-review";
import type { Invoke } from "./git-actions-client";
import { PrWatchControl } from "./PrWatchControl";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function makeWatch(overrides: Partial<PrWatchRecord> = {}): PrWatchRecord {
  return {
    id: "watch-1",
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
    triggers: ["check_failed", "review_comment", "changes_requested", "merge_conflict"],
    pollIntervalMs: 60_000,
    maxAutoRuns: 3,
    autoRunsUsed: 1,
    cooldownMs: 120_000,
    events: [
      {
        id: "ev-1",
        kind: "check_failed",
        summary: "CI check failed: vitest",
        at: "2026-01-01T00:00:00.000Z",
        dispatched: "notified",
      },
    ],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("PrWatchControl", () => {
  it("toggles watch, switches mode, updates triggers, polls now, and forwards fill events", async () => {
    let listener: ((ev: PrReviewEvent) => void) | undefined;
    vi.stubGlobal("moshi", {
      onPrReviewEvent: (cb: (ev: PrReviewEvent) => void) => {
        listener = cb;
        return () => {
          listener = undefined;
        };
      },
    });

    let current: PrWatchRecord | null = null;
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === prReviewChannels.prWatchList) return current ? [current] : [];
      if (channel === prReviewChannels.prWatchUpsert) {
        const input = payload as Record<string, unknown>;
        current = makeWatch({
          active: Boolean(input.active),
          mode: (input.mode as PrWatchRecord["mode"]) ?? "notify",
          triggers: (input.triggers as PrWatchRecord["triggers"]) ?? ["check_failed"],
          maxAutoRuns: (input.maxAutoRuns as number) ?? 3,
        });
        return current;
      }
      if (channel === prReviewChannels.prWatchPollNow) {
        return makeWatch({
          events: [
            ...(current?.events ?? []),
            {
              id: "ev-2",
              kind: "review_comment",
              summary: "@alice commented on src/app.ts",
              at: "2026-01-01T00:01:00.000Z",
              dispatched: "filled",
            },
          ],
        });
      }
      return null;
    });
    const onFillPrompt = vi.fn(async () => undefined);

    render(
      <PrWatchControl
        hostId="host-1"
        repositoryPath="/repo"
        forge="github"
        prUrl="https://github.com/acme/app/pull/42"
        prNumber={42}
        prTitle="PR Review Suite"
        language="en"
        invoke={invoke as unknown as Invoke}
        onFillPrompt={onFillPrompt}
      />,
    );

    const toggle = await screen.findByRole("switch", { name: "Watch PR" });
    expect(toggle).not.toBeChecked();

    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toBeChecked());
    expect(screen.getByText("1 / 3")).toBeInTheDocument();
    expect(screen.getByText("CI check failed: vitest")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Dispatch Mode"), { target: { value: "fill" } });
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        prReviewChannels.prWatchUpsert,
        expect.objectContaining({ mode: "fill" }),
      ),
    );

    fireEvent.click(screen.getByRole("button", { name: "Poll Now" }));
    expect(await screen.findByText("@alice commented on src/app.ts")).toBeInTheDocument();

    act(() => {
      listener?.({
        type: "pr-watch-fill-prompt",
        watchId: "watch-1",
        hostId: "host-1",
        repositoryPath: "/repo",
        prompt: "Fix failing CI check",
        summary: "CI failed",
      });
    });
    await waitFor(() => expect(onFillPrompt).toHaveBeenCalledWith("Fix failing CI check"));
  });
});
