import { describe, expect, it, vi } from "vitest";
import type {
  AutopilotBrowserCommand,
  DesignModeCapture,
} from "../../shared/autopilot-contracts";
import {
  AutopilotBrowserHost,
  formatCaptureForPrompt,
} from "./AutopilotBrowserHost";

function sampleCapture(overrides: Partial<DesignModeCapture> = {}): DesignModeCapture {
  return {
    url: "http://127.0.0.1:5173/dashboard",
    selector: "button.primary-cta",
    tagName: "BUTTON",
    textSnippet: "Ship Changes",
    outerHtml: '<button class="primary-cta">Ship Changes</button>',
    computedStyles: {
      "z-index": "10",
      color: "rgb(255, 255, 255)",
      "background-color": "rgb(37, 99, 235)",
    },
    boundingBox: { x: 120.4, y: 42.6, width: 160.2, height: 36.1 },
    capturedAt: "2026-11-25T10:00:00.000Z",
    ...overrides,
  };
}

describe("AutopilotBrowserHost", () => {
  it("tracks latest URL and captures per runId independently", () => {
    const host = new AutopilotBrowserHost();
    const capA = sampleCapture({ url: "http://localhost:3000/a" });
    const capB = sampleCapture({ url: "http://localhost:3000/b", selector: "#hero" });

    host.recordCapture("run-1", capA);
    host.recordCapture("run-2", capB);

    expect(host.getUrl("run-1")).toBe("http://localhost:3000/a");
    expect(host.getUrl("run-2")).toBe("http://localhost:3000/b");
    expect(host.getCaptures("run-1")).toEqual([capA]);
    expect(host.getCaptures("run-2")).toEqual([capB]);

    // Returned array is a defensive copy
    host.getCaptures("run-1").push(capB);
    expect(host.getCaptures("run-1")).toHaveLength(1);
  });

  it("dispatches browser commands and resolves with plain values or envelopes", async () => {
    const emitted: AutopilotBrowserCommand[] = [];
    const host = new AutopilotBrowserHost((cmd) => {
      emitted.push(cmd);
    });

    const openPromise = host.dispatchCommand({
      runId: "run-1",
      action: "open",
      url: "http://127.0.0.1:5173/settings",
    });

    expect(emitted).toHaveLength(1);
    expect(host.getUrl("run-1")).toBe("http://127.0.0.1:5173/settings");
    expect(host.resolveCommand(emitted[0].requestId, { ok: true, result: { loaded: true } })).toBe(
      true,
    );
    await expect(openPromise).resolves.toEqual({ loaded: true });

    const capture = sampleCapture();
    const inspectPromise = host.dispatchCommand({ runId: "run-1", action: "inspect" });
    expect(emitted).toHaveLength(2);
    expect(host.resolveCommand(emitted[1].requestId, capture)).toBe(true);
    await expect(inspectPromise).resolves.toEqual(capture);
    expect(host.getCaptures("run-1")).toHaveLength(1);
  });

  it("rejects commands on error envelopes, Error instances, timeouts, and missing emitter", async () => {
    const host = new AutopilotBrowserHost();
    await expect(
      host.dispatchCommand({ runId: "run-1", action: "screenshot" }),
    ).rejects.toThrow(/not connected/);

    const emitted: AutopilotBrowserCommand[] = [];
    host.setEmitter((cmd) => emitted.push(cmd));

    const p1 = host.dispatchCommand({ runId: "run-1", action: "inspect" });
    host.resolveCommand(emitted[0].requestId, { ok: false, error: "Element not selected" });
    await expect(p1).rejects.toThrow("Element not selected");

    const p2 = host.dispatchCommand({ runId: "run-1", action: "screenshot" });
    host.resolveCommand(emitted[1].requestId, new Error("Webview crashed"));
    await expect(p2).rejects.toThrow("Webview crashed");

    expect(host.resolveCommand("non-existent-id", {})).toBe(false);

    vi.useFakeTimers();
    try {
      const p3 = host.dispatchCommand({ runId: "run-1", action: "screenshot" }, 250);
      vi.advanceTimersByTime(300);
      await expect(p3).rejects.toThrow(/timed out after 250ms/);
      expect(host.pendingCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears run state and rejects pending commands on clearRun and dispose", async () => {
    const emitted: AutopilotBrowserCommand[] = [];
    const host = new AutopilotBrowserHost((cmd) => emitted.push(cmd));
    host.recordCapture("run-1", sampleCapture());

    const pending1 = host.dispatchCommand({ runId: "run-1", action: "inspect" });
    const pending2 = host.dispatchCommand({ runId: "run-2", action: "screenshot" });

    host.clearRun("run-1");
    await expect(pending1).rejects.toThrow(/cleared for run run-1/);
    expect(host.getCaptures("run-1")).toEqual([]);
    expect(host.getUrl("run-1")).toBeUndefined();

    host.dispose();
    await expect(pending2).rejects.toThrow(/disposed/);
    expect(host.pendingCount()).toBe(0);
  });

  it("formats DesignModeCapture with selector, URL, bounding box, sorted CSS, HTML, and user note", () => {
    const capture = sampleCapture({
      screenshotDataUrl: "data:image/png;base64,AAAA",
    });
    const prompt = formatCaptureForPrompt(capture, "Make the button padding 12px horizontal");

    expect(prompt).toContain("### Embedded Browser Design Mode Capture");
    expect(prompt).toContain("http://127.0.0.1:5173/dashboard");
    expect(prompt).toContain("`button.primary-cta` (`<button>`)");
    expect(prompt).toContain("x=120, y=43, width=160px, height=36px");
    expect(prompt).toContain("Ship Changes");
    expect(prompt).toContain("background-color: rgb(37, 99, 235);");
    expect(prompt).toContain('<button class="primary-cta">Ship Changes</button>');
    expect(prompt).toContain("**User Note:** Make the button padding 12px horizontal");

    // Styles are sorted alphabetically
    const bgIndex = prompt.indexOf("background-color:");
    const colorIndex = prompt.indexOf("color:");
    const zIndex = prompt.indexOf("z-index:");
    expect(bgIndex).toBeLessThan(colorIndex);
    expect(colorIndex).toBeLessThan(zIndex);
  });
});
