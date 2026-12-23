// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../App";
import { GUEST_MESSAGE_MAX_CHARS, GuestThreadView } from "./GuestThreadView";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("GuestThreadView", () => {
  beforeEach(() => {
    window.history.replaceState(null, "", "/");
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders sanitized live transcript, expiry badge, and submits a message into pending owner approval state", async () => {
    const token = "GuestToken_1234567890abcdefGHIJKLMNOPQRSTUV";
    const submittedPayloads: Array<Record<string, unknown>> = [];

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const parsed = new URL(url, "http://127.0.0.1:7420");

      if (parsed.pathname === `/v1/guest/${token}/thread` && (!init?.method || init.method === "GET")) {
        return jsonResponse({
          threadId: "thread-1",
          title: "Release Debugging Room",
          messages: [
            { id: "m1", author: "user", text: "Can we trace the checkout latency?", createdAt: 1700000000000 },
            { id: "m2", author: "assistant", text: "Checking database query plans now.", createdAt: 1700000005000 },
          ],
          expiresAt: Date.now() + 23 * 60 * 60 * 1000,
          pendingCount: 0,
        });
      }

      if (parsed.pathname === `/v1/guest/${token}/message` && init?.method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
        submittedPayloads.push(body);
        return jsonResponse(
          {
            id: "pending-1",
            linkId: "link-1",
            threadId: "thread-1",
            authorName: body.authorName,
            text: body.text,
            attachments: [],
            receivedAt: Date.now(),
            status: "pending",
          },
          202,
        );
      }

      return jsonResponse({ error: "not found" }, 404);
    });

    render(<GuestThreadView token={token} baseUrl="http://127.0.0.1:7420" pollIntervalMs={0} />);

    await waitFor(() => {
      expect(screen.getByTestId("guest-thread-title").textContent).toBe("Release Debugging Room");
    });

    expect(screen.getByTestId("guest-msg-m1").textContent).toContain("Can we trace the checkout latency?");
    expect(screen.getByTestId("guest-msg-m2").textContent).toContain("Checking database query plans now.");
    expect(screen.getByTestId("guest-expiry-badge").textContent).toMatch(/Expires in 22h|Expires in 23h/);

    // Verify zero owner controls or pairing prompts in guest view
    expect(screen.queryByText(/Connect to ELO Core/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Sign Out/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/One-Time Pairing Code/i)).not.toBeInTheDocument();

    // Test character counter & > 8000 limit guard
    const nameInput = screen.getByLabelText(/Your name/i) as HTMLInputElement;
    const textarea = screen.getByLabelText(/^Message$/i) as HTMLTextAreaElement;
    const submitBtn = screen.getByTestId("guest-submit-btn") as HTMLButtonElement;

    fireEvent.change(textarea, { target: { value: "x".repeat(GUEST_MESSAGE_MAX_CHARS + 1) } });
    expect(screen.getByTestId("guest-char-count").textContent).toBe("8,001 / 8,000");
    expect(submitBtn.disabled).toBe(true);

    // Submit valid guest message
    fireEvent.change(nameInput, { target: { value: "Sam" } });
    fireEvent.change(textarea, { target: { value: "Try indexing the order_id column." } });
    expect(screen.getByTestId("guest-char-count").textContent).toBe("33 / 8,000");
    expect(submitBtn.disabled).toBe(false);

    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(screen.getByTestId("guest-pending-confirmation")).toBeInTheDocument();
    });

    expect(screen.getByTestId("guest-pending-confirmation").textContent).toContain("Pending owner approval");
    expect(screen.getByTestId("guest-pending-confirmation").textContent).toContain("Try indexing the order_id column.");
    expect(textarea.value).toBe("");
    expect(submittedPayloads).toEqual([
      {
        authorName: "Sam",
        text: "Try indexing the order_id column.",
        attachments: [],
      },
    ]);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("handles 410 Gone with a clean expired/revoked state and hides composer", async () => {
    const token = "ExpiredToken_1234567890abcdefGHIJKLMNOPQRST";
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse({ error: "Guest link expired" }, 410),
    );

    render(<GuestThreadView token={token} baseUrl="http://127.0.0.1:7420" pollIntervalMs={0} />);

    await waitFor(() => {
      expect(screen.getByTestId("guest-expired-state")).toBeInTheDocument();
    });

    expect(screen.getByTestId("guest-expired-state").textContent).toContain(
      "This guest link has expired or been revoked",
    );
    expect(screen.queryByTestId("guest-composer")).not.toBeInTheDocument();
    expect(screen.queryByText(/Connect to ELO Core/i)).not.toBeInTheDocument();
  });

  it("routes /guest/<token> directly to GuestThreadView from App without owner UI or pairing calls", async () => {
    const token = "RouteToken_1234567890abcdefGHIJKLMNOPQRSTUV";
    window.history.replaceState(null, "", `/guest/${token}`);

    const requestedPaths: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const parsed = new URL(url, window.location.origin);
      requestedPaths.push(parsed.pathname);
      if (parsed.pathname === `/v1/guest/${token}/thread`) {
        return jsonResponse({
          threadId: "thread-routed",
          title: "Routed Guest Thread",
          messages: [{ id: "m1", author: "assistant", text: "Welcome guest!", createdAt: 1700000000000 }],
          expiresAt: Date.now() + 3600_000,
          pendingCount: 0,
        });
      }
      return jsonResponse({ error: "unexpected route" }, 500);
    });

    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId("guest-thread-title").textContent).toBe("Routed Guest Thread");
    });

    expect(screen.getByText("Welcome guest!")).toBeInTheDocument();
    expect(screen.queryByText(/Connect to ELO Core/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Primary navigation")).not.toBeInTheDocument();
    expect(requestedPaths).toEqual([`/v1/guest/${token}/thread`]);
  });
});
