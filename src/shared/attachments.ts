/**
 * Shared contract for desktop composer attachments (files, folders, images, videos, audio,
 * documents) across local hosts and remote SSH/Daemon/Uplink hosts.
 */

export type AttachmentKind = "image" | "video" | "audio" | "folder" | "document" | "file";

export type AttachmentCategory =
  | "image"
  | "video"
  | "audio"
  | "folder"
  | "pdf"
  | "font"
  | "code"
  | "archive"
  | "spreadsheet"
  | "document"
  | "file";

/** Compact 4-state lifecycle used by composer attachment cards. */
export type AttachmentStatus = "uploading" | "ready" | "error" | "expired";

export const ATTACHMENT_MAX_ITEMS = 30;
export const ATTACHMENT_MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024;
export const ATTACHMENT_MAX_PREVIEW_BYTES = 24 * 1024 * 1024;
export const ATTACHMENT_LARGE_FOLDER_BYTES = 200 * 1024 * 1024;
export const ATTACHMENT_LARGE_FOLDER_ENTRIES = 2_000;
export const REMOTE_ATTACHMENT_DIR_RELATIVE = ".moshi/attachments";

/**
 * A file path as a shell word for pasting: as it is when it holds only safe characters (a remote
 * upload's `/tmp/image-….png`), else with each space and shell character backslash-escaped, the
 * way macOS Terminal pastes a dropped file, which Claude Code and Codex read back as the path.
 */
export function shellEscapePath(path: string): string {
  return path.replace(/[^\p{L}\p{N}\p{M}_./:@%+,=-]/gu, (character) => `\\${character}`);
}

export const attachmentChannels = {
  pick: "attachment:pick",
  inspect: "attachment:inspect",
  readClipboard: "attachment:read-clipboard",
  stage: "attachment:stage",
  cancel: "attachment:cancel",
  readPreview: "attachment:read-preview",
  openLocal: "attachment:open-local",
  /** Main -> renderer progress notifications while uploading to a remote host. */
  progress: "attachment:progress",
} as const;

export const attachmentInvokeChannels = [
  attachmentChannels.pick,
  attachmentChannels.inspect,
  attachmentChannels.readClipboard,
  attachmentChannels.stage,
  attachmentChannels.cancel,
  attachmentChannels.readPreview,
  attachmentChannels.openLocal,
] as const;

export const attachmentEventChannels = [
  attachmentChannels.progress,
] as const;

export interface InlineAttachmentImage {
  name: string;
  mimeType: string;
  /** Base64 without data: prefix. */
  data: string;
}

export interface InspectedLocalAttachment {
  localPath: string;
  kind: AttachmentKind;
  category: AttachmentCategory;
  name: string;
  mimeType: string;
  sizeBytes: number;
  entryCount?: number;
  fileCount?: number;
  sampleEntries?: string[];
  largeWarning?: string;
  /** Small resized preview data URL (e.g. image thumbnail or video poster frame). */
  thumbnailDataUrl?: string;
  width?: number;
  height?: number;
  durationMs?: number;
  error?: string;
}

export interface ComposerAttachment {
  id: string;
  kind: AttachmentKind;
  category: AttachmentCategory;
  name: string;
  mimeType?: string;
  sizeBytes: number;
  entryCount?: number;
  fileCount?: number;
  sampleEntries?: readonly string[];
  width?: number;
  height?: number;
  durationMs?: number;
  /** Local disk path on this Mac (present for Finder drops, picker, and Finder clipboard paste). */
  localPath?: string;
  /** Target host id this item is currently staged/uploaded for. */
  hostId?: string;
  /** Host-accessible absolute path (localPath on local host, ~/.moshi/attachments/... on remote). */
  stagedPath?: string;
  /** True when staged on a remote host via upload. */
  remote?: boolean;
  status: AttachmentStatus;
  /** Upload progress 0..100 while status === "uploading". */
  progress?: number;
  transferredBytes?: number;
  totalBytes?: number;
  error?: string;
  largeWarning?: string;
  /** Vision-ready <=5 MB base64 image for multimodal models (PNG/JPEG/GIF/WebP). */
  inlineImage?: InlineAttachmentImage;
  /** Renderer-only object URL or small thumbnail data URL (never sent verbatim as full payload). */
  previewUrl?: string;
  /** Optional raw image data when pasted/captured in memory without a local disk path. */
  memoryImage?: InlineAttachmentImage;
  /** True if previewUrl is a blob: URL owned by the renderer that must be revoked. */
  ownsPreviewUrl?: boolean;
}

/** Lightweight attachment metadata attached to persisted/displayed ChatEvent user rows. */
export interface MessageAttachmentSummary {
  id: string;
  kind: AttachmentKind;
  category: AttachmentCategory;
  name: string;
  mimeType?: string;
  sizeBytes: number;
  entryCount?: number;
  durationMs?: number;
  /** Absolute path delivered on the target host (used for click-to-open in workbench). */
  hostPath?: string;
  /** Small thumbnail data URL for bubble rendering (bounded small). */
  thumbnailDataUrl?: string;
}

/** Attachment descriptor sent to structured-chat:send / structured-chat:create. */
export interface ChatAttachmentPayload {
  id: string;
  kind: AttachmentKind;
  category: AttachmentCategory;
  name: string;
  mimeType?: string;
  sizeBytes: number;
  entryCount?: number;
  sampleEntries?: readonly string[];
  durationMs?: number;
  /** Host-accessible absolute path on the target host. */
  hostPath: string;
  /** Optional compact thumbnail data URL (<= 64 KB) for sent message bubble rendering. */
  thumbnailDataUrl?: string;
}

export interface PickAttachmentsInput {
  mode: "file" | "folder" | "image";
  defaultPath?: string;
  multiple?: boolean;
}

export interface PickAttachmentsResult {
  canceled: boolean;
  items: InspectedLocalAttachment[];
}

export interface InspectAttachmentsInput {
  paths: string[];
}

export type ReadClipboardAttachmentsResult =
  | { kind: "files"; items: InspectedLocalAttachment[] }
  | { kind: "image"; item: InspectedLocalAttachment; imageData: InlineAttachmentImage };

export interface StageAttachmentInput {
  jobId: string;
  hostId: string;
  localPath?: string;
  imageData?: InlineAttachmentImage;
  /** When true and the attachment is an image, also return a <=5 MB PNG/JPEG/GIF/WebP inlineImage. */
  includeInlineImage?: boolean;
}

export interface StageAttachmentResult {
  jobId: string;
  hostId: string;
  stagedPath: string;
  remote: boolean;
  sizeBytes: number;
  entryCount?: number;
  fileCount?: number;
  sampleEntries?: string[];
  skippedCount?: number;
  inlineImage?: InlineAttachmentImage;
}

export interface CancelAttachmentInput {
  jobId: string;
}

export interface CancelAttachmentResult {
  cancelled: boolean;
}

export interface ReadAttachmentPreviewInput {
  localPath: string;
}

export interface ReadAttachmentPreviewResult {
  dataUrl?: string;
  mimeType?: string;
  tooLarge?: boolean;
}

export interface OpenLocalAttachmentInput {
  localPath: string;
}

export interface OpenLocalAttachmentResult {
  ok: boolean;
}

export interface AttachmentProgressEvent {
  jobId: string;
  transferredBytes: number;
  totalBytes: number;
  progress: number;
  processedEntries?: number;
  totalEntries?: number;
}

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "heic", "heif", "tif", "tiff", "avif", "ico"]);
const VIDEO_EXTS = new Set(["mp4", "mov", "webm", "mkv", "avi", "m4v", "mpeg", "mpg", "ogv", "3gp"]);
const AUDIO_EXTS = new Set(["mp3", "wav", "m4a", "ogg", "flac", "aac", "opus", "wma", "aiff", "caf"]);
const FONT_EXTS = new Set(["ttf", "otf", "woff", "woff2", "eot", "ttc", "dfont"]);
const ARCHIVE_EXTS = new Set(["zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar", "dmg", "pkg"]);
const SPREADSHEET_EXTS = new Set(["csv", "tsv", "xlsx", "xls", "ods", "numbers"]);
const DOCUMENT_EXTS = new Set(["doc", "docx", "ppt", "pptx", "odt", "odp", "rtf", "pages", "key", "md", "markdown", "mdx", "txt", "log", "epub"]);
const CODE_EXTS = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "json", "jsonc", "yaml", "yml", "toml", "xml", "html", "htm",
  "css", "scss", "less", "py", "rs", "go", "java", "kt", "swift", "c", "cc", "cpp", "h", "hpp", "cs",
  "rb", "php", "sh", "bash", "zsh", "fish", "sql", "graphql", "proto", "vue", "svelte", "astro",
  "dockerfile", "makefile", "gradle", "cmake", "lua", "r", "dart", "ex", "exs", "zig",
]);

const EXT_TO_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  svg: "image/svg+xml",
  heic: "image/heic",
  heif: "image/heif",
  tif: "image/tiff",
  tiff: "image/tiff",
  avif: "image/avif",
  ico: "image/x-icon",
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  mkv: "video/x-matroska",
  avi: "video/x-msvideo",
  mpeg: "video/mpeg",
  mpg: "video/mpeg",
  ogv: "video/ogg",
  "3gp": "video/3gpp",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  flac: "audio/flac",
  aac: "audio/aac",
  opus: "audio/opus",
  wma: "audio/x-ms-wma",
  aiff: "audio/aiff",
  caf: "audio/x-caf",
  pdf: "application/pdf",
  ttf: "font/ttf",
  otf: "font/otf",
  woff: "font/woff",
  woff2: "font/woff2",
  zip: "application/zip",
  gz: "application/gzip",
  tar: "application/x-tar",
  csv: "text/csv",
  json: "application/json",
  md: "text/markdown",
  txt: "text/plain",
};

const NATIVE_MODEL_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

export function isNativeModelImageMimeType(mimeType?: string): boolean {
  return Boolean(mimeType && NATIVE_MODEL_IMAGE_TYPES.has(mimeType.toLowerCase()));
}

export function isImageMimeType(mimeType?: string): boolean {
  return Boolean(mimeType && mimeType.toLowerCase().startsWith("image/"));
}

export function fileExtension(name: string): string {
  const base = name.replace(/\/+$/u, "").split(/[\\/]/u).pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  return base.slice(dot + 1).toLowerCase();
}

export function classifyAttachment(
  name: string,
  isDirectory: boolean,
  mimeType?: string,
): { kind: AttachmentKind; category: AttachmentCategory; mimeType: string } {
  if (isDirectory) {
    return { kind: "folder", category: "folder", mimeType: "inode/directory" };
  }
  const ext = fileExtension(name);
  const lowerMime = (mimeType ?? "").trim().toLowerCase();
  const resolvedMime = lowerMime || EXT_TO_MIME[ext] || "application/octet-stream";

  if (lowerMime.startsWith("image/") || IMAGE_EXTS.has(ext)) {
    return { kind: "image", category: "image", mimeType: resolvedMime };
  }
  if (lowerMime.startsWith("video/") || VIDEO_EXTS.has(ext)) {
    return { kind: "video", category: "video", mimeType: resolvedMime };
  }
  if (lowerMime.startsWith("audio/") || AUDIO_EXTS.has(ext)) {
    return { kind: "audio", category: "audio", mimeType: resolvedMime };
  }
  if (lowerMime === "application/pdf" || ext === "pdf") {
    return { kind: "document", category: "pdf", mimeType: "application/pdf" };
  }
  if (FONT_EXTS.has(ext) || lowerMime.startsWith("font/")) {
    return { kind: "file", category: "font", mimeType: resolvedMime };
  }
  if (SPREADSHEET_EXTS.has(ext)) {
    return { kind: "document", category: "spreadsheet", mimeType: resolvedMime };
  }
  if (ARCHIVE_EXTS.has(ext)) {
    return { kind: "file", category: "archive", mimeType: resolvedMime };
  }
  if (CODE_EXTS.has(ext)) {
    return { kind: "file", category: "code", mimeType: resolvedMime };
  }
  if (DOCUMENT_EXTS.has(ext) || lowerMime.startsWith("text/")) {
    return { kind: "document", category: "document", mimeType: resolvedMime };
  }
  return { kind: "file", category: "file", mimeType: resolvedMime };
}

export function formatAttachmentSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
  const gb = mb / 1024;
  return `${gb < 10 ? gb.toFixed(2) : gb.toFixed(1)} GB`;
}

export function formatAttachmentDuration(ms?: number): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return "";
  const totalSeconds = Math.max(1, Math.round(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export const ATTACHMENT_CONTEXT_START = "<elo_attachments>";
export const ATTACHMENT_CONTEXT_END = "</elo_attachments>";

/**
 * Formats attached host files/folders into a concise, deterministic context block for Agents
 * (Claude Code, Codex, Antigravity/ACP, Gemini, etc.). Every path is already accessible on the
 * target host (local disk or uploaded remote staging path).
 */
export function formatAttachmentsContextBlock(attachments: readonly ChatAttachmentPayload[]): string {
  if (!attachments.length) return "";
  const lines: string[] = [ATTACHMENT_CONTEXT_START];
  for (const item of attachments) {
    const meta: string[] = [item.kind];
    if (item.kind === "folder") {
      if (item.entryCount !== undefined) meta.push(`${item.entryCount} items`);
      if (item.sizeBytes > 0) meta.push(formatAttachmentSize(item.sizeBytes));
    } else {
      if (item.mimeType && item.mimeType !== "application/octet-stream") meta.push(item.mimeType);
      if (item.sizeBytes > 0) meta.push(formatAttachmentSize(item.sizeBytes));
      if (item.durationMs) meta.push(formatAttachmentDuration(item.durationMs));
    }
    lines.push(`- ${item.name} (${meta.join(", ")}): ${item.hostPath}`);
    if (item.kind === "folder" && item.sampleEntries?.length) {
      const preview = item.sampleEntries.slice(0, 12).join(", ");
      const more = item.entryCount && item.entryCount > item.sampleEntries.length
        ? `, ... (+${item.entryCount - item.sampleEntries.length} more)`
        : "";
      lines.push(`  contents: ${preview}${more}`);
    }
  }
  lines.push(ATTACHMENT_CONTEXT_END);
  return lines.join("\n");
}

const ATTACHMENT_CONTEXT_BLOCK_REGEX = /<elo_attachments>[\s\S]*?<\/elo_attachments>/giu;
const REMOTE_ATTACHMENT_PATH_REGEX = /(?:['"]?\/[^\s'"]*\.moshi\/attachments\/[^\s'"]*['"]?)/giu;

/** Removes injected attachment context blocks and remote attachment staging paths for titles/summaries. */
export function stripAttachmentContextBlock(text: string): string {
  return text
    .replace(ATTACHMENT_CONTEXT_BLOCK_REGEX, " ")
    .replace(REMOTE_ATTACHMENT_PATH_REGEX, " ");
}
