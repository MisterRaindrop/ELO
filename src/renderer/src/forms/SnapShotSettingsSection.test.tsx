// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  defaultWindowSnapShotSettings,
  windowSnapshotChannels,
  type CapturedWindowSnapShot,
  type SnapShotPermissionStatus,
  type WindowSnapShotSettings,
} from "../../../shared/window-snapshots";
import { SnapShotCaptureButton, type SnapShotClient, type SnapShotInvoke } from "../chat/SnapShotCaptureChip";
import {
  OPEN_PERMISSION_SETTINGS_CHANNEL,
  SnapShotSettingsSection,
} from "./SnapShotSettingsSection";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const sampleCapture: CapturedWindowSnapShot = {
  id: "snap-1",
  appName: "Safari",
  windowTitle: "ELO Release Notes",
  width: 1440,
  height: 900,
  capturedAt: 1734000000000,
  imageDataUrl: "data:image/png;base64,iVBORw0KGgo=",
  accessibilityText: "Heading: Window SnapShots\nButton: Publish",
  accessibilityTruncated: true,
};

function makeClient(overrides: Partial<SnapShotClient> = {}): {
  client: SnapShotClient;
  currentSettings: () => WindowSnapShotSettings;
} {
  let settings: WindowSnapShotSettings = { ...defaultWindowSnapShotSettings };
  const client: SnapShotClient = {
    getSettings: vi.fn(async () => ({ ...settings })),
    setSettings: vi.fn(async (patch) => {
      settings = { ...settings, ...patch };
      return { ...settings };
    }),
    checkPermissions: vi.fn(async (): Promise<SnapShotPermissionStatus> => ({
      platform: "darwin",
      screenRecording: "granted",
      accessibility: "denied",
    })),
    listWindows: vi.fn(async () => []),
    captureFrontmost: vi.fn(async () => sampleCapture),
    captureWindow: vi.fn(async () => sampleCapture),
    ...overrides,
  };
  return { client, currentSettings: () => settings };
}

describe("SnapShotSettingsSection", () => {
  it("loads settings, displays permission pills & guidance, and updates toggles and shortcuts", async () => {
    const { client, currentSettings } = makeClient();
    const onSettingsChange = vi.fn();

    render(
      <SnapShotSettingsSection
        language="en"
        client={client}
        onSettingsChange={onSettingsChange}
      />,
    );

    await waitFor(() => expect(client.getSettings).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(client.checkPermissions).toHaveBeenCalledTimes(1));

    // Permission status pills & denied guidance
    expect(screen.getByTestId("snapshot-perm-screen")).toHaveTextContent("Screen Recording");
    expect(screen.getByTestId("snapshot-perm-screen")).toHaveTextContent("Granted");
    expect(screen.getByTestId("snapshot-perm-accessibility")).toHaveTextContent("Accessibility");
    expect(screen.getByTestId("snapshot-perm-accessibility")).toHaveTextContent("Denied");
    expect(screen.getByText(/Grant Accessibility permission/i)).toBeInTheDocument();

    // Toggle Enable SnapShots
    const enableToggle = screen.getByRole("switch", { name: "Enable SnapShots" });
    expect(enableToggle).not.toBeChecked();
    fireEvent.click(enableToggle);
    await waitFor(() => expect(client.setSettings).toHaveBeenCalledWith({ enabled: true }));
    expect(enableToggle).toBeChecked();

    // Toggle Include App Accessibility Text
    const includeTextToggle = screen.getByRole("switch", { name: "Include App Accessibility Text" });
    expect(includeTextToggle).toBeChecked();
    fireEvent.click(includeTextToggle);
    await waitFor(() => expect(client.setSettings).toHaveBeenCalledWith({ includeAppText: false }));
    expect(includeTextToggle).not.toBeChecked();

    // Toggle sound & flash
    fireEvent.click(screen.getByRole("switch", { name: "Play Capture Sound" }));
    await waitFor(() => expect(client.setSettings).toHaveBeenCalledWith({ playSound: false }));
    fireEvent.click(screen.getByRole("switch", { name: "Show Screen Flash" }));
    await waitFor(() => expect(client.setSettings).toHaveBeenCalledWith({ showFlash: false }));

    // Select preset shortcut
    const shortcutSelect = screen.getByLabelText("Capture shortcut");
    fireEvent.change(shortcutSelect, { target: { value: "Alt+Shift+S" } });
    await waitFor(() => expect(client.setSettings).toHaveBeenCalledWith({ shortcut: "Alt+Shift+S" }));

    // Select custom shortcut and save
    fireEvent.change(shortcutSelect, { target: { value: "custom" } });
    const customInput = screen.getByLabelText("Custom shortcut");
    fireEvent.change(customInput, { target: { value: "CmdOrCtrl+Shift+9" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() =>
      expect(client.setSettings).toHaveBeenCalledWith({ shortcut: "CmdOrCtrl+Shift+9" }),
    );

    expect(currentSettings()).toEqual({
      enabled: true,
      includeAppText: false,
      playSound: false,
      showFlash: false,
      shortcut: "CmdOrCtrl+Shift+9",
    });
    expect(onSettingsChange).toHaveBeenLastCalledWith(currentSettings());
  });

  it("runs test capture and renders interactive SnapShotCaptureChip preview", async () => {
    const { client } = makeClient({
      getSettings: vi.fn(async () => ({ ...defaultWindowSnapShotSettings, enabled: true })),
    });

    render(<SnapShotSettingsSection language="en" client={client} />);
    await waitFor(() => expect(client.getSettings).toHaveBeenCalled());

    fireEvent.click(screen.getByRole("button", { name: "Test Capture Frontmost Window" }));

    const chip = await screen.findByTestId("snapshot-capture-chip");
    expect(chip).toHaveTextContent("Safari");
    expect(chip).toHaveTextContent("ELO Release Notes");
    expect(chip).toHaveTextContent("1440 × 900");
    expect(chip).toHaveTextContent("AX Text");
    expect(chip).toHaveTextContent("Truncated");

    // Expand chip to inspect prompt preview
    fireEvent.click(screen.getByRole("button", { name: "Inspect" }));
    const details = screen.getByTestId("snapshot-capture-details");
    expect(details).toHaveTextContent("### Window SnapShot");
    expect(details).toHaveTextContent("Heading: Window SnapShots");
    expect(details).toHaveTextContent("[Accessibility text truncated]");

    // Remove preview chip
    fireEvent.click(screen.getByRole("button", { name: "Remove snapshot" }));
    expect(screen.queryByTestId("snapshot-capture-chip")).toBeNull();
  });

  it("reads via window.electronAPI invoke fallback and triggers SnapShotCaptureButton", async () => {
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === windowSnapshotChannels.getSettings) {
        return { ...defaultWindowSnapShotSettings, enabled: true };
      }
      if (channel === windowSnapshotChannels.checkPermissions) {
        return { platform: "darwin", screenRecording: "not-determined", accessibility: "granted" };
      }
      if (channel === windowSnapshotChannels.setSettings) {
        return { ...defaultWindowSnapShotSettings, enabled: true, ...(payload as object) };
      }
      if (channel === windowSnapshotChannels.captureFrontmost) {
        return sampleCapture;
      }
      return null;
    });
    vi.stubGlobal("electronAPI", { invoke });

    const onCaptured = vi.fn();
    render(
      <>
        <SnapShotSettingsSection language="en" />
        <SnapShotCaptureButton language="en" onCaptured={onCaptured} />
      </>,
    );

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(windowSnapshotChannels.getSettings, undefined),
    );
    expect(await screen.findByText(/Enable Screen Recording/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Capture Frontmost Window" }));
    await waitFor(() => expect(onCaptured).toHaveBeenCalledWith(sampleCapture));
  });

  it("renders macOS privacy deep-link buttons when denied/not-determined, invokes exact IPC payloads, and hides when granted", async () => {
    const invokeMock = vi.fn(async (channel: string, _payload?: unknown) => {
      if (channel === windowSnapshotChannels.getSettings) {
        return { ...defaultWindowSnapShotSettings };
      }
      if (channel === windowSnapshotChannels.checkPermissions) {
        return {
          platform: "darwin",
          screenRecording: "denied",
          accessibility: "not-determined",
        } satisfies SnapShotPermissionStatus;
      }
      if (channel === OPEN_PERMISSION_SETTINGS_CHANNEL) {
        return { ok: true };
      }
      return null;
    });
    const invoke: SnapShotInvoke = (channel, payload) => invokeMock(channel, payload) as Promise<never>;

    const { rerender } = render(<SnapShotSettingsSection language="en" invoke={invoke} />);

    const openScreenBtn = await screen.findByRole("button", { name: "Open Screen Recording Settings" });
    const openAxBtn = screen.getByRole("button", { name: "Open Accessibility Settings" });

    fireEvent.click(openScreenBtn);
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("window-snapshots:open-permission-settings", { kind: "screen" }),
    );

    fireEvent.click(openAxBtn);
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("window-snapshots:open-permission-settings", { kind: "accessibility" }),
    );

    // DoubleShift shortcut guidance note appears for default DoubleShift shortcut
    expect(screen.getByTestId("snapshot-shortcut-note")).toHaveTextContent(
      /Alt\+Shift\+S.*CmdOrCtrl\+Shift\+2/i,
    );

    // Granted permissions hide both deep-link buttons
    const { client: grantedClient } = makeClient({
      checkPermissions: vi.fn(async (): Promise<SnapShotPermissionStatus> => ({
        platform: "darwin",
        screenRecording: "granted",
        accessibility: "granted",
      })),
    });
    rerender(<SnapShotSettingsSection language="en" client={grantedClient} />);
    await waitFor(() => expect(grantedClient.checkPermissions).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: "Open Screen Recording Settings" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Open Accessibility Settings" })).toBeNull();
  });

  it("hides macOS deep-link buttons on non-darwin platforms, falls back safely when IPC unavailable, and hides DoubleShift note on standard chord", async () => {
    const { client: winClient } = makeClient({
      checkPermissions: vi.fn(async (): Promise<SnapShotPermissionStatus> => ({
        platform: "win32",
        screenRecording: "denied",
        accessibility: "denied",
      })),
    });
    const { rerender } = render(<SnapShotSettingsSection language="en" client={winClient} />);
    await waitFor(() => expect(winClient.checkPermissions).toHaveBeenCalled());

    expect(screen.queryByRole("button", { name: "Open Screen Recording Settings" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Open Accessibility Settings" })).toBeNull();

    // Switching shortcut from DoubleShift to Alt+Shift+S hides the DoubleShift note
    expect(screen.getByTestId("snapshot-shortcut-note")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Capture shortcut"), { target: { value: "Alt+Shift+S" } });
    await waitFor(() => expect(screen.queryByTestId("snapshot-shortcut-note")).toBeNull());

    // Clicking deep-link when no bridge is available never throws
    const { client: macDeniedNoBridge } = makeClient({
      checkPermissions: vi.fn(async (): Promise<SnapShotPermissionStatus> => ({
        platform: "darwin",
        screenRecording: "not-determined",
        accessibility: "granted",
      })),
    });
    rerender(<SnapShotSettingsSection language="en" client={macDeniedNoBridge} />);
    const btn = await screen.findByRole("button", { name: "Open Screen Recording Settings" });
    expect(() => fireEvent.click(btn)).not.toThrow();
  });
});
