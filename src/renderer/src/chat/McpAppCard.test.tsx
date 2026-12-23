// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MCP_APP_SANDBOX_ATTR, type McpAppDescriptor } from "../../../shared/mcp-apps";
import { McpAppCard } from "./McpAppCard";

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.theme;
  document.documentElement.className = "";
  vi.restoreAllMocks();
});

function extractNonceFromSrcDoc(srcDoc: string): string {
  const match = /\}\)\("([A-Za-z0-9_-]{16})"\);/.exec(srcDoc);
  if (!match?.[1]) {
    throw new Error("Failed to extract nonce from MCP app srcDoc");
  }
  return match[1];
}

function makeDescriptor(overrides: Partial<McpAppDescriptor> = {}): McpAppDescriptor {
  return {
    id: '["weather","forecast_ui","ui://weather/forecast"]',
    serverName: "weather",
    toolName: "forecast_ui",
    resourceUri: "ui://weather/forecast",
    title: "Weather Dashboard",
    html: "<main><h1>72°F Sunny</h1></main>",
    declaredReadOnlyTools: ["get_forecast"],
    height: 360,
    ...overrides,
  };
}

function attachFakeIframeWindow(iframe: HTMLIFrameElement): {
  contentWindow: Window;
  postMessage: ReturnType<typeof vi.fn>;
} {
  const postMessage = vi.fn();
  const contentWindow = { postMessage } as unknown as Window;
  Object.defineProperty(iframe, "contentWindow", {
    configurable: true,
    value: contentWindow,
  });
  return { contentWindow, postMessage };
}

describe("McpAppCard", () => {
  it("renders a strictly sandboxed iframe (allow-scripts only, never allow-same-origin) with server badge and theme", () => {
    document.documentElement.dataset.theme = "light";
    const descriptor = makeDescriptor();
    render(<McpAppCard descriptor={descriptor} />);

    expect(screen.getByText("weather")).toBeInTheDocument();
    expect(screen.getByText("Weather Dashboard")).toBeInTheDocument();
    expect(screen.getByText("Sandboxed MCP App")).toBeInTheDocument();

    const iframe = screen.getByTitle("Weather Dashboard") as HTMLIFrameElement;
    expect(iframe.tagName).toBe("IFRAME");
    expect(iframe.getAttribute("sandbox")).toBe(MCP_APP_SANDBOX_ATTR);
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe.getAttribute("sandbox")).not.toContain("allow-same-origin");

    const srcDoc = iframe.getAttribute("srcdoc") ?? "";
    expect(srcDoc).toContain("Content-Security-Policy");
    expect(srcDoc).toContain("color-scheme:light");
    expect(iframe.style.height).toBe("360px");

    const initialNonce = extractNonceFromSrcDoc(srcDoc);
    expect(initialNonce).toMatch(/^[A-Za-z0-9_-]{16}$/);

    // Reload regenerates a fresh nonce
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    const reloadedIframe = screen.getByTitle("Weather Dashboard") as HTMLIFrameElement;
    const reloadedNonce = extractNonceFromSrcDoc(reloadedIframe.getAttribute("srcdoc") ?? "");
    expect(reloadedNonce).not.toBe(initialNonce);
  });

  it("enforces strict event.source and nonce checks and clamps resize updates", () => {
    const onCallTool = vi.fn();
    render(<McpAppCard descriptor={makeDescriptor()} onCallTool={onCallTool} />);

    const iframe = screen.getByTitle("Weather Dashboard") as HTMLIFrameElement;
    const nonce = extractNonceFromSrcDoc(iframe.getAttribute("srcdoc") ?? "");
    const { contentWindow } = attachFakeIframeWindow(iframe);
    const spoofedWindow = { postMessage: vi.fn() } as unknown as Window;

    // 1. Spoofed source with valid nonce -> rejected
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        source: spoofedWindow,
        data: { kind: "resize", nonce, height: 640 },
      }));
      window.dispatchEvent(new MessageEvent("message", {
        source: spoofedWindow,
        data: { kind: "call-tool", id: "1", nonce, toolName: "get_forecast", args: {} },
      }));
    });
    expect(iframe.style.height).toBe("360px");
    expect(onCallTool).not.toHaveBeenCalled();

    // 2. Null source with valid nonce -> rejected
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        source: null,
        data: { kind: "resize", nonce, height: 640 },
      }));
    });
    expect(iframe.style.height).toBe("360px");

    // 3. Valid source with wrong nonce -> rejected
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        source: contentWindow,
        data: { kind: "resize", nonce: "wrong-nonce-1234", height: 640 },
      }));
      window.dispatchEvent(new MessageEvent("message", {
        source: contentWindow,
        data: { kind: "call-tool", id: "2", nonce: "wrong-nonce-1234", toolName: "get_forecast", args: {} },
      }));
    });
    expect(iframe.style.height).toBe("360px");
    expect(onCallTool).not.toHaveBeenCalled();

    // 4. Valid source + matching nonce -> resizes and clamps to 120..2000
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        source: contentWindow,
        data: { kind: "resize", nonce, height: 520 },
      }));
    });
    expect(iframe.style.height).toBe("520px");

    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        source: contentWindow,
        data: { kind: "resize", nonce, height: 9999 },
      }));
    });
    expect(iframe.style.height).toBe("2000px");

    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        source: contentWindow,
        data: { kind: "resize", nonce, height: 20 },
      }));
    });
    expect(iframe.style.height).toBe("120px");
  });

  it("executes declared read-only tool calls immediately and posts response back to iframe", async () => {
    const onCallTool = vi.fn().mockResolvedValue({ tempF: 72 });
    render(<McpAppCard descriptor={makeDescriptor()} onCallTool={onCallTool} />);

    const iframe = screen.getByTitle("Weather Dashboard") as HTMLIFrameElement;
    const nonce = extractNonceFromSrcDoc(iframe.getAttribute("srcdoc") ?? "");
    const { contentWindow, postMessage } = attachFakeIframeWindow(iframe);

    await act(async () => {
      window.dispatchEvent(new MessageEvent("message", {
        source: contentWindow,
        data: {
          kind: "call-tool",
          id: "req-ro-1",
          nonce,
          toolName: "get_forecast",
          args: { city: "Tokyo" },
        },
      }));
    });

    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(onCallTool).toHaveBeenCalledWith({
      serverName: "weather",
      toolName: "get_forecast",
      args: { city: "Tokyo" },
      isReadOnly: true,
    });
    await waitFor(() => {
      expect(postMessage).toHaveBeenCalledWith(
        {
          type: "mcp-app:response",
          kind: "response",
          id: "req-ro-1",
          nonce,
          ok: true,
          result: { tempF: 72 },
        },
        "*",
      );
    });
  });

  it("requires explicit inline approval for write tool calls and handles Approve and Deny", async () => {
    const onCallTool = vi.fn().mockResolvedValue({ updated: true });
    render(<McpAppCard descriptor={makeDescriptor()} onCallTool={onCallTool} />);

    const iframe = screen.getByTitle("Weather Dashboard") as HTMLIFrameElement;
    const nonce = extractNonceFromSrcDoc(iframe.getAttribute("srcdoc") ?? "");
    const { contentWindow, postMessage } = attachFakeIframeWindow(iframe);

    // Send a write tool call (even attempting to spoof isReadOnly: true)
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        source: contentWindow,
        data: {
          kind: "call-tool",
          id: "req-write-1",
          nonce,
          toolName: "set_alert",
          args: { threshold: 95 },
          isReadOnly: true,
        },
      }));
    });

    expect(onCallTool).not.toHaveBeenCalled();
    const banner = screen.getByRole("alertdialog", { name: "Approve MCP Tool Call" });
    expect(within(banner).getByText("weather")).toBeInTheDocument();
    expect(within(banner).getByText("set_alert")).toBeInTheDocument();
    expect(within(banner).getByText(/"threshold": 95/)).toBeInTheDocument();

    // Approve executes tool and posts ok response
    await act(async () => {
      fireEvent.click(within(banner).getByRole("button", { name: "Approve" }));
    });

    expect(onCallTool).toHaveBeenCalledWith({
      serverName: "weather",
      toolName: "set_alert",
      args: { threshold: 95 },
      isReadOnly: false,
    });
    expect(postMessage).toHaveBeenCalledWith(
      {
        type: "mcp-app:response",
        kind: "response",
        id: "req-write-1",
        nonce,
        ok: true,
        result: { updated: true },
      },
      "*",
    );
    expect(screen.queryByRole("alertdialog")).toBeNull();

    // Now test Deny on another write call
    onCallTool.mockClear();
    postMessage.mockClear();
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        source: contentWindow,
        data: {
          kind: "call-tool",
          id: "req-write-2",
          nonce,
          toolName: "delete_alerts",
          args: { all: true },
        },
      }));
    });

    const denyBanner = screen.getByRole("alertdialog", { name: "Approve MCP Tool Call" });
    fireEvent.click(within(denyBanner).getByRole("button", { name: "Deny" }));

    expect(onCallTool).not.toHaveBeenCalled();
    expect(postMessage).toHaveBeenCalledWith(
      {
        type: "mcp-app:response",
        kind: "response",
        id: "req-write-2",
        nonce,
        ok: false,
        error: "User denied MCP app request",
      },
      "*",
    );
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("gates post-message, open-link, and save-file with approval banners and fail-closed Deny", async () => {
    const onPostMessage = vi.fn().mockResolvedValue({ sent: true });
    const onOpenLink = vi.fn().mockResolvedValue({ opened: true });
    const onSaveFile = vi.fn().mockResolvedValue({ saved: true });

    render(
      <McpAppCard
        descriptor={makeDescriptor()}
        onPostMessage={onPostMessage}
        onOpenLink={onOpenLink}
        onSaveFile={onSaveFile}
      />,
    );

    const iframe = screen.getByTitle("Weather Dashboard") as HTMLIFrameElement;
    const nonce = extractNonceFromSrcDoc(iframe.getAttribute("srcdoc") ?? "");
    const { contentWindow, postMessage } = attachFakeIframeWindow(iframe);

    // 1. post-message -> Approve
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        source: contentWindow,
        data: { kind: "post-message", id: "pm-1", nonce, text: "Deploy summary ready" },
      }));
    });
    expect(onPostMessage).not.toHaveBeenCalled();
    const pmBanner = screen.getByRole("alertdialog", { name: "Approve Chat Message" });
    expect(within(pmBanner).getByText("Deploy summary ready")).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(within(pmBanner).getByRole("button", { name: "Approve" }));
    });
    expect(onPostMessage).toHaveBeenCalledWith("Deploy summary ready");
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "mcp-app:response", kind: "response", id: "pm-1", nonce, ok: true }),
      "*",
    );

    // 2. open-link -> Deny
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        source: contentWindow,
        data: { kind: "open-link", id: "ol-1", nonce, url: "https://weather.example/radar" },
      }));
    });
    expect(onOpenLink).not.toHaveBeenCalled();
    const linkBanner = screen.getByRole("alertdialog", { name: "Approve External Link" });
    expect(within(linkBanner).getByText("https://weather.example/radar")).toBeInTheDocument();
    fireEvent.click(within(linkBanner).getByRole("button", { name: "Deny" }));
    expect(onOpenLink).not.toHaveBeenCalled();
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "mcp-app:response", kind: "response", id: "ol-1", nonce, ok: false }),
      "*",
    );

    // 3. save-file -> Approve
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        source: contentWindow,
        data: {
          kind: "save-file",
          id: "sf-1",
          nonce,
          filename: "forecast.csv",
          mimeType: "text/csv",
          sizeBytes: 2048,
        },
      }));
    });
    expect(onSaveFile).not.toHaveBeenCalled();
    const fileBanner = screen.getByRole("alertdialog", { name: "Approve File Save" });
    expect(within(fileBanner).getByText("forecast.csv")).toBeInTheDocument();
    expect(within(fileBanner).getByText("text/csv")).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(within(fileBanner).getByRole("button", { name: "Approve" }));
    });
    expect(onSaveFile).toHaveBeenCalledWith({
      filename: "forecast.csv",
      mimeType: "text/csv",
      sizeBytes: 2048,
    });
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "mcp-app:response", kind: "response", id: "sf-1", nonce, ok: true }),
      "*",
    );
  });

  it("opens fullscreen modal with sandboxed iframe and closes on Escape", () => {
    render(<McpAppCard descriptor={makeDescriptor()} />);

    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Fullscreen" }));

    const dialog = screen.getByRole("dialog", { name: "Weather Dashboard" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    const modalIframe = within(dialog).getByTitle("Weather Dashboard") as HTMLIFrameElement;
    expect(modalIframe.getAttribute("sandbox")).toBe("allow-scripts");
    expect(modalIframe.getAttribute("sandbox")).not.toContain("allow-same-origin");

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
