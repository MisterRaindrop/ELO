// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrowserAgentPayload } from "../../../../shared/browser-agent-loop";
import { surfaceWorkbenchChannels as ch } from "../../../../shared/surface-workbench";
import { SurfaceBrowserTab, type SurfaceBrowserTabProps } from "./SurfaceBrowserTab";

const MOCK_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function baseProps(overrides?: Partial<SurfaceBrowserTabProps>): SurfaceBrowserTabProps {
  return {
    tabId: "browser-1",
    displayUrl: "http://127.0.0.1:5173/app",
    targetUrl: "http://127.0.0.1:5173/app",
    isHtmlPreview: false,
    profileId: "default",
    onProfileChange: vi.fn(),
    addressDraft: "http://127.0.0.1:5173/app",
    onAddressDraftChange: vi.fn(),
    onNavigate: vi.fn(async () => undefined),
    poppedOut: false,
    browserError: null,
    draggingDock: false,
    resizing: false,
    language: "en",
    pickedCapture: null,
    onClearPickedCapture: vi.fn(),
    onOpenInExternalBrowser: vi.fn(),
    onSendToAgent: vi.fn(async () => undefined),
    ...overrides,
  };
}

describe("SurfaceBrowserTab", () => {
  it("invokes inspect mode, DevTools, viewport presets, and opens ScreenshotAnnotator", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === ch.webProfileList) {
        return [
          { id: "default", label: "Default", partition: "persist:moshi-surface-profile-default", isDefault: true },
        ];
      }
      if (channel === ch.webInspectMode) return { enabled: true };
      if (channel === ch.webToggleDevTools) return { open: true };
      if (channel === ch.webCaptureScreenshot) {
        return { dataUrl: MOCK_PNG, width: 1280, height: 720, url: "http://127.0.0.1:5173/app" };
      }
      return undefined;
    });
    vi.stubGlobal("moshi", { invoke });

    render(<SurfaceBrowserTab {...baseProps()} />);

    // Toggle Pick Element
    const pickBtn = screen.getByRole("button", { name: "Pick Element" });
    fireEvent.click(pickBtn);
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith(ch.webInspectMode, { id: "browser-1", enabled: true });
    });

    // Toggle DevTools
    fireEvent.click(screen.getByRole("button", { name: "DevTools" }));
    expect(invoke).toHaveBeenCalledWith(ch.webToggleDevTools, { id: "browser-1" });

    // Viewport preset shrinks slot width
    fireEvent.click(screen.getByRole("button", { name: "Mobile" }));
    const slot = document.querySelector<HTMLElement>("[data-surface-web-id='browser-1']")!;
    expect(slot.style.width).toBe("390px");
    expect(slot.dataset.surfaceWebProfileId).toBe("default");

    // jsdom lacks a 2D renderer. Opening the modal must still work without one.
    const context = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    fireEvent.click(screen.getByRole("button", { name: "Screenshot" }));
    expect(await screen.findByRole("dialog", { name: "Annotate Screenshot" })).toBeVisible();
    expect(invoke).toHaveBeenCalledWith(ch.webCaptureScreenshot, { id: "browser-1" });
    expect(context).toHaveBeenCalledWith("2d");
  });

  it("opens collapsible diagnostics drawer, displays console/network errors, clears, and sends to Agent", async () => {
    const onSendToAgent = vi.fn<(payload: BrowserAgentPayload) => Promise<void>>(async () => undefined);
    const invoke = vi.fn(async (channel: string) => {
      if (channel === ch.webProfileList) return [];
      if (channel === ch.webDiagnosticsGet) {
        return {
          tabId: "browser-1",
          url: "http://127.0.0.1:5173/app",
          consoleEntries: [
            {
              id: "c1",
              level: "error",
              message: "TypeError: x is undefined",
              sourceId: "app.tsx",
              lineNumber: 12,
              timestamp: 1,
            },
          ],
          networkErrors: [
            { id: "n1", method: "POST", url: "http://127.0.0.1:5173/api/save", statusCode: 500, timestamp: 2 },
          ],
          consoleErrorCount: 1,
          consoleWarningCount: 0,
          networkErrorCount: 1,
        };
      }
      return undefined;
    });
    vi.stubGlobal("moshi", { invoke });

    render(
      <SurfaceBrowserTab
        {...baseProps({
          onSendToAgent,
          diagnosticsSummary: { id: "browser-1", consoleErrorCount: 1, consoleWarningCount: 0, networkErrorCount: 1 },
        })}
      />,
    );

    expect(screen.getByTestId("browser-diagnostics-badge")).toHaveTextContent("1/1");
    fireEvent.click(screen.getByRole("button", { name: /Diagnostics/u }));

    expect(await screen.findByText("TypeError: x is undefined")).toBeVisible();

    // Switch to Network tab
    fireEvent.click(screen.getByRole("button", { name: /Network \(1\)/u }));
    expect(screen.getByText("http://127.0.0.1:5173/api/save")).toBeVisible();

    // Send Errors to Agent
    fireEvent.click(screen.getByRole("button", { name: "Send Errors to Agent" }));
    await waitFor(() => expect(onSendToAgent).toHaveBeenCalledOnce());
    expect(onSendToAgent.mock.calls[0][0].prompt).toContain("TypeError: x is undefined");
    expect(onSendToAgent.mock.calls[0][0].prompt).toContain("HTTP 500");

    // Clear diagnostics
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(invoke).toHaveBeenCalledWith(ch.webDiagnosticsClear, { id: "browser-1" });
  });

  it("renders Element Capture Tray below webview slot and sends capture with note + image to Agent", async () => {
    const onSendToAgent = vi.fn<(payload: BrowserAgentPayload) => Promise<void>>(async () => undefined);
    const onClearPickedCapture = vi.fn();
    vi.stubGlobal("moshi", { invoke: vi.fn(async () => []) });

    render(
      <SurfaceBrowserTab
        {...baseProps({
          onSendToAgent,
          onClearPickedCapture,
          pickedCapture: {
            url: "http://127.0.0.1:5173/app",
            selector: "#cta-btn",
            tagName: "button",
            textSnippet: "Submit Order",
            outerHtml: '<button id="cta-btn">Submit Order</button>',
            computedStyles: { color: "rgb(255, 255, 255)" },
            boundingBox: { x: 20, y: 30, width: 120, height: 40 },
            screenshotDataUrl: MOCK_PNG,
            capturedAt: "2026-12-12T00:00:00Z",
          },
        })}
      />,
    );

    expect(screen.getByText("#cta-btn")).toBeVisible();
    expect(screen.getByAltText("Captured #cta-btn")).toHaveAttribute("src", MOCK_PNG);

    fireEvent.change(screen.getByPlaceholderText(/Optional instructions/u), {
      target: { value: "Make the CTA green" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send to Agent" }));

    await waitFor(() => expect(onSendToAgent).toHaveBeenCalledOnce());
    expect(onSendToAgent.mock.calls[0][0]).toMatchObject({
      imageDataUrl: MOCK_PNG,
      imageName: "element-button.png",
    });
    expect(onSendToAgent.mock.calls[0][0].prompt).toContain("#cta-btn");
    expect(onSendToAgent.mock.calls[0][0].prompt).toContain("Make the CTA green");

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(onClearPickedCapture).toHaveBeenCalledOnce();
  });

  it("supports profile switching and cookie import/clear modal", async () => {
    const onProfileChange = vi.fn();
    const invoke = vi.fn(async (channel: string) => {
      if (channel === ch.webProfileList) {
        return [
          { id: "default", label: "Default", partition: "persist:moshi-surface-profile-default", isDefault: true },
        ];
      }
      if (channel === ch.webImportCookies) return { imported: 1, failed: 0, errors: [] };
      if (channel === ch.webClearProfileCookies) return { cleared: 2 };
      return undefined;
    });
    vi.stubGlobal("moshi", { invoke });

    render(<SurfaceBrowserTab {...baseProps({ onProfileChange })} />);

    fireEvent.click(screen.getByRole("button", { name: "Cookies" }));
    const dialog = screen.getByRole("dialog", { name: "Profile & Cookie Manager" });
    expect(dialog).toHaveAttribute("aria-modal", "true");

    // Add new profile
    fireEvent.change(screen.getByPlaceholderText(/New profile/u), { target: { value: "staging" } });
    fireEvent.click(screen.getByRole("button", { name: "Add Profile" }));
    expect(onProfileChange).toHaveBeenCalledWith("staging");

    // Import JSON cookie
    fireEvent.change(screen.getByLabelText(/Paste JSON cookie array/u), {
      target: { value: '[{"name":"sid","value":"123","domain":"localhost","path":"/"}]' },
    });
    fireEvent.click(screen.getByRole("button", { name: "Import Cookies" }));
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith(ch.webImportCookies, {
        profileId: "default",
        cookies: [{ name: "sid", value: "123", domain: "localhost", path: "/" }],
      });
    });

    // Clear cookies
    fireEvent.click(screen.getByRole("button", { name: "Clear Profile Cookies" }));
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith(ch.webClearProfileCookies, { profileId: "default" });
    });
  });

  it("shows first-time browser import hint on HTTPS pages until imported or dismissed", async () => {
    window.localStorage?.removeItem?.("moshi:browser-cookie-import:hint-hidden");
    const invoke = vi.fn(async (channel: string) => {
      if (channel === ch.webProfileList) {
        return [
          { id: "default", label: "Default", partition: "persist:moshi-surface-profile-default", isDefault: true },
        ];
      }
      return undefined;
    });
    vi.stubGlobal("moshi", { invoke });

    render(
      <SurfaceBrowserTab
        {...baseProps({
          displayUrl: "https://www.google.com/",
          targetUrl: "https://www.google.com/",
          addressDraft: "https://www.google.com/",
        })}
      />,
    );

    const importBtn = await screen.findByRole("button", { name: "Import from Browser" });
    expect(importBtn).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Hide hint" }));
    expect(screen.queryByRole("button", { name: "Import from Browser" })).toBeNull();
    window.localStorage?.removeItem?.("moshi:browser-cookie-import:hint-hidden");
  });

  it("renders load-failure UI with URL, error code, and Retry button instead of blank guest", async () => {
    const onNavigate = vi.fn(async () => undefined);
    const invoke = vi.fn(async () => []);
    vi.stubGlobal("moshi", { invoke });

    render(
      <SurfaceBrowserTab
        {...baseProps({
          displayUrl: "https://wwww.google.com/",
          targetUrl: "https://wwww.google.com/",
          addressDraft: "https://wwww.google.com/",
          onNavigate,
          webState: {
            url: "https://wwww.google.com/",
            title: "",
            back: false,
            forward: false,
            loading: false,
            failed: true,
            failureCode: -100,
            failureDescription: "ERR_CONNECTION_CLOSED",
            failedUrl: "https://wwww.google.com/",
          },
        })}
      />,
    );

    expect(screen.getByText("This page couldn’t be loaded")).toBeVisible();
    expect(screen.getByText("https://wwww.google.com/")).toBeVisible();
    expect(screen.getByText("ERR_CONNECTION_CLOSED (-100)")).toBeVisible();
    expect(document.querySelector("[data-surface-web-id='browser-1']")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onNavigate).toHaveBeenCalledWith("https://wwww.google.com/", {
      hostId: undefined,
      filePath: undefined,
    });
  });

  it("renders a clean start page when no URL is loaded yet", async () => {
    const invoke = vi.fn(async () => [
      { id: "default", label: "Default", partition: "persist:moshi-surface-profile-default", isDefault: true },
    ]);
    vi.stubGlobal("moshi", { invoke });

    render(
      <SurfaceBrowserTab
        {...baseProps({
          displayUrl: undefined,
          targetUrl: undefined,
          addressDraft: "",
        })}
      />,
    );

    expect(screen.getByText("Enter a web address to get started")).toBeVisible();
    expect(document.querySelector("[data-surface-web-id='browser-1']")).toBeNull();
    expect(screen.getByRole("button", { name: "Import from Browser" })).toBeVisible();
  });
});
