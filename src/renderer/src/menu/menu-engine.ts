import {
  type CommandId,
  commandIds,
  commandLabels,
  ELO_COMMANDS,
  ELO_MENUS,
  type MenuId,
  type MenuLanguage,
  type MenuZone,
  type ObjectMenuId,
} from "./command-registry";

export interface MenuContext {
  language?: MenuLanguage;
  /** A menu already implies its target. A palette defaults to no selection. */
  target?: ObjectMenuId | null;
  flags?: Readonly<Record<string, boolean>>;
  values?: Partial<Record<CommandId, string>>;
  /** Unsupported commands are omitted. Only dependent view controls can be grey. */
  disabled?: readonly CommandId[];
}

export interface ResolvedCommand {
  id: CommandId;
  label: string;
  full: string;
  find: string;
  icon?: string;
  key?: string;
  danger?: boolean;
  disabled?: boolean;
  kind?: "check" | "radio";
  checked?: boolean;
  value?: string;
  items?: ResolvedCommand[];
  menuId?: MenuId;
}

export interface MenuSection {
  zone?: MenuZone;
  separatorBefore: boolean;
  items: ResolvedCommand[];
}

function resolveCommand(id: CommandId, context: MenuContext): ResolvedCommand[] {
  const { flags = {}, language = "zh-CN", values } = context;
  const command = ELO_COMMANDS[id];
  if (
    command.when &&
    !command.when.split(" ").every((flag) => (flag.startsWith("!") ? !flags[flag.slice(1)] : !!flags[flag]))
  )
    return [];

  const disabled = context.disabled?.includes(id) || (id === "list.sort" && values?.["list.group"] === "group.status");
  if (disabled && id !== "list.sort" && id !== "list.group") return [];

  const item: ResolvedCommand = {
    id,
    ...commandLabels(id, language, flags),
    icon: command.icon,
    danger: command.danger,
    menuId: command.menuId,
  };
  if (disabled) item.disabled = true;
  if (command.check) {
    item.kind = "check";
    item.checked = !!flags[command.check];
  }
  if (command.items) {
    const choices = command.items
      .flatMap((child) => resolveCommand(child, context))
      .map((choice) => ({
        ...choice,
        kind: "radio" as const,
        checked: values?.[id] === choice.id,
        disabled: item.disabled,
      }));
    // M10 applies to the choices that are actually available, even after filtering.
    if (choices.length < 3) return choices;
    item.items = choices;
    item.value = choices.find((choice) => choice.checked)?.label;
  }
  return [item];
}

/** Section order comes directly from the audited groups. Never emit an empty zone. */
export function resolveMenu(menuId: MenuId, context: MenuContext = {}): MenuSection[] {
  const menu = ELO_MENUS[menuId];
  if (menu.kind === "object" && context.target !== undefined && context.target !== menuId) return [];
  if (menuId === "text" && !context.flags?.selection && !context.flags?.editable) return [];
  const sections: MenuSection[] = [];
  for (const group of menu.groups) {
    const items = group.flatMap((id) => resolveCommand(id, context));
    if (items.length)
      sections.push({
        zone: ELO_COMMANDS[items[0].id].zone,
        separatorBefore: sections.length > 0,
        items,
      });
  }
  return sections;
}

export interface MenuPoint {
  x: number;
  y: number;
}
export type MenuRect = Pick<DOMRectReadOnly, "left" | "right" | "top" | "bottom">;
interface Size {
  width: number;
  height: number;
}
interface PositionOptions {
  mode?: "button" | "pointer" | "submenu";
  align?: "start" | "end";
  maxHeight?: number;
}

const EDGE = 5;
const GAP = 4;
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(n, max));

/** Viewport coordinates for fixed menus. Apply maxWidth/maxHeight and overflow-y: auto. */
export function computeMenuPosition(
  anchor: MenuRect | MenuPoint,
  menuSize: Size,
  viewport: Size,
  options: PositionOptions = {},
) {
  const rect = "left" in anchor ? anchor : { left: anchor.x, right: anchor.x, top: anchor.y, bottom: anchor.y };
  const mode = options.mode ?? ("left" in anchor ? "button" : "pointer");
  const gap = mode === "button" ? GAP : 0;
  const maxWidth = Math.max(0, viewport.width - 2 * EDGE);
  const width = Math.min(maxWidth, menuSize.width);
  let maxHeight = Math.max(0, Math.min(options.maxHeight ?? 480, viewport.height - 2 * EDGE));
  let side: "left" | "right" | "top" | "bottom";
  let left: number;
  let top: number;
  if (mode === "submenu") {
    const right = viewport.width - EDGE - rect.right;
    const leftSpace = rect.left - EDGE;
    side = right < width && leftSpace > right ? "left" : "right";
    left = side === "left" ? rect.left - width : rect.right;
    top = rect.top - EDGE; // align the first row after the menu's inset
  } else {
    const above = rect.top - gap - EDGE;
    const below = viewport.height - rect.bottom - gap - EDGE;
    const flip = Math.min(menuSize.height, maxHeight) > below && above > below;
    side = flip ? "top" : "bottom";
    maxHeight = Math.max(0, Math.min(maxHeight, flip ? above : below));
    top = flip ? rect.top - gap - Math.min(menuSize.height, maxHeight) : rect.bottom + gap;
    const end = rect.right - width;
    const alignEnd = options.align === "end" ? end >= EDGE : rect.left + width > viewport.width - EDGE;
    left = alignEnd ? end : rect.left;
  }
  return {
    left: clamp(left, EDGE, viewport.width - EDGE - width),
    top: clamp(top, EDGE, viewport.height - EDGE - Math.min(menuSize.height, maxHeight)),
    side,
    maxWidth,
    maxHeight,
    scrollable: menuSize.height > maxHeight,
  };
}

/** Interpolate the two edges of the safe triangle, for either submenu direction. */
function headingToSubmenu(from: MenuPoint, point: MenuPoint, sub: MenuRect): boolean {
  const near = sub.left >= from.x ? sub.left : sub.right;
  const t = (point.x - from.x) / (near - from.x);
  if (!(t > 0 && t <= 1)) return false;
  return point.y >= from.y + (sub.top - 8 - from.y) * t - 2 && point.y <= from.y + (sub.bottom + 8 - from.y) * t + 2;
}

/** Record movement on the parent, hover a candidate, cancel on leaving or entering its flyout. */
export function createSubmenuIntentTracker() {
  const track: MenuPoint[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let candidate: string | undefined;
  let waitingForDwell = false;
  const move = (point: MenuPoint) => {
    track.push(point);
    if (track.length > 5) track.shift();
  };
  const cancel = () => {
    clearTimeout(timer);
    candidate = undefined;
    track.length = 0;
  };
  function hover(id: string, point: MenuPoint, open: () => void, submenu?: MenuRect) {
    if (
      submenu &&
      point.x >= submenu.left &&
      point.x <= submenu.right &&
      point.y >= submenu.top &&
      point.y <= submenu.bottom
    )
      return cancel();
    const safe = !!submenu && !!track.length && headingToSubmenu(track[0], point, submenu);
    move(point);
    if (candidate === id && !waitingForDwell) return;
    clearTimeout(timer);
    candidate = id;
    waitingForDwell = safe;
    timer = setTimeout(
      () => {
        waitingForDwell = false;
        open();
      },
      safe ? 300 : 100,
    );
  }
  return { move, hover, cancel };
}

export interface TypeaheadItem {
  label: string;
  id?: string;
  find?: string;
}

/** Start after the active row, then refine in place. Repeated initials cycle. */
export function createTypeaheadMatcher() {
  let prefix = "";
  let last = -Infinity;
  function match(key: string, items: readonly TypeaheadItem[], active = -1, now = Date.now()): number {
    if (now - last >= 500) prefix = "";
    last = now;
    const char = key.toLowerCase();
    const scan = (term: string, start: number) => {
      for (let i = 0; i < items.length; ++i) {
        const index = (start + i) % items.length;
        const { label, id, find } = items[index];
        if (
          [label, id, id?.split(/[.:]/).at(-1), ...(find?.split(" ") ?? [])].some((word) =>
            word?.trim().toLowerCase().startsWith(term),
          )
        )
          return index;
      }
      return -1;
    };
    let next = prefix + char;
    let at = scan(next, prefix && active >= 0 ? active : active + 1);
    if (at < 0 && prefix) {
      next = char;
      at = scan(char, active + 1);
    }
    prefix = at >= 0 ? next : "";
    return at;
  }
  return {
    match,
    reset: () => {
      prefix = "";
    },
  };
}

const menuIds = Object.keys(ELO_MENUS) as MenuId[];
const placed = new Set<CommandId>();
for (const menu of Object.values(ELO_MENUS)) {
  for (const id of menu.groups.flat()) {
    placed.add(id);
    for (const child of ELO_COMMANDS[id].items ?? []) placed.add(child);
  }
}
const paletteOnly = commandIds.filter((id) => !placed.has(id));

function paletteItems(context: MenuContext): ResolvedCommand[] {
  const items: ResolvedCommand[] = [];
  function include(item: ResolvedCommand) {
    const command = ELO_COMMANDS[item.id];
    if (command.system || command.trigger || item.id === "app.palette" || item.disabled) return;
    items.push(item);
    item.items?.forEach(include);
  }
  const state = { ...context, target: context.target ?? null };
  for (const menuId of menuIds) {
    for (const section of resolveMenu(menuId, state)) section.items.forEach(include);
  }
  for (const id of paletteOnly) resolveCommand(id, state).forEach(include);
  return items;
}

interface PaletteSearchOptions {
  recent?: readonly string[];
  onRecentChange?(recent: readonly string[]): void;
}

/** Recency is keyed by stable ids, including dynamic chat/session ids, never by labels. */
export function createPaletteSearch(options: PaletteSearchOptions = {}) {
  let recent = [...new Set(options.recent)].slice(0, 5);
  function record(id: string) {
    recent = [id, ...recent.filter((previous) => previous !== id)].slice(0, 5);
    options.onRecentChange?.([...recent]);
  }
  function order<T extends { id: string }>(items: readonly T[]): T[] {
    if (!recent.length) return [...items];
    const first: T[] = [];
    const rest: T[] = [];
    for (const item of items) {
      const rank = recent.indexOf(item.id);
      if (rank < 0) rest.push(item);
      else first[rank] = item;
    }
    return first.filter(Boolean).concat(rest);
  }
  function search(query: string, context: MenuContext = {}) {
    const items = paletteItems(context);
    const words = query.toLowerCase().trim().split(/\s+/u);
    if (!words[0]) return order(items);
    const prefix: ResolvedCommand[] = [];
    const partial: ResolvedCommand[] = [];
    for (const item of items) {
      const names = [item.full, item.label, item.id, ...item.find.split(" ")].map((name) => name.toLowerCase());
      if (!words.every((word) => names.some((name) => name.includes(word)))) continue;
      (names.some((name) => name.startsWith(words[0])) ? prefix : partial).push(item);
    }
    return prefix.concat(partial);
  }
  return {
    search,
    record,
    order,
    get recent(): readonly string[] {
      return [...recent];
    },
  };
}
