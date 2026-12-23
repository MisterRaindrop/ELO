import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Language } from "../../../../shared/contracts";
import "./DevicePanel.css";

/** Matches `crates/elo-core-infra/src/devices/mod.rs` `DevicePlatform`. */
export type DevicePlatform = "ios-simulator" | "android-emulator" | "android-physical";

/** Matches `crates/elo-core-infra/src/devices/mod.rs` `DeviceState`. */
export type DeviceState = "booted" | "shutdown" | "offline" | "unauthorized";

/** Matches `crates/elo-core-infra/src/devices/mod.rs` `DeviceInfo`. */
export interface DeviceInfo {
  id: string;
  name: string;
  platform: DevicePlatform;
  state: DeviceState;
  osVersion?: string;
  model?: string;
  isPhysical: boolean;
}

export interface DeviceTarget {
  id: string;
  platform: DevicePlatform;
}

/** Matches valid keys in `crates/elo-core-infra/src/devices/android.rs`. */
export type DeviceKeyCode =
  | "HOME"
  | "BACK"
  | "APP_SWITCH"
  | "ENTER"
  | "DEL"
  | "POWER"
  | "VOLUME_UP"
  | "VOLUME_DOWN";

export interface DeviceListResult {
  devices: DeviceInfo[];
  errors?: Array<{ backend: string; error: unknown }>;
}

export interface DeviceScreenshotResult {
  mimeType: "image/png";
  encoding: "base64";
  data: string;
  width?: number;
  height?: number;
}

export interface DeviceUiTreeResult {
  xml: string;
}

export interface DeviceClient {
  listDevices(): Promise<DeviceListResult>;
  openDevice(args: DeviceTarget & { url?: string }): Promise<{ ok: boolean }>;
  shutdownDevice?(args: DeviceTarget): Promise<{ ok: boolean }>;
  screenshot(args: DeviceTarget): Promise<DeviceScreenshotResult>;
  tap(args: DeviceTarget & { x: number; y: number }): Promise<{ ok: boolean }>;
  swipe(args: DeviceTarget & {
    x1: number;
    y1: number;
    x2: number;
    y2: number;
    durationMs: number;
  }): Promise<{ ok: boolean }>;
  typeText(args: DeviceTarget & { text: string }): Promise<{ ok: boolean }>;
  sendKey(args: DeviceTarget & { key: DeviceKeyCode }): Promise<{ ok: boolean }>;
  getUiTree(args: DeviceTarget): Promise<DeviceUiTreeResult>;
  setAppearance(args: DeviceTarget & { dark: boolean }): Promise<{ ok: boolean }>;
  pairWirelessAdb?(args: { hostPort: string; pairingCode: string }): Promise<{ ok: boolean }>;
  connectWirelessAdb?(args: { hostPort: string }): Promise<{ ok: boolean }>;
  getAgentControlEnabled?(): Promise<{ enabled: boolean } | boolean>;
  setAgentControlEnabled?(enabled: boolean): Promise<void> | void;
}

export const DEVICE_IPC_CHANNELS = {
  list: "devices:list",
  open: "devices:open",
  shutdown: "devices:shutdown",
  screenshot: "devices:screenshot",
  tap: "devices:tap",
  swipe: "devices:swipe",
  type: "devices:type",
  key: "devices:key",
  uiTree: "devices:ui-tree",
  setAppearance: "devices:set-appearance",
  pairWireless: "devices:pair-wireless",
  connectWireless: "devices:connect-wireless",
  agentControlGet: "devices:agent-control-get",
  agentControlSet: "devices:agent-control-set",
} as const;

export interface DevicePanelProps {
  language?: Language;
  deviceClient?: DeviceClient;
  /** Defaults to `false` (fail-closed) until explicitly enabled by the user. */
  initialAgentControlEnabled?: boolean;
  onAgentControlChange?: (enabled: boolean) => void | Promise<void>;
}

const DRAG_THRESHOLD_PX = 12;
const TAP_RIPPLE_DURATION_MS = 550;

export interface BoxRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface MapClientPointOptions {
  /** When true, return null if the client point falls outside the contained image (e.g. letterbox gutter). */
  rejectOutside?: boolean;
}

/**
 * Calculates the exact rendered sub-rect of an image of size `contentWidth × contentHeight`
 * inside `containerRect` under CSS `object-fit: contain`.
 */
export function computeContainedImageRect(
  containerRect: BoxRect,
  contentWidth: number,
  contentHeight: number,
): BoxRect {
  const cw = Number.isFinite(containerRect.width) && containerRect.width > 0 ? containerRect.width : 0;
  const ch = Number.isFinite(containerRect.height) && containerRect.height > 0 ? containerRect.height : 0;
  const left = Number.isFinite(containerRect.left) ? containerRect.left : 0;
  const top = Number.isFinite(containerRect.top) ? containerRect.top : 0;

  if (
    cw <= 0
    || ch <= 0
    || !Number.isFinite(contentWidth)
    || !Number.isFinite(contentHeight)
    || contentWidth <= 0
    || contentHeight <= 0
  ) {
    return { left, top, width: cw, height: ch };
  }

  const containerAspect = cw / ch;
  const contentAspect = contentWidth / contentHeight;

  let renderedWidth: number;
  let renderedHeight: number;
  if (contentAspect > containerAspect) {
    // Wider content fits container width and letterboxes top/bottom.
    renderedWidth = cw;
    renderedHeight = cw / contentAspect;
  } else {
    // Taller (or same-aspect) content fits container height and pillarboxes left/right.
    renderedHeight = ch;
    renderedWidth = ch * contentAspect;
  }

  return {
    left: left + (cw - renderedWidth) / 2,
    top: top + (ch - renderedHeight) / 2,
    width: renderedWidth,
    height: renderedHeight,
  };
}

export function mapClientPointToDeviceCoords(
  clientX: number,
  clientY: number,
  rect: BoxRect,
  deviceWidth: number,
  deviceHeight: number,
): { x: number; y: number };
export function mapClientPointToDeviceCoords(
  clientX: number,
  clientY: number,
  rect: BoxRect,
  deviceWidth: number,
  deviceHeight: number,
  options: { rejectOutside: true },
): { x: number; y: number } | null;
export function mapClientPointToDeviceCoords(
  clientX: number,
  clientY: number,
  rect: BoxRect,
  deviceWidth: number,
  deviceHeight: number,
  options?: MapClientPointOptions,
): { x: number; y: number } | null;
export function mapClientPointToDeviceCoords(
  clientX: number,
  clientY: number,
  rect: BoxRect,
  deviceWidth: number,
  deviceHeight: number,
  options?: MapClientPointOptions,
): { x: number; y: number } | null {
  const rejectOutside = options?.rejectOutside === true;
  const hasFiniteClient = Number.isFinite(clientX) && Number.isFinite(clientY);
  if (rejectOutside && !hasFiniteClient) {
    return null;
  }

  const safeWidth = Number.isFinite(deviceWidth) && deviceWidth > 0 ? deviceWidth : Math.max(1, rect.width);
  const safeHeight = Number.isFinite(deviceHeight) && deviceHeight > 0 ? deviceHeight : Math.max(1, rect.height);
  const contained = computeContainedImageRect(rect, safeWidth, safeHeight);

  if (contained.width <= 0 || contained.height <= 0) {
    return rejectOutside ? null : { x: 0, y: 0 };
  }

  const safeClientX = Number.isFinite(clientX) ? clientX : contained.left;
  const safeClientY = Number.isFinite(clientY) ? clientY : contained.top;

  if (
    rejectOutside
    && (
      safeClientX < contained.left
      || safeClientX > contained.left + contained.width
      || safeClientY < contained.top
      || safeClientY > contained.top + contained.height
    )
  ) {
    return null;
  }

  const normX = Math.min(1, Math.max(0, (safeClientX - contained.left) / contained.width));
  const normY = Math.min(1, Math.max(0, (safeClientY - contained.top) / contained.height));
  return {
    x: Math.round(normX * safeWidth),
    y: Math.round(normY * safeHeight),
  };
}

function isValidHostPort(value: string): boolean {
  const trimmed = value.trim();
  const separator = trimmed.lastIndexOf(":");
  if (separator <= 0 || separator === trimmed.length - 1) return false;
  const host = trimmed.slice(0, separator);
  const portText = trimmed.slice(separator + 1);
  if (!/^\d{1,5}$/.test(portText)) return false;
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  return host.length > 0 && !/\s/.test(host);
}

function formatError(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  if (typeof error === "string" && error.trim()) return error;
  return "Device operation failed";
}

function screenshotToSrc(result: DeviceScreenshotResult): string {
  if (result.data.startsWith("data:")) return result.data;
  return `data:${result.mimeType};base64,${result.data}`;
}

type DeviceInvoke = <T = unknown>(channel: string, payload?: unknown) => Promise<T>;

function resolveDeviceInvoke(): DeviceInvoke | undefined {
  if (typeof window === "undefined") return undefined;
  if (typeof window.moshi?.invoke === "function") {
    return (channel, payload) => window.moshi.invoke(channel, payload);
  }
  const electronApi = (window as unknown as { electronAPI?: { invoke?: DeviceInvoke } }).electronAPI;
  if (typeof electronApi?.invoke === "function") {
    return (channel, payload) => electronApi.invoke!(channel, payload);
  }
  return undefined;
}

function isUnavailableChannelError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no handler registered|not registered|unavailable|unsupported channel|not allowed/iu.test(message);
}

async function invokeDeviceChannel<T>(channel: string, args: Record<string, unknown> = {}): Promise<T> {
  const invoke = resolveDeviceInvoke();
  if (!invoke) {
    throw new Error(`Device bridge unavailable for ${channel}`);
  }
  return invoke<T>(channel, args);
}

export function createDefaultDeviceClient(): DeviceClient {
  return {
    async listDevices() {
      const invoke = resolveDeviceInvoke();
      if (!invoke) {
        return { devices: [] };
      }
      try {
        const result = await invoke<DeviceListResult | undefined>(DEVICE_IPC_CHANNELS.list, {});
        return result && Array.isArray(result.devices) ? result : { devices: [] };
      } catch (error) {
        if (isUnavailableChannelError(error)) {
          return { devices: [] };
        }
        throw error;
      }
    },
    openDevice: (args) => invokeDeviceChannel<{ ok: boolean }>(DEVICE_IPC_CHANNELS.open, { ...args }),
    shutdownDevice: (args) => invokeDeviceChannel<{ ok: boolean }>(DEVICE_IPC_CHANNELS.shutdown, { ...args }),
    screenshot: (args) => invokeDeviceChannel<DeviceScreenshotResult>(DEVICE_IPC_CHANNELS.screenshot, { ...args }),
    tap: (args) => invokeDeviceChannel<{ ok: boolean }>(DEVICE_IPC_CHANNELS.tap, { ...args }),
    swipe: (args) => invokeDeviceChannel<{ ok: boolean }>(DEVICE_IPC_CHANNELS.swipe, { ...args }),
    typeText: (args) => invokeDeviceChannel<{ ok: boolean }>(DEVICE_IPC_CHANNELS.type, { ...args }),
    sendKey: (args) => invokeDeviceChannel<{ ok: boolean }>(DEVICE_IPC_CHANNELS.key, { ...args }),
    getUiTree: (args) => invokeDeviceChannel<DeviceUiTreeResult>(DEVICE_IPC_CHANNELS.uiTree, { ...args }),
    setAppearance: (args) => invokeDeviceChannel<{ ok: boolean }>(DEVICE_IPC_CHANNELS.setAppearance, { ...args }),
    pairWirelessAdb: (args) => invokeDeviceChannel<{ ok: boolean }>(DEVICE_IPC_CHANNELS.pairWireless, { ...args }),
    connectWirelessAdb: (args) => invokeDeviceChannel<{ ok: boolean }>(DEVICE_IPC_CHANNELS.connectWireless, { ...args }),
    getAgentControlEnabled: async () => {
      const invoke = resolveDeviceInvoke();
      if (!invoke) return { enabled: false };
      try {
        const result = await invoke<{ enabled?: boolean } | boolean | undefined>(
          DEVICE_IPC_CHANNELS.agentControlGet,
          {},
        );
        if (typeof result === "boolean") return { enabled: result };
        return { enabled: result?.enabled === true };
      } catch {
        return { enabled: false };
      }
    },
    setAgentControlEnabled: async (enabled) => {
      const invoke = resolveDeviceInvoke();
      if (!invoke) return;
      try {
        await invoke(DEVICE_IPC_CHANNELS.agentControlSet, { enabled });
      } catch (error) {
        if (!isUnavailableChannelError(error)) {
          throw error;
        }
      }
    },
  };
}

const copy = {
  en: {
    title: "Mobile Devices",
    refresh: "Refresh",
    refreshing: "Refreshing…",
    wirelessAdb: "Wireless ADB",
    wirelessTitle: "Wireless ADB Pair / Connect",
    hostPortLabel: "Host:Port",
    hostPortPlaceholder: "192.168.1.42:5555",
    pairingCodeLabel: "Pairing Code (optional, 6 digits)",
    pairingCodePlaceholder: "123456",
    pairBtn: "Pair",
    connectBtn: "Connect",
    cancel: "Cancel",
    invalidEndpoint: "Enter a valid host:port endpoint.",
    invalidPairingCode: "Pairing code must be 6 digits.",
    pairedNotice: (endpoint: string) => `Paired with ${endpoint}.`,
    connectedNotice: (endpoint: string) => `Connected to ${endpoint}.`,
    agentToggleLabel: "Allow Agents to Drive Devices",
    agentWarningBadge: "Agent control enabled",
    agentSafeBadge: "Disabled (fail-closed)",
    noDevices: "No iOS Simulators or Android ADB devices detected.",
    deviceNotBooted: "Device is not booted. Boot it to inspect or capture the screen.",
    captureScreen: "Capture Screen",
    capturing: "Capturing…",
    home: "Home",
    back: "Back",
    recents: "Recents",
    darkMode: "Dark Mode",
    lightMode: "Light Mode",
    boot: "Boot",
    shutdown: "Shutdown",
    textPlaceholder: "Type text to send to device…",
    textInputLabel: "Text to send to device",
    sendText: "Send",
    inspectUiTree: "Inspect UI Tree",
    uiTreeTitle: "UI Hierarchy (XML)",
    copyXml: "Copy",
    copiedXml: "Copied",
    close: "Close",
    noUiTree: "Click Inspect UI Tree to dump the active view hierarchy.",
    screenAlt: (name: string) => `${name} live screen mirror`,
    platformLabel: {
      "ios-simulator": "iOS Simulator",
      "android-emulator": "Android Emulator",
      "android-physical": "Android Device",
    } satisfies Record<DevicePlatform, string>,
    stateLabel: {
      booted: "booted",
      shutdown: "shutdown",
      offline: "offline",
      unauthorized: "unauthorized",
    } satisfies Record<DeviceState, string>,
  },
  "zh-CN": {
    title: "移动设备面板",
    refresh: "刷新",
    refreshing: "刷新中…",
    wirelessAdb: "无线 ADB",
    wirelessTitle: "无线 ADB 配对 / 连接",
    hostPortLabel: "主机:端口",
    hostPortPlaceholder: "192.168.1.42:5555",
    pairingCodeLabel: "配对码（可选，6 位数字）",
    pairingCodePlaceholder: "123456",
    pairBtn: "配对",
    connectBtn: "连接",
    cancel: "取消",
    invalidEndpoint: "请输入有效的 host:port 地址。",
    invalidPairingCode: "配对码必须为 6 位数字。",
    pairedNotice: (endpoint: string) => `已配对 ${endpoint}。`,
    connectedNotice: (endpoint: string) => `已连接 ${endpoint}。`,
    agentToggleLabel: "允许 Agent 控制设备",
    agentWarningBadge: "已开启 Agent 设备控制",
    agentSafeBadge: "已关闭（默认安全）",
    noDevices: "未检测到 iOS 模拟器或 Android ADB 设备。",
    deviceNotBooted: "设备尚未启动。启动后可实时截屏与交互。",
    captureScreen: "刷新画面",
    capturing: "截屏中…",
    home: "主页",
    back: "返回",
    recents: "最近任务",
    darkMode: "深色外观",
    lightMode: "浅色外观",
    boot: "启动",
    shutdown: "关机",
    textPlaceholder: "输入要发送到设备的文本…",
    textInputLabel: "发送到设备的文本",
    sendText: "发送",
    inspectUiTree: "查看 UI 树",
    uiTreeTitle: "UI 层级结构 (XML)",
    copyXml: "复制",
    copiedXml: "已复制",
    close: "关闭",
    noUiTree: "点击「查看 UI 树」导出当前界面层级。",
    screenAlt: (name: string) => `${name} 实时屏幕镜像`,
    platformLabel: {
      "ios-simulator": "iOS 模拟器",
      "android-emulator": "Android 模拟器",
      "android-physical": "Android 真机",
    } satisfies Record<DevicePlatform, string>,
    stateLabel: {
      booted: "booted",
      shutdown: "shutdown",
      offline: "offline",
      unauthorized: "unauthorized",
    } satisfies Record<DeviceState, string>,
  },
} as const;

interface PointerOrigin {
  clientX: number;
  clientY: number;
  timeStamp: number;
}

interface TapRipple {
  id: number;
  left: number;
  top: number;
}

export function DevicePanel({
  language = "en",
  deviceClient,
  initialAgentControlEnabled = false,
  onAgentControlChange,
}: DevicePanelProps): React.JSX.Element {
  const t = copy[language] ?? copy.en;
  const fallbackClient = useMemo(() => createDefaultDeviceClient(), []);
  const client = deviceClient ?? fallbackClient;

  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [loadingList, setLoadingList] = useState(false);

  // Fail-closed by default: agents cannot drive devices until explicitly toggled ON.
  const [agentControlEnabled, setAgentControlEnabled] = useState<boolean>(initialAgentControlEnabled);

  const [screenshot, setScreenshot] = useState<DeviceScreenshotResult | null>(null);
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number } | null>(null);
  const [loadingScreenshot, setLoadingScreenshot] = useState(false);
  const [darkAppearance, setDarkAppearance] = useState(false);

  const [textDraft, setTextDraft] = useState("");
  const [busyAction, setBusyAction] = useState(false);
  const [gestureLabel, setGestureLabel] = useState<string | null>(null);
  const [tapRipple, setTapRipple] = useState<TapRipple | null>(null);
  const [statusMessage, setStatusMessage] = useState<{ kind: "info" | "error"; text: string } | null>(null);

  // Wireless ADB popover state
  const [wirelessOpen, setWirelessOpen] = useState(false);
  const [wirelessHostPort, setWirelessHostPort] = useState("");
  const [wirelessPairingCode, setWirelessPairingCode] = useState("");
  const [wirelessError, setWirelessError] = useState<string | null>(null);
  const [wirelessBusy, setWirelessBusy] = useState(false);

  // UI Tree drawer state
  const [uiTreeOpen, setUiTreeOpen] = useState(false);
  const [uiTreeXml, setUiTreeXml] = useState<string | null>(null);
  const [loadingUiTree, setLoadingUiTree] = useState(false);
  const [copiedXml, setCopiedXml] = useState(false);

  const screenImgRef = useRef<HTMLImageElement>(null);
  const pointerOriginRef = useRef<PointerOrigin | null>(null);
  const suppressNextClickRef = useRef(false);
  const tapRippleSeqRef = useRef(0);
  const tapRippleTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const selectedDevice = useMemo(() => {
    if (!devices.length) return null;
    if (selectedKey) {
      const matched = devices.find((d) => `${d.platform}:${d.id}` === selectedKey);
      if (matched) return matched;
    }
    return devices.find((d) => d.state === "booted") ?? devices[0] ?? null;
  }, [devices, selectedKey]);

  const refreshDevices = useCallback(async (): Promise<DeviceInfo[]> => {
    setLoadingList(true);
    try {
      const res = await client.listDevices();
      const listed = Array.isArray(res?.devices) ? res.devices : [];
      setDevices(listed);
      setSelectedKey((prev) => {
        if (prev && listed.some((d) => `${d.platform}:${d.id}` === prev)) {
          return prev;
        }
        const firstBooted = listed.find((d) => d.state === "booted") ?? listed[0];
        return firstBooted ? `${firstBooted.platform}:${firstBooted.id}` : null;
      });
      return listed;
    } catch (error) {
      setStatusMessage({ kind: "error", text: formatError(error) });
      return [];
    } finally {
      setLoadingList(false);
    }
  }, [client]);

  const captureScreenshot = useCallback(
    async (target: DeviceTarget): Promise<void> => {
      setLoadingScreenshot(true);
      try {
        const res = await client.screenshot(target);
        setNaturalSize(null);
        setScreenshot(res);
      } catch (error) {
        setStatusMessage({ kind: "error", text: formatError(error) });
      } finally {
        setLoadingScreenshot(false);
      }
    },
    [client],
  );

  useEffect(() => {
    return () => {
      if (tapRippleTimerRef.current !== undefined) {
        clearTimeout(tapRippleTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    void refreshDevices();
  }, [refreshDevices]);

  useEffect(() => {
    if (initialAgentControlEnabled || !client.getAgentControlEnabled) return;
    let active = true;
    void Promise.resolve(client.getAgentControlEnabled())
      .then((res) => {
        if (!active) return;
        const enabled = typeof res === "boolean" ? res : res?.enabled === true;
        if (enabled) setAgentControlEnabled(true);
      })
      .catch(() => {
        // Fail-closed: remain disabled if status cannot be queried.
      });
    return () => {
      active = false;
    };
  }, [client, initialAgentControlEnabled]);

  useEffect(() => {
    setScreenshot(null);
    setNaturalSize(null);
    setUiTreeXml(null);
    setGestureLabel(null);
    setTapRipple(null);
    if (tapRippleTimerRef.current !== undefined) {
      clearTimeout(tapRippleTimerRef.current);
      tapRippleTimerRef.current = undefined;
    }
    if (!selectedDevice || selectedDevice.state !== "booted") return;
    void captureScreenshot({ id: selectedDevice.id, platform: selectedDevice.platform });
  }, [selectedDevice?.id, selectedDevice?.platform, selectedDevice?.state, captureScreenshot]);

  const handleToggleAgentControl = useCallback(async (): Promise<void> => {
    const next = !agentControlEnabled;
    setAgentControlEnabled(next);
    try {
      await client.setAgentControlEnabled?.(next);
      await onAgentControlChange?.(next);
    } catch (error) {
      setAgentControlEnabled(!next);
      setStatusMessage({ kind: "error", text: formatError(error) });
    }
  }, [agentControlEnabled, client, onAgentControlChange]);

  const resolvedDeviceDimensions = useMemo<{ width: number; height: number } | null>(() => {
    if (naturalSize && naturalSize.width > 0 && naturalSize.height > 0) {
      return naturalSize;
    }
    if (
      screenshot?.width
      && Number.isFinite(screenshot.width)
      && screenshot.width > 0
      && screenshot?.height
      && Number.isFinite(screenshot.height)
      && screenshot.height > 0
    ) {
      return { width: screenshot.width, height: screenshot.height };
    }
    return null;
  }, [naturalSize, screenshot?.width, screenshot?.height]);

  const handleScreenImageLoad = useCallback((event: React.SyntheticEvent<HTMLImageElement>): void => {
    const img = event.currentTarget;
    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
      setNaturalSize({ width: img.naturalWidth, height: img.naturalHeight });
    }
  }, []);

  const triggerTapRipple = useCallback((left: number, top: number): void => {
    const nextId = ++tapRippleSeqRef.current;
    setTapRipple({ id: nextId, left, top });
    if (tapRippleTimerRef.current !== undefined) {
      clearTimeout(tapRippleTimerRef.current);
    }
    tapRippleTimerRef.current = setTimeout(() => {
      setTapRipple((current) => (current?.id === nextId ? null : current));
      tapRippleTimerRef.current = undefined;
    }, TAP_RIPPLE_DURATION_MS);
  }, []);

  const getCoordsForClientPoint = useCallback(
    (clientX: number, clientY: number, options?: MapClientPointOptions): { x: number; y: number } | null => {
      const img = screenImgRef.current;
      if (!img) return null;
      const rect = img.getBoundingClientRect();
      const deviceWidth =
        (img.naturalWidth > 0 ? img.naturalWidth : 0)
        || naturalSize?.width
        || (screenshot?.width && screenshot.width > 0 ? screenshot.width : 0)
        || rect.width
        || 1080;
      const deviceHeight =
        (img.naturalHeight > 0 ? img.naturalHeight : 0)
        || naturalSize?.height
        || (screenshot?.height && screenshot.height > 0 ? screenshot.height : 0)
        || rect.height
        || 1920;
      return mapClientPointToDeviceCoords(clientX, clientY, rect, deviceWidth, deviceHeight, options);
    },
    [naturalSize?.width, naturalSize?.height, screenshot?.width, screenshot?.height],
  );

  const performTap = useCallback(
    async (clientX: number, clientY: number): Promise<void> => {
      if (!selectedDevice || selectedDevice.state !== "booted") return;
      const coords = getCoordsForClientPoint(clientX, clientY, { rejectOutside: true });
      if (!coords) return;
      const imgRect = screenImgRef.current?.getBoundingClientRect();
      if (imgRect) {
        triggerTapRipple(clientX - imgRect.left, clientY - imgRect.top);
      }
      setGestureLabel(`Tap (${coords.x}, ${coords.y})`);
      setBusyAction(true);
      setStatusMessage(null);
      try {
        await client.tap({
          id: selectedDevice.id,
          platform: selectedDevice.platform,
          x: coords.x,
          y: coords.y,
        });
      } catch (error) {
        setStatusMessage({ kind: "error", text: formatError(error) });
      } finally {
        setBusyAction(false);
      }
    },
    [selectedDevice, getCoordsForClientPoint, triggerTapRipple, client],
  );

  const performSwipe = useCallback(
    async (
      start: PointerOrigin,
      endClientX: number,
      endClientY: number,
      endTimeStamp: number,
    ): Promise<void> => {
      if (!selectedDevice || selectedDevice.state !== "booted") return;
      const from = getCoordsForClientPoint(start.clientX, start.clientY, { rejectOutside: true });
      const to = getCoordsForClientPoint(endClientX, endClientY, { rejectOutside: false });
      if (!from || !to) return;
      const durationMs = Math.max(80, Math.min(3000, Math.round(endTimeStamp - start.timeStamp) || 250));
      setGestureLabel(`Swipe (${from.x}, ${from.y}) → (${to.x}, ${to.y})`);
      setBusyAction(true);
      setStatusMessage(null);
      try {
        await client.swipe({
          id: selectedDevice.id,
          platform: selectedDevice.platform,
          x1: from.x,
          y1: from.y,
          x2: to.x,
          y2: to.y,
          durationMs,
        });
      } catch (error) {
        setStatusMessage({ kind: "error", text: formatError(error) });
      } finally {
        setBusyAction(false);
      }
    },
    [selectedDevice, getCoordsForClientPoint, client],
  );

  const handleScreenMouseDown = useCallback((event: React.MouseEvent<HTMLImageElement>): void => {
    suppressNextClickRef.current = false;
    pointerOriginRef.current = {
      clientX: event.clientX,
      clientY: event.clientY,
      timeStamp: event.timeStamp,
    };
  }, []);

  const handleScreenMouseUp = useCallback(
    (event: React.MouseEvent<HTMLImageElement>): void => {
      const origin = pointerOriginRef.current;
      pointerOriginRef.current = null;
      if (!origin) return;
      const dist = Math.hypot(event.clientX - origin.clientX, event.clientY - origin.clientY);
      suppressNextClickRef.current = true;
      if (dist >= DRAG_THRESHOLD_PX) {
        void performSwipe(origin, event.clientX, event.clientY, event.timeStamp);
      } else {
        void performTap(event.clientX, event.clientY);
      }
    },
    [performSwipe, performTap],
  );

  const handleScreenClick = useCallback(
    (event: React.MouseEvent<HTMLImageElement>): void => {
      if (suppressNextClickRef.current) {
        suppressNextClickRef.current = false;
        return;
      }
      void performTap(event.clientX, event.clientY);
    },
    [performTap],
  );

  const handleSendKey = useCallback(
    async (key: DeviceKeyCode): Promise<void> => {
      if (!selectedDevice) return;
      setBusyAction(true);
      setStatusMessage(null);
      try {
        await client.sendKey({
          id: selectedDevice.id,
          platform: selectedDevice.platform,
          key,
        });
      } catch (error) {
        setStatusMessage({ kind: "error", text: formatError(error) });
      } finally {
        setBusyAction(false);
      }
    },
    [selectedDevice, client],
  );

  const handleToggleAppearance = useCallback(async (): Promise<void> => {
    if (!selectedDevice) return;
    const nextDark = !darkAppearance;
    setBusyAction(true);
    setStatusMessage(null);
    try {
      await client.setAppearance({
        id: selectedDevice.id,
        platform: selectedDevice.platform,
        dark: nextDark,
      });
      setDarkAppearance(nextDark);
    } catch (error) {
      setStatusMessage({ kind: "error", text: formatError(error) });
    } finally {
      setBusyAction(false);
    }
  }, [selectedDevice, darkAppearance, client]);

  const handleBootOrShutdown = useCallback(async (): Promise<void> => {
    if (!selectedDevice) return;
    setBusyAction(true);
    setStatusMessage(null);
    try {
      if (selectedDevice.state === "booted") {
        if (!client.shutdownDevice) {
          throw new Error("Shutdown is not supported by this device bridge");
        }
        await client.shutdownDevice({
          id: selectedDevice.id,
          platform: selectedDevice.platform,
        });
      } else {
        await client.openDevice({
          id: selectedDevice.id,
          platform: selectedDevice.platform,
        });
      }
      await refreshDevices();
    } catch (error) {
      setStatusMessage({ kind: "error", text: formatError(error) });
    } finally {
      setBusyAction(false);
    }
  }, [selectedDevice, client, refreshDevices]);

  const handleSendText = useCallback(
    async (event: React.FormEvent): Promise<void> => {
      event.preventDefault();
      if (!selectedDevice || !textDraft) return;
      setBusyAction(true);
      setStatusMessage(null);
      try {
        await client.typeText({
          id: selectedDevice.id,
          platform: selectedDevice.platform,
          text: textDraft,
        });
        setTextDraft("");
      } catch (error) {
        setStatusMessage({ kind: "error", text: formatError(error) });
      } finally {
        setBusyAction(false);
      }
    },
    [selectedDevice, textDraft, client],
  );

  const handleInspectUiTree = useCallback(async (): Promise<void> => {
    if (!selectedDevice) return;
    setUiTreeOpen(true);
    setLoadingUiTree(true);
    setStatusMessage(null);
    try {
      const res = await client.getUiTree({
        id: selectedDevice.id,
        platform: selectedDevice.platform,
      });
      setUiTreeXml(res.xml);
    } catch (error) {
      setStatusMessage({ kind: "error", text: formatError(error) });
    } finally {
      setLoadingUiTree(false);
    }
  }, [selectedDevice, client]);

  const handleCopyUiTree = useCallback(async (): Promise<void> => {
    if (!uiTreeXml) return;
    try {
      await navigator.clipboard?.writeText(uiTreeXml);
      setCopiedXml(true);
      window.setTimeout(() => setCopiedXml(false), 1600);
    } catch {
      // Ignore clipboard write failures in restricted environments.
    }
  }, [uiTreeXml]);

  const handleWirelessSubmit = useCallback(
    async (event: React.FormEvent): Promise<void> => {
      event.preventDefault();
      const hostPort = wirelessHostPort.trim();
      const pairingCode = wirelessPairingCode.trim();
      if (!isValidHostPort(hostPort)) {
        setWirelessError(t.invalidEndpoint);
        return;
      }
      if (pairingCode && !/^\d{6}$/.test(pairingCode)) {
        setWirelessError(t.invalidPairingCode);
        return;
      }

      setWirelessBusy(true);
      setWirelessError(null);
      try {
        if (pairingCode) {
          if (!client.pairWirelessAdb) {
            throw new Error("Wireless ADB pairing is unavailable");
          }
          await client.pairWirelessAdb({ hostPort, pairingCode });
          setStatusMessage({ kind: "info", text: t.pairedNotice(hostPort) });
        } else {
          if (!client.connectWirelessAdb) {
            throw new Error("Wireless ADB connect is unavailable");
          }
          await client.connectWirelessAdb({ hostPort });
          setStatusMessage({ kind: "info", text: t.connectedNotice(hostPort) });
        }
        setWirelessOpen(false);
        setWirelessHostPort("");
        setWirelessPairingCode("");
        await refreshDevices();
      } catch (error) {
        setWirelessError(formatError(error));
      } finally {
        setWirelessBusy(false);
      }
    },
    [wirelessHostPort, wirelessPairingCode, client, refreshDevices, t],
  );

  const isBooted = selectedDevice?.state === "booted";
  const canShutdownOrBoot = Boolean(
    selectedDevice
      && (selectedDevice.state === "booted"
        ? Boolean(client.shutdownDevice)
        : selectedDevice.platform === "ios-simulator"),
  );

  return (
    <section className="device-panel" aria-label={t.title}>
      <header className="device-panel__header">
        <div className="device-panel__header-top">
          <div className="device-panel__heading">
            <span>{t.title}</span>
            <span className="device-panel__heading-count">{devices.length}</span>
          </div>
          <div className="device-panel__header-actions">
            <button
              type="button"
              className="device-panel__btn"
              disabled={loadingList}
              onClick={() => void refreshDevices()}
            >
              {loadingList ? t.refreshing : t.refresh}
            </button>
            <button
              type="button"
              className={`device-panel__btn${wirelessOpen ? " device-panel__btn--active" : ""}`}
              aria-expanded={wirelessOpen}
              onClick={() => {
                setWirelessOpen((open) => !open);
                setWirelessError(null);
              }}
            >
              {t.wirelessAdb}
            </button>

            {wirelessOpen ? (
              <form
                className="device-panel__popover"
                aria-label={t.wirelessTitle}
                onSubmit={(event) => void handleWirelessSubmit(event)}
              >
                <h3 className="device-panel__popover-title">{t.wirelessTitle}</h3>
                <label className="device-panel__field">
                  <span>{t.hostPortLabel}</span>
                  <input
                    type="text"
                    className="device-panel__input"
                    aria-label={t.hostPortLabel}
                    placeholder={t.hostPortPlaceholder}
                    value={wirelessHostPort}
                    onChange={(event) => setWirelessHostPort(event.target.value)}
                  />
                </label>
                <label className="device-panel__field">
                  <span>{t.pairingCodeLabel}</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    maxLength={6}
                    className="device-panel__input"
                    aria-label={t.pairingCodeLabel}
                    placeholder={t.pairingCodePlaceholder}
                    value={wirelessPairingCode}
                    onChange={(event) => setWirelessPairingCode(event.target.value)}
                  />
                </label>
                {wirelessError ? (
                  <p className="device-panel__popover-error" role="alert">
                    {wirelessError}
                  </p>
                ) : null}
                <div className="device-panel__popover-actions">
                  <button
                    type="button"
                    className="device-panel__btn"
                    onClick={() => setWirelessOpen(false)}
                  >
                    {t.cancel}
                  </button>
                  <button
                    type="submit"
                    className="device-panel__btn device-panel__btn--primary"
                    disabled={wirelessBusy}
                  >
                    {wirelessPairingCode.trim() ? t.pairBtn : t.connectBtn}
                  </button>
                </div>
              </form>
            ) : null}
          </div>
        </div>

        <div className="device-panel__device-list" role="listbox" aria-label={t.title}>
          {devices.length === 0 ? (
            <div className="device-panel__device-meta">{t.noDevices}</div>
          ) : (
            devices.map((device) => {
              const key = `${device.platform}:${device.id}`;
              const isSelected = selectedDevice?.id === device.id && selectedDevice?.platform === device.platform;
              return (
                <button
                  key={key}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  className={`device-panel__device-card${isSelected ? " device-panel__device-card--selected" : ""}`}
                  onClick={() => setSelectedKey(key)}
                >
                  <div className="device-panel__device-row">
                    <span className="device-panel__device-name">{device.name}</span>
                    <span className={`device-panel__state-pill device-panel__state-pill--${device.state}`}>
                      {t.stateLabel[device.state]}
                    </span>
                  </div>
                  <div className="device-panel__device-meta">
                    <span className={`device-panel__platform-badge device-panel__platform-badge--${device.platform}`}>
                      {t.platformLabel[device.platform]}
                    </span>
                    {device.osVersion ? <span>{device.platform === "ios-simulator" ? `iOS ${device.osVersion}` : `Android ${device.osVersion}`}</span> : null}
                    {device.model && device.model !== device.name ? <span>{device.model}</span> : null}
                  </div>
                </button>
              );
            })
          )}
        </div>
      </header>

      <div className={`device-panel__safety-bar${agentControlEnabled ? " device-panel__safety-bar--enabled" : ""}`}>
        <div className="device-panel__switch-row">
          <button
            type="button"
            role="switch"
            aria-checked={agentControlEnabled}
            aria-label={t.agentToggleLabel}
            className="device-panel__switch"
            onClick={() => void handleToggleAgentControl()}
          >
            <span className="device-panel__switch-thumb" aria-hidden="true" />
          </button>
          <span className="device-panel__switch-label">{t.agentToggleLabel}</span>
        </div>
        {agentControlEnabled ? (
          <span className="device-panel__safety-warning" role="status">
            <span aria-hidden="true">⚠</span>
            <span>{t.agentWarningBadge}</span>
          </span>
        ) : (
          <span className="device-panel__safety-off">{t.agentSafeBadge}</span>
        )}
      </div>

      {statusMessage ? (
        <div
          className={`device-panel__notice${statusMessage.kind === "error" ? " device-panel__notice--error" : ""}`}
          role={statusMessage.kind === "error" ? "alert" : "status"}
        >
          <span>{statusMessage.text}</span>
          <button
            type="button"
            className="device-panel__btn"
            onClick={() => setStatusMessage(null)}
          >
            {t.close}
          </button>
        </div>
      ) : null}

      <div className="device-panel__workspace">
        <div className="device-panel__stage-col">
          <div className="device-panel__mirror-stage">
            {!selectedDevice ? (
              <div className="device-panel__empty">{t.noDevices}</div>
            ) : !isBooted ? (
              <div className="device-panel__empty">
                <p>{t.deviceNotBooted}</p>
                {canShutdownOrBoot ? (
                  <button
                    type="button"
                    className="device-panel__btn device-panel__btn--primary"
                    disabled={busyAction}
                    onClick={() => void handleBootOrShutdown()}
                  >
                    {t.boot}
                  </button>
                ) : null}
              </div>
            ) : screenshot ? (
              <div className="device-panel__screen-wrap">
                <img
                  ref={screenImgRef}
                  className="device-panel__screen-img"
                  src={screenshotToSrc(screenshot)}
                  alt={t.screenAlt(selectedDevice.name)}
                  draggable={false}
                  onLoad={handleScreenImageLoad}
                  onMouseDown={handleScreenMouseDown}
                  onMouseUp={handleScreenMouseUp}
                  onClick={handleScreenClick}
                />
                {resolvedDeviceDimensions ? (
                  <span
                    className="device-panel__resolution-badge"
                    data-testid="device-resolution-badge"
                  >
                    {resolvedDeviceDimensions.width} × {resolvedDeviceDimensions.height} px
                  </span>
                ) : null}
                {tapRipple ? (
                  <span
                    key={tapRipple.id}
                    className="device-panel__tap-ripple"
                    data-testid="device-tap-ripple"
                    aria-hidden="true"
                    style={{ left: `${tapRipple.left}px`, top: `${tapRipple.top}px` }}
                  />
                ) : null}
                {gestureLabel ? (
                  <span className="device-panel__gesture-badge">{gestureLabel}</span>
                ) : null}
              </div>
            ) : (
              <div className="device-panel__empty">
                <p>{loadingScreenshot ? t.capturing : t.captureScreen}</p>
                <button
                  type="button"
                  className="device-panel__btn"
                  disabled={loadingScreenshot}
                  onClick={() =>
                    void captureScreenshot({ id: selectedDevice.id, platform: selectedDevice.platform })
                  }
                >
                  {t.captureScreen}
                </button>
              </div>
            )}
          </div>

          <div className="device-panel__toolbar" role="toolbar" aria-label={t.title}>
            <div className="device-panel__toolbar-row">
              <button
                type="button"
                className="device-panel__btn"
                disabled={!selectedDevice || !isBooted || busyAction}
                onClick={() => void handleSendKey("HOME")}
              >
                {t.home}
              </button>
              <button
                type="button"
                className="device-panel__btn"
                disabled={!selectedDevice || !isBooted || busyAction}
                onClick={() => void handleSendKey("BACK")}
              >
                {t.back}
              </button>
              <button
                type="button"
                className="device-panel__btn"
                disabled={!selectedDevice || !isBooted || busyAction}
                onClick={() => void handleSendKey("APP_SWITCH")}
              >
                {t.recents}
              </button>
              <button
                type="button"
                className={`device-panel__btn${darkAppearance ? " device-panel__btn--active" : ""}`}
                aria-pressed={darkAppearance}
                disabled={!selectedDevice || !isBooted || busyAction}
                onClick={() => void handleToggleAppearance()}
              >
                {darkAppearance ? t.lightMode : t.darkMode}
              </button>
              <button
                type="button"
                className={`device-panel__btn${isBooted ? " device-panel__btn--danger" : " device-panel__btn--primary"}`}
                disabled={!canShutdownOrBoot || busyAction}
                onClick={() => void handleBootOrShutdown()}
              >
                {isBooted ? t.shutdown : t.boot}
              </button>
              <button
                type="button"
                className="device-panel__btn"
                disabled={!selectedDevice || !isBooted || loadingScreenshot}
                onClick={() =>
                  selectedDevice
                    && void captureScreenshot({ id: selectedDevice.id, platform: selectedDevice.platform })
                }
              >
                {loadingScreenshot ? t.capturing : t.captureScreen}
              </button>
              <button
                type="button"
                className={`device-panel__btn${uiTreeOpen ? " device-panel__btn--active" : ""}`}
                aria-expanded={uiTreeOpen}
                disabled={!selectedDevice || !isBooted || loadingUiTree}
                onClick={() => void handleInspectUiTree()}
              >
                {t.inspectUiTree}
              </button>
            </div>

            <div className="device-panel__toolbar-row">
              <form
                className="device-panel__text-form"
                onSubmit={(event) => void handleSendText(event)}
              >
                <input
                  type="text"
                  className="device-panel__input"
                  aria-label={t.textInputLabel}
                  placeholder={t.textPlaceholder}
                  value={textDraft}
                  disabled={!selectedDevice || !isBooted || busyAction}
                  onChange={(event) => setTextDraft(event.target.value)}
                />
                <button
                  type="submit"
                  className="device-panel__btn device-panel__btn--primary"
                  disabled={!selectedDevice || !isBooted || busyAction || !textDraft}
                >
                  {t.sendText}
                </button>
              </form>
            </div>
          </div>
        </div>

        {uiTreeOpen ? (
          <aside className="device-panel__tree-drawer" aria-label={t.uiTreeTitle}>
            <div className="device-panel__tree-header">
              <span>{t.uiTreeTitle}</span>
              <div className="device-panel__tree-actions">
                <button
                  type="button"
                  className="device-panel__btn"
                  disabled={!uiTreeXml}
                  onClick={() => void handleCopyUiTree()}
                >
                  {copiedXml ? t.copiedXml : t.copyXml}
                </button>
                <button
                  type="button"
                  className="device-panel__btn"
                  onClick={() => setUiTreeOpen(false)}
                >
                  {t.close}
                </button>
              </div>
            </div>
            <pre className="device-panel__tree-xml">
              {loadingUiTree ? t.refreshing : (uiTreeXml ?? t.noUiTree)}
            </pre>
          </aside>
        ) : null}
      </div>
    </section>
  );
}
