// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  discoverGuestGateway,
  GuestShareModal,
  createHttpGuestLinkTransport,
  type ActiveGuestLink,
  type CreatedGuestLink,
  type GuestLinkTransport,
  type PendingGuestMessage,
} from "./GuestShareModal";
import { mobileSettingsChannels } from "../../../shared/mobile-settings";
import { GuestMessageRequestBar } from "./GuestMessageRequestBar";
import { ChatView } from "./ChatView";
import type { ChatFeed, ChatSnapshot } from "./chat-feed";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function createMockTransport(overrides: Partial<GuestLinkTransport> = {}): GuestLinkTransport {
  return {
    createLink: vi.fn(async (): Promise<CreatedGuestLink> => ({
      id: "link-1",
      token: "a".repeat(43),
      sharePath: `/guest/${"a".repeat(43)}`,
      expiresAt: Date.now() + 24 * 60 * 60 * 1000,
    })),
    listLinks: vi.fn(async (): Promise<ActiveGuestLink[]> => []),
    revokeLink: vi.fn(async () => undefined),
    approveMessage: vi.fn(async (id: string): Promise<PendingGuestMessage> => ({
      id,
      linkId: "link-1",
      threadId: "thread-1",
      authorName: "Alice",
      text: "Please check the failing test",
      attachments: [],
      receivedAt: Date.now(),
      status: "approved",
    })),
    dismissMessage: vi.fn(async (id: string): Promise<PendingGuestMessage> => ({
      id,
      linkId: "link-1",
      threadId: "thread-1",
      authorName: "Alice",
      text: "Please check the failing test",
      attachments: [],
      receivedAt: Date.now(),
      status: "dismissed",
    })),
    ...overrides,
  };
}

function fakeFeed(): ChatFeed {
  const snapshot: ChatSnapshot = { agent: "claude", status: "idle", events: [], hasEarlier: false };
  return {
    draftKey: "thread-42",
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

describe("GuestShareModal", () => {
  it("creates a 24h guest link, copies the share URL, communicates privacy guarantees, and revokes", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const token = "TokEn_1234567890abcdefGHIJKLMNOPQRSTUVWXYZ1";
    const expiresAt = Date.now() + 24 * 60 * 60 * 1000;
    const transport = createMockTransport({
      createLink: vi.fn(async () => ({
        id: "link-99",
        token,
        sharePath: `/guest/${token}`,
        expiresAt,
      })),
    });
    const onLinkCreated = vi.fn();
    const onLinkRevoked = vi.fn();

    render(
      <GuestShareModal
        open
        threadId="thread-42"
        language="en"
        transport={transport}
        shareBaseUrl="https://remote.elo.test"
        onClose={vi.fn()}
        onLinkCreated={onLinkCreated}
        onLinkRevoked={onLinkRevoked}
      />,
    );

    // Privacy guarantees are always clearly shown
    expect(screen.getByText(/Read-only live transcript/i)).toBeInTheDocument();
    expect(screen.getByText(/Diffs, local files, tool outputs, and credentials are stripped/i)).toBeInTheDocument();
    expect(screen.getByText(/Guest messages always require owner approval/i)).toBeInTheDocument();

    const createBtn = await screen.findByRole("button", { name: /Create 24h Guest Link/i });
    fireEvent.click(createBtn);

    await waitFor(() => {
      expect(transport.createLink).toHaveBeenCalledWith("thread-42");
    });

    const urlInput = (await screen.findByLabelText("Guest share URL")) as HTMLInputElement;
    expect(urlInput.value).toBe(`https://remote.elo.test/guest/${token}`);
    expect(screen.getByTestId("guest-share-countdown").textContent).toMatch(/23h \d+m remaining|24h 0m remaining/);
    expect(onLinkCreated).toHaveBeenCalledWith(expect.objectContaining({ id: "link-99", sharePath: `/guest/${token}` }));

    // Copy link
    fireEvent.click(screen.getByRole("button", { name: "Copy Link" }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(`https://remote.elo.test/guest/${token}`);
      expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();
    });

    // Revoke link
    fireEvent.click(screen.getByRole("button", { name: "Revoke Link" }));
    await waitFor(() => {
      expect(transport.revokeLink).toHaveBeenCalledWith("link-99");
      expect(onLinkRevoked).toHaveBeenCalledWith("link-99");
    });
    expect(screen.queryByLabelText("Guest share URL")).not.toBeInTheDocument();
    expect(screen.getByText(/Guest link revoked/i)).toBeInTheDocument();
  });

  it("shows existing active link status from listLinks and supports revoking it", async () => {
    const active: ActiveGuestLink = {
      id: "existing-link-1",
      threadId: "thread-42",
      createdAt: Date.now() - 60_000,
      expiresAt: Date.now() + 10 * 60 * 60 * 1000,
      revoked: false,
      viewerConnected: true,
      pendingMessages: [],
    };
    const transport = createMockTransport({
      listLinks: vi.fn(async () => [active]),
    });

    render(
      <GuestShareModal
        open
        threadId="thread-42"
        language="en"
        transport={transport}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Viewer connected")).toBeInTheDocument();
      expect(screen.getByText("Active link")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Revoke Link" }));
    await waitFor(() => {
      expect(transport.revokeLink).toHaveBeenCalledWith("existing-link-1");
    });
  });

  it("wires createHttpGuestLinkTransport to the exact backend HTTP routes", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v1/guest/links") && init?.method === "POST") {
        return new Response(
          JSON.stringify({ id: "l1", token: "tok", sharePath: "/guest/tok", expiresAt: 12345 }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/v1/guest/links") && init?.method === "GET") {
        return new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url.endsWith("/v1/guest/links/l1") && init?.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      if (url.endsWith("/v1/guest/messages/m1/approve") && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            id: "m1",
            linkId: "l1",
            threadId: "t1",
            text: "hi",
            attachments: [],
            receivedAt: 100,
            status: "approved",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/v1/guest/messages/m2/dismiss") && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            id: "m2",
            linkId: "l1",
            threadId: "t1",
            text: "nope",
            attachments: [],
            receivedAt: 100,
            status: "dismissed",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    });

    const http = createHttpGuestLinkTransport({
      baseUrl: "http://127.0.0.1:7420/",
      token: "owner-secret",
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const created = await http.createLink("t1");
    expect(created.sharePath).toBe("/guest/tok");
    expect(await http.listLinks()).toEqual([]);
    await http.revokeLink("l1");
    expect((await http.approveMessage("m1")).status).toBe("approved");
    expect((await http.dismissMessage("m2")).status).toBe("dismissed");

    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:7420/v1/guest/links",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: "Bearer owner-secret" }),
        body: JSON.stringify({ threadId: "t1" }),
      }),
    );
  });
});

describe("GuestMessageRequestBar", () => {
  it("renders pending guest messages with author, attachment summary, and explicit approve/dismiss without auto-executing", async () => {
    const pending: PendingGuestMessage[] = [
      {
        id: "msg-1",
        linkId: "link-1",
        threadId: "thread-42",
        authorName: "Alice",
        text: "Can you rerun the unit tests?",
        attachments: [
          { name: "trace.log", sizeBytes: 1536, mimeType: "text/plain" },
          { name: "screen.png", sizeBytes: 1024, mimeType: "image/png" },
        ],
        receivedAt: Date.UTC(2026, 5, 1, 14, 30),
        status: "pending",
      },
      {
        id: "msg-2",
        linkId: "link-1",
        threadId: "thread-42",
        text: "Anonymous follow-up",
        attachments: [],
        receivedAt: Date.UTC(2026, 5, 1, 14, 31),
        status: "pending",
      },
    ];

    const transport = createMockTransport({
      approveMessage: vi.fn(async (id: string): Promise<PendingGuestMessage> => ({ ...pending[0], id, status: "approved" })),
      dismissMessage: vi.fn(async (id: string): Promise<PendingGuestMessage> => ({ ...pending[1], id, status: "dismissed" })),
    });
    const onApproveMessage = vi.fn();
    const onDismissMessage = vi.fn();

    render(
      <GuestMessageRequestBar
        pendingMessages={pending}
        language="en"
        transport={transport}
        onApproveMessage={onApproveMessage}
        onDismissMessage={onDismissMessage}
      />,
    );

    // Never auto-executes on mount
    expect(transport.approveMessage).not.toHaveBeenCalled();
    expect(onApproveMessage).not.toHaveBeenCalled();

    expect(screen.getByText("Guest message requests (2)")).toBeInTheDocument();
    expect(screen.getByText("Alice")).toBeInTheDocument();
    expect(screen.getByText("Guest")).toBeInTheDocument();
    expect(screen.getByText("Can you rerun the unit tests?")).toBeInTheDocument();
    expect(screen.getByTestId("guest-request-attachments-msg-1").textContent).toBe("2 attachments · 2.5 KB");

    const approveButtons = screen.getAllByRole("button", { name: "Approve & Send" });
    fireEvent.click(approveButtons[0]);

    await waitFor(() => {
      expect(transport.approveMessage).toHaveBeenCalledWith("msg-1");
      expect(onApproveMessage).toHaveBeenCalledWith(expect.objectContaining({ id: "msg-1", status: "approved" }));
    });

    const dismissButtons = screen.getAllByRole("button", { name: "Dismiss" });
    fireEvent.click(dismissButtons[1]);

    await waitFor(() => {
      expect(transport.dismissMessage).toHaveBeenCalledWith("msg-2");
      expect(onDismissMessage).toHaveBeenCalledWith(expect.objectContaining({ id: "msg-2", status: "dismissed" }));
    });
  });

  it("opens GuestShareModal from ChatView Share button and wires GuestMessageRequestBar approval", async () => {
    const feed = fakeFeed();
    const transport = createMockTransport();
    const pending: PendingGuestMessage = {
      id: "msg-chat-1",
      linkId: "link-1",
      threadId: "thread-42",
      authorName: "Bob",
      text: "Check edge case",
      attachments: [],
      receivedAt: Date.now(),
      status: "pending",
    };

    render(
      <ChatView
        feed={feed}
        language="en"
        threadId="thread-42"
        guestLinkTransport={transport}
        pendingGuestMessages={[pending]}
      />,
    );

    expect(screen.getByTestId("guest-message-request-bar")).toBeInTheDocument();
    expect(feed.send).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Approve & Send" }));
    await waitFor(() => {
      expect(transport.approveMessage).toHaveBeenCalledWith("msg-chat-1");
      expect(feed.send).toHaveBeenCalled();
    });

    fireEvent.click(screen.getByTestId("chat-share-guest-btn"));
    expect(await screen.findByTestId("guest-share-modal")).toBeInTheDocument();
  });

  it("auto-discovers live gateway base URL from mobile-settings:status IPC in GuestShareModal", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === mobileSettingsChannels.status) {
        return {
          available: true,
          enabled: true,
          running: true,
          tailscale: true,
          authorizationBlocked: false,
          url: "https://macbook.tailnet.ts.net:48847/",
          devices: [],
          relay: { enabled: false, url: "", serverId: "", hasSecret: false, state: "off" },
        };
      }
      return undefined;
    });
    vi.stubGlobal("moshi", { invoke });

    const discovered = await discoverGuestGateway();
    expect(discovered).toEqual({ baseUrl: "https://macbook.tailnet.ts.net:48847" });

    const token = "AutoDiscoveredToken1234567890abcdefghijklmno";
    const transport = createMockTransport({
      createLink: vi.fn(async () => ({
        id: "link-auto",
        token,
        sharePath: `/guest/${token}`,
        expiresAt: Date.now() + 24 * 60 * 60 * 1000,
      })),
    });

    render(
      <GuestShareModal
        open
        threadId="thread-auto"
        language="en"
        transport={transport}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: /Create 24h Guest Link/i }));
    const urlInput = (await screen.findByLabelText("Guest share URL")) as HTMLInputElement;
    await waitFor(() => {
      expect(urlInput.value).toBe(`https://macbook.tailnet.ts.net:48847/guest/${token}`);
    });
  });
});
