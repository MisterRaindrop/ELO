import type { Rectangle } from "electron";

export interface SurfaceWindowExpansionAnchor {
  baseBounds: Rectangle;
  expandedX: number;
  panelWidth: number;
  appliedDeltaWidth: number;
  shiftedLeft: number;
}

export function fitBoundsToWorkArea(bounds: Rectangle, workArea: Rectangle): Rectangle {
  const width = Math.min(bounds.width, workArea.width);
  const height = Math.min(bounds.height, workArea.height);
  const maximumX = workArea.x + workArea.width - width;
  const maximumY = workArea.y + workArea.height - height;

  return {
    x: Math.min(maximumX, Math.max(workArea.x, bounds.x)),
    y: Math.min(maximumY, Math.max(workArea.y, bounds.y)),
    width,
    height,
  };
}

/**
 * Expands a window outward to the right by `panelWidth`, preserving the main pane width.
 * If the right side of the display cannot fit the full expansion, shifts the window left
 * inside `workArea` and records the shift so collapse restores the original coordinates.
 */
export function computeOutwardExpandBounds(
  currentBounds: Rectangle,
  panelWidth: number,
  workArea: Rectangle,
): { bounds: Rectangle; anchor: SurfaceWindowExpansionAnchor | null } {
  const safePanelWidth = Math.max(0, Math.round(panelWidth));
  if (safePanelWidth <= 0) {
    return { bounds: currentBounds, anchor: null };
  }
  const targetWidth = Math.min(workArea.width, currentBounds.width + safePanelWidth);
  const appliedDeltaWidth = Math.max(0, targetWidth - currentBounds.width);
  if (appliedDeltaWidth === 0) {
    return { bounds: currentBounds, anchor: null };
  }
  const maxX = workArea.x + workArea.width - targetWidth;
  const nextX = Math.max(workArea.x, Math.min(currentBounds.x, maxX));
  const shiftedLeft = Math.max(0, currentBounds.x - nextX);
  const nextBounds: Rectangle = {
    x: Math.round(nextX),
    y: Math.round(currentBounds.y),
    width: Math.round(targetWidth),
    height: Math.round(currentBounds.height),
  };
  return {
    bounds: nextBounds,
    anchor: {
      baseBounds: {
        x: Math.round(currentBounds.x),
        y: Math.round(currentBounds.y),
        width: Math.round(currentBounds.width),
        height: Math.round(currentBounds.height),
      },
      expandedX: nextBounds.x,
      panelWidth: safePanelWidth,
      appliedDeltaWidth,
      shiftedLeft,
    },
  };
}

/**
 * Collapses a previously outward-expanded window back by the panel's current width,
 * restoring any display-edge left shift unless the user manually repositioned the window.
 */
export function computeOutwardCollapseBounds(
  currentBounds: Rectangle,
  anchor: SurfaceWindowExpansionAnchor,
  currentPanelWidth: number,
  workArea: Rectangle,
  minWidth: number,
): Rectangle {
  const safePanelWidth = Math.max(0, Math.round(currentPanelWidth));
  const shrink = anchor.appliedDeltaWidth < anchor.panelWidth
    ? Math.min(anchor.appliedDeltaWidth, safePanelWidth)
    : safePanelWidth;
  const nextWidth = Math.max(minWidth, Math.round(currentBounds.width - shrink));
  const shouldRestoreX = anchor.shiftedLeft > 0 && Math.abs(currentBounds.x - anchor.expandedX) <= 2;
  const nextX = shouldRestoreX ? currentBounds.x + anchor.shiftedLeft : currentBounds.x;
  return fitBoundsToWorkArea(
    {
      x: Math.round(nextX),
      y: Math.round(currentBounds.y),
      width: nextWidth,
      height: Math.round(currentBounds.height),
    },
    workArea,
  );
}
