/**
 * Utilities for distinguishing native OS file/folder drops from ELO internal drags
 * (pane splits, sidebar sorting, board cards, Monaco tabs, chat queue reordering).
 */

const INTERNAL_DRAG_PREFIXES = [
  "application/x-moshi-",
  "application/x-elo-",
] as const;

const INTERNAL_DRAG_TYPES = new Set([
  "text/moshi-floating-tab",
  "application/x-chat-queue-item",
]);

/** Returns true when the drag payload carries an ELO / Moshi internal drag MIME type. */
export function isInternalAppDrag(dataTransfer: DataTransfer | null | undefined): boolean {
  if (!dataTransfer) return false;
  const types = Array.from(dataTransfer.types ?? []);
  return types.some(
    (type) =>
      INTERNAL_DRAG_TYPES.has(type)
      || INTERNAL_DRAG_PREFIXES.some((prefix) => type.startsWith(prefix)),
  );
}

/**
 * Strictly detects native OS file/folder drags.
 * Returns true ONLY when `types` contains `"Files"` (or synthetic test drops with `files` and no
 * conflicting types) AND does NOT contain any internal ELO/Moshi drag MIME types.
 */
export function isNativeOsFileDrag(dataTransfer: DataTransfer | null | undefined): boolean {
  if (!dataTransfer) return false;
  if (isInternalAppDrag(dataTransfer)) return false;
  const types = Array.from(dataTransfer.types ?? []);
  if (types.includes("Files")) return true;
  // Allow synthetic jsdom drop events that attach `files` without populating `types`.
  if (types.length === 0 && (dataTransfer.files?.length ?? 0) > 0) return true;
  return false;
}

/** Truncates a filename cleanly while preserving its file extension when possible. */
export function truncateFilenamePreservingExt(name: string, maxLength = 22): string {
  if (!name || name.length <= maxLength) return name;
  const dotIndex = name.lastIndexOf(".");
  if (dotIndex > 0 && dotIndex < name.length - 1) {
    const ext = name.slice(dotIndex);
    if (ext.length <= Math.max(6, Math.floor(maxLength / 2))) {
      const keepStem = Math.max(4, maxLength - ext.length - 1);
      return `${name.slice(0, keepStem)}…${ext}`;
    }
  }
  return `${name.slice(0, Math.max(4, maxLength - 1))}…`;
}
