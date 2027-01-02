// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InlineTextEdit } from "./InlineTextEdit";

afterEach(cleanup);

describe("InlineTextEdit", () => {
  it("keeps a right-click to itself, so the tab's menu does not open and save the half-typed name", () => {
    const tabMenu = vi.fn();
    const onSave = vi.fn();
    render(
      <div onContextMenu={tabMenu}>
        <InlineTextEdit value="终端" label="重命名" onSave={onSave} onCancel={() => undefined} />
      </div>,
    );
    const field = screen.getByRole("textbox", { name: "重命名" });
    fireEvent.change(field, { target: { value: "终端（半" } });
    fireEvent.contextMenu(field);
    expect(tabMenu).not.toHaveBeenCalled();
    expect(field).toHaveFocus();
    expect(onSave).not.toHaveBeenCalled();
  });

  it("auto-focuses and selects existing text on mount", () => {
    render(<InlineTextEdit value="日常对话" label="重命名" onSave={vi.fn()} onCancel={vi.fn()} />);
    const field = screen.getByRole<HTMLInputElement>("textbox", { name: "重命名" });
    expect(field).toHaveFocus();
    expect(field.selectionStart).toBe(0);
    expect(field.selectionEnd).toBe("日常对话".length);
  });

  it("guards Enter and Escape against IME composition (isComposing and keyCode 229)", () => {
    const onSave = vi.fn();
    const onCancel = vi.fn();
    const parentKeyDown = vi.fn();
    render(
      <div onKeyDown={parentKeyDown}>
        <InlineTextEdit value="旧名字" label="重命名" onSave={onSave} onCancel={onCancel} />
      </div>,
    );
    const field = screen.getByRole("textbox", { name: "重命名" });
    fireEvent.change(field, { target: { value: "新名字" } });

    fireEvent.compositionStart(field);
    fireEvent.keyDown(field, { key: "Enter" });
    fireEvent.keyDown(field, { key: "Escape" });
    expect(onSave).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
    expect(parentKeyDown).not.toHaveBeenCalled();
    fireEvent.compositionEnd(field);

    fireEvent.keyDown(field, { key: "Enter", isComposing: true });
    fireEvent.keyDown(field, { key: "Escape", isComposing: true });
    fireEvent.keyDown(field, { key: "Enter", keyCode: 229 });
    fireEvent.keyDown(field, { key: "Escape", keyCode: 229 });
    expect(onSave).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();

    fireEvent.keyDown(field, { key: "Enter" });
    expect(onSave).toHaveBeenCalledExactlyOnceWith("新名字");
  });

  it("never saves empty or whitespace-only text, saves on blur, and discards on Escape", () => {
    const onSave = vi.fn();
    const onCancel = vi.fn();
    const { rerender } = render(<InlineTextEdit value="原名" label="重命名" onSave={onSave} onCancel={onCancel} />);
    const field = screen.getByRole("textbox", { name: "重命名" });
    fireEvent.change(field, { target: { value: "   " } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(onSave).not.toHaveBeenCalled();
    expect(onCancel).toHaveBeenCalledOnce();

    cleanup();
    const onSaveBlur = vi.fn();
    const onCancelBlur = vi.fn();
    render(<InlineTextEdit value="原名" label="重命名" onSave={onSaveBlur} onCancel={onCancelBlur} />);
    const blurField = screen.getByRole("textbox", { name: "重命名" });
    fireEvent.change(blurField, { target: { value: "  新标题  " } });
    fireEvent.blur(blurField);
    expect(onSaveBlur).toHaveBeenCalledExactlyOnceWith("新标题");
    expect(onCancelBlur).not.toHaveBeenCalled();

    cleanup();
    const onSaveEsc = vi.fn();
    const onCancelEsc = vi.fn();
    render(<InlineTextEdit value="原名" label="重命名" onSave={onSaveEsc} onCancel={onCancelEsc} />);
    const escField = screen.getByRole("textbox", { name: "重命名" });
    fireEvent.change(escField, { target: { value: "放弃的修改" } });
    fireEvent.keyDown(escField, { key: "Escape" });
    expect(onSaveEsc).not.toHaveBeenCalled();
    expect(onCancelEsc).toHaveBeenCalledOnce();
    void rerender;
  });
});
