import React, { lazy, Suspense, useMemo } from "react";
import type { Language } from "../../../../shared/contracts";
import {
  mimeTypeForRichViewerPath,
  toDataUrl,
  type RichViewerKind,
} from "./viewer-types";

const LazyCsvTableViewer = lazy(() =>
  import("./CsvTableViewer").then(({ CsvTableViewer }) => ({ default: CsvTableViewer })),
);
const LazyImageDiffViewer = lazy(() =>
  import("./ImageDiffViewer").then(({ ImageDiffViewer }) => ({ default: ImageDiffViewer })),
);
const LazyPdfViewer = lazy(() =>
  import("./PdfViewer").then(({ PdfViewer }) => ({ default: PdfViewer })),
);

function RichViewerFallback({ language }: { language: Language }): React.JSX.Element {
  return (
    <div
      className="rich-viewer-loading"
      data-testid="rich-viewer-loading"
      role="status"
      aria-busy="true"
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        width: "100%",
        height: "100%",
        minHeight: 120,
        fontSize: 12,
        color: "var(--mac-tertiary, #888)",
      }}
    >
      {language === "zh-CN" ? "正在加载预览器…" : "Loading viewer…"}
    </div>
  );
}

export interface RichViewerFileData {
  id: string;
  hostId?: string;
  path: string;
  name: string;
  mode: "source" | "diff";
  revision?: string;
  content: string;
  savedContent?: string;
  originalContent: string;
  isBinary?: boolean;
  isNew?: boolean;
  isDeleted?: boolean;
  binaryBase64?: string;
  originalBinaryBase64?: string;
  modifiedBinaryBase64?: string;
}

export interface RichFileViewerHostProps {
  kind: RichViewerKind;
  tab: RichViewerFileData;
  hostId?: string;
  language: Language;
  saving?: boolean;
  onSaveText?: (serializedText: string) => void | Promise<void>;
  onDirtyChange?: (dirty: boolean, serializedText: string) => void;
  onOpenExternal?: () => void;
  onViewRawSource?: () => void;
}

function buildImageSrc(
  filePath: string,
  mimeType: string,
  base64?: string,
  textContent?: string,
): string | null {
  if (base64 && base64.length > 0) {
    return toDataUrl(base64, mimeType);
  }
  if (textContent && textContent.startsWith("data:image/")) {
    return textContent;
  }
  if (mimeType === "image/svg+xml" && textContent && textContent.trim().length > 0) {
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(textContent)}`;
  }
  void filePath;
  return null;
}

export function RichFileViewerHost({
  kind,
  tab,
  hostId,
  language,
  saving = false,
  onSaveText,
  onDirtyChange,
  onOpenExternal,
  onViewRawSource,
}: RichFileViewerHostProps): React.JSX.Element {
  const effectiveHostId = tab.hostId ?? hostId ?? "local";
  const mimeType = useMemo(() => mimeTypeForRichViewerPath(tab.path), [tab.path]);

  if (kind === "csv" || kind === "tsv") {
    return (
      <Suspense fallback={<RichViewerFallback language={language} />}>
        <LazyCsvTableViewer
          key={`${tab.id}:${tab.path}`}
          text={tab.content}
          savedText={tab.savedContent}
          filePath={tab.path}
          language={language}
          readOnly={Boolean(tab.revision || tab.isDeleted)}
          saving={saving}
          onSave={tab.revision || tab.isDeleted ? undefined : onSaveText}
          onDirtyChange={onDirtyChange}
          onViewRawSource={onViewRawSource}
        />
      </Suspense>
    );
  }

  if (kind === "pdf") {
    const base64 = tab.modifiedBinaryBase64 ?? tab.binaryBase64 ?? null;
    const directSrc = tab.content.startsWith("data:application/pdf") ? tab.content : null;
    return (
      <Suspense fallback={<RichViewerFallback language={language} />}>
        <LazyPdfViewer
          key={`${tab.id}:${tab.path}`}
          base64={base64}
          src={directSrc}
          fileName={tab.name}
          filePath={tab.path}
          hostId={effectiveHostId}
          language={language}
          onOpenExternal={onOpenExternal}
          onViewRawSource={onViewRawSource}
        />
      </Suspense>
    );
  }

  // kind === "image"
  const modifiedSrc = buildImageSrc(
    tab.path,
    mimeType,
    tab.modifiedBinaryBase64 ?? tab.binaryBase64,
    tab.isDeleted ? undefined : tab.content,
  );
  const originalSrc =
    tab.mode === "diff"
      ? buildImageSrc(
          tab.path,
          mimeType,
          tab.originalBinaryBase64,
          tab.isNew ? undefined : tab.originalContent,
        )
      : null;

  return (
    <Suspense fallback={<RichViewerFallback language={language} />}>
      <LazyImageDiffViewer
        key={`${tab.id}:${tab.path}:${tab.mode}`}
        src={tab.mode === "diff" ? undefined : modifiedSrc}
        originalSrc={originalSrc}
        modifiedSrc={modifiedSrc}
        fileName={tab.name}
        language={language}
        isNew={tab.isNew}
        isDeleted={tab.isDeleted}
        onOpenExternal={onOpenExternal}
        onViewRawSource={onViewRawSource}
      />
    </Suspense>
  );
}
