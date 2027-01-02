import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeMenuPosition,
  createPaletteSearch,
  createSubmenuIntentTracker,
  createTypeaheadMatcher,
  type MenuContext,
  type MenuId,
  resolveMenu,
} from "./index";

afterEach(() => vi.useRealTimers());

function rows(id: MenuId, context?: MenuContext) {
  return resolveMenu(id, context).flatMap((section) => section.items);
}

describe("menu resolution", () => {
  it("retains non-empty zones in edit/open/end order and only separates adjacent visible sections", () => {
    const flags = { canFork: true, running: true, pinned: true, archivable: true, unread: true };
    const menu = resolveMenu("conversation", { flags });
    expect(menu.map(({ zone, separatorBefore }) => [zone, separatorBefore])).toEqual([
      ["edit", false],
      ["open", true],
      ["end", true],
    ]);
    expect(menu[0].items.map((item) => item.label)).toEqual(["重命名", "取消固定", "标为已读"]);
    expect(menu[1].items.map((item) => item.id)).toEqual(["chat.fork"]);
    expect(menu[2].items.map((item) => item.id)).toEqual(["chat.stop", "chat.archive", "chat.delete"]);
    expect(menu[2].items.at(-1)).toMatchObject({ danger: true, icon: "trash" });
    expect(resolveMenu("conversation").map((section) => section.zone)).toEqual(["edit", "end"]);
    expect(rows("conversation").map((item) => item.label)).toEqual(["重命名", "固定", "删除"]);
  });

  it("never shows live actions for an archived target even with stale running flags", () => {
    const flags = { archived: true, running: true, pinned: true, canShare: true, archivable: true };
    const menu = resolveMenu("conversation", { flags, language: "en" });
    expect(menu).toHaveLength(1);
    expect(menu[0].separatorBefore).toBe(false);
    expect(menu[0].items.map((item) => item.label)).toEqual(["Restore", "Delete permanently"]);
    expect(rows("rowActions")[0].menuId).toBe("conversation");
    expect(rows("conversation", { target: "tab" })).toEqual([]);
    expect(rows("conversation", { target: null })).toEqual([]);
  });

  it("hides unavailable rows, supports check and radio state and flattens small submenus", () => {
    expect(rows("file", { disabled: ["file.preview", "file.copy-path"] })).toEqual([]);
    const view = rows("viewMenu", {
      flags: { onlyArchived: true, archivable: true },
      values: { "list.group": "group.status" },
    });
    expect(view[0].value).toBe("状态");
    expect(view[0].items?.[1]).toMatchObject({ kind: "radio", checked: true });
    expect(view[1]).toMatchObject({ id: "list.sort", disabled: true });
    expect(view[2]).toMatchObject({ kind: "check", checked: true });
    const flat = rows("viewMenu", { disabled: ["sort.manual"] });
    expect(flat.map((item) => item.id)).toEqual(["list.group", "sort.recent", "sort.name"]);
    expect(flat[1].items).toBeUndefined();
    expect(rows("project", { flags: { local: true, pinned: true } })[1].label).toBe("取消固定");
    expect(rows("terminal", { flags: { canSplitDown: true } }).find((item) => item.key === "⇧⌘D")?.id).toBe(
      "terminal.split-down",
    );
  });

  it("only offers appropriate text operations for a selection or editable field", () => {
    expect(rows("text")).toEqual([]);
    expect(rows("text", { flags: { selection: true } }).map((item) => item.key)).toEqual(["⌘C", "⌘A"]);
    expect(rows("text", { flags: { editable: true } }).map((item) => item.key)).toEqual(["⌘V", "⌘A"]);
    expect(rows("text", { flags: { selection: true, editable: true } }).map((item) => item.key)).toEqual([
      "⌘X",
      "⌘C",
      "⌘V",
      "⌘A",
    ]);
  });
});

describe("fixed menu placement", () => {
  const viewport = { width: 800, height: 600 };
  const size = { width: 180, height: 120 };
  const trigger = { left: 100, right: 140, top: 150, bottom: 180 };

  it("leaves 4px below buttons and flips up and end-aligns at the bottom right", () => {
    expect(computeMenuPosition(trigger, size, viewport)).toMatchObject({
      left: 100,
      top: 184,
      side: "bottom",
      scrollable: false,
    });
    expect(computeMenuPosition({ left: 750, right: 790, top: 560, bottom: 590 }, size, viewport)).toMatchObject({
      left: 610,
      top: 436,
      side: "top",
    });
    expect(computeMenuPosition({ left: 615, right: 650, top: 436, bottom: 471 }, size, viewport)).toMatchObject({
      left: 615,
      top: 475,
      side: "bottom",
    });
  });

  it("anchors a corner to a pointer without a gap, clamps both edges and caps scrolling", () => {
    expect(computeMenuPosition({ x: 780, y: 591 }, size, viewport)).toMatchObject({ left: 600, top: 471 });
    expect(computeMenuPosition({ x: 100, y: 100 }, size, viewport)).toMatchObject({ left: 100, top: 100 });
    expect(computeMenuPosition({ x: 0, y: 0 }, { width: 900, height: 900 }, viewport)).toMatchObject({
      left: 5,
      top: 5,
      maxHeight: 480,
      maxWidth: 790,
      scrollable: true,
    });
    expect(computeMenuPosition(trigger, { width: 180, height: 600 }, viewport)).toMatchObject({
      top: 184,
      maxHeight: 411,
      scrollable: true,
    });
    expect(computeMenuPosition({ x: 130, y: 340 }, { width: 100, height: 700 }, viewport)).toMatchObject({
      top: 5,
      maxHeight: 335,
      scrollable: true,
    });
  });

  it("aligns the first submenu row and chooses the side with room", () => {
    expect(computeMenuPosition(trigger, size, viewport, { mode: "submenu" })).toMatchObject({
      side: "right",
      left: 140,
      top: 145,
    });
    expect(
      computeMenuPosition({ ...trigger, left: 640, right: 780, top: 565, bottom: 580 }, size, viewport, {
        mode: "submenu",
      }),
    ).toMatchObject({ side: "left", left: 460, top: 475 });
  });
});

describe("submenu pointer intent", () => {
  it("opens after 100ms, does not postpone for movement over the same row and cancels stale candidates", () => {
    vi.useFakeTimers();
    const tracker = createSubmenuIntentTracker();
    const first = vi.fn();
    const second = vi.fn();
    tracker.hover("a", { x: 0, y: 0 }, first);
    vi.advanceTimersByTime(50);
    tracker.hover("b", { x: 5, y: 40 }, second);
    vi.advanceTimersByTime(99);
    tracker.hover("b", { x: 6, y: 40 }, second);
    expect(second).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledOnce();
  });

  it.each([1, -1])("protects diagonal travel for 300ms with the flyout facing %i", (direction) => {
    vi.useFakeTimers();
    const tracker = createSubmenuIntentTracker();
    const open = vi.fn();
    const rect = { top: 20, bottom: 200, left: direction > 0 ? 100 : -200, right: direction > 0 ? 200 : -100 };
    tracker.move({ x: 0, y: 50 });
    tracker.hover("sibling", { x: direction * 60, y: 120 }, open, rect);
    vi.advanceTimersByTime(299);
    expect(open).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(open).toHaveBeenCalledOnce();
    tracker.cancel();
    tracker.move({ x: 0, y: 50 });
    tracker.hover("sibling", { x: direction * 60, y: 120 }, open, rect);
    tracker.hover("child", { x: direction * 105, y: 120 }, open, rect);
    vi.runAllTimers();
    expect(open).toHaveBeenCalledOnce();
  });

  it("does not protect a sibling outside the triangle or after cancellation", () => {
    vi.useFakeTimers();
    const tracker = createSubmenuIntentTracker();
    const open = vi.fn();
    tracker.move({ x: 0, y: 50 });
    tracker.hover("a", { x: 10, y: 180 }, open, { top: 20, bottom: 200, left: 100, right: 200 });
    vi.advanceTimersByTime(100);
    expect(open).toHaveBeenCalledOnce();
    tracker.hover("b", { x: 2, y: 20 }, open);
    tracker.cancel();
    vi.runAllTimers();
    expect(open).toHaveBeenCalledOnce();
  });
});

describe("keyboard and palette lookup", () => {
  it("refines within 499ms, resets at 500ms, cycles and matches a command id segment", () => {
    const matcher = createTypeaheadMatcher();
    const list = [{ label: "Copy" }, { label: "Close" }, { label: "List" }, { label: "固定", id: "chat.pin" }];
    expect(matcher.match("C", list, -1, 0)).toBe(0);
    expect(matcher.match("l", list, 0, 499)).toBe(1);
    expect(matcher.match("l", list, 1, 999)).toBe(2);
    matcher.reset();
    expect(matcher.match("c", list, 0, 1000)).toBe(1);
    expect(matcher.match("c", list, 1, 1001)).toBe(3);
    expect(matcher.match("p", list, 1, 2000)).toBe(3);
    expect(matcher.match("x", [], -1)).toBe(-1);
  });

  it("searches by localized full label, command id, or pinyin with a matching target", () => {
    const { search } = createPaletteSearch();
    const context = { target: "conversation", flags: { pinned: true } } as const;
    expect(search("chat.pin")).toEqual([]);
    expect(search("chat.pin", { target: undefined })).toEqual([]);
    expect(search("chat.pin", { target: null })).toEqual([]);
    expect(search("chat.pin", { target: "project" })).toEqual([]);
    expect(search("CHAT.PIN", context)[0].full).toBe("取消固定当前对话");
    expect(search("qxgd", { ...context, language: "en" })[0].full).toBe("Unpin conversation");
    expect(search("重命名 对话", context)[0].id).toBe("chat.rename");
    expect(search("cmm", context).map((item) => item.id)).toEqual(["chat.rename"]);
    expect(search("chat.stop", context)).toEqual([]);
    expect(search("chat.stop", { ...context, flags: { running: true } })[0].id).toBe("chat.stop");
    expect(search("check-updates")[0].label).toBe("检查更新");
    expect(search("sort.name", { values: { "list.group": "group.status" } })).toEqual([]);
    expect(search("", context).map((item) => item.id)).not.toContain("chat.more");
    expect(search("text.copy", { flags: { selection: true } })).toEqual([]);
  });

  it("promotes up to five distinct recents, excluding missing or currently unavailable targets", () => {
    const saved = vi.fn();
    const palette = createPaletteSearch({ recent: ["x", "x", "y"], onRecentChange: saved });
    for (const id of ["view:board", "host:add", "settings", "session:new", "chat.pin", "settings", "view:search"])
      palette.record(id);
    expect(palette.recent).toEqual(["view:search", "settings", "chat.pin", "session:new", "host:add"]);
    expect(saved).toHaveBeenLastCalledWith(palette.recent);
    expect(
      palette
        .search(" ")
        .slice(0, 4)
        .map((item) => item.id),
    ).toEqual(["view:search", "settings", "session:new", "host:add"]);
    expect(
      palette
        .search("", { target: "conversation" })
        .slice(0, 5)
        .map((item) => item.id),
    ).toEqual(palette.recent);
    expect(palette.search("settings")[0].id).toBe("settings");
  });
});
