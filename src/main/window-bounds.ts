import type { Rectangle } from "electron";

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
