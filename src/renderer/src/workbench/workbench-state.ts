import type {
  HostWorkbenchState,
  WorkbenchEntryRef,
  WorkbenchItemRecord,
} from "../../../shared/contracts";

export function createDefaultWorkbench(hostId: string): HostWorkbenchState {
  return {
    version: 1,
    hostId,
    layout: { kind: "single", ratio: 0.5 },
    toolSidebar: { mode: "hidden", side: "right", width: 300 },
    panes: [{ id: "primary", entries: [] }],
    items: [],
    tabStacks: [],
    reviewComments: [],
  };
}

export function ensureSessionTerminal(
  state: HostWorkbenchState,
  sessionId: string,
  title: string,
  cwd?: string,
): HostWorkbenchState {
  const existing = state.items.find((item) => item.kind === "terminal");
  const pane = state.panes.find((candidate) => candidate.id === state.terminalPaneId)
    ?? state.panes[0];
  const item: WorkbenchItemRecord = existing
    ? { ...existing, title, sessionId }
    : {
        id: `terminal:${state.hostId}`,
        kind: "terminal",
        title,
        sessionId,
      };
  const entry: WorkbenchEntryRef = { kind: "item", id: item.id };
  const hasEntry = pane.entries.some(
    (candidate) => candidate.kind === "item" && candidate.id === item.id,
  );

  return {
    ...state,
    activeSessionId: sessionId,
    terminalPaneId: pane.id,
    toolSidebar: state.toolSidebar.explorerPath || !cwd
      ? state.toolSidebar
      : { ...state.toolSidebar, explorerPath: cwd },
    items: existing
      ? state.items.map((candidate) => candidate.id === existing.id ? item : candidate)
      : [item, ...state.items],
    panes: state.panes.map((candidate) => candidate.id === pane.id
      ? {
          ...candidate,
          entries: hasEntry ? candidate.entries : [entry, ...candidate.entries],
          activeEntryId: item.id,
        }
      : candidate),
  };
}

export function activateWorkbenchEntry(
  state: HostWorkbenchState,
  paneId: string,
  entryId: string,
): HostWorkbenchState {
  return {
    ...state,
    panes: state.panes.map((pane) => pane.id === paneId && pane.entries.some((entry) => entry.id === entryId)
      ? { ...pane, activeEntryId: entryId }
      : pane),
  };
}

export function openWorkbenchItem(
  state: HostWorkbenchState,
  item: WorkbenchItemRecord,
  paneId = state.panes[0].id,
): HostWorkbenchState {
  const existingStack = state.tabStacks.find((stack) => stack.itemIds.includes(item.id));
  if (existingStack) {
    return {
      ...state,
      items: state.items.map((candidate) => candidate.id === item.id ? item : candidate),
      panes: state.panes.map((pane) => pane.id === existingStack.paneId
        ? { ...pane, activeEntryId: existingStack.id }
        : pane),
      tabStacks: state.tabStacks.map((stack) => stack.id === existingStack.id
        ? { ...stack, activeItemId: item.id }
        : stack),
    };
  }
  const existingPane = state.panes.find((candidate) => candidate.entries.some(
    (entry) => entry.kind === "item" && entry.id === item.id,
  ));
  const pane = existingPane
    ?? state.panes.find((candidate) => candidate.id === paneId)
    ?? state.panes[0];
  const existingEntry = Boolean(existingPane);
  return {
    ...state,
    items: state.items.some((candidate) => candidate.id === item.id)
      ? state.items.map((candidate) => candidate.id === item.id ? item : candidate)
      : [...state.items, item],
    panes: state.panes.map((candidate) => candidate.id === pane.id
      ? {
          ...candidate,
          entries: existingEntry
            ? candidate.entries
            : [...candidate.entries, { kind: "item" as const, id: item.id }],
          activeEntryId: item.id,
        }
      : candidate),
  };
}

export function closeWorkbenchEntry(
  state: HostWorkbenchState,
  paneId: string,
  entryId: string,
): HostWorkbenchState {
  const pane = state.panes.find((candidate) => candidate.id === paneId);
  if (!pane) return state;
  const entry = pane.entries.find((candidate) => candidate.id === entryId);
  if (!entry) return state;
  const remainingEntries = pane.entries.filter((candidate) => candidate !== entry);
  const nextActive = pane.activeEntryId === entryId
    ? remainingEntries[Math.max(0, Math.min(pane.entries.indexOf(entry) - 1, remainingEntries.length - 1))]?.id
    : pane.activeEntryId;
  const removedItemIds = entry.kind === "stack"
    ? state.tabStacks.find((stack) => stack.id === entry.id)?.itemIds ?? []
    : [entry.id];

  return {
    ...state,
    ...(removedItemIds.some((itemId) => state.items.find((item) => item.id === itemId)?.kind === "terminal")
      ? { terminalPaneId: undefined, activeSessionId: undefined }
      : {}),
    panes: state.panes.map((candidate) => candidate.id === paneId
      ? { ...candidate, entries: remainingEntries, activeEntryId: nextActive }
      : candidate),
    items: state.items.filter((item) => !removedItemIds.includes(item.id)),
    tabStacks: state.tabStacks.filter((stack) => stack.id !== entry.id),
  };
}

export function removeWorkbenchItems(
  state: HostWorkbenchState,
  predicate: (item: WorkbenchItemRecord) => boolean,
): HostWorkbenchState {
  const removedIds = new Set(state.items.filter(predicate).map((item) => item.id));
  if (!removedIds.size) return state;
  const remainingByStack = new Map(
    state.tabStacks.map((stack) => [
      stack.id,
      stack.itemIds.filter((itemId) => !removedIds.has(itemId)),
    ]),
  );
  const nextStacks = state.tabStacks
    .filter((stack) => (remainingByStack.get(stack.id)?.length ?? 0) >= 2)
    .map((stack) => {
      const itemIds = remainingByStack.get(stack.id)!;
      return {
        ...stack,
        itemIds,
        activeItemId: itemIds.includes(stack.activeItemId) ? stack.activeItemId : itemIds[0],
      };
    });
  const panes = state.panes.map((pane) => {
    const entries = pane.entries.flatMap((entry): WorkbenchEntryRef[] => {
      if (entry.kind === "item") return removedIds.has(entry.id) ? [] : [entry];
      const remaining = remainingByStack.get(entry.id) ?? [];
      if (remaining.length >= 2) return [entry];
      return remaining.length === 1 ? [{ kind: "item", id: remaining[0] }] : [];
    });
    const activeStillExists = entries.some((entry) => entry.id === pane.activeEntryId);
    return {
      ...pane,
      entries,
      activeEntryId: activeStillExists ? pane.activeEntryId : entries.at(-1)?.id,
    };
  });
  const removedTerminal = state.items.some((item) => removedIds.has(item.id) && item.kind === "terminal");
  return {
    ...state,
    ...(removedTerminal ? { terminalPaneId: undefined, activeSessionId: undefined } : {}),
    panes,
    items: state.items.filter((item) => !removedIds.has(item.id)),
    tabStacks: nextStacks,
  };
}

export function toggleWorkbenchSplit(state: HostWorkbenchState): HostWorkbenchState {
  if (state.layout.kind === "single") {
    return {
      ...state,
      layout: { kind: "vertical", ratio: 0.5 },
      panes: [...state.panes, { id: "secondary", entries: [] }],
    };
  }

  const [primary, secondary] = state.panes;
  const mergedEntries = [...primary.entries, ...secondary.entries];
  return {
    ...state,
    layout: { kind: "single", ratio: 0.5 },
    terminalPaneId: state.terminalPaneId === secondary.id ? primary.id : state.terminalPaneId,
    panes: [{
      ...primary,
      entries: mergedEntries,
      activeEntryId: primary.activeEntryId ?? secondary.activeEntryId,
    }],
    tabStacks: state.tabStacks.map((stack) => stack.paneId === secondary.id
      ? { ...stack, paneId: primary.id }
      : stack),
  };
}

export function moveEntryToPane(
  state: HostWorkbenchState,
  entryId: string,
  targetPaneId: string,
): HostWorkbenchState {
  const source = state.panes.find((pane) => pane.entries.some((entry) => entry.id === entryId));
  const target = state.panes.find((pane) => pane.id === targetPaneId);
  if (!source || !target || source.id === target.id) return state;
  const entry = source.entries.find((candidate) => candidate.id === entryId)!;
  return {
    ...state,
    terminalPaneId: entry.kind === "item" && state.items.find((item) => item.id === entry.id)?.kind === "terminal"
      ? target.id
      : state.terminalPaneId,
    panes: state.panes.map((pane) => {
      if (pane.id === source.id) {
        const entries = pane.entries.filter((candidate) => candidate.id !== entryId);
        return {
          ...pane,
          entries,
          activeEntryId: pane.activeEntryId === entryId ? entries.at(-1)?.id : pane.activeEntryId,
        };
      }
      if (pane.id === target.id) {
        return { ...pane, entries: [...pane.entries, entry], activeEntryId: entryId };
      }
      return pane;
    }),
    tabStacks: entry.kind === "stack"
      ? state.tabStacks.map((stack) => stack.id === entry.id ? { ...stack, paneId: target.id } : stack)
      : state.tabStacks,
  };
}

export function stackWorkbenchItems(
  state: HostWorkbenchState,
  sourceItemId: string,
  targetItemId: string,
): HostWorkbenchState {
  if (sourceItemId === targetItemId) return state;
  const sourceItem = state.items.find((item) => item.id === sourceItemId);
  const targetItem = state.items.find((item) => item.id === targetItemId);
  if (!sourceItem || !targetItem || sourceItem.kind === "terminal" || targetItem.kind === "terminal") {
    return state;
  }
  const pane = state.panes.find((candidate) =>
    candidate.entries.some((entry) => entry.kind === "item" && entry.id === targetItemId),
  );
  const sourcePane = state.panes.find((candidate) =>
    candidate.entries.some((entry) => entry.kind === "item" && entry.id === sourceItemId),
  );
  if (!pane || !sourcePane) return state;

  const stackId = `stack:${targetItemId}`;
  const targetIndex = pane.entries.findIndex((entry) => entry.id === targetItemId);
  const stackEntry: WorkbenchEntryRef = { kind: "stack", id: stackId };
  return {
    ...state,
    panes: state.panes.map((candidate) => {
      const withoutSource = candidate.entries.filter((entry) => entry.id !== sourceItemId);
      if (candidate.id !== pane.id) {
        return {
          ...candidate,
          entries: withoutSource,
          activeEntryId: candidate.activeEntryId === sourceItemId
            ? withoutSource.at(-1)?.id
            : candidate.activeEntryId,
        };
      }
      const withoutBoth = withoutSource.filter((entry) => entry.id !== targetItemId);
      withoutBoth.splice(Math.min(targetIndex, withoutBoth.length), 0, stackEntry);
      return { ...candidate, entries: withoutBoth, activeEntryId: stackId };
    }),
    tabStacks: [...state.tabStacks, {
      id: stackId,
      paneId: pane.id,
      itemIds: [targetItemId, sourceItemId],
      activeItemId: targetItemId,
    }],
  };
}

export function addWorkbenchItemToStack(
  state: HostWorkbenchState,
  sourceItemId: string,
  stackId: string,
): HostWorkbenchState {
  const item = state.items.find((candidate) => candidate.id === sourceItemId);
  const stack = state.tabStacks.find((candidate) => candidate.id === stackId);
  const sourcePane = state.panes.find((pane) =>
    pane.entries.some((entry) => entry.kind === "item" && entry.id === sourceItemId),
  );
  if (!item || item.kind === "terminal" || !stack || !sourcePane || stack.itemIds.includes(item.id)) {
    return state;
  }
  return {
    ...state,
    panes: state.panes.map((pane) => {
      const entries = pane.entries.filter((entry) => entry.id !== sourceItemId);
      if (pane.id === stack.paneId) return { ...pane, entries, activeEntryId: stack.id };
      return {
        ...pane,
        entries,
        activeEntryId: pane.activeEntryId === sourceItemId ? entries.at(-1)?.id : pane.activeEntryId,
      };
    }),
    tabStacks: state.tabStacks.map((candidate) => candidate.id === stackId
      ? { ...candidate, itemIds: [...candidate.itemIds, sourceItemId], activeItemId: sourceItemId }
      : candidate),
  };
}

export function closeWorkbenchStackItem(
  state: HostWorkbenchState,
  stackId: string,
  itemId: string,
): HostWorkbenchState {
  const stack = state.tabStacks.find((candidate) => candidate.id === stackId);
  if (!stack || !stack.itemIds.includes(itemId)) return state;
  const remaining = stack.itemIds.filter((candidate) => candidate !== itemId);
  if (remaining.length === 0) return closeWorkbenchEntry(state, stack.paneId, stack.id);
  if (remaining.length === 1) {
    return {
      ...state,
      panes: state.panes.map((pane) => pane.id === stack.paneId
        ? {
            ...pane,
            entries: pane.entries.map((entry) => entry.kind === "stack" && entry.id === stack.id
              ? { kind: "item" as const, id: remaining[0] }
              : entry),
            activeEntryId: pane.activeEntryId === stack.id ? remaining[0] : pane.activeEntryId,
          }
        : pane),
      items: state.items.filter((item) => item.id !== itemId),
      tabStacks: state.tabStacks.filter((candidate) => candidate.id !== stack.id),
    };
  }
  return {
    ...state,
    items: state.items.filter((item) => item.id !== itemId),
    tabStacks: state.tabStacks.map((candidate) => candidate.id === stack.id
      ? {
          ...candidate,
          itemIds: remaining,
          activeItemId: candidate.activeItemId === itemId ? remaining[0] : candidate.activeItemId,
        }
      : candidate),
  };
}

export function setToolSidebar(
  state: HostWorkbenchState,
  mode: HostWorkbenchState["toolSidebar"]["mode"],
): HostWorkbenchState {
  return { ...state, toolSidebar: { ...state.toolSidebar, mode } };
}
