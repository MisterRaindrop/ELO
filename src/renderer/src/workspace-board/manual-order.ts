// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// Sparse manual ordering and group-drop reordering for Workspace Board lanes and sidebar worktree rows.

export interface WorktreeManualOrderUpdate {
  manualOrder: number;
}

export interface WorktreeDragGroup {
  key: string;
  worktreeIds: readonly string[];
}

const MANUAL_ORDER_STRIDE = 1000;

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function appendIds(target: string[], ids: readonly string[]): void {
  for (const id of ids) target.push(id);
}

function insertIds(target: string[], index: number, ids: readonly string[]): void {
  const tail = target.splice(index);
  appendIds(target, ids);
  appendIds(target, tail);
}

function buildFallbackManualOrderUpdates(
  orderedIds: readonly string[],
  now: number,
): Map<string, WorktreeManualOrderUpdate> {
  const updates = new Map<string, WorktreeManualOrderUpdate>();
  for (let index = 0; index < orderedIds.length; index += 1) {
    updates.set(orderedIds[index]!, { manualOrder: now - index * MANUAL_ORDER_STRIDE });
  }
  return updates;
}

function mergeVisibleOrderIntoKnownOrder(
  knownIds: readonly string[],
  visibleOrder: readonly string[],
): string[] {
  const uniqueKnownIds = [...new Set(knownIds)];
  const knownSet = new Set(uniqueKnownIds);
  const uniqueVisibleOrder = [...new Set(visibleOrder)];
  const knownVisibleOrder = uniqueVisibleOrder.filter((id) => knownSet.has(id));
  const visibleSet = new Set(knownVisibleOrder);

  const merged: string[] = [];
  let visibleIndex = 0;
  for (const id of uniqueKnownIds) {
    if (visibleSet.has(id)) {
      merged.push(knownVisibleOrder[visibleIndex] ?? id);
      visibleIndex += 1;
      continue;
    }
    merged.push(id);
  }
  merged.push(...uniqueVisibleOrder.filter((id) => !knownSet.has(id)));
  return merged;
}

function getManualOrderRank(
  rankByWorktreeId: ReadonlyMap<string, number>,
  worktreeId: string | undefined,
): number | null {
  if (!worktreeId) return null;
  const rank = rankByWorktreeId.get(worktreeId);
  return typeof rank === "number" && Number.isFinite(rank) ? rank : null;
}

export function buildSparseManualOrderUpdates(args: {
  orderedIds: readonly string[];
  movedIds: readonly string[];
  rankByWorktreeId?: ReadonlyMap<string, number>;
  allWorktreeIds: readonly string[];
  now: number;
}): Map<string, WorktreeManualOrderUpdate> {
  const movedSet = new Set(args.movedIds);
  const orderedMovedIds = args.orderedIds.filter((id) => movedSet.has(id));
  if (orderedMovedIds.length === 0) return new Map();

  if (!args.rankByWorktreeId) {
    return buildFallbackManualOrderUpdates(
      mergeVisibleOrderIntoKnownOrder(args.allWorktreeIds, args.orderedIds),
      args.now,
    );
  }

  if (args.allWorktreeIds.some((id) => getManualOrderRank(args.rankByWorktreeId!, id) === null)) {
    return buildFallbackManualOrderUpdates(
      mergeVisibleOrderIntoKnownOrder(args.allWorktreeIds, args.orderedIds),
      args.now,
    );
  }

  const firstMovedIndex = args.orderedIds.findIndex((id) => movedSet.has(id));
  let lastMovedIndex = -1;
  for (let index = args.orderedIds.length - 1; index >= 0; index -= 1) {
    if (movedSet.has(args.orderedIds[index]!)) {
      lastMovedIndex = index;
      break;
    }
  }
  let beforeId: string | undefined;
  for (let index = firstMovedIndex - 1; index >= 0; index -= 1) {
    const candidate = args.orderedIds[index]!;
    if (!movedSet.has(candidate)) {
      beforeId = candidate;
      break;
    }
  }
  let afterId: string | undefined;
  for (let index = lastMovedIndex + 1; index < args.orderedIds.length; index += 1) {
    const candidate = args.orderedIds[index]!;
    if (!movedSet.has(candidate)) {
      afterId = candidate;
      break;
    }
  }

  const beforeRank = getManualOrderRank(args.rankByWorktreeId, beforeId);
  const afterRank = getManualOrderRank(args.rankByWorktreeId, afterId);
  if ((beforeId !== undefined && beforeRank === null) || (afterId !== undefined && afterRank === null)) {
    return buildFallbackManualOrderUpdates(
      mergeVisibleOrderIntoKnownOrder(args.allWorktreeIds, args.orderedIds),
      args.now,
    );
  }

  const nextRanks: number[] = [];
  if (beforeRank === null && afterRank === null) {
    for (let index = 0; index < orderedMovedIds.length; index += 1) {
      nextRanks.push(args.now - index * MANUAL_ORDER_STRIDE);
    }
  } else if (beforeRank === null) {
    const start = Math.max(args.now, afterRank! + orderedMovedIds.length * MANUAL_ORDER_STRIDE);
    for (let index = 0; index < orderedMovedIds.length; index += 1) {
      nextRanks.push(start - index * MANUAL_ORDER_STRIDE);
    }
  } else if (afterRank === null) {
    for (let index = 0; index < orderedMovedIds.length; index += 1) {
      nextRanks.push(beforeRank - (index + 1) * MANUAL_ORDER_STRIDE);
    }
  } else {
    const gap = beforeRank - afterRank;
    if (gap <= orderedMovedIds.length) {
      return buildFallbackManualOrderUpdates(
        mergeVisibleOrderIntoKnownOrder(args.allWorktreeIds, args.orderedIds),
        args.now,
      );
    }
    const step = gap / (orderedMovedIds.length + 1);
    for (let index = 0; index < orderedMovedIds.length; index += 1) {
      nextRanks.push(beforeRank - step * (index + 1));
    }
  }

  const updates = new Map<string, WorktreeManualOrderUpdate>();
  orderedMovedIds.forEach((id, index) => {
    const manualOrder = nextRanks[index];
    if (manualOrder !== undefined && Number.isFinite(manualOrder)) {
      updates.set(id, { manualOrder });
    }
  });
  return updates;
}

export function moveWorktreeIdsWithinGroup(
  groupIds: readonly string[],
  draggedIds: readonly string[],
  dropIndex: number,
): string[] {
  if (groupIds.length === 0 || draggedIds.length === 0) return [...groupIds];
  const groupIdSet = new Set(groupIds);
  const draggedSet = new Set<string>();
  for (const id of draggedIds) {
    if (groupIdSet.has(id)) draggedSet.add(id);
  }
  const orderedDraggedIds = groupIds.filter((id) => draggedSet.has(id));
  if (orderedDraggedIds.length === 0) return [...groupIds];

  const boundedDropIndex = Math.max(0, Math.min(groupIds.length, dropIndex));
  let removedBeforeDrop = 0;
  for (let index = 0; index < boundedDropIndex; index += 1) {
    if (draggedSet.has(groupIds[index]!)) removedBeforeDrop += 1;
  }

  const remaining = groupIds.filter((id) => !draggedSet.has(id));
  const insertAt = Math.max(0, Math.min(remaining.length, boundedDropIndex - removedBeforeDrop));
  const next = remaining.slice();
  insertIds(next, insertAt, orderedDraggedIds);
  return next;
}

export function buildManualOrderUpdatesForGroupDrop(args: {
  groups: readonly WorktreeDragGroup[];
  targetGroupKey: string;
  draggedIds: readonly string[];
  dropIndex: number;
  now: number;
  rankByWorktreeId?: ReadonlyMap<string, number>;
  allWorktreeIds: readonly string[];
}): {
  changed: boolean;
  orderedIds: string[];
  updates: Map<string, WorktreeManualOrderUpdate>;
} {
  const draggedSet = new Set<string>(args.draggedIds);
  const orderedDraggedIds: string[] = [];
  for (const group of args.groups) {
    for (const id of group.worktreeIds) {
      if (draggedSet.has(id) && !orderedDraggedIds.includes(id)) {
        orderedDraggedIds.push(id);
      }
    }
  }
  // Include dragged ids that may come from outside current board filter.
  for (const id of args.draggedIds) {
    if (!orderedDraggedIds.includes(id)) orderedDraggedIds.push(id);
  }
  if (orderedDraggedIds.length === 0) {
    return {
      changed: false,
      orderedIds: args.groups.flatMap((group) => group.worktreeIds),
      updates: new Map(),
    };
  }

  const orderedIds: string[] = [];
  let changed = false;
  for (const group of args.groups) {
    let ids: string[];
    if (group.key === args.targetGroupKey) {
      const boundedDropIndex = Math.max(0, Math.min(group.worktreeIds.length, args.dropIndex));
      let removedBeforeDrop = 0;
      for (let index = 0; index < boundedDropIndex; index += 1) {
        if (draggedSet.has(group.worktreeIds[index]!)) removedBeforeDrop += 1;
      }
      ids = group.worktreeIds.filter((id) => !draggedSet.has(id));
      insertIds(
        ids,
        Math.max(0, Math.min(ids.length, boundedDropIndex - removedBeforeDrop)),
        orderedDraggedIds,
      );
    } else {
      ids = group.worktreeIds.filter((id) => !draggedSet.has(id));
    }
    if (!arraysEqual(ids, group.worktreeIds)) changed = true;
    appendIds(orderedIds, ids);
  }

  if (!changed) return { changed, orderedIds, updates: new Map() };
  return {
    changed,
    orderedIds,
    updates: buildSparseManualOrderUpdates({
      orderedIds,
      movedIds: orderedDraggedIds,
      rankByWorktreeId: args.rankByWorktreeId,
      allWorktreeIds: args.allWorktreeIds,
      now: args.now,
    }),
  };
}

export function shouldWriteManualOrderForGroupDrop(args: {
  sortBy: string;
  sourceGroupKeys: readonly string[];
  targetGroupKey: string;
}): boolean {
  if (args.sortBy === "manual") return true;
  return (
    args.sourceGroupKeys.length > 0
    && args.sourceGroupKeys.every((sourceGroupKey) => sourceGroupKey === args.targetGroupKey)
  );
}
