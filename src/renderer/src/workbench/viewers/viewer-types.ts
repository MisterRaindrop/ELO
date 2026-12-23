export type RichViewerKind = "pdf" | "csv" | "tsv" | "image";

const fileTypes = new Map<string, { kind: RichViewerKind; mimeType: string }>([
  ["pdf", { kind: "pdf", mimeType: "application/pdf" }],
  ["csv", { kind: "csv", mimeType: "text/csv" }],
  ["tsv", { kind: "tsv", mimeType: "text/tab-separated-values" }],
  ["png", { kind: "image", mimeType: "image/png" }],
  ["jpg", { kind: "image", mimeType: "image/jpeg" }],
  ["jpeg", { kind: "image", mimeType: "image/jpeg" }],
  ["gif", { kind: "image", mimeType: "image/gif" }],
  ["webp", { kind: "image", mimeType: "image/webp" }],
  ["svg", { kind: "image", mimeType: "image/svg+xml" }],
  ["bmp", { kind: "image", mimeType: "image/bmp" }],
  ["ico", { kind: "image", mimeType: "image/vnd.microsoft.icon" }],
  ["avif", { kind: "image", mimeType: "image/avif" }],
]);

function getFileType(filePath: string) {
  const extension = /\.([^.\\/]+)$/u.exec(filePath)?.[1];
  return extension === undefined ? undefined : fileTypes.get(extension.toLowerCase());
}

export function classifyRichViewerKind(filePath: string): RichViewerKind | null {
  return getFileType(filePath)?.kind ?? null;
}

export function mimeTypeForRichViewerPath(filePath: string): string {
  return getFileType(filePath)?.mimeType ?? "application/octet-stream";
}

export const CSV_EDITABLE_MAX_BYTES = 1024 * 1024;

export function decodeBase64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function toDataUrl(base64: string, mimeType: string): string {
  return `data:${mimeType};base64,${base64}`;
}
