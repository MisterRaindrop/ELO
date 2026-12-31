import type { Language } from "./contracts";
import type {
  MarkdownAssetRequest, MarkdownAssetResult, MarkdownDocumentChangedEvent, MarkdownDocumentRequest,
  MarkdownDocumentResult, MarkdownSaveRequest, MarkdownSaveResult, MarkdownWatchResult,
} from "./surface-workbench";

export interface MarkdownPopoutTransfer {
  draft: string;
  diskVersion: string;
  dirty: boolean;
  mode: "live" | "source";
  outlineVisible: boolean;
  topSourceLine: number;
  scrollTop: number;
  viewportWidth?: number;
  cursor: { anchor: number; head: number };
}

export interface MarkdownDropPoint {
  screenX: number;
  screenY: number;
  grabOffsetX: number;
  grabOffsetY: number;
}

export interface MarkdownPopoutOwner extends MarkdownDocumentRequest {
  ownerScopeKey: string;
  ownerTabId: string;
  workspaceRoot?: string;
}

export interface MarkdownPopoutOpen extends MarkdownPopoutOwner {
  language: Language;
  colorScheme: "light" | "dark";
  transfer: MarkdownPopoutTransfer;
  drop?: MarkdownDropPoint;
}

export interface MarkdownAppearance {
  theme: "light" | "dark";
  skin?: string;
  palette: Record<string, string>;
}

export interface MarkdownPopoutState extends MarkdownDocumentRequest {
  windowId: string;
  hostName: string;
  platform: string;
  language: Language;
  appearance: MarkdownAppearance;
  transfer: MarkdownPopoutTransfer;
}

export interface MarkdownRestore extends MarkdownPopoutOwner {
  type: "markdown-popout-restore";
  windowId: string;
  requestId: string;
  transfer: MarkdownPopoutTransfer;
}
export interface MarkdownRestoreReceipt {
  windowId: string;
  requestId: string;
  restored: boolean;
}
export interface MarkdownCancel {
  type: "markdown-popout-cancel";
  windowId: string;
  requestId: string;
}
export type MarkdownWindowChange = MarkdownPopoutOwner & { type: "markdown-popout-changed"; windowId: string } &
  ({ open: true } | { open: false; reason: "return" | "closed" });

export type MarkdownPopoutEvent =
  | MarkdownDocumentChangedEvent
  | MarkdownCancel
  | { type: "appearance"; appearance: MarkdownAppearance }
  | { type: "close-request"; requestId: string }
  | { type: "target-line"; line: number };

export interface MarkdownPopoutBridge {
  getState(): Promise<MarkdownPopoutState>;
  ready(receipt: { restored: boolean }): Promise<boolean>;
  returnToSidebar(request: { transfer: MarkdownPopoutTransfer }): Promise<boolean>;
  readDocument(): Promise<MarkdownDocumentResult>;
  saveDocument(request: Omit<MarkdownSaveRequest, "hostId" | "filePath">): Promise<MarkdownSaveResult>;
  readAsset(request: Pick<MarkdownAssetRequest, "src" | "allowRemote">): Promise<MarkdownAssetResult>;
  watchStart(): Promise<MarkdownWatchResult>;
  watchStop(): Promise<void>;
  openExternal(url: string): Promise<void>;
  confirmClose(request: { requestId: string; close: boolean }): Promise<void>;
  onEvent(listener: (event: MarkdownPopoutEvent) => void): () => void;
}

// Deliberately outside surfaceWorkbenchInvokeChannels. Only the isolated preload
// and the corresponding sender-bound handlers use these names.
export const markdownPopoutChannels = {
  getState: "moshi-md-window:state",
  ready: "moshi-md-window:ready",
  returnToSidebar: "moshi-md-window:return",
  readDocument: "moshi-md-window:read",
  saveDocument: "moshi-md-window:save",
  readAsset: "moshi-md-window:asset",
  watchStart: "moshi-md-window:watch",
  watchStop: "moshi-md-window:unwatch",
  openExternal: "moshi-md-window:external",
  confirmClose: "moshi-md-window:close",
  event: "moshi-md-window:event",
} as const;

export function checkedTransfer(value: MarkdownPopoutTransfer): MarkdownPopoutTransfer {
  const { draft, diskVersion, dirty, mode, outlineVisible, topSourceLine, scrollTop, viewportWidth, cursor } = value;
  if (typeof draft !== "string" || typeof diskVersion !== "string" || typeof dirty !== "boolean" ||
      (mode !== "live" && mode !== "source") || typeof outlineVisible !== "boolean" ||
      !Number.isSafeInteger(topSourceLine) || topSourceLine < 1 || !Number.isFinite(scrollTop) || scrollTop < 0 ||
      (viewportWidth !== undefined && (!Number.isFinite(viewportWidth) || viewportWidth < 0)) ||
      !cursor || ![cursor.anchor, cursor.head].every(n => Number.isSafeInteger(n) && n >= 0 && n <= draft.length)) {
    throw new Error("Invalid Markdown transfer");
  }
  return { draft, diskVersion, dirty, mode, outlineVisible, topSourceLine, scrollTop, viewportWidth,
    cursor: { anchor: cursor.anchor, head: cursor.head } };
}
