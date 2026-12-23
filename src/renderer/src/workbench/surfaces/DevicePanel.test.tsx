// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeContainedImageRect,
  createDefaultDeviceClient,
  DEVICE_IPC_CHANNELS,
  DevicePanel,
  mapClientPointToDeviceCoords,
  type DeviceClient,
  type DeviceInfo,
} from "./DevicePanel";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const SAMPLE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

const SAMPLE_DEVICES: DeviceInfo[] = [
  {
    id: "F63419C0-BA5D-4282-BC55-55E823985EFA",
    name: "iPhone 17 Pro",
    platform: "ios-simulator",
    state: "booted",
    osVersion: "26.4",
    model: "iPhone 17 Pro",
    isPhysical: false,
  },
  {
    id: "emulator-5554",
    name: "Pixel 9 API 36",
    platform: "android-emulator",
    state: "booted",
    osVersion: "16",
    model: "sdk_gphone64_arm64",
    isPhysical: false,
  },
  {
    id: "R5CT123ABCD",
    name: "Galaxy A54",
    platform: "android-physical",
    state: "unauthorized",
    model: "SM A546B",
    isPhysical: true,
  },
  {
    id: "2E19DDE3-D1BF-49C4-A997-CEB7D0DB3C5F",
    name: "iPhone SE",
    platform: "ios-simulator",
    state: "shutdown",
    osVersion: "18.3",
    model: "iPhone SE",
    isPhysical: false,
  },
];

function createMockClient(devices: DeviceInfo[] = SAMPLE_DEVICES): {
  client: DeviceClient;
  mocks: {
    listDevices: ReturnType<typeof vi.fn>;
    openDevice: ReturnType<typeof vi.fn>;
    shutdownDevice: ReturnType<typeof vi.fn>;
    screenshot: ReturnType<typeof vi.fn>;
    tap: ReturnType<typeof vi.fn>;
    swipe: ReturnType<typeof vi.fn>;
    typeText: ReturnType<typeof vi.fn>;
    sendKey: ReturnType<typeof vi.fn>;
    getUiTree: ReturnType<typeof vi.fn>;
    setAppearance: ReturnType<typeof vi.fn>;
    pairWirelessAdb: ReturnType<typeof vi.fn>;
    connectWirelessAdb: ReturnType<typeof vi.fn>;
    setAgentControlEnabled: ReturnType<typeof vi.fn>;
  };
} {
  const mocks = {
    listDevices: vi.fn().mockResolvedValue({ devices }),
    openDevice: vi.fn().mockResolvedValue({ ok: true }),
    shutdownDevice: vi.fn().mockResolvedValue({ ok: true }),
    screenshot: vi.fn().mockResolvedValue({
      mimeType: "image/png" as const,
      encoding: "base64" as const,
      data: SAMPLE_PNG_BASE64,
      width: 1080,
      height: 1920,
    }),
    tap: vi.fn().mockResolvedValue({ ok: true }),
    swipe: vi.fn().mockResolvedValue({ ok: true }),
    typeText: vi.fn().mockResolvedValue({ ok: true }),
    sendKey: vi.fn().mockResolvedValue({ ok: true }),
    getUiTree: vi.fn().mockResolvedValue({
      xml: '<hierarchy rotation="0"><node text="Sign in" class="android.widget.Button" /></hierarchy>',
    }),
    setAppearance: vi.fn().mockResolvedValue({ ok: true }),
    pairWirelessAdb: vi.fn().mockResolvedValue({ ok: true }),
    connectWirelessAdb: vi.fn().mockResolvedValue({ ok: true }),
    setAgentControlEnabled: vi.fn().mockResolvedValue(undefined),
  };

  return { client: mocks, mocks };
}

describe("DevicePanel", () => {
  it("renders iOS Simulator, Android Emulator, and Android Physical devices with state pills and metadata", async () => {
    const { client, mocks } = createMockClient();
    render(<DevicePanel deviceClient={client} />);

    expect(await screen.findByText("iPhone 17 Pro")).toBeInTheDocument();
    expect(screen.getByText("Pixel 9 API 36")).toBeInTheDocument();
    expect(screen.getByText("Galaxy A54")).toBeInTheDocument();
    expect(screen.getByText("iPhone SE")).toBeInTheDocument();

    expect(screen.getAllByText("iOS Simulator")).toHaveLength(2);
    expect(screen.getByText("Android Emulator")).toBeInTheDocument();
    expect(screen.getByText("Android Device")).toBeInTheDocument();

    expect(screen.getByText("iOS 26.4")).toBeInTheDocument();
    expect(screen.getByText("Android 16")).toBeInTheDocument();
    expect(screen.getByText("sdk_gphone64_arm64")).toBeInTheDocument();
    expect(screen.getByText("unauthorized")).toBeInTheDocument();
    expect(screen.getByText("shutdown")).toBeInTheDocument();

    // Auto-captures screenshot for first booted device
    await waitFor(() => {
      expect(mocks.screenshot).toHaveBeenCalledWith({
        id: "F63419C0-BA5D-4282-BC55-55E823985EFA",
        platform: "ios-simulator",
      });
    });
    const screenImg = await screen.findByAltText("iPhone 17 Pro live screen mirror");
    expect(screenImg).toHaveAttribute("src", `data:image/png;base64,${SAMPLE_PNG_BASE64}`);
  });

  it("defaults 'Allow Agents to Drive Devices' switch to OFF (fail-closed) and toggles cleanly", async () => {
    const { client, mocks } = createMockClient();
    const onAgentControlChange = vi.fn();
    render(<DevicePanel deviceClient={client} onAgentControlChange={onAgentControlChange} />);

    const toggle = await screen.findByRole("switch", { name: "Allow Agents to Drive Devices" });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(screen.getByText("Disabled (fail-closed)")).toBeInTheDocument();
    expect(screen.queryByText("Agent control enabled")).toBeNull();

    // Toggle ON
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(toggle).toHaveAttribute("aria-checked", "true");
    });
    expect(screen.getByText("Agent control enabled")).toBeInTheDocument();
    expect(mocks.setAgentControlEnabled).toHaveBeenCalledWith(true);
    expect(onAgentControlChange).toHaveBeenCalledWith(true);

    // Toggle back OFF
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(toggle).toHaveAttribute("aria-checked", "false");
    });
    expect(mocks.setAgentControlEnabled).toHaveBeenCalledWith(false);
    expect(onAgentControlChange).toHaveBeenCalledWith(false);
  });

  it("invokes tap, swipe, Home/Back/Recents, Dark Mode, Send Text, UI Tree, and Boot/Shutdown via deviceClient", async () => {
    const { client, mocks } = createMockClient();
    render(<DevicePanel deviceClient={client} />);

    // Select Android emulator
    const androidOption = await screen.findByRole("option", { name: /Pixel 9 API 36/i });
    fireEvent.click(androidOption);

    const screenImg = (await screen.findByAltText("Pixel 9 API 36 live screen mirror")) as HTMLImageElement;
    vi.spyOn(screenImg, "getBoundingClientRect").mockReturnValue({
      left: 100,
      top: 50,
      width: 270,
      height: 480,
      right: 370,
      bottom: 530,
      x: 100,
      y: 50,
      toJSON: () => ({}),
    });

    // Click-to-tap maps (100+135, 50+240) -> center (540, 960) on 1080x1920
    fireEvent.click(screenImg, { clientX: 235, clientY: 290 });
    await waitFor(() => {
      expect(mocks.tap).toHaveBeenCalledWith({
        id: "emulator-5554",
        platform: "android-emulator",
        x: 540,
        y: 960,
      });
    });

    // Drag-to-swipe maps start/end coords
    fireEvent.mouseDown(screenImg, { clientX: 235, clientY: 450 });
    fireEvent.mouseUp(screenImg, { clientX: 235, clientY: 130 });
    await waitFor(() => {
      expect(mocks.swipe).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "emulator-5554",
          platform: "android-emulator",
          x1: 540,
          y1: 1600,
          x2: 540,
          y2: 320,
        }),
      );
    });

    // Toolbar keys: Home, Back, Recents
    fireEvent.click(screen.getByRole("button", { name: "Home" }));
    await waitFor(() => {
      expect(mocks.sendKey).toHaveBeenCalledWith({
        id: "emulator-5554",
        platform: "android-emulator",
        key: "HOME",
      });
    });

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await waitFor(() => {
      expect(mocks.sendKey).toHaveBeenCalledWith({
        id: "emulator-5554",
        platform: "android-emulator",
        key: "BACK",
      });
    });

    fireEvent.click(screen.getByRole("button", { name: "Recents" }));
    await waitFor(() => {
      expect(mocks.sendKey).toHaveBeenCalledWith({
        id: "emulator-5554",
        platform: "android-emulator",
        key: "APP_SWITCH",
      });
    });

    // Dark / Light appearance toggle
    fireEvent.click(screen.getByRole("button", { name: "Dark Mode" }));
    await waitFor(() => {
      expect(mocks.setAppearance).toHaveBeenCalledWith({
        id: "emulator-5554",
        platform: "android-emulator",
        dark: true,
      });
    });

    // Type text + Send
    const textInput = screen.getByLabelText("Text to send to device");
    fireEvent.change(textInput, { target: { value: "hello world" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => {
      expect(mocks.typeText).toHaveBeenCalledWith({
        id: "emulator-5554",
        platform: "android-emulator",
        text: "hello world",
      });
    });
    expect(textInput).toHaveValue("");

    // Inspect UI Tree drawer
    fireEvent.click(screen.getByRole("button", { name: "Inspect UI Tree" }));
    await waitFor(() => {
      expect(mocks.getUiTree).toHaveBeenCalledWith({
        id: "emulator-5554",
        platform: "android-emulator",
      });
    });
    const drawer = screen.getByLabelText("UI Hierarchy (XML)");
    expect(within(drawer).getByText(/Sign in/)).toBeInTheDocument();

    // Select shutdown iOS Simulator and Boot it
    fireEvent.click(screen.getByRole("option", { name: /iPhone SE/i }));
    const bootButtons = screen.getAllByRole("button", { name: "Boot" });
    fireEvent.click(bootButtons[0]!);
    await waitFor(() => {
      expect(mocks.openDevice).toHaveBeenCalledWith({
        id: "2E19DDE3-D1BF-49C4-A997-CEB7D0DB3C5F",
        platform: "ios-simulator",
      });
    });
  });

  it("supports Wireless ADB Pair and Connect from popover", async () => {
    const { client, mocks } = createMockClient();
    render(<DevicePanel deviceClient={client} />);

    await screen.findByText("iPhone 17 Pro");

    // Open popover and Pair with host:port + 6-digit code
    fireEvent.click(screen.getByRole("button", { name: "Wireless ADB" }));
    const popover = screen.getByRole("form", { name: "Wireless ADB Pair / Connect" });
    fireEvent.change(within(popover).getByLabelText("Host:Port"), {
      target: { value: "192.168.1.42:37123" },
    });
    fireEvent.change(within(popover).getByLabelText("Pairing Code (optional, 6 digits)"), {
      target: { value: "482910" },
    });
    fireEvent.click(within(popover).getByRole("button", { name: "Pair" }));

    await waitFor(() => {
      expect(mocks.pairWirelessAdb).toHaveBeenCalledWith({
        hostPort: "192.168.1.42:37123",
        pairingCode: "482910",
      });
    });
    expect(await screen.findByText("Paired with 192.168.1.42:37123.")).toBeInTheDocument();

    // Reopen popover and Connect without pairing code
    fireEvent.click(screen.getByRole("button", { name: "Wireless ADB" }));
    const connectPopover = screen.getByRole("form", { name: "Wireless ADB Pair / Connect" });
    fireEvent.change(within(connectPopover).getByLabelText("Host:Port"), {
      target: { value: "192.168.1.42:41234" },
    });
    fireEvent.click(within(connectPopover).getByRole("button", { name: "Connect" }));

    await waitFor(() => {
      expect(mocks.connectWirelessAdb).toHaveBeenCalledWith({
        hostPort: "192.168.1.42:41234",
      });
    });
    expect(await screen.findByText("Connected to 192.168.1.42:41234.")).toBeInTheDocument();
  });

  it("clamps coordinate mapping helper cleanly within device bounds", () => {
    const rect = { left: 10, top: 20, width: 200, height: 400 };
    expect(mapClientPointToDeviceCoords(10, 20, rect, 1080, 2160)).toEqual({ x: 0, y: 0 });
    expect(mapClientPointToDeviceCoords(110, 220, rect, 1080, 2160)).toEqual({ x: 540, y: 1080 });
    expect(mapClientPointToDeviceCoords(500, 900, rect, 1080, 2160)).toEqual({ x: 1080, y: 2160 });
    expect(mapClientPointToDeviceCoords(-50, -50, rect, 1080, 2160)).toEqual({ x: 0, y: 0 });
  });

  it("calibrates portrait 1206x2622 coordinates inside a wide 800x600 letterboxed container", () => {
    const containerRect = { left: 0, top: 0, width: 800, height: 600 };
    const contained = computeContainedImageRect(containerRect, 1206, 2622);
    const expectedWidth = 600 * (1206 / 2622);
    const expectedLeft = (800 - expectedWidth) / 2;

    expect(contained.height).toBeCloseTo(600, 6);
    expect(contained.width).toBeCloseTo(expectedWidth, 6);
    expect(contained.left).toBeCloseTo(expectedLeft, 6);
    expect(contained.top).toBe(0);

    // Center tap maps to exact (603, 1311)
    expect(mapClientPointToDeviceCoords(400, 300, containerRect, 1206, 2622, { rejectOutside: true })).toEqual({
      x: 603,
      y: 1311,
    });

    // Exact left and right edges of rendered portrait image inside letterbox
    expect(
      mapClientPointToDeviceCoords(contained.left, 0, containerRect, 1206, 2622, { rejectOutside: true }),
    ).toEqual({ x: 0, y: 0 });
    expect(
      mapClientPointToDeviceCoords(contained.left + contained.width, 600, containerRect, 1206, 2622, {
        rejectOutside: true,
      }),
    ).toEqual({ x: 1206, y: 2622 });

    // Quarter-width tap inside image maps to ~302 (not skewed by 800px container)
    expect(
      mapClientPointToDeviceCoords(contained.left + contained.width * 0.25, 150, containerRect, 1206, 2622, {
        rejectOutside: true,
      }),
    ).toEqual({ x: 302, y: 656 });

    // Taps on black left/right letterbox gutters are rejected when rejectOutside is true
    expect(mapClientPointToDeviceCoords(50, 300, containerRect, 1206, 2622, { rejectOutside: true })).toBeNull();
    expect(mapClientPointToDeviceCoords(750, 300, containerRect, 1206, 2622, { rejectOutside: true })).toBeNull();

    // Without rejectOutside, gutter taps clamp cleanly to the left/right edges
    expect(mapClientPointToDeviceCoords(50, 300, containerRect, 1206, 2622)).toEqual({ x: 0, y: 1311 });
    expect(mapClientPointToDeviceCoords(750, 300, containerRect, 1206, 2622)).toEqual({ x: 1206, y: 1311 });
  });

  it("calibrates landscape 2622x1206 device screenshots inside a taller 600x800 container", () => {
    const containerRect = { left: 20, top: 40, width: 600, height: 800 };
    const contained = computeContainedImageRect(containerRect, 2622, 1206);
    const expectedHeight = 600 / (2622 / 1206);
    const expectedTop = 40 + (800 - expectedHeight) / 2;

    expect(contained.left).toBe(20);
    expect(contained.width).toBeCloseTo(600, 6);
    expect(contained.height).toBeCloseTo(expectedHeight, 6);
    expect(contained.top).toBeCloseTo(expectedTop, 6);

    // Center tap maps to exact (1311, 603)
    expect(mapClientPointToDeviceCoords(320, 440, containerRect, 2622, 1206, { rejectOutside: true })).toEqual({
      x: 1311,
      y: 603,
    });

    // Top and bottom letterbox gutters reject outside points
    expect(mapClientPointToDeviceCoords(320, 80, containerRect, 2622, 1206, { rejectOutside: true })).toBeNull();
    expect(mapClientPointToDeviceCoords(320, 800, containerRect, 2622, 1206, { rejectOutside: true })).toBeNull();
  });

  it("calibrates from img naturalWidth/naturalHeight on load, shows DPI badge, rejects gutter taps, and renders tap ripple", async () => {
    const { client, mocks } = createMockClient();
    // Return screenshot without width/height metadata to verify onLoad calibration fallback
    mocks.screenshot.mockResolvedValue({
      mimeType: "image/png" as const,
      encoding: "base64" as const,
      data: SAMPLE_PNG_BASE64,
    });

    render(<DevicePanel deviceClient={client} />);

    const screenImg = (await screen.findByAltText("iPhone 17 Pro live screen mirror")) as HTMLImageElement;
    expect(screen.queryByTestId("device-resolution-badge")).toBeNull();

    Object.defineProperty(screenImg, "naturalWidth", { configurable: true, value: 1206 });
    Object.defineProperty(screenImg, "naturalHeight", { configurable: true, value: 2622 });
    fireEvent.load(screenImg);

    expect(screen.getByTestId("device-resolution-badge")).toHaveTextContent("1206 × 2622 px");

    vi.spyOn(screenImg, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 800,
      height: 600,
      right: 800,
      bottom: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    // Clicking the black left letterbox gutter must NOT misfire a tap
    fireEvent.click(screenImg, { clientX: 100, clientY: 300 });
    expect(mocks.tap).not.toHaveBeenCalled();
    expect(screen.queryByTestId("device-tap-ripple")).toBeNull();

    // Clicking the exact center of the portrait mirror maps to (603, 1311) and shows tap ripple
    fireEvent.click(screenImg, { clientX: 400, clientY: 300 });
    await waitFor(() => {
      expect(mocks.tap).toHaveBeenCalledWith({
        id: "F63419C0-BA5D-4282-BC55-55E823985EFA",
        platform: "ios-simulator",
        x: 603,
        y: 1311,
      });
    });

    const ripple = screen.getByTestId("device-tap-ripple");
    expect(ripple).toHaveStyle({ left: "400px", top: "300px" });
  });

  it("createDefaultDeviceClient invokes devices:* IPC channels via moshi/electronAPI and handles unavailable channels gracefully", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === DEVICE_IPC_CHANNELS.list) return { devices: SAMPLE_DEVICES };
      if (channel === DEVICE_IPC_CHANNELS.screenshot) {
        return { mimeType: "image/png", encoding: "base64", data: SAMPLE_PNG_BASE64 };
      }
      if (channel === DEVICE_IPC_CHANNELS.uiTree) return { xml: "<hierarchy />" };
      if (channel === DEVICE_IPC_CHANNELS.agentControlGet) return { enabled: true };
      return { ok: true };
    });
    vi.stubGlobal("electronAPI", { invoke });

    const client = createDefaultDeviceClient();
    const target = { id: "emulator-5554", platform: "android-emulator" as const };
    expect((await client.listDevices()).devices).toHaveLength(SAMPLE_DEVICES.length);
    await client.screenshot(target);
    await client.tap({ ...target, x: 10, y: 20 });
    await client.swipe({ ...target, x1: 1, y1: 2, x2: 3, y2: 4, durationMs: 200 });
    await client.typeText({ ...target, text: "abc" });
    await client.sendKey({ ...target, key: "HOME" });
    await client.getUiTree(target);
    await client.openDevice(target);
    await client.setAppearance({ ...target, dark: true });
    await client.pairWirelessAdb?.({ hostPort: "192.168.1.4:5555", pairingCode: "123456" });
    await client.connectWirelessAdb?.({ hostPort: "192.168.1.4:5555" });
    expect(await client.getAgentControlEnabled?.()).toEqual({ enabled: true });
    await client.setAgentControlEnabled?.(false);

    expect(invoke.mock.calls.map(([ch]) => ch)).toEqual([
      "devices:list",
      "devices:screenshot",
      "devices:tap",
      "devices:swipe",
      "devices:type",
      "devices:key",
      "devices:ui-tree",
      "devices:open",
      "devices:set-appearance",
      "devices:pair-wireless",
      "devices:connect-wireless",
      "devices:agent-control-get",
      "devices:agent-control-set",
    ]);

    // Gracefully handles unavailable channel without throwing on list/get/set
    const unavailableInvoke = vi.fn(async () => {
      throw new Error("No handler registered for 'devices:list'");
    });
    vi.stubGlobal("electronAPI", { invoke: unavailableInvoke });
    await expect(client.listDevices()).resolves.toEqual({ devices: [] });
    await expect(client.getAgentControlEnabled?.()).resolves.toEqual({ enabled: false });
    await expect(client.setAgentControlEnabled?.(true)).resolves.toBeUndefined();
  });
});
