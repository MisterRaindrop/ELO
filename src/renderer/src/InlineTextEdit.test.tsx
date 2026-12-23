// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { InlineTextEdit } from "./InlineTextEdit";

afterEach(cleanup);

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
