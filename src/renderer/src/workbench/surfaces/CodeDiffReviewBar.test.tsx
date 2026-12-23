// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { gitActionChannels } from "../../../../shared/git-actions";
import { CodeDiffReviewBar } from "./CodeDiffReviewBar";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it.each(["host", "repository"])("clears PR drafts and ignores pending draft replies after a %s switch", async change => {
  let finishDraft!: (value: unknown) => void;
  const invoke = vi.fn(async (channel: string) => {
    if (channel === gitActionChannels.pullRequest) return { kind: "none" };
    if (channel === gitActionChannels.draftPullRequest) return new Promise(resolve => { finishDraft = resolve; });
    return null;
  });
  vi.stubGlobal("moshi", { invoke });
  const props = { hostId: "a", repositoryPath: "/repo", language: "en" as const, canSendToSession: true,
    comments: [], changedSentComments: [], onPackAndFillToAgent: async () => {}, onResolveChangedSent: () => {} };
  const view = render(<CodeDiffReviewBar {...props} />);
  fireEvent.click(screen.getByRole("button", { name: /PR/ }));
  const title = await screen.findByLabelText("Title");
  fireEvent.change(title, { target: { value: "Old repository draft" } });
  fireEvent.click(screen.getByRole("button", { name: /AI Draft/ }));
  expect(finishDraft).toBeTypeOf("function");
  view.rerender(<CodeDiffReviewBar {...props} {...(change === "host" ? { hostId: "b" } : { repositoryPath: "/other" })} />);
  expect(screen.queryByRole("dialog")).toBeNull();
  await act(async () => { finishDraft({ title: "Stale AI draft", body: "Old source", base: "old-base", draft: true, agentLabel: "Agent" }); });
  fireEvent.click(screen.getByRole("button", { name: /PR/ }));
  expect(await screen.findByLabelText("Title")).toHaveValue("");
  expect(screen.getByLabelText("Description")).toHaveValue("");
  expect(invoke.mock.calls.some(([channel]) => channel === gitActionChannels.createPullRequest)).toBe(false);
});
