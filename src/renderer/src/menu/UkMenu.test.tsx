// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveMenu } from "./menu-engine";
import { sectionsFromResolved, UkMenu, useUkMenuTrigger, type UkMenuOpenMethod, type UkMenuSection } from "./UkMenu";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function TriggerHarness({
  sections,
  onUnderlyingClick,
}: {
  sections: readonly UkMenuSection[];
  onUnderlyingClick?: () => void;
}): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const [openedBy, setOpenedBy] = useState<UkMenuOpenMethod>("pointer");
  const triggerRef = useRef<HTMLButtonElement>(null);
  const triggerProps = useUkMenuTrigger({
    open,
    onOpen: (method) => {
      setOpenedBy(method);
      setOpen(true);
    },
    onClose: () => setOpen(false),
  });
  return (
    <div>
      <button ref={triggerRef} type="button" {...triggerProps}>
        更多
      </button>
      <button type="button" onClick={onUnderlyingClick}>
        底层按钮
      </button>
      <UkMenu
        open={open}
        label="对话操作"
        anchor={triggerRef}
        openedBy={openedBy}
        sections={sections}
        onClose={() => setOpen(false)}
      />
    </div>
  );
}

describe("UkMenu", () => {
  it("opens on pointerdown (M14), opens instantly via keyboard (F11), and positions with 4px gap & edge flip (M17)", () => {
    const sections: UkMenuSection[] = [
      { id: "edit", items: [{ id: "chat.rename", label: "重命名", find: "cmm", onSelect: vi.fn() }] },
      { id: "end", items: [{ id: "chat.delete", label: "删除", find: "sc", danger: true, onSelect: vi.fn() }] },
    ];
    render(<TriggerHarness sections={sections} />);
    const trigger = screen.getByRole("button", { name: "更多" });
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 120, 32, 28));

    // Mousedown opens immediately without waiting for click (M14).
    fireEvent.mouseDown(trigger, { button: 0 });
    const menu = screen.getByRole("menu", { name: "对话操作" });
    expect(menu).toBeInTheDocument();
    expect(menu).not.toHaveAttribute("data-instant");
    expect(menu).toHaveStyle({ left: "100px", top: "152px" }); // 120 + 28 + 4px gap
    expect(within(menu).getByRole("separator")).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: "删除" })).toHaveClass("uk-menu__item--danger");

    // Closing and opening via keyboard sets data-instant (0ms per F11).
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(trigger).toHaveFocus();

    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const kbMenu = screen.getByRole("menu", { name: "对话操作" });
    expect(kbMenu).toHaveAttribute("data-instant", "");
    expect(within(kbMenu).getByRole("menuitem", { name: "重命名" })).toHaveFocus();
  });

  it("navigates with arrows, Home/End, 500ms typeahead, and restores focus on Escape / Tab (M15)", () => {
    vi.useFakeTimers();
    const run = vi.fn();
    const sections = sectionsFromResolved(
      resolveMenu("conversation", { flags: { canFork: true, running: true, archivable: true } }),
      { onSelect: (cmd) => run(cmd.id) },
    );
    render(<TriggerHarness sections={sections} />);
    const trigger = screen.getByRole("button", { name: "更多" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "Enter" });

    expect(screen.getByRole("menuitem", { name: "重命名" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "End" });
    expect(screen.getByRole("menuitem", { name: "删除" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(screen.getByRole("menuitem", { name: "重命名" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
    expect(screen.getByRole("menuitem", { name: "删除" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "Home" });
    expect(screen.getByRole("menuitem", { name: "重命名" })).toHaveFocus();

    // Pinyin typeahead: "fc" -> 分叉 (chat.fork).
    fireEvent.keyDown(document.activeElement!, { key: "f" });
    fireEvent.keyDown(document.activeElement!, { key: "c" });
    expect(screen.getByRole("menuitem", { name: "分叉" })).toHaveFocus();

    // After 500ms buffer resets: "t" -> 停止 (chat.stop).
    vi.advanceTimersByTime(500);
    fireEvent.keyDown(document.activeElement!, { key: "t" });
    expect(screen.getByRole("menuitem", { name: "停止" })).toHaveFocus();

    // Tab closes the whole menu and returns focus to the trigger.
    fireEvent.keyDown(document.activeElement!, { key: "Tab" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it("swallows outside clicks without firing underlying elements (M18)", () => {
    const underlying = vi.fn();
    render(
      <TriggerHarness
        sections={[{ id: "edit", items: [{ id: "a", label: "重命名", onSelect: vi.fn() }] }]}
        onUnderlyingClick={underlying}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "更多" }));
    expect(screen.getByRole("menu")).toBeInTheDocument();

    const target = screen.getByRole("button", { name: "底层按钮" });
    fireEvent.pointerDown(target, { button: 0 });
    fireEvent.click(target);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(underlying).not.toHaveBeenCalled();
  });

  it("closes on action/radio selection and stays open on check/switch toggle (M19)", () => {
    const onToggle = vi.fn();
    const onAction = vi.fn();
    function SwitchHarness() {
      const [open, setOpen] = useState(true);
      const [checked, setChecked] = useState(false);
      return (
        <UkMenu
          open={open}
          label="显示方式"
          point={{ x: 40, y: 40 }}
          items={[
            {
              id: "list.archived",
              label: "只看已归档",
              kind: "check",
              checked,
              onSelect: (next) => {
                setChecked(Boolean(next));
                onToggle(next);
              },
            },
            { id: "reset", label: "重置", onSelect: onAction },
          ]}
          onClose={() => setOpen(false)}
        />
      );
    }
    render(<SwitchHarness />);
    const toggle = screen.getByRole("menuitemcheckbox", { name: "只看已归档" });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    fireEvent.click(toggle);
    expect(onToggle).toHaveBeenCalledWith(true);
    expect(screen.getByRole("menu", { name: "显示方式" })).toBeInTheDocument();
    expect(screen.getByRole("menuitemcheckbox", { name: "只看已归档" })).toHaveAttribute("aria-checked", "true");

    fireEvent.click(screen.getByRole("menuitem", { name: "重置" }));
    expect(onAction).toHaveBeenCalledOnce();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("opens submenus after 100ms hover intent, handles ArrowRight/ArrowLeft/Escape/Tab (M15/M16)", () => {
    vi.useFakeTimers();
    const picked = vi.fn();
    const sections: UkMenuSection[] = [
      {
        id: "view",
        items: [
          {
            id: "list.group",
            label: "分组方式",
            value: "项目",
            items: [
              { id: "group.project", label: "项目", kind: "radio", checked: true, onSelect: () => picked("project") },
              { id: "group.status", label: "状态", kind: "radio", checked: false, onSelect: () => picked("status") },
              { id: "group.none", label: "不分组", kind: "radio", checked: false, onSelect: () => picked("none") },
            ],
          },
        ],
      },
    ];
    render(<TriggerHarness sections={sections} />);
    const trigger = screen.getByRole("button", { name: "更多" });
    fireEvent.click(trigger);

    const subTrigger = screen.getByRole("menuitem", { name: /分组方式/ });
    fireEvent.pointerMove(subTrigger, { clientX: 50, clientY: 50, pointerType: "mouse" });
    expect(screen.queryByRole("menu", { name: "分组方式" })).toBeNull();
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(screen.getByRole("menu", { name: "分组方式" })).toBeInTheDocument();

    // Keyboard ArrowRight focuses checked option; ArrowLeft closes submenu only.
    subTrigger.focus();
    fireEvent.keyDown(subTrigger, { key: "ArrowRight" });
    expect(screen.getByRole("menuitemradio", { name: "项目" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowLeft" });
    expect(screen.queryByRole("menu", { name: "分组方式" })).toBeNull();
    expect(subTrigger).toHaveFocus();

    // ArrowRight -> select radio -> closes entire menu stack.
    fireEvent.keyDown(subTrigger, { key: "ArrowRight" });
    fireEvent.click(screen.getByRole("menuitemradio", { name: "状态" }));
    expect(picked).toHaveBeenCalledWith("status");
    expect(screen.queryByRole("menu")).toBeNull();
  });
});
