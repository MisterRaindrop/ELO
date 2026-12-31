import { vi } from "vitest";
import type { MarkdownDocumentChangedEvent, MarkdownWatchRequest } from "../../../shared/surface-workbench";
import type { MarkdownDocumentClient } from "./document-controller";

export const request = { hostId: "dev", filePath: "/repo/readme.md" };
export function documentText(content: string, diskVersion = "v1") {
  return {
    kind: "text" as const, content, diskVersion, eol: "lf" as const, hasBom: false, sizeBytes: content.length,
    path: request.filePath, canonicalPath: request.filePath,
  };
}

export function mockClient(content = "# Title") {
  let subscription: MarkdownWatchRequest;
  let notify: (event: MarkdownDocumentChangedEvent) => void;
  const client = {
    read: vi.fn<MarkdownDocumentClient["read"]>().mockResolvedValue(documentText(content)),
    save: vi.fn<MarkdownDocumentClient["save"]>().mockResolvedValue({ ...documentText(content, "v2"), ok: true }),
    asset: vi.fn<MarkdownDocumentClient["asset"]>().mockResolvedValue({ mime: "image/png", base64: "aGk=", resolvedPath: "/a.png", sizeBytes: 2 }),
    watchStart: vi.fn<MarkdownDocumentClient["watchStart"]>().mockImplementation(async req => {
      subscription = req;
      return { diskVersion: "v1" };
    }),
    watchStop: vi.fn<MarkdownDocumentClient["watchStop"]>().mockResolvedValue(undefined),
    onChange: vi.fn<MarkdownDocumentClient["onChange"]>().mockImplementation(listener => {
      notify = listener;
      return vi.fn();
    }),
  };
  const change = (diskVersion: string, override?: Partial<MarkdownWatchRequest>) =>
    notify({ ...subscription, ...override, type: "markdown-doc-changed", diskVersion });
  return { client, change };
}
