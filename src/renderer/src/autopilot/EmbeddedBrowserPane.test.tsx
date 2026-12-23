// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AutopilotBrowserCommand } from "../../../shared/autopilot-contracts";
import {
  surfaceWorkbenchChannels as surfaceCh,
  type SurfaceWorkbenchEvent,
} from "../../../shared/surface-workbench";
import {
  autopilotSurfaceWebId,
  buildCssSelector,
  captureElementFromDocument,
  computeElementViewportRect,
  EmbeddedBrowserPane,
  FALLBACK_IFRAME_SANDBOX,
  hasNativeSurfaceWebHost,
  normalizeBrowserUrl,
  SCREENSHOT_UNAVAILABLE_ERROR,
  toCaptureRect,
} from "./EmbeddedBrowserPane";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const MOCK_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

function mockRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON: () => ({}),
  };
}

describe("EmbeddedBrowserPane helpers", () => {
  it("normalizes safe URLs and rejects unsafe protocols", () => {
    expect(normalizeBrowserUrl("127.0.0.1:5173")).toBe("http://127.0.0.1:5173");
    expect(normalizeBrowserUrl("https://preview.local/app")).toBe("https://preview.local/app");
    expect(() => normalizeBrowserUrl("javascript:alert(1)")).toThrow(/不安全/);
    expect(() => normalizeBrowserUrl("data:text/html,hi")).toThrow(/不安全/);
  });

  it("captures selector, text, html, and styles without fabricating a fake SVG screenshot", () => {
    const container = document.createElement("div");
    container.id = "hero";
    const btn = document.createElement("button");
    btn.className = "cta primary";
    btn.textContent = "立即开始";
    btn.style.color = "rgb(255, 255, 255)";
    container.appendChild(btn);
    document.body.appendChild(container);

    expect(buildCssSelector(btn)).toBe("#hero > button.cta.primary");
    const capture = captureElementFromDocument(btn, "http://127.0.0.1:5173");
    expect(capture.tagName).toBe("button");
    expect(capture.selector).toBe("#hero > button.cta.primary");
    expect(capture.textSnippet).toBe("立即开始");
    expect(capture.outerHtml).toContain("立即开始");
    expect(capture.screenshotDataUrl).toBeUndefined();

    const captureWithRealPng = captureElementFromDocument(
      btn,
      "http://127.0.0.1:5173",
      MOCK_PNG_DATA_URL,
    );
    expect(captureWithRealPng.screenshotDataUrl).toBe(MOCK_PNG_DATA_URL);

    container.remove();
  });

  it("computes valid pixel capture rects and rejects zero-sized boxes", () => {
    expect(toCaptureRect(mockRect(10.6, 20.2, 800, 600))).toEqual({
      x: 10,
      y: 20,
      width: 800,
      height: 600,
    });
    expect(toCaptureRect(mockRect(0, 0, 0, 600))).toBeNull();
    expect(toCaptureRect(mockRect(0, 0, 800, 0))).toBeNull();

    expect(
      computeElementViewportRect(mockRect(100, 50, 800, 600), mockRect(20, 30, 120, 40)),
    ).toEqual({
      x: 120,
      y: 80,
      width: 120,
      height: 40,
    });
    expect(
      computeElementViewportRect(mockRect(100, 50, 800, 600), mockRect(0, 0, 0, 0)),
    ).toEqual({
      x: 100,
      y: 50,
      width: 800,
      height: 600,
    });
    expect(
      computeElementViewportRect(mockRect(0, 0, 0, 0), mockRect(10, 10, 50, 50)),
    ).toBeNull();
  });
});

describe("EmbeddedBrowserPane", () => {
  it("supports URL navigation, viewport presets, unsafe URL validation, and manual capture send without fake SVG", async () => {
    const onNavigate = vi.fn();
    const onSendCapture = vi.fn().mockResolvedValue(undefined);

    render(
      <EmbeddedBrowserPane
        runId="run-1"
        initialUrl="http://127.0.0.1:5173"
        onNavigate={onNavigate}
        onSendCapture={onSendCapture}
      />,
    );

    const urlInput = screen.getByLabelText("预览地址");
    fireEvent.change(urlInput, { target: { value: "localhost:3000/dashboard" } });
    fireEvent.click(screen.getByRole("button", { name: "打开" }));

    expect(onNavigate).toHaveBeenCalledWith("http://localhost:3000/dashboard");
    expect(screen.getByTitle("Embedded Preview")).toHaveAttribute(
      "src",
      "http://localhost:3000/dashboard",
    );

    // Rejects javascript: protocol
    fireEvent.change(urlInput, { target: { value: "javascript:void(0)" } });
    fireEvent.click(screen.getByRole("button", { name: "打开" }));
    expect(screen.getByRole("alert")).toHaveTextContent(/不安全/);

    // Viewport switching
    const mobileBtn = screen.getByRole("button", { name: "Mobile" });
    fireEvent.click(mobileBtn);
    expect(mobileBtn).toHaveClass("is-active");

    // Manual capture fallback flow
    fireEvent.click(screen.getByRole("button", { name: "手动捕获节点" }));
    fireEvent.change(screen.getByLabelText("目标 CSS 选择器或区域"), {
      target: { value: ".checkout-btn" },
    });
    fireEvent.change(screen.getByLabelText("元素文本摘要"), {
      target: { value: "提交订单" },
    });
    fireEvent.change(screen.getByLabelText("样式说明"), {
      target: { value: "color: #fff\npadding: 8px 16px" },
    });
    fireEvent.click(screen.getByRole("button", { name: "捕获到上下文托盘" }));

    expect(screen.getByText(".checkout-btn")).toBeInTheDocument();
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("修改指令"), {
      target: { value: "把按钮圆角改成 10px" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送给 Agent 修改" }));

    await waitFor(() => {
      expect(onSendCapture).toHaveBeenCalledTimes(1);
    });
    const [sentCapture, sentNote] = onSendCapture.mock.calls[0];
    expect(sentCapture.selector).toBe(".checkout-btn");
    expect(sentCapture.computedStyles).toMatchObject({ color: "#fff", padding: "8px 16px" });
    expect(sentCapture.screenshotDataUrl).toBeUndefined();
    expect(sentNote).toBe("把按钮圆角改成 10px");
  });

  it("captures clicked DOM element with real pixels when onCapturePixels is provided", async () => {
    const onSendCapture = vi.fn().mockResolvedValue(undefined);
    const onCapturePixels = vi.fn().mockResolvedValue({ dataUrl: MOCK_PNG_DATA_URL });
    render(
      <EmbeddedBrowserPane
        runId="run-2"
        initialUrl="http://127.0.0.1:5173"
        onCapturePixels={onCapturePixels}
        onSendCapture={onSendCapture}
      />,
    );

    const iframe = screen.getByTitle("Embedded Preview") as HTMLIFrameElement;
    vi.spyOn(iframe, "getBoundingClientRect").mockReturnValue(mockRect(100, 40, 800, 600));

    const mockDoc = document.implementation.createHTMLDocument("Preview");
    const targetBtn = mockDoc.createElement("button");
    targetBtn.id = "buy-now";
    targetBtn.textContent = "Buy Now";
    vi.spyOn(targetBtn, "getBoundingClientRect").mockReturnValue(mockRect(25, 35, 140, 44));
    mockDoc.body.appendChild(targetBtn);

    Object.defineProperty(iframe, "contentDocument", {
      configurable: true,
      get: () => mockDoc,
    });

    fireEvent.click(screen.getByRole("button", { name: /Design Mode/ }));
    expect(screen.getByRole("button", { name: /Design Mode/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    act(() => {
      targetBtn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });

    await waitFor(() => {
      expect(screen.getByText("#buy-now")).toBeInTheDocument();
      expect(onCapturePixels).toHaveBeenCalledWith({
        x: 125,
        y: 75,
        width: 140,
        height: 44,
      });
    });

    await waitFor(() => {
      const thumb = screen.getByAltText("Captured #buy-now");
      expect(thumb).toHaveAttribute("src", MOCK_PNG_DATA_URL);
    });
  });

  it("leaves screenshotDataUrl undefined in Design Mode when pixel capture is unavailable", async () => {
    const onSendCapture = vi.fn().mockResolvedValue(undefined);
    render(
      <EmbeddedBrowserPane
        runId="run-2b"
        initialUrl="http://127.0.0.1:5173"
        onSendCapture={onSendCapture}
      />,
    );

    const iframe = screen.getByTitle("Embedded Preview") as HTMLIFrameElement;
    const mockDoc = document.implementation.createHTMLDocument("Preview");
    const targetBtn = mockDoc.createElement("button");
    targetBtn.id = "no-pixels";
    targetBtn.textContent = "No Pixels";
    mockDoc.body.appendChild(targetBtn);

    Object.defineProperty(iframe, "contentDocument", {
      configurable: true,
      get: () => mockDoc,
    });

    fireEvent.click(screen.getByRole("button", { name: /Design Mode/ }));
    act(() => {
      targetBtn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });

    await waitFor(() => {
      expect(screen.getByText("#no-pixels")).toBeInTheDocument();
    });
    expect(screen.queryByRole("img")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "发送给 Agent 修改" }));
    await waitFor(() => {
      expect(onSendCapture).toHaveBeenCalledTimes(1);
    });
    expect(onSendCapture.mock.calls[0][0].screenshotDataUrl).toBeUndefined();
  });

  it("shows cross-origin fallback notice when iframe document access throws", async () => {
    render(
      <EmbeddedBrowserPane
        runId="run-3"
        initialUrl="https://external.example.com"
        onSendCapture={vi.fn()}
      />,
    );

    const iframe = screen.getByTitle("Embedded Preview") as HTMLIFrameElement;
    Object.defineProperty(iframe, "contentDocument", {
      configurable: true,
      get: () => {
        throw new DOMException("Blocked cross-origin frame", "SecurityError");
      },
    });

    fireEvent.click(screen.getByRole("button", { name: /Design Mode/ }));
    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent(/跨域安全策略限制/);
    });
  });

  it("handles open, inspect, and real-pixel screenshot CLI commands via onCommandResult", async () => {
    const onCommandResult = vi.fn();
    const onCapturePixels = vi.fn().mockResolvedValue({ dataUrl: MOCK_PNG_DATA_URL });
    const openCmd: AutopilotBrowserCommand = {
      requestId: "req-1",
      runId: "run-4",
      action: "open",
      url: "http://127.0.0.1:4173/login",
    };

    const { rerender } = render(
      <EmbeddedBrowserPane
        runId="run-4"
        pendingCommand={openCmd}
        onCommandResult={onCommandResult}
        onCapturePixels={onCapturePixels}
        onSendCapture={vi.fn()}
      />,
    );

    const iframe = screen.getByTitle("Embedded Preview") as HTMLIFrameElement;
    vi.spyOn(iframe, "getBoundingClientRect").mockReturnValue(mockRect(50, 80, 960, 540));

    await waitFor(() => {
      expect(onCommandResult).toHaveBeenCalledWith(
        expect.objectContaining({
          requestId: "req-1",
          action: "open",
          ok: true,
          url: "http://127.0.0.1:4173/login",
          result: { ok: true, url: "http://127.0.0.1:4173/login" },
        }),
      );
    });

    const inspectCmd: AutopilotBrowserCommand = {
      requestId: "req-inspect",
      runId: "run-4",
      action: "inspect",
    };
    rerender(
      <EmbeddedBrowserPane
        runId="run-4"
        pendingCommand={inspectCmd}
        onCommandResult={onCommandResult}
        onCapturePixels={onCapturePixels}
        onSendCapture={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(onCommandResult).toHaveBeenCalledWith(
        expect.objectContaining({
          requestId: "req-inspect",
          action: "inspect",
          ok: true,
          result: expect.objectContaining({
            url: "http://127.0.0.1:4173/login",
            capture: expect.objectContaining({
              url: "http://127.0.0.1:4173/login",
              screenshotDataUrl: MOCK_PNG_DATA_URL,
            }),
          }),
        }),
      );
    });

    const screenshotCmd: AutopilotBrowserCommand = {
      requestId: "req-2",
      runId: "run-4",
      action: "screenshot",
    };
    rerender(
      <EmbeddedBrowserPane
        runId="run-4"
        pendingCommand={screenshotCmd}
        onCommandResult={onCommandResult}
        onCapturePixels={onCapturePixels}
        onSendCapture={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(onCapturePixels).toHaveBeenCalledWith({
        x: 50,
        y: 80,
        width: 960,
        height: 540,
      });
      expect(onCommandResult).toHaveBeenCalledWith(
        expect.objectContaining({
          requestId: "req-2",
          action: "screenshot",
          ok: true,
          result: expect.objectContaining({
            url: "http://127.0.0.1:4173/login",
            dataUrl: MOCK_PNG_DATA_URL,
            screenshotDataUrl: MOCK_PNG_DATA_URL,
            rect: { x: 50, y: 80, width: 960, height: 540 },
          }),
        }),
      );
    });
  });

  it("returns explicit error for CLI screenshot when pixel capture is unavailable, zero-sized, or fails (never fabricates SVG)", async () => {
    const onCommandResult = vi.fn();

    // Case 1: onCapturePixels not provided
    const { rerender } = render(
      <EmbeddedBrowserPane
        runId="run-5"
        pendingCommand={{
          requestId: "req-no-cap",
          runId: "run-5",
          action: "screenshot",
        }}
        onCommandResult={onCommandResult}
        onSendCapture={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(onCommandResult).toHaveBeenCalledWith(
        expect.objectContaining({
          requestId: "req-no-cap",
          action: "screenshot",
          ok: false,
          error: SCREENSHOT_UNAVAILABLE_ERROR,
        }),
      );
    });

    // Case 2: onCapturePixels provided, but iframe has zero dimensions
    const onCapturePixels = vi.fn().mockResolvedValue({ dataUrl: MOCK_PNG_DATA_URL });
    const iframe = screen.getByTitle("Embedded Preview") as HTMLIFrameElement;
    const rectSpy = vi.spyOn(iframe, "getBoundingClientRect").mockReturnValue(mockRect(0, 0, 0, 0));

    rerender(
      <EmbeddedBrowserPane
        runId="run-5"
        pendingCommand={{
          requestId: "req-zero-rect",
          runId: "run-5",
          action: "screenshot",
        }}
        onCommandResult={onCommandResult}
        onCapturePixels={onCapturePixels}
        onSendCapture={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(onCommandResult).toHaveBeenCalledWith(
        expect.objectContaining({
          requestId: "req-zero-rect",
          action: "screenshot",
          ok: false,
          error: SCREENSHOT_UNAVAILABLE_ERROR,
        }),
      );
    });
    expect(onCapturePixels).not.toHaveBeenCalled();

    // Case 3: iframe visible, but onCapturePixels rejects
    rectSpy.mockReturnValue(mockRect(10, 10, 800, 600));
    onCapturePixels.mockRejectedValueOnce(new Error("capturePage failed"));

    rerender(
      <EmbeddedBrowserPane
        runId="run-5"
        pendingCommand={{
          requestId: "req-reject",
          runId: "run-5",
          action: "screenshot",
        }}
        onCommandResult={onCommandResult}
        onCapturePixels={onCapturePixels}
        onSendCapture={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(onCommandResult).toHaveBeenCalledWith(
        expect.objectContaining({
          requestId: "req-reject",
          action: "screenshot",
          ok: false,
          error: SCREENSHOT_UNAVAILABLE_ERROR,
        }),
      );
    });
  });

  it("drops stale async inspect/screenshot updates without mutating cross-origin state or succeeding after run switch", async () => {
    const onCommandResult = vi.fn();
    let resolvePixels: ((value: { dataUrl: string }) => void) | null = null;
    const onCapturePixels = vi.fn(
      () =>
        new Promise<{ dataUrl: string }>((resolve) => {
          resolvePixels = resolve;
        }),
    );

    const { rerender } = render(
      <EmbeddedBrowserPane
        runId="run-A"
        initialUrl="http://127.0.0.1:4173/a"
        pendingCommand={{
          requestId: "req-stale-inspect",
          runId: "run-A",
          action: "inspect",
        }}
        onCommandResult={onCommandResult}
        onCapturePixels={onCapturePixels}
        onSendCapture={vi.fn()}
      />,
    );

    const iframe = screen.getByTitle("Embedded Preview") as HTMLIFrameElement;
    vi.spyOn(iframe, "getBoundingClientRect").mockReturnValue(mockRect(10, 10, 800, 600));

    // Switch to run-B while run-A's inspect pixel capture is still in flight,
    // and simulate run-B's iframe throwing cross-origin SecurityError if touched.
    const contentDocGetter = vi.fn(() => {
      throw new DOMException("Blocked cross-origin frame", "SecurityError");
    });
    Object.defineProperty(iframe, "contentDocument", {
      configurable: true,
      get: contentDocGetter,
    });

    rerender(
      <EmbeddedBrowserPane
        runId="run-B"
        initialUrl="http://127.0.0.1:4173/b"
        onCommandResult={onCommandResult}
        onCapturePixels={onCapturePixels}
        onSendCapture={vi.fn()}
      />,
    );

    contentDocGetter.mockClear();

    await act(async () => {
      resolvePixels?.({ dataUrl: MOCK_PNG_DATA_URL });
      await Promise.resolve();
    });

    // Must not touch run-B's iframe DOM, must not mutate crossOriginBlocked state,
    // must not populate capture, and must report cancelled (ok: false) instead of ok: true.
    expect(contentDocGetter).not.toHaveBeenCalled();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "发送给 Agent 修改" })).not.toBeInTheDocument();
    await waitFor(() => {
      expect(onCommandResult).toHaveBeenCalledWith(
        expect.objectContaining({
          requestId: "req-stale-inspect",
          action: "inspect",
          ok: false,
        }),
      );
    });
  });

  it("waits for activeUrl sync before running inspect/screenshot delivered alongside a runId+initialUrl switch", async () => {
    const onCommandResult = vi.fn();
    const onCapturePixels = vi.fn().mockResolvedValue({ dataUrl: MOCK_PNG_DATA_URL });

    const { rerender } = render(
      <EmbeddedBrowserPane
        runId="run-A"
        initialUrl="http://127.0.0.1:4173/a"
        onCommandResult={onCommandResult}
        onCapturePixels={onCapturePixels}
        onSendCapture={vi.fn()}
      />,
    );

    const iframe = screen.getByTitle("Embedded Preview") as HTMLIFrameElement;
    vi.spyOn(iframe, "getBoundingClientRect").mockReturnValue(mockRect(10, 10, 800, 600));

    rerender(
      <EmbeddedBrowserPane
        runId="run-B"
        initialUrl="http://127.0.0.1:4173/b"
        pendingCommand={{
          requestId: "req-b-inspect",
          runId: "run-B",
          action: "inspect",
        }}
        onCommandResult={onCommandResult}
        onCapturePixels={onCapturePixels}
        onSendCapture={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(onCommandResult).toHaveBeenCalledWith(
        expect.objectContaining({
          requestId: "req-b-inspect",
          action: "inspect",
          ok: true,
          url: "http://127.0.0.1:4173/b",
          capture: expect.objectContaining({
            url: "http://127.0.0.1:4173/b",
          }),
        }),
      );
    });
  });

  it.each(["en", "zh-CN"] as const)(
    "renders native WebContentsView slot and dispatches surfaceWorkbench actions in %s mode when Electron host is available",
    async (language) => {
      const invoke = vi.fn(async () => undefined);
      let surfaceListener: ((event: SurfaceWorkbenchEvent) => void) | null = null;
      const onSurfaceWorkbench = vi.fn((listener: (event: SurfaceWorkbenchEvent) => void) => {
        surfaceListener = listener;
        return () => {
          surfaceListener = null;
        };
      });
      vi.stubGlobal("moshi", { invoke, onSurfaceWorkbench });

      const rect = mockRect(30, 50, 900, 560);
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(rect);
      vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([rect] as unknown as DOMRectList);

      expect(hasNativeSurfaceWebHost()).toBe(true);
      const expectedId = autopilotSurfaceWebId("run-native");
      const onNavigate = vi.fn();
      const onCommandResult = vi.fn();
      const onCapturePixels = vi.fn().mockResolvedValue({ dataUrl: MOCK_PNG_DATA_URL });

      const { unmount, rerender, container } = render(
        <EmbeddedBrowserPane
          runId="run-native"
          initialUrl="http://127.0.0.1:5173"
          language={language}
          onNavigate={onNavigate}
          onCommandResult={onCommandResult}
          onCapturePixels={onCapturePixels}
          onSendCapture={vi.fn()}
        />,
      );

      expect(screen.getByTestId("embedded-browser-pane")).toHaveAttribute(
        "data-browser-host",
        "webcontentsview",
      );
      expect(container.querySelector("iframe")).toBeNull();

      const slot = screen.getByTestId("embedded-browser-web-slot");
      expect(slot).toHaveClass("right-surface-web-slot");
      expect(slot).toHaveAttribute("data-surface-web-id", expectedId);
      expect(slot).toHaveAttribute("data-surface-web-kind", "browser");
      expect(slot).toHaveAttribute("data-surface-web-url", "http://127.0.0.1:5173");
      expect(slot).toHaveAttribute("data-surface-web-reclaim-policy", "stateful-interactive");

      expect(invoke).toHaveBeenCalledWith(surfaceCh.webSync, [
        expect.objectContaining({
          id: expectedId,
          kind: "browser",
          url: "http://127.0.0.1:5173",
          reclaimPolicy: "stateful-interactive",
          bounds: { x: 30, y: 50, width: 900, height: 560 },
        }),
      ]);

      // Toolbar Back / Forward / Reload / Navigate invoke surfaceWorkbench webAction
      const backBtn = screen.getByRole("button", { name: language === "en" ? "Back" : "后退" });
      const forwardBtn = screen.getByRole("button", { name: language === "en" ? "Forward" : "前进" });
      const reloadBtn = screen.getByRole("button", { name: language === "en" ? "Reload" : "刷新" });
      const openBtn = screen.getByRole("button", { name: language === "en" ? "Open" : "打开" });
      const urlInput = screen.getByLabelText(language === "en" ? "Preview URL" : "预览地址");

      fireEvent.click(backBtn);
      expect(invoke).toHaveBeenCalledWith(surfaceCh.webAction, {
        id: expectedId,
        action: "back",
      });

      fireEvent.click(forwardBtn);
      expect(invoke).toHaveBeenCalledWith(surfaceCh.webAction, {
        id: expectedId,
        action: "forward",
      });

      fireEvent.click(reloadBtn);
      expect(invoke).toHaveBeenCalledWith(surfaceCh.webAction, {
        id: expectedId,
        action: "reload",
      });

      fireEvent.change(urlInput, { target: { value: "http://127.0.0.1:5173/preview" } });
      fireEvent.click(openBtn);
      expect(invoke).toHaveBeenCalledWith(surfaceCh.webAction, {
        id: expectedId,
        action: "navigate",
        url: "http://127.0.0.1:5173/preview",
      });
      expect(onNavigate).toHaveBeenCalledWith("http://127.0.0.1:5173/preview");
      expect(slot).toHaveAttribute("data-surface-web-url", "http://127.0.0.1:5173/preview");

      // Web-state updates reflect navigation availability and loading state
      act(() => {
        surfaceListener?.({
          type: "web-state",
          id: expectedId,
          url: "http://127.0.0.1:5173/preview",
          title: "Preview",
          back: false,
          forward: true,
          loading: true,
        });
      });
      expect(backBtn).toBeDisabled();
      expect(forwardBtn).toBeEnabled();
      expect(slot).toHaveTextContent(language === "en" ? "Loading preview…" : "正在加载预览…");

      // Design Mode activates native webInspectMode and receives web-element-picked (no Chinese leaks in en)
      fireEvent.click(screen.getByRole("button", { name: /Design Mode/ }));
      expect(invoke).toHaveBeenCalledWith(surfaceCh.webInspectMode, {
        id: expectedId,
        enabled: true,
      });
      expect(screen.getByRole("status")).toBeVisible();
      if (language === "en") {
        expect(container.textContent ?? "").not.toMatch(/[\u4e00-\u9fff]/u);
      }

      // Simulated native picker capture populates the context tray
      act(() => {
        surfaceListener?.({
          type: "web-element-picked",
          id: expectedId,
          capture: {
            url: "http://127.0.0.1:5173/preview",
            selector: "#native-cta",
            tagName: "button",
            textSnippet: "Native CTA",
            outerHtml: '<button id="native-cta">Native CTA</button>',
            computedStyles: { color: "rgb(255, 255, 255)" },
            boundingBox: { x: 10, y: 20, width: 100, height: 36 },
            screenshotDataUrl: MOCK_PNG_DATA_URL,
            capturedAt: "2026-12-12T00:00:00Z",
          },
        });
      });
      expect(screen.getByText("#native-cta")).toBeVisible();

      // CLI screenshot tries direct webCaptureScreenshot and falls back to onCapturePixels when unavailable
      rerender(
        <EmbeddedBrowserPane
          runId="run-native"
          initialUrl="http://127.0.0.1:5173/preview"
          language={language}
          pendingCommand={{
            requestId: "req-native-shot",
            runId: "run-native",
            action: "screenshot",
          }}
          onNavigate={onNavigate}
          onCommandResult={onCommandResult}
          onCapturePixels={onCapturePixels}
          onSendCapture={vi.fn()}
        />,
      );

      await waitFor(() => {
        expect(onCapturePixels).toHaveBeenCalledWith({ x: 30, y: 50, width: 900, height: 560 });
        expect(onCommandResult).toHaveBeenCalledWith(
          expect.objectContaining({
            requestId: "req-native-shot",
            action: "screenshot",
            ok: true,
          }),
        );
      });

      unmount();
      expect(invoke).toHaveBeenCalledWith(surfaceCh.webClose, { id: expectedId });
    },
  );

  it.each(["en", "zh-CN"] as const)(
    "falls back cleanly to a sandboxed iframe in %s mode when Electron WebContentsView host is unavailable",
    (language) => {
      expect(hasNativeSurfaceWebHost()).toBe(false);

      const { container } = render(
        <EmbeddedBrowserPane
          runId="run-fallback"
          initialUrl="http://127.0.0.1:5173"
          language={language}
          onSendCapture={vi.fn()}
        />,
      );

      expect(screen.getByTestId("embedded-browser-pane")).toHaveAttribute(
        "data-browser-host",
        "iframe-fallback",
      );
      expect(screen.queryByTestId("embedded-browser-web-slot")).toBeNull();
      expect(screen.queryByRole("button", { name: language === "en" ? "Back" : "后退" })).toBeNull();
      expect(screen.queryByRole("button", { name: language === "en" ? "Forward" : "前进" })).toBeNull();

      const iframe = screen.getByTitle("Embedded Preview") as HTMLIFrameElement;
      expect(iframe.tagName.toLowerCase()).toBe("iframe");
      expect(iframe).toHaveAttribute("sandbox", FALLBACK_IFRAME_SANDBOX);
      expect(iframe.getAttribute("sandbox")).not.toContain("allow-same-origin");
      expect(iframe.getAttribute("sandbox")).not.toContain("allow-popups");

      // Unsafe protocol validation localized in both languages
      const urlInput = screen.getByLabelText(language === "en" ? "Preview URL" : "预览地址");
      fireEvent.change(urlInput, { target: { value: "javascript:alert(1)" } });
      fireEvent.click(screen.getByRole("button", { name: language === "en" ? "Open" : "打开" }));
      expect(screen.getByRole("alert")).toHaveTextContent(
        language === "en" ? /Unsupported URL protocol/ : /不支持不安全的 URL 协议/,
      );
      if (language === "en") {
        expect(container.textContent ?? "").not.toMatch(/[\u4e00-\u9fff]/u);
      }
    },
  );

  it("does not own or sync native WebContentsViews when inactive, and releases ownership without clearing workbench views on later DOM mutations", async () => {
    const invoke = vi.fn(async () => undefined);
    vi.stubGlobal("moshi", { invoke });
    const rect = mockRect(20, 40, 800, 500);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(rect);
    vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([rect] as unknown as DOMRectList);

    const { rerender } = render(
      <EmbeddedBrowserPane
        active={false}
        runId="run-inactive"
        initialUrl="http://127.0.0.1:5173"
        onSendCapture={vi.fn()}
      />,
    );

    // Inactive pane must never claim native webview sync ownership
    expect(invoke).not.toHaveBeenCalledWith(surfaceCh.webSync, expect.anything());

    // Activating the pane syncs its native WebContentsView slot
    rerender(
      <EmbeddedBrowserPane
        active
        runId="run-inactive"
        initialUrl="http://127.0.0.1:5173"
        onSendCapture={vi.fn()}
      />,
    );
    expect(invoke).toHaveBeenCalledWith(surfaceCh.webSync, [
      expect.objectContaining({
        id: autopilotSurfaceWebId("run-inactive"),
        url: "http://127.0.0.1:5173",
      }),
    ]);

    invoke.mockClear();

    // Switching away (active=false) clears ownership once during cleanup and ignores subsequent DOM mutations
    rerender(
      <EmbeddedBrowserPane
        active={false}
        runId="run-inactive"
        initialUrl="http://127.0.0.1:5173"
        onSendCapture={vi.fn()}
      />,
    );
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith(surfaceCh.webSync, []);

    invoke.mockClear();
    const workbenchSibling = document.createElement("div");
    document.body.appendChild(workbenchSibling);
    workbenchSibling.setAttribute("class", "workbench-active");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(invoke).not.toHaveBeenCalledWith(surfaceCh.webSync, expect.anything());
    workbenchSibling.remove();
  });
});
