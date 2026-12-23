import { describe, expect, it } from "vitest";
import {
  boundSnapShotText,
  defaultWindowSnapShotSettings,
  formatSnapShotForPrompt,
  windowSnapshotChannels,
  windowSnapshotEventChannels,
  windowSnapshotInvokeChannels,
  WINDOW_SNAPSHOT_TEXT_LIMIT_BYTES,
  type CapturedWindowSnapShot,
} from "./window-snapshots";

const snapshot: CapturedWindowSnapShot = {
  id: "snapshot",
  capturedAt: 123,
  appName: "Notes",
  windowTitle: "Weekly planning",
  width: 800,
  height: 600,
  imageDataUrl: "data:image/png;base64,example",
};

describe("window SnapShot contracts", () => {
  it("starts disabled and allowlists the seven invoke operations plus the captured event channel", () => {
    expect(defaultWindowSnapShotSettings).toMatchObject({
      enabled: false,
      includeAppText: true,
      shortcut: "DoubleShift",
    });
    expect(windowSnapshotChannels.openPermissionSettings).toBe("window-snapshots:open-permission-settings");
    expect(windowSnapshotChannels.onCaptured).toBe("window-snapshots:captured");
    expect(new Set(windowSnapshotInvokeChannels).size).toBe(7);
    expect(windowSnapshotInvokeChannels).toContain(windowSnapshotChannels.openPermissionSettings);
    expect(windowSnapshotInvokeChannels).not.toContain(windowSnapshotChannels.onCaptured);
    expect(windowSnapshotEventChannels).toEqual([windowSnapshotChannels.onCaptured]);
  });

  it("quotes the attachment and makes the fence longer than any embedded backticks", () => {
    const text = "Plan\n````\n# Embedded heading\n````";
    const prompt = formatSnapShotForPrompt({
      ...snapshot,
      appName: "Notes\nOn macOS",
      accessibilityText: text,
      accessibilityTruncated: true,
    }, "Summarize the plan");
    expect(prompt).toContain("\n`````text\nApp: Notes On macOS\nWindow: Weekly planning\nImage: 800 × 600");
    expect(prompt).toContain("Note: Summarize the plan");
    expect(prompt).toContain(`Accessibility text:\n${text}\n[Accessibility text truncated]`);
    expect(prompt).toMatch(/\n`````$/u);
    expect(prompt).not.toContain(snapshot.imageDataUrl);
    expect(formatSnapShotForPrompt(snapshot)).not.toContain("Accessibility text:");
  });

  it("bounds UTF-8 without splitting a character and marks oversized attachment text", () => {
    const full = "🙂".repeat(WINDOW_SNAPSHOT_TEXT_LIMIT_BYTES / 4 - 1) + "x";
    const oversized = full + "界" + "tail";
    expect(boundSnapShotText(oversized)).toEqual({ text: full + "界", truncated: true });
    expect(boundSnapShotText(full + "🙂")).toEqual({ text: full, truncated: true });
    const prompt = formatSnapShotForPrompt({ ...snapshot, accessibilityText: oversized });
    expect(prompt).toContain(`${full}界\n[Accessibility text truncated]`);
    expect(prompt).not.toContain("tail");
  });
});
