// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parsePromptLink } from "../../../shared/prompt-links";
import { CopyPromptLinkButton, PromptLinkBanner } from "./PromptLinkBanner";
import { ChatView } from "./ChatView";
import type { ChatFeed, ChatSnapshot } from "./chat-feed";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function fakeFeed(): ChatFeed {
  const snapshot: ChatSnapshot = {
    agent: "claude",
    model: "claude-sonnet-4-6",
    status: "idle",
    events: [],
    hasEarlier: false,
  };
  return {
    draftKey: "thread-prompt-1",
    subscribe: vi.fn((listener: (s: ChatSnapshot) => void) => {
      listener(snapshot);
      return () => undefined;
    }),
    loadEarlier: vi.fn(async () => undefined),
    send: vi.fn(async () => undefined),
    answer: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    dispose: vi.fn(),
  };
}

describe("PromptLinkBanner", () => {
  it("renders repo/PR/model badges, prominent invisible-char warning with stripped count, and explicit Use Draft / Dismiss", () => {
    // 3 invisible chars: two U+200B and one U+FEFF
    const rawUrl =
      "elo://new?prompt=Fix%20\u200B\u200Btests\uFEFF&repo=acme/elo&pr=acme/elo/42&model=claude-sonnet-4-6&autoSend=true";
    const parsed = parsePromptLink(rawUrl);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const onUseDraft = vi.fn();
    const onDismiss = vi.fn();

    render(
      <PromptLinkBanner
        draft={parsed.draft}
        language="en"
        onUseDraft={onUseDraft}
        onDismiss={onDismiss}
      />,
    );

    expect(screen.getByTestId("prompt-link-badge-repo").textContent).toContain("acme/elo");
    expect(screen.getByTestId("prompt-link-badge-pr").textContent).toContain("acme/elo/42");
    expect(screen.getByTestId("prompt-link-badge-model").textContent).toContain("claude-sonnet-4-6");
    expect(screen.getByTestId("prompt-link-preview").textContent).toBe("Fix tests");

    const warning = screen.getByTestId("prompt-link-warning");
    expect(warning).toHaveAttribute("role", "alert");
    expect(screen.getByTestId("prompt-link-stripped-count").textContent).toContain("3 invisible Unicode characters");
    expect(warning.textContent).toContain("Ignored autoSend or yolo");

    // Never auto-applies
    expect(onUseDraft).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Use Draft" }));
    expect(onUseDraft).toHaveBeenCalledWith(parsed.draft);

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  it("does not render warning alert when draft is clean", () => {
    const parsed = parsePromptLink("elo://new?prompt=Summarize%20changes&repo=acme/elo");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    render(
      <PromptLinkBanner
        draft={parsed.draft}
        language="en"
        onUseDraft={vi.fn()}
        onDismiss={vi.fn()}
      />,
    );

    expect(screen.getByTestId("prompt-link-banner")).toBeInTheDocument();
    expect(screen.queryByTestId("prompt-link-warning")).not.toBeInTheDocument();
  });
});

describe("CopyPromptLinkButton", () => {
  it("builds a shareable elo:// prompt link and copies it with transient Copied feedback", async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const onCopied = vi.fn();

    render(
      <CopyPromptLinkButton
        language="en"
        prompt="Audit auth flow"
        repo="acme/elo"
        model="claude-sonnet-4-6"
        environmentId="env-local"
        threadId="thread-7"
        onCopied={onCopied}
      />,
    );

    const button = screen.getByTestId("copy-prompt-link-btn");
    expect(button.textContent).toBe("Copy Prompt Link");

    fireEvent.click(button);

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledOnce();
      expect(button.textContent).toBe("Copied");
    });

    const copiedUrl = writeText.mock.calls[0]?.[0] ?? "";
    expect(copiedUrl).toContain("elo://threads/env-local/thread-7?");
    expect(copiedUrl).toContain("prompt=Audit+auth+flow");
    expect(copiedUrl).toContain("repo=acme%2Felo");
    expect(copiedUrl).toContain("model=claude-sonnet-4-6");
    expect(onCopied).toHaveBeenCalledWith(copiedUrl);
  });
});

describe("ChatView prompt link event wiring", () => {
  it("receives elo:prompt-link custom events, shows PromptLinkBanner, and populates composer only on Use Draft", async () => {
    const feed = fakeFeed();
    render(<ChatView feed={feed} language="en" repo="acme/elo" />);

    expect(screen.queryByTestId("prompt-link-banner")).not.toBeInTheDocument();

    act(() => {
      window.dispatchEvent(
        new CustomEvent("elo:prompt-link", {
          detail: "elo://new?prompt=Review%20\u200Bmigration&repo=acme/elo",
        }),
      );
    });

    expect(await screen.findByTestId("prompt-link-banner")).toBeInTheDocument();
    expect(screen.getByTestId("prompt-link-warning")).toBeInTheDocument();
    expect(feed.send).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Use Draft" }));

    expect(screen.queryByTestId("prompt-link-banner")).not.toBeInTheDocument();
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Review migration");
    expect(feed.send).not.toHaveBeenCalled();
  });
});
