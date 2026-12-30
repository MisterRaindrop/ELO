import { useCallback, useRef, useState, type DragEvent } from "react";

export const COMPOSER_IMAGE_TYPES = /^image\/(?:png|jpeg|gif|webp)$/u;

function hasFileTransfer(dataTransfer: DataTransfer | null): boolean {
  if (!dataTransfer) return false;
  if (Array.from(dataTransfer.types ?? []).includes("Files")) return true;
  return Array.from(dataTransfer.items ?? []).some((item) => item.kind === "file");
}

function hasImageHint(dataTransfer: DataTransfer | null): boolean {
  if (!dataTransfer) return false;
  const items = Array.from(dataTransfer.items ?? []);
  if (items.length > 0) {
    return items.some((item) => item.kind === "file" && (!item.type || COMPOSER_IMAGE_TYPES.test(item.type)));
  }
  return hasFileTransfer(dataTransfer);
}

export interface UseImageFileDropOptions {
  disabled?: boolean;
  onDropImages(files: File[]): void;
  onUnsupported?(): void;
}

export interface ImageFileDropBindings {
  dragging: boolean;
  onDragEnter(event: DragEvent<HTMLElement>): void;
  onDragOver(event: DragEvent<HTMLElement>): void;
  onDragLeave(event: DragEvent<HTMLElement>): void;
  onDrop(event: DragEvent<HTMLElement>): void;
}

/**
 * Shared image drag-and-drop handler for composers. Uses a depth counter so crossing child
 * elements never flickers the drop ring, and ignores non-file drags (e.g. session/worktree drags).
 */
export function useImageFileDrop({
  disabled = false,
  onDropImages,
  onUnsupported,
}: UseImageFileDropOptions): ImageFileDropBindings {
  const depthRef = useRef(0);
  const [dragging, setDragging] = useState(false);

  const reset = useCallback((): void => {
    depthRef.current = 0;
    setDragging(false);
  }, []);

  const onDragEnter = useCallback((event: DragEvent<HTMLElement>): void => {
    if (disabled || !hasImageHint(event.dataTransfer)) return;
    event.preventDefault();
    depthRef.current += 1;
    setDragging(true);
  }, [disabled]);

  const onDragOver = useCallback((event: DragEvent<HTMLElement>): void => {
    if (disabled || !hasImageHint(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    if (!dragging) setDragging(true);
  }, [disabled, dragging]);

  const onDragLeave = useCallback((event: DragEvent<HTMLElement>): void => {
    if (depthRef.current <= 0) return;
    depthRef.current = Math.max(0, depthRef.current - 1);
    if (depthRef.current === 0) setDragging(false);
    // Guard against missed dragleave when pointer leaves the container completely.
    const related = event.relatedTarget;
    if (!related || (related instanceof Node && !event.currentTarget.contains(related))) {
      depthRef.current = 0;
      setDragging(false);
    }
  }, []);

  const onDrop = useCallback((event: DragEvent<HTMLElement>): void => {
    const active = depthRef.current > 0 || dragging || hasFileTransfer(event.dataTransfer);
    reset();
    if (disabled || !active) return;
    const allFiles = Array.from(event.dataTransfer?.files ?? []);
    if (allFiles.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    const images = allFiles.filter((file) => COMPOSER_IMAGE_TYPES.test(file.type));
    if (images.length > 0) {
      onDropImages(images);
    } else {
      onUnsupported?.();
    }
  }, [disabled, dragging, onDropImages, onUnsupported, reset]);

  return { dragging: !disabled && dragging, onDragEnter, onDragOver, onDragLeave, onDrop };
}
