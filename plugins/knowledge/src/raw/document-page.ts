import { open } from "node:fs/promises";
import { knowledgeError } from "../host-api";
import type { RawDocument, RawDocumentPage } from "../raw-api";

export const DOCUMENT_PAGE_BYTES = 128 * 1024;

export function utf8Boundary(bytes: Buffer, offset: number): number {
  while (offset > 0 && offset < bytes.length && (bytes[offset] & 0xc0) === 0x80) offset--;
  return offset;
}

type DocumentInfo = Omit<RawDocument, "content">;

/** bytes starts at offsetBytes and includes one byte of lookahead when the page ends before EOF. */
export function documentPage(info: DocumentInfo, bytes: Buffer, offsetBytes: number, totalBytes: number): RawDocumentPage {
  if (offsetBytes > totalBytes || (bytes[0] & 0xc0) === 0x80) {
    throw knowledgeError("invalid_params", "Invalid document read offset");
  }
  const end = utf8Boundary(bytes, Math.min(DOCUMENT_PAGE_BYTES, bytes.length));
  const next = offsetBytes + end;
  return { document: { ...info, content: bytes.toString("utf8", 0, end) }, offsetBytes, nextOffsetBytes: next < totalBytes ? next : null, totalBytes };
}

export async function readDocumentFilePage(file: string, info: DocumentInfo, offset: number): Promise<RawDocumentPage | undefined> {
  if (!Number.isSafeInteger(offset) || offset < 0) throw knowledgeError("invalid_params", "Invalid document read offset");
  const handle = await open(file, "r").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!handle) return undefined;
  try {
    const { size } = await handle.stat();
    const length = Math.max(0, Math.min(DOCUMENT_PAGE_BYTES + 1, size - offset));
    const bytes = Buffer.allocUnsafe(length);
    let read = 0;
    while (read < length) {
      const { bytesRead } = await handle.read(bytes, read, length - read, offset + read);
      if (!bytesRead) break;
      read += bytesRead;
    }
    return documentPage(info, bytes.subarray(0, read), offset, read === length ? size : offset + read);
  } finally {
    await handle.close();
  }
}
