import { useCallback, useEffect, useRef, useState } from "react";
import {
  ATTACHMENT_MAX_ITEMS,
  attachmentChannels,
  classifyAttachment,
  isImageMimeType,
  isNativeModelImageMimeType,
  type AttachmentProgressEvent,
  type CancelAttachmentInput,
  type CancelAttachmentResult,
  type ChatAttachmentPayload,
  type ComposerAttachment,
  type InlineAttachmentImage,
  type InspectAttachmentsInput,
  type InspectedLocalAttachment,
  type OpenLocalAttachmentInput,
  type OpenLocalAttachmentResult,
  type PickAttachmentsInput,
  type PickAttachmentsResult,
  type ReadAttachmentPreviewInput,
  type ReadAttachmentPreviewResult,
  type ReadClipboardAttachmentsResult,
  type StageAttachmentInput,
  type StageAttachmentResult,
} from "../../../shared/attachments";
import type { ClipboardImageData, Language } from "../../../shared/contracts";
import type { ChatImage } from "../../../shared/structured-chat";

const MAX_MEMORY_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_THUMBNAIL_DATA_URL_CHARS = 64 * 1024;

export interface AttachmentClientApi {
  pick(input: PickAttachmentsInput): Promise<PickAttachmentsResult | null>;
  inspect(input: InspectAttachmentsInput): Promise<InspectedLocalAttachment[] | null>;
  readClipboard(): Promise<ReadClipboardAttachmentsResult | null>;
  stage(input: StageAttachmentInput): Promise<StageAttachmentResult | null>;
  cancel(input: CancelAttachmentInput): Promise<CancelAttachmentResult>;
  readPreview(input: ReadAttachmentPreviewInput): Promise<ReadAttachmentPreviewResult | null>;
  openLocal(input: OpenLocalAttachmentInput): Promise<OpenLocalAttachmentResult>;
  onProgress(listener: (event: AttachmentProgressEvent) => void): () => void;
  getPathForFile(file: File): string | undefined;
}

function getMoshiBridge() {
  return typeof window !== "undefined" ? window.moshi : undefined;
}

export function cleanAttachmentError(reason: unknown): string {
  const raw = reason instanceof Error ? reason.message : String(reason);
  return raw.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "");
}

export function getPathForDroppedFile(file: File): string | undefined {
  try {
    const bridge = getMoshiBridge();
    if (typeof bridge?.getPathForFile === "function") {
      const resolved = bridge.getPathForFile(file);
      if (typeof resolved === "string" && resolved.trim().length > 0) return resolved.trim();
    }
  } catch {
    // Fallback below.
  }
  const legacyPath = (file as File & { path?: unknown }).path;
  if (typeof legacyPath === "string" && legacyPath.trim().length > 0) {
    return legacyPath.trim();
  }
  return undefined;
}

export const defaultAttachmentClient: AttachmentClientApi = {
  async pick(input) {
    const bridge = getMoshiBridge();
    if (typeof bridge?.invoke !== "function") return null;
    const result = await bridge.invoke<PickAttachmentsResult | undefined>(attachmentChannels.pick, input);
    if (!result || typeof result !== "object" || !Array.isArray(result.items)) return null;
    return result;
  },
  async inspect(input) {
    const bridge = getMoshiBridge();
    if (typeof bridge?.invoke !== "function") return null;
    const result = await bridge.invoke<InspectedLocalAttachment[] | undefined>(attachmentChannels.inspect, input);
    return Array.isArray(result) ? result : null;
  },
  async readClipboard() {
    const bridge = getMoshiBridge();
    if (typeof bridge?.invoke !== "function") return null;
    const result = await bridge.invoke<ReadClipboardAttachmentsResult | null | undefined>(attachmentChannels.readClipboard);
    if (!result || typeof result !== "object") return null;
    return result;
  },
  async stage(input) {
    const bridge = getMoshiBridge();
    if (typeof bridge?.invoke !== "function") return null;
    const result = await bridge.invoke<StageAttachmentResult | undefined>(attachmentChannels.stage, input);
    if (!result || typeof result !== "object" || typeof result.stagedPath !== "string") return null;
    return result;
  },
  async cancel(input) {
    const bridge = getMoshiBridge();
    if (typeof bridge?.invoke !== "function") return { cancelled: false };
    try {
      const result = await bridge.invoke<CancelAttachmentResult | undefined>(attachmentChannels.cancel, input);
      return result && typeof result.cancelled === "boolean" ? result : { cancelled: false };
    } catch {
      return { cancelled: false };
    }
  },
  async readPreview(input) {
    const bridge = getMoshiBridge();
    if (typeof bridge?.invoke !== "function") return null;
    try {
      const result = await bridge.invoke<ReadAttachmentPreviewResult | undefined>(attachmentChannels.readPreview, input);
      return result && typeof result === "object" ? result : null;
    } catch {
      return null;
    }
  },
  async openLocal(input) {
    const bridge = getMoshiBridge();
    if (typeof bridge?.invoke !== "function") return { ok: false };
    try {
      const result = await bridge.invoke<OpenLocalAttachmentResult | undefined>(attachmentChannels.openLocal, input);
      return result && typeof result.ok === "boolean" ? result : { ok: false };
    } catch {
      return { ok: false };
    }
  },
  onProgress(listener) {
    const bridge = getMoshiBridge();
    if (typeof bridge?.onAttachmentProgress !== "function") return () => undefined;
    return bridge.onAttachmentProgress(listener);
  },
  getPathForFile: getPathForDroppedFile,
};

export function base64ToBlobUrl(data: string, mimeType: string): string {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return URL.createObjectURL(new Blob([bytes], { type: mimeType }));
}

export function dataUrlToChatImage(dataUrl: string, name: string): ChatImage | null {
  const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/u.exec(dataUrl.trim());
  if (!match) return null;
  const mimeType = match[1]!.toLowerCase();
  const data = match[2]!.replace(/\s+/gu, "");
  if (!data) return null;
  return { name, mimeType, data };
}

export function fileToInlineImage(file: File): Promise<InlineAttachmentImage> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read image"));
    reader.onload = () => {
      const url = String(reader.result ?? "");
      const comma = url.indexOf(",");
      resolve({
        name: file.name || "image.png",
        mimeType: file.type || "image/png",
        data: comma >= 0 ? url.slice(comma + 1) : url,
      });
    };
    reader.readAsDataURL(file);
  });
}

export interface VideoPosterResult {
  thumbnailDataUrl?: string;
  durationMs?: number;
  width?: number;
  height?: number;
}

/**
 * Extracts a lightweight poster frame (<= 160px) and duration from a dropped video File
 * using an offscreen `<video>` and `<canvas>`, with timeout and safe fallback so UI never blocks.
 */
export function extractVideoPosterAndDuration(file: File, timeoutMs = 4_500): Promise<VideoPosterResult> {
  if (
    typeof document === "undefined"
    || typeof URL === "undefined"
    || typeof URL.createObjectURL !== "function"
  ) {
    return Promise.resolve({});
  }
  return new Promise((resolve) => {
    let settled = false;
    let objectUrl: string | undefined;
    let video: HTMLVideoElement | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (result: VideoPosterResult): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (video) {
        video.onloadedmetadata = null;
        video.onloadeddata = null;
        video.onseeked = null;
        video.onerror = null;
        try {
          video.pause();
          video.removeAttribute("src");
          video.load();
        } catch {
          // Ignore cleanup errors in synthetic DOMs.
        }
      }
      if (objectUrl) {
        try {
          URL.revokeObjectURL(objectUrl);
        } catch {
          // Ignore.
        }
      }
      resolve(result);
    };

    try {
      objectUrl = URL.createObjectURL(file);
      video = document.createElement("video");
      video.muted = true;
      video.playsInline = true;
      video.preload = "metadata";

      let durationMs: number | undefined;
      let width: number | undefined;
      let height: number | undefined;

      const captureFrame = (): void => {
        if (!video) return finish({ durationMs, width, height });
        try {
          const vw = video.videoWidth || 0;
          const vh = video.videoHeight || 0;
          if (vw > 0 && vh > 0) {
            width = vw;
            height = vh;
            const maxDim = 160;
            const scale = Math.min(1, maxDim / Math.max(vw, vh));
            const canvas = document.createElement("canvas");
            canvas.width = Math.max(1, Math.round(vw * scale));
            canvas.height = Math.max(1, Math.round(vh * scale));
            const ctx = canvas.getContext("2d");
            if (ctx) {
              ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
              const dataUrl = canvas.toDataURL("image/jpeg", 0.72);
              if (dataUrl && dataUrl.startsWith("data:image/") && dataUrl.length <= MAX_THUMBNAIL_DATA_URL_CHARS) {
                finish({ thumbnailDataUrl: dataUrl, durationMs, width, height });
                return;
              }
            }
          }
        } catch {
          // Canvas or codec unavailable; return whatever metadata was read.
        }
        finish({ durationMs, width, height });
      };

      timer = setTimeout(() => finish({ durationMs, width, height }), timeoutMs);

      video.onerror = () => finish({ durationMs, width, height });
      video.onloadedmetadata = () => {
        if (!video) return;
        if (Number.isFinite(video.duration) && video.duration > 0) {
          durationMs = Math.round(video.duration * 1000);
        }
        if (video.videoWidth > 0) width = video.videoWidth;
        if (video.videoHeight > 0) height = video.videoHeight;
        const seekTarget = Number.isFinite(video.duration) && video.duration > 0.3
          ? Math.min(0.25, video.duration * 0.1)
          : 0;
        if (seekTarget > 0) {
          try {
            video.currentTime = seekTarget;
            return;
          } catch {
            // Fall through to loadeddata.
          }
        }
        if (video.readyState >= 2) captureFrame();
      };
      video.onseeked = captureFrame;
      video.onloadeddata = () => {
        if (video && (video.currentTime > 0 || !Number.isFinite(video.duration) || video.duration <= 0.3)) {
          captureFrame();
        }
      };
      video.src = objectUrl;
    } catch {
      finish({});
    }
  });
}

/**
 * Generates a compact resized thumbnail data URL (<= 160px, <= 64 KB) for sent message bubbles.
 */
export function makeSmallThumbnailDataUrl(source: Blob | string, maxDimension = 160): Promise<string | undefined> {
  if (typeof source === "string" && source.startsWith("data:image/") && source.length <= 24_000) {
    return Promise.resolve(source);
  }
  if (typeof document === "undefined" || typeof Image === "undefined") {
    return Promise.resolve(
      typeof source === "string" && source.startsWith("data:image/") && source.length <= MAX_THUMBNAIL_DATA_URL_CHARS
        ? source
        : undefined,
    );
  }
  return new Promise((resolve) => {
    let createdUrl: string | undefined;
    let settled = false;
    const finish = (value: string | undefined): void => {
      if (settled) return;
      settled = true;
      if (createdUrl) {
        try {
          URL.revokeObjectURL(createdUrl);
        } catch {
          // Ignore.
        }
      }
      resolve(value);
    };

    const timer = setTimeout(() => finish(undefined), 2_500);
    const done = (value: string | undefined): void => {
      clearTimeout(timer);
      finish(value);
    };

    try {
      const url = typeof source === "string" ? source : (createdUrl = URL.createObjectURL(source));
      const img = new Image();
      img.onload = () => {
        try {
          const w = img.naturalWidth || img.width;
          const h = img.naturalHeight || img.height;
          if (!w || !h) {
            done(undefined);
            return;
          }
          const scale = Math.min(1, maxDimension / Math.max(w, h));
          const canvas = document.createElement("canvas");
          canvas.width = Math.max(1, Math.round(w * scale));
          canvas.height = Math.max(1, Math.round(h * scale));
          const ctx = canvas.getContext("2d");
          if (!ctx) {
            done(undefined);
            return;
          }
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          let out = canvas.toDataURL("image/jpeg", 0.72);
          if (!out || out.length > MAX_THUMBNAIL_DATA_URL_CHARS) {
            out = canvas.toDataURL("image/jpeg", 0.5);
          }
          done(out && out.startsWith("data:image/") && out.length <= MAX_THUMBNAIL_DATA_URL_CHARS ? out : undefined);
        } catch {
          done(undefined);
        }
      };
      img.onerror = () => done(undefined);
      img.src = url;
    } catch {
      done(undefined);
    }
  });
}

export function revokeOwnedAttachmentPreview(item: Pick<ComposerAttachment, "previewUrl" | "ownsPreviewUrl">): void {
  if (item.ownsPreviewUrl && item.previewUrl?.startsWith("blob:")) {
    try {
      URL.revokeObjectURL(item.previewUrl);
    } catch {
      // Ignore cleanup errors.
    }
  }
}

export function needsAsyncOutgoingThumbnails(items: readonly ComposerAttachment[]): boolean {
  return items.some(
    (item) =>
      item.status === "ready"
      && Boolean(item.stagedPath)
      && item.kind === "image"
      && Boolean(item.previewUrl)
      && !item.previewUrl!.startsWith("data:image/"),
  );
}

function sanitizeSampleEntries(entries?: readonly string[]): string[] | undefined {
  if (!entries?.length) return undefined;
  const cleaned = entries
    .filter((entry) => typeof entry === "string" && entry.length > 0 && entry.length <= 4096 && !/[\0\r\n]|<\/?elo_attachments>/iu.test(entry))
    .slice(0, 16);
  return cleaned.length > 0 ? cleaned : undefined;
}

export function buildOutgoingAttachmentsSync(
  items: readonly ComposerAttachment[],
): { images: ChatImage[]; attachments: ChatAttachmentPayload[] } {
  const images: ChatImage[] = [];
  const attachments: ChatAttachmentPayload[] = [];
  for (const item of items) {
    if (item.status !== "ready") continue;
    if (item.kind === "image") {
      const inline = item.inlineImage ?? item.memoryImage;
      if (inline) {
        images.push({ name: inline.name || item.name, mimeType: inline.mimeType, data: inline.data });
      }
    }
    if (item.stagedPath) {
      const thumbnailDataUrl = item.previewUrl?.startsWith("data:image/") && item.previewUrl.length <= MAX_THUMBNAIL_DATA_URL_CHARS
        ? item.previewUrl
        : undefined;
      const sampleEntries = sanitizeSampleEntries(item.sampleEntries);
      attachments.push({
        id: item.id,
        kind: item.kind,
        category: item.category,
        name: item.name,
        ...(item.mimeType ? { mimeType: item.mimeType } : {}),
        sizeBytes: item.sizeBytes,
        ...(item.entryCount !== undefined ? { entryCount: item.entryCount } : {}),
        ...(sampleEntries ? { sampleEntries } : {}),
        ...(item.durationMs ? { durationMs: item.durationMs } : {}),
        hostPath: item.stagedPath,
        ...(thumbnailDataUrl ? { thumbnailDataUrl } : {}),
      });
    }
  }
  return { images, attachments };
}

export async function buildOutgoingAttachments(
  items: readonly ComposerAttachment[],
): Promise<{ images: ChatImage[]; attachments: ChatAttachmentPayload[] }> {
  if (!needsAsyncOutgoingThumbnails(items)) {
    return buildOutgoingAttachmentsSync(items);
  }
  const images: ChatImage[] = [];
  const attachments: ChatAttachmentPayload[] = [];
  for (const item of items) {
    if (item.status !== "ready") continue;
    if (item.kind === "image") {
      const inline = item.inlineImage ?? item.memoryImage;
      if (inline) {
        images.push({ name: inline.name || item.name, mimeType: inline.mimeType, data: inline.data });
      }
    }
    if (item.stagedPath) {
      let thumbnailDataUrl: string | undefined;
      if (item.previewUrl?.startsWith("data:image/") && item.previewUrl.length <= MAX_THUMBNAIL_DATA_URL_CHARS) {
        thumbnailDataUrl = item.previewUrl;
      } else if (item.kind === "image" && item.previewUrl) {
        thumbnailDataUrl = await makeSmallThumbnailDataUrl(item.previewUrl, 160);
      }
      const sampleEntries = sanitizeSampleEntries(item.sampleEntries);
      attachments.push({
        id: item.id,
        kind: item.kind,
        category: item.category,
        name: item.name,
        ...(item.mimeType ? { mimeType: item.mimeType } : {}),
        sizeBytes: item.sizeBytes,
        ...(item.entryCount !== undefined ? { entryCount: item.entryCount } : {}),
        ...(sampleEntries ? { sampleEntries } : {}),
        ...(item.durationMs ? { durationMs: item.durationMs } : {}),
        hostPath: item.stagedPath,
        ...(thumbnailDataUrl ? { thumbnailDataUrl } : {}),
      });
    }
  }
  return { images, attachments };
}

let nextAttachmentUid = 0;
function makeAttachmentId(): string {
  nextAttachmentUid += 1;
  return `att-${Date.now().toString(36)}-${nextAttachmentUid}`;
}

let nextJobUid = 0;
function makeJobId(itemId: string): string {
  nextJobUid += 1;
  return `job-${itemId}-${nextJobUid}`;
}

const attachmentCopy = {
  "zh-CN": {
    tooMany: (max: number) => `一次最多添加 ${max} 个附件`,
    tooManyImages: (max: number) => `一次最多 ${max} 张图片`,
    imageTooLarge: "图片超过 20 MB",
    cloudImagesOnly: "云端模式仅支持添加图片，暂不支持文件、文件夹或视频。",
    noClipboardImage: "剪贴板中没有可用的图片",
    noLocalPath: "无法读取该文件的本地路径",
    uploadFailed: "部分附件上传失败，请重试或移除后再发送。",
  },
  en: {
    tooMany: (max: number) => `At most ${max} attachments at a time`,
    tooManyImages: (max: number) => `At most ${max} images at a time`,
    imageTooLarge: "The image is over 20 MB",
    cloudImagesOnly: "Cloud mode only supports image attachments. Files, folders, and videos are not supported.",
    noClipboardImage: "No image found on the clipboard",
    noLocalPath: "Could not resolve local path for this file",
    uploadFailed: "Some attachments failed to upload. Retry or remove them before sending.",
  },
} as const;

export function cloudAttachmentRestrictionError(
  cloudTarget: "Codex" | "AGY" | undefined,
  items: readonly ComposerAttachment[],
  language: Language,
): string | undefined {
  if (!cloudTarget) return undefined;
  if (items.some((item) => item.kind !== "image")) {
    return attachmentCopy[language === "en" ? "en" : "zh-CN"].cloudImagesOnly;
  }
  return undefined;
}

export interface UseComposerAttachmentsOptions {
  hostId?: string;
  cloudTarget?: "Codex" | "AGY";
  disabled?: boolean;
  language: Language;
  /** Optional controlled state (e.g. from NewSessionDraftStore or ChatDraft). */
  items?: readonly ComposerAttachment[];
  onItemsChange?: (updater: ComposerAttachment[] | ((prev: ComposerAttachment[]) => ComposerAttachment[])) => void;
  /** Count of externally managed images (e.g. legacy draft.images) sharing the 30-item cap. */
  externalCount?: number;
  /** Optional fallback clipboard image reader when `attachment:read-clipboard` is unavailable. */
  onReadClipboardImage?: () => Promise<ClipboardImageData | null>;
  onError?: (message: string) => void;
  maxItems?: number;
  client?: Partial<AttachmentClientApi>;
}

export interface UseComposerAttachmentsResult {
  attachments: readonly ComposerAttachment[];
  hasUploading: boolean;
  hasErrors: boolean;
  /** Opens native OS file picker. Returns false if native bridge is unavailable (caller can use `<input type="file">`). */
  pickFiles(): Promise<boolean>;
  /** Opens native OS folder picker. Returns false if native bridge is unavailable. */
  pickFolders(): Promise<boolean>;
  /** Adds dropped/selected File objects (uses native path + inspect when available, falls back to memory images). */
  addDroppedFiles(files: readonly File[]): Promise<boolean>;
  /** Handles paste events (Finder Cmd+C files/folders, WeChat/TIFF images, normal screenshots). Returns true if handled. */
  pasteFromClipboard(clipboardData: DataTransfer | null, preventDefault: () => void): boolean;
  /** Adds an in-memory image directly (e.g. window snapshot or browser capture). */
  addMemoryImage(image: InlineAttachmentImage, previewUrl?: string): boolean;
  removeAttachment(id: string): void;
  cancelAttachment(id: string): void;
  retryAttachment(id: string): void;
  clearAttachments(): void;
  /** Waits for any in-flight inspect/paste/stage promises and checks readiness. */
  waitForPendingUploads(): Promise<{ ok: boolean; items: ComposerAttachment[]; error?: string }>;
  /** Returns true when inspect/paste/stage tasks are currently in flight. */
  hasPendingTasks(): boolean;
  /** Resolves a playable blob URL for a dropped local video File when still in memory. */
  getLocalFile(id: string): File | undefined;
}

export function useComposerAttachments({
  hostId,
  cloudTarget,
  disabled = false,
  language,
  items: controlledItems,
  onItemsChange,
  externalCount = 0,
  onReadClipboardImage,
  onError,
  maxItems = ATTACHMENT_MAX_ITEMS,
  client: clientOverrides,
}: UseComposerAttachmentsOptions): UseComposerAttachmentsResult {
  const t = attachmentCopy[language === "en" ? "en" : "zh-CN"];
  const [uncontrolledItems, setUncontrolledItems] = useState<ComposerAttachment[]>([]);
  const isControlled = controlledItems !== undefined && onItemsChange !== undefined;
  const items = isControlled ? controlledItems : uncontrolledItems;

  const clientRef = useRef<AttachmentClientApi>({ ...defaultAttachmentClient, ...clientOverrides });
  clientRef.current = { ...defaultAttachmentClient, ...clientOverrides };
  const hasStageOverrideRef = useRef(Boolean(clientOverrides?.stage));
  hasStageOverrideRef.current = Boolean(clientOverrides?.stage);
  const hasReadClipboardOverrideRef = useRef(Boolean(clientOverrides?.readClipboard));
  hasReadClipboardOverrideRef.current = Boolean(clientOverrides?.readClipboard);
  const canStage = useCallback((): boolean => hasStageOverrideRef.current || typeof getMoshiBridge()?.invoke === "function", []);
  const canReadNativeClipboard = useCallback(
    (): boolean => hasReadClipboardOverrideRef.current || typeof getMoshiBridge()?.invoke === "function",
    [],
  );

  const itemsRef = useRef<readonly ComposerAttachment[]>(items);
  itemsRef.current = items;

  const optionsRef = useRef({ hostId, cloudTarget, disabled, externalCount, maxItems, onError, onReadClipboardImage, t });
  optionsRef.current = { hostId, cloudTarget, disabled, externalCount, maxItems, onError, onReadClipboardImage, t };

  const mountedRef = useRef(true);
  const generationRef = useRef(0);
  const activeJobsRef = useRef(new Map<string, { jobId: string; hostId: string; token: number }>());
  const jobTokenRef = useRef(0);
  const pendingTasksRef = useRef(new Set<Promise<unknown>>());
  // Keep hasPendingTasks() synchronous for Enter, and refresh the Send button during inspection.
  const [, setPending] = useState(false);
  const localFilesRef = useRef(new Map<string, File>());

  const setItems = useCallback((updater: ComposerAttachment[] | ((prev: ComposerAttachment[]) => ComposerAttachment[])): void => {
    const prev = [...itemsRef.current];
    const next = typeof updater === "function" ? updater(prev) : updater;
    itemsRef.current = next;
    if (isControlled) {
      onItemsChange!(next);
    } else {
      setUncontrolledItems(next);
    }
  }, [isControlled, onItemsChange]);

  const patchItem = useCallback((id: string, patch: Partial<ComposerAttachment> | ((item: ComposerAttachment) => ComposerAttachment)): void => {
    setItems((prev) => {
      let changed = false;
      const next = prev.map((item) => {
        if (item.id !== id) return item;
        changed = true;
        return typeof patch === "function" ? patch(item) : { ...item, ...patch };
      });
      return changed ? next : prev;
    });
  }, [setItems]);

  const trackTask = useCallback(<T,>(promise: Promise<T>): Promise<T> => {
    const tracked = promise.finally(() => {
      pendingTasksRef.current.delete(tracked);
      if (!pendingTasksRef.current.size && mountedRef.current) setPending(false);
    });
    if (!pendingTasksRef.current.size) setPending(true);
    pendingTasksRef.current.add(tracked);
    return tracked;
  }, []);

  const reportError = useCallback((message: string): void => {
    optionsRef.current.onError?.(message);
  }, []);

  const cancelJobForItem = useCallback((itemId: string): void => {
    const active = activeJobsRef.current.get(itemId);
    if (!active) return;
    activeJobsRef.current.delete(itemId);
    void clientRef.current.cancel({ jobId: active.jobId });
  }, []);

  const stageItem = useCallback((item: ComposerAttachment, targetHostId: string): Promise<void> => {
    if (!targetHostId || optionsRef.current.cloudTarget) return Promise.resolve();
    if (!item.localPath && !item.memoryImage) return Promise.resolve();
    if (!canStage()) {
      patchItem(item.id, (current) => ({
        ...current,
        hostId: targetHostId,
        stagedPath: current.localPath,
        remote: false,
        status: "ready",
        progress: 100,
        error: undefined,
        inlineImage: current.inlineImage ?? current.memoryImage,
      }));
      return Promise.resolve();
    }

    cancelJobForItem(item.id);
    const token = ++jobTokenRef.current;
    const jobId = makeJobId(item.id);
    activeJobsRef.current.set(item.id, { jobId, hostId: targetHostId, token });

    patchItem(item.id, {
      hostId: targetHostId,
      stagedPath: undefined,
      remote: undefined,
      status: "uploading",
      progress: 0,
      transferredBytes: 0,
      totalBytes: item.sizeBytes || undefined,
      error: undefined,
    });

    const task = (async () => {
      try {
        const result = await clientRef.current.stage({
          jobId,
          hostId: targetHostId,
          ...(item.localPath ? { localPath: item.localPath } : {}),
          ...(item.memoryImage ? { imageData: item.memoryImage } : {}),
          includeInlineImage: item.kind === "image",
        });
        if (!mountedRef.current) return;
        const active = activeJobsRef.current.get(item.id);
        if (!active || active.token !== token) return;
        activeJobsRef.current.delete(item.id);

        if (!result) {
          // Graceful degradation when attachment:stage IPC is absent (e.g. unit test without bridge).
          patchItem(item.id, (current) => ({
            ...current,
            hostId: targetHostId,
            stagedPath: current.localPath,
            remote: false,
            status: "ready",
            progress: 100,
            error: undefined,
            inlineImage: current.inlineImage ?? current.memoryImage,
          }));
          return;
        }

        patchItem(item.id, (current) => {
          let previewUrl = current.previewUrl;
          let ownsPreviewUrl = current.ownsPreviewUrl;
          if (!previewUrl && result.inlineImage && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
            try {
              previewUrl = base64ToBlobUrl(result.inlineImage.data, result.inlineImage.mimeType);
              ownsPreviewUrl = true;
            } catch {
              // Keep existing previewUrl.
            }
          }
          return {
            ...current,
            hostId: result.hostId,
            stagedPath: result.stagedPath,
            remote: result.remote,
            sizeBytes: result.sizeBytes ?? current.sizeBytes,
            entryCount: result.entryCount ?? current.entryCount,
            fileCount: result.fileCount ?? current.fileCount,
            sampleEntries: result.sampleEntries ?? current.sampleEntries,
            inlineImage: result.inlineImage ?? current.inlineImage ?? current.memoryImage,
            previewUrl,
            ownsPreviewUrl,
            status: "ready",
            progress: 100,
            transferredBytes: result.sizeBytes ?? current.totalBytes,
            error: undefined,
          };
        });
      } catch (reason) {
        if (!mountedRef.current) return;
        const active = activeJobsRef.current.get(item.id);
        if (!active || active.token !== token) return;
        activeJobsRef.current.delete(item.id);
        patchItem(item.id, {
          status: "error",
          progress: undefined,
          error: cleanAttachmentError(reason),
        });
      }
    })();

    return trackTask(task);
  }, [cancelJobForItem, patchItem, trackTask]);

  /** Hydrates inline image bytes from disk for Codex Cloud mode when picked via native dialog or switched from remote. */
  const hydrateCloudImage = useCallback((item: ComposerAttachment): void => {
    if (item.kind !== "image" || !item.localPath || item.inlineImage || item.memoryImage) return;
    const path = item.localPath;
    const generation = generationRef.current;
    void trackTask((async () => {
      try {
        const res = await clientRef.current.readPreview({ localPath: path });
        if (!mountedRef.current || generation !== generationRef.current) return;
        if (res?.dataUrl) {
          const parsed = dataUrlToChatImage(res.dataUrl, item.name);
          if (parsed) {
            patchItem(item.id, (current) => ({
              ...current,
              inlineImage: parsed,
              memoryImage: current.memoryImage ?? parsed,
              previewUrl: current.previewUrl ?? res.dataUrl,
              status: "ready",
              error: undefined,
            }));
          }
        }
      } catch {
        // Leave existing status if preview cannot be read.
      }
    })());
  }, [patchItem, trackTask]);

  // Subscribe to remote upload progress events.
  useEffect(() => {
    const unsub = clientRef.current.onProgress((event) => {
      if (!mountedRef.current) return;
      for (const [itemId, active] of activeJobsRef.current.entries()) {
        if (active.jobId !== event.jobId) continue;
        patchItem(itemId, {
          status: "uploading",
          progress: Math.max(0, Math.min(100, Math.round(event.progress))),
          transferredBytes: event.transferredBytes,
          totalBytes: event.totalBytes,
        });
        break;
      }
    });
    return unsub;
  }, [patchItem]);

  // Auto-restage when switching hosts, or cancel remote uploads when entering cloud mode.
  const prevTargetRef = useRef<{ hostId?: string; cloudTarget?: "Codex" | "AGY" }>({ hostId, cloudTarget });
  useEffect(() => {
    const prev = prevTargetRef.current;
    prevTargetRef.current = { hostId, cloudTarget };

    if (cloudTarget) {
      // Entering or staying in cloud mode: cancel active uploads.
      if (!prev.cloudTarget) {
        for (const itemId of [...activeJobsRef.current.keys()]) {
          cancelJobForItem(itemId);
        }
        const needHydrate: ComposerAttachment[] = [];
        setItems((current) =>
          current.map((item) => {
            if (item.kind === "image" && item.localPath && !item.inlineImage && !item.memoryImage) {
              needHydrate.push(item);
            }
            if (item.status !== "uploading" && !item.stagedPath) return item;
            return { ...item, hostId: undefined, stagedPath: undefined, remote: undefined, status: "ready", progress: undefined };
          }),
        );
        for (const item of needHydrate) hydrateCloudImage(item);
      }
      return;
    }

    if (hostId && (prev.hostId !== hostId || prev.cloudTarget)) {
      const current = itemsRef.current;
      for (const item of current) {
        if (!item.localPath && !item.memoryImage) continue;
        if (item.hostId === hostId && (item.status === "ready" || item.status === "uploading")) continue;
        void stageItem(item, hostId);
      }
    }
  }, [hostId, cloudTarget, cancelJobForItem, hydrateCloudImage, setItems, stageItem]);

  // Cleanup on unmount (uncontrolled only; controlled stores own blob URL lifecycles across navigation).
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      generationRef.current += 1;
      for (const itemId of [...activeJobsRef.current.keys()]) {
        cancelJobForItem(itemId);
      }
      localFilesRef.current.clear();
      if (!isControlled) {
        for (const item of itemsRef.current) {
          revokeOwnedAttachmentPreview(item);
        }
      }
    };
  }, [cancelJobForItem, isControlled]);

  const appendInspectedItems = useCallback((
    inspected: readonly InspectedLocalAttachment[],
    extrasByPath?: ReadonlyMap<string, { file?: File; previewUrl?: string; ownsPreviewUrl?: boolean; memoryImage?: InlineAttachmentImage }>,
  ): boolean => {
    const { hostId: targetHostId, cloudTarget: targetCloud, maxItems: limit, externalCount: extCount, t: copy } = optionsRef.current;
    const valid = inspected.filter((entry) => !entry.error);
    const firstErr = inspected.find((entry) => entry.error)?.error;
    if (firstErr) reportError(firstErr);

    if (!valid.length) return false;

    let filtered = valid;
    if (targetCloud) {
      const nonImages = valid.filter((entry) => entry.kind !== "image");
      if (nonImages.length > 0) {
        reportError(copy.cloudImagesOnly);
      }
      filtered = valid.filter((entry) => entry.kind === "image");
      if (!filtered.length) return false;
    }

    const existing = itemsRef.current;
    const existingByPath = new Map<string, ComposerAttachment>();
    for (const item of existing) {
      if (item.localPath) existingByPath.set(item.localPath, item);
    }

    const room = Math.max(0, limit - extCount - existing.length);
    const toAdd: ComposerAttachment[] = [];
    const toRetry: ComposerAttachment[] = [];
    let overflowed = false;

    for (const entry of filtered) {
      const dup = existingByPath.get(entry.localPath);
      if (dup) {
        if (dup.status === "error" || dup.status === "expired") toRetry.push(dup);
        const extra = extrasByPath?.get(entry.localPath);
        if (extra?.ownsPreviewUrl && extra.previewUrl) {
          revokeOwnedAttachmentPreview({ previewUrl: extra.previewUrl, ownsPreviewUrl: true });
        }
        continue;
      }
      if (toAdd.length >= room) {
        overflowed = true;
        const extra = extrasByPath?.get(entry.localPath);
        if (extra?.ownsPreviewUrl && extra.previewUrl) {
          revokeOwnedAttachmentPreview({ previewUrl: extra.previewUrl, ownsPreviewUrl: true });
        }
        continue;
      }
      const extra = extrasByPath?.get(entry.localPath);
      const id = makeAttachmentId();
      if (extra?.file) localFilesRef.current.set(id, extra.file);
      const previewUrl = extra?.previewUrl ?? entry.thumbnailDataUrl;
      const ownsPreviewUrl = Boolean(extra?.ownsPreviewUrl && extra.previewUrl);
      const shouldStage = Boolean(targetHostId && !targetCloud && canStage());
      const item: ComposerAttachment = {
        id,
        kind: entry.kind,
        category: entry.category,
        name: entry.name,
        mimeType: entry.mimeType,
        sizeBytes: entry.sizeBytes,
        ...(entry.entryCount !== undefined ? { entryCount: entry.entryCount } : {}),
        ...(entry.fileCount !== undefined ? { fileCount: entry.fileCount } : {}),
        ...(entry.sampleEntries ? { sampleEntries: entry.sampleEntries } : {}),
        ...(entry.width ? { width: entry.width } : {}),
        ...(entry.height ? { height: entry.height } : {}),
        ...(entry.durationMs ? { durationMs: entry.durationMs } : {}),
        ...(entry.largeWarning ? { largeWarning: entry.largeWarning } : {}),
        localPath: entry.localPath,
        ...(extra?.memoryImage ? { memoryImage: extra.memoryImage, inlineImage: extra.memoryImage } : {}),
        ...(previewUrl ? { previewUrl, ...(ownsPreviewUrl ? { ownsPreviewUrl } : {}) } : {}),
        status: shouldStage ? "uploading" : "ready",
        ...(shouldStage ? { hostId: targetHostId, progress: 0 } : { hostId: targetCloud ? undefined : targetHostId, stagedPath: targetCloud ? undefined : entry.localPath }),
      };
      toAdd.push(item);
      existingByPath.set(entry.localPath, item);
    }

    if (overflowed) {
      const onlyImages = existing.every((item) => item.kind === "image")
        && filtered.every((item) => item.kind === "image");
      reportError(onlyImages ? copy.tooManyImages(limit) : copy.tooMany(limit));
    }

    if (toAdd.length > 0) {
      setItems((prev) => [...prev, ...toAdd]);
      for (const item of toAdd) {
        if (targetHostId && !targetCloud && canStage()) {
          void stageItem(item, targetHostId);
        } else if (targetCloud && item.kind === "image" && item.localPath && !item.inlineImage && !item.memoryImage) {
          hydrateCloudImage(item);
        }
        // Extract video poster & duration asynchronously for dropped video Files.
        const droppedFile = localFilesRef.current.get(item.id);
        if (item.kind === "video" && droppedFile && (!item.previewUrl || !item.durationMs)) {
          void extractVideoPosterAndDuration(droppedFile).then((meta) => {
            if (!mountedRef.current) return;
            if (!meta.thumbnailDataUrl && !meta.durationMs && !meta.width && !meta.height) return;
            patchItem(item.id, (current) => ({
              ...current,
              previewUrl: current.previewUrl ?? meta.thumbnailDataUrl,
              durationMs: current.durationMs ?? meta.durationMs,
              width: current.width ?? meta.width,
              height: current.height ?? meta.height,
            }));
          });
        }
      }
    }

    for (const item of toRetry) {
      if (targetHostId && !targetCloud) {
        void stageItem(item, targetHostId);
      }
    }

    return toAdd.length > 0 || toRetry.length > 0;
  }, [hydrateCloudImage, patchItem, reportError, setItems, stageItem]);

  const addMemoryImage = useCallback((image: InlineAttachmentImage, existingPreviewUrl?: string): boolean => {
    const { hostId: targetHostId, cloudTarget: targetCloud, maxItems: limit, externalCount: extCount, t: copy } = optionsRef.current;
    if (itemsRef.current.length + extCount >= limit) {
      const onlyImages = itemsRef.current.every((item) => item.kind === "image");
      reportError(onlyImages ? copy.tooManyImages(limit) : copy.tooMany(limit));
      return false;
    }
    let previewUrl = existingPreviewUrl;
    let ownsPreviewUrl = false;
    if (!previewUrl && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
      try {
        previewUrl = base64ToBlobUrl(image.data, image.mimeType);
        ownsPreviewUrl = true;
      } catch {
        previewUrl = `data:${image.mimeType};base64,${image.data}`;
      }
    }
    const padding = image.data.endsWith("==") ? 2 : image.data.endsWith("=") ? 1 : 0;
    const sizeBytes = Math.max(0, Math.floor((image.data.length * 3) / 4) - padding);
    const id = makeAttachmentId();
    const shouldStage = Boolean(targetHostId && !targetCloud && canStage());
    const item: ComposerAttachment = {
      id,
      kind: "image",
      category: "image",
      name: image.name || (image.mimeType === "image/jpeg" ? "image.jpg" : "image.png"),
      mimeType: image.mimeType,
      sizeBytes,
      memoryImage: image,
      inlineImage: image,
      previewUrl,
      ownsPreviewUrl,
      status: shouldStage ? "uploading" : "ready",
      ...(shouldStage ? { hostId: targetHostId, progress: 0 } : {}),
    };
    setItems((prev) => [...prev, item]);
    if (shouldStage && targetHostId) {
      void stageItem(item, targetHostId);
    }
    return true;
  }, [reportError, setItems, stageItem]);

  const pick = useCallback(async (mode: "file" | "folder"): Promise<boolean> => {
    const { disabled, cloudTarget, t } = optionsRef.current;
    if (disabled) return false;
    if (mode === "folder" && cloudTarget) {
      reportError(t.cloudImagesOnly);
      return true;
    }
    const generation = generationRef.current;
    try {
      const result = await clientRef.current.pick({ mode: cloudTarget ? "image" : mode, multiple: true });
      if (!mountedRef.current || generation !== generationRef.current) return true;
      if (!result) return false;
      if (!result.canceled && result.items.length) appendInspectedItems(result.items);
    } catch (reason) {
      if (mountedRef.current && generation === generationRef.current) reportError(cleanAttachmentError(reason));
    }
    return true;
  }, [appendInspectedItems, reportError]);

  const pickFiles = useCallback(() => pick("file"), [pick]);
  const pickFolders = useCallback(() => pick("folder"), [pick]);

  const addDroppedFiles = useCallback((files: readonly File[]): Promise<boolean> => {
    if (optionsRef.current.disabled || !files.length) return Promise.resolve(false);
    const generation = generationRef.current;
    const task = (async (): Promise<boolean> => {
      const withPath: Array<{ file: File; path: string }> = [];
      const withoutPath: File[] = [];

      for (const file of files) {
        const localPath = clientRef.current.getPathForFile(file);
        if (localPath) {
          withPath.push({ file, path: localPath });
        } else {
          withoutPath.push(file);
        }
      }

      let addedAny = false;

      if (withPath.length > 0) {
        const extrasByPath = new Map<string, { file?: File; previewUrl?: string; ownsPreviewUrl?: boolean; memoryImage?: InlineAttachmentImage }>();
        for (const { file, path } of withPath) {
          const classified = classifyAttachment(file.name || path, false, file.type);
          let previewUrl: string | undefined;
          let ownsPreviewUrl = false;
          let memoryImage: InlineAttachmentImage | undefined;
          if (classified.kind === "image" && file.size > 0 && file.size <= MAX_MEMORY_IMAGE_BYTES) {
            if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
              try {
                previewUrl = URL.createObjectURL(file);
                ownsPreviewUrl = true;
              } catch {
                // Ignore.
              }
            }
            if (optionsRef.current.cloudTarget || isNativeModelImageMimeType(file.type)) {
              try {
                memoryImage = await fileToInlineImage(file);
              } catch {
                // Will be handled by main stage if available.
              }
            }
          }
          extrasByPath.set(path, { file, previewUrl, ownsPreviewUrl, memoryImage });
        }

        let inspected: InspectedLocalAttachment[] | null;
        try {
          inspected = await clientRef.current.inspect({ paths: withPath.map((entry) => entry.path) });
        } catch (reason) {
          extrasByPath.forEach(revokeOwnedAttachmentPreview);
          if (mountedRef.current && generation === generationRef.current) reportError(cleanAttachmentError(reason));
          return false;
        }
        if (!mountedRef.current || generation !== generationRef.current) {
          extrasByPath.forEach(revokeOwnedAttachmentPreview);
          return false;
        }
        const resolved: InspectedLocalAttachment[] = inspected ?? withPath.map(({ file, path }) => {
          const classified = classifyAttachment(file.name || path, false, file.type);
          return {
            localPath: path,
            kind: classified.kind,
            category: classified.category,
            name: file.name || path.split(/[\\/]/u).pop() || path,
            mimeType: classified.mimeType,
            sizeBytes: file.size || 0,
          };
        });
        if (appendInspectedItems(resolved, extrasByPath)) addedAny = true;
      }

      if (withoutPath.length > 0) {
        const { cloudTarget: targetCloud, maxItems: limit, externalCount: extCount, t: copy } = optionsRef.current;
        const imagesOnly: File[] = [];
        let sawNonImage = false;
        for (const file of withoutPath) {
          const classified = classifyAttachment(file.name, false, file.type);
          if (isImageMimeType(file.type) || classified.kind === "image") {
            imagesOnly.push(file);
          } else {
            sawNonImage = true;
          }
        }
        if (sawNonImage) {
          reportError(targetCloud ? copy.cloudImagesOnly : copy.noLocalPath);
        }
        const room = Math.max(0, limit - extCount - itemsRef.current.length);
        if (imagesOnly.length > room) {
          const onlyImages = itemsRef.current.every((item) => item.kind === "image");
          reportError(onlyImages ? copy.tooManyImages(limit) : copy.tooMany(limit));
        }
        const fitting = imagesOnly.slice(0, room).filter((file) => {
          if (file.size <= MAX_MEMORY_IMAGE_BYTES) return true;
          reportError(copy.imageTooLarge);
          return false;
        });
        if (fitting.length > 0) {
          try {
            const readList = await Promise.all(fitting.map(fileToInlineImage));
            if (!mountedRef.current || generation !== generationRef.current) return false;
            const { hostId: targetHostId, cloudTarget: targetCloud } = optionsRef.current;
            const shouldStage = Boolean(targetHostId && !targetCloud && canStage());
            const batch: ComposerAttachment[] = [];
            for (let i = 0; i < readList.length; i += 1) {
              const inline = readList[i]!;
              const file = fitting[i]!;
              let previewUrl: string | undefined;
              let ownsPreviewUrl = false;
              if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
                try {
                  previewUrl = URL.createObjectURL(file);
                  ownsPreviewUrl = true;
                } catch {
                  previewUrl = `data:${inline.mimeType};base64,${inline.data}`;
                }
              }
              batch.push({
                id: makeAttachmentId(),
                kind: "image",
                category: "image",
                name: inline.name || "image.png",
                mimeType: inline.mimeType,
                sizeBytes: file.size || 0,
                memoryImage: inline,
                inlineImage: inline,
                previewUrl,
                ownsPreviewUrl,
                status: shouldStage ? "uploading" : "ready",
                ...(shouldStage ? { hostId: targetHostId, progress: 0 } : {}),
              });
            }
            if (batch.length > 0) {
              const currentRoom = Math.max(0, limit - extCount - itemsRef.current.length);
              const accepted = batch.slice(0, currentRoom);
              for (const dropped of batch.slice(currentRoom)) revokeOwnedAttachmentPreview(dropped);
              if (batch.length > currentRoom) {
                const onlyImages = itemsRef.current.every((item) => item.kind === "image");
                reportError(onlyImages ? copy.tooManyImages(limit) : copy.tooMany(limit));
              }
              if (accepted.length > 0) {
                setItems((prev) => [...prev, ...accepted]);
                addedAny = true;
                if (shouldStage && targetHostId) {
                  for (const item of accepted) void stageItem(item, targetHostId);
                }
              }
            }
          } catch (reason) {
            if (mountedRef.current && generation === generationRef.current) reportError(cleanAttachmentError(reason));
            return false;
          }
        }
      }

      return addedAny;
    })();
    return trackTask(task);
  }, [addMemoryImage, appendInspectedItems, patchItem, reportError, trackTask]);

  const readNativeClipboard = useCallback((expectImage: boolean): Promise<boolean> => {
    const generation = generationRef.current;
    const task = (async (): Promise<boolean> => {
      try {
        if (canReadNativeClipboard()) {
          const nativeResult = await clientRef.current.readClipboard();
          if (!mountedRef.current || generation !== generationRef.current) return false;
          if (nativeResult) {
            if (nativeResult.kind === "files") {
              return appendInspectedItems(nativeResult.items);
            }
            if (nativeResult.kind === "image") {
              return addMemoryImage(nativeResult.imageData, nativeResult.item.thumbnailDataUrl);
            }
          }
        }
        if (optionsRef.current.onReadClipboardImage) {
          const fallback = await optionsRef.current.onReadClipboardImage();
          if (!mountedRef.current || generation !== generationRef.current) return false;
          if (!fallback) {
            if (expectImage) {
              reportError(optionsRef.current.t.noClipboardImage);
              return false;
            }
            return true;
          }
          return addMemoryImage({
            name: fallback.mimeType === "image/jpeg" ? "image.jpg" : "image.png",
            mimeType: fallback.mimeType,
            data: fallback.data,
          });
        }
        if (expectImage) {
          reportError(optionsRef.current.t.noClipboardImage);
          return false;
        }
        return true;
      } catch (reason) {
        if (mountedRef.current && generation === generationRef.current) reportError(cleanAttachmentError(reason));
        return false;
      }
    })();
    return trackTask(task);
  }, [addMemoryImage, appendInspectedItems, canReadNativeClipboard, reportError, trackTask]);

  const pasteFromClipboard = useCallback((clipboardData: DataTransfer | null, preventDefault: () => void): boolean => {
    if (optionsRef.current.disabled) return false;
    const directFiles = Array.from(clipboardData?.files ?? []);
    const files = directFiles.length > 0
      ? directFiles
      : Array.from(clipboardData?.items ?? [])
        .filter((item) => item.kind === "file")
        .map((item) => item.getAsFile())
        .filter((file): file is File => file !== null);
    const types = Array.from(clipboardData?.types ?? []);
    const hasPlainText = (clipboardData?.getData?.("text/plain") ?? "").length > 0;
    const hasFilesType = types.includes("Files");
    const hasImageType = types.some((type) => type.startsWith("image/"))
      || files.some((file) => file.type.startsWith("image/"));

    // 1. Direct files from clipboard (Finder Cmd+C files/folders or screenshot image file).
    if (files.length > 0) {
      const hasNativePath = files.some((file) => Boolean(clientRef.current.getPathForFile(file)));
      const supportedImages = files.filter((file) => isNativeModelImageMimeType(file.type) && file.size > 0);
      if (hasNativePath) {
        preventDefault();
        void addDroppedFiles(files);
        return true;
      }
      if (supportedImages.length > 0) {
        preventDefault();
        void addDroppedFiles(supportedImages);
        return true;
      }
      if (hasImageType) {
        preventDefault();
        void readNativeClipboard(true);
        return true;
      }
    }

    // 2. Chromium surfaced an image MIME type without readable File (e.g., TIFF / WeChat).
    if (hasImageType) {
      preventDefault();
      void readNativeClipboard(true);
      return true;
    }

    // 3. Finder Cmd+C copied files/folders (Chromium sets `Files` in types) or empty clipboard payload.
    if (hasFilesType || !hasPlainText) {
      if (hasFilesType) preventDefault();
      void readNativeClipboard(false);
      return hasFilesType;
    }

    // 4. Plain text paste: do NOT interfere!
    return false;
  }, [addDroppedFiles, readNativeClipboard]);

  const removeAttachment = useCallback((id: string): void => {
    cancelJobForItem(id);
    localFilesRef.current.delete(id);
    const existing = itemsRef.current.find((item) => item.id === id);
    if (existing) revokeOwnedAttachmentPreview(existing);
    setItems((prev) => prev.filter((item) => item.id !== id));
  }, [cancelJobForItem, setItems]);

  const cancelAttachment = removeAttachment;

  const retryAttachment = useCallback((id: string): void => {
    const targetHostId = optionsRef.current.hostId;
    if (!targetHostId || optionsRef.current.cloudTarget) return;
    const item = itemsRef.current.find((candidate) => candidate.id === id);
    if (!item) return;
    void stageItem(item, targetHostId);
  }, [stageItem]);

  const clearAttachments = useCallback((): void => {
    generationRef.current += 1;
    for (const itemId of [...activeJobsRef.current.keys()]) {
      cancelJobForItem(itemId);
    }
    localFilesRef.current.clear();
    for (const item of itemsRef.current) {
      revokeOwnedAttachmentPreview(item);
    }
    setItems([]);
  }, [cancelJobForItem, setItems]);

  const waitForPendingUploads = useCallback(async (): Promise<{ ok: boolean; items: ComposerAttachment[]; error?: string }> => {
    let tasksOk = true;
    while (pendingTasksRef.current.size > 0) {
      const results = await Promise.allSettled([...pendingTasksRef.current]);
      for (const result of results) {
        if (result.status === "rejected" || result.value === false) {
          tasksOk = false;
        }
      }
    }
    const latest = [...itemsRef.current];
    if (!tasksOk) {
      return { ok: false, items: latest };
    }
    const cloudErr = cloudAttachmentRestrictionError(optionsRef.current.cloudTarget, latest, language);
    if (cloudErr) {
      return { ok: false, items: latest, error: cloudErr };
    }
    const failed = latest.find((item) => item.status === "error" || item.status === "expired");
    if (failed) {
      return { ok: false, items: latest, error: failed.error || optionsRef.current.t.uploadFailed };
    }
    return { ok: true, items: latest };
  }, [language]);

  const getLocalFile = useCallback((id: string): File | undefined => localFilesRef.current.get(id), []);
  const hasPendingTasks = useCallback((): boolean => pendingTasksRef.current.size > 0, []);

  const hasUploading = items.some((item) => item.status === "uploading");
  const hasErrors = items.some((item) => item.status === "error" || item.status === "expired");

  return {
    attachments: items,
    hasUploading,
    hasErrors,
    pickFiles,
    pickFolders,
    addDroppedFiles,
    pasteFromClipboard,
    addMemoryImage,
    removeAttachment,
    cancelAttachment,
    retryAttachment,
    clearAttachments,
    waitForPendingUploads,
    hasPendingTasks,
    getLocalFile,
  };
}
