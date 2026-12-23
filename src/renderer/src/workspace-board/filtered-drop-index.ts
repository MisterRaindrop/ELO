// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// Translates a drop index on a search-filtered lane into the corresponding index on the full lane.

function isSameLane(fullLaneIds: readonly string[], renderedIds: readonly string[]): boolean {
  return (
    renderedIds.length === fullLaneIds.length
    && renderedIds.every((id, index) => id === fullLaneIds[index])
  );
}

function indexInFullLane(
  fullLaneIds: readonly string[],
  worktreeId: string,
  fallbackIndex: number,
): number {
  const index = fullLaneIds.indexOf(worktreeId);
  return index === -1 ? fallbackIndex : index;
}

export function resolveFullLaneDropIndex(args: {
  fullLaneIds: readonly string[];
  renderedIds: readonly string[];
  filteredDropIndex: number;
}): number {
  const { fullLaneIds, renderedIds, filteredDropIndex } = args;
  if (isSameLane(fullLaneIds, renderedIds)) return filteredDropIndex;
  if (renderedIds.length === 0) return fullLaneIds.length;
  if (filteredDropIndex <= 0) return indexInFullLane(fullLaneIds, renderedIds[0]!, 0);
  if (filteredDropIndex >= renderedIds.length) {
    const lastIndex = indexInFullLane(fullLaneIds, renderedIds.at(-1)!, fullLaneIds.length - 1);
    return Math.min(fullLaneIds.length, lastIndex + 1);
  }
  return indexInFullLane(fullLaneIds, renderedIds[filteredDropIndex]!, fullLaneIds.length);
}
