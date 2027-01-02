// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionDeleteDialog, sessionDeleteWarning } from "./SessionDeleteDialog";
afterEach(cleanup);

describe("SessionDeleteDialog", () => {
  it.each(["moshi", "tmux", "shell"] as const)("preserves the %s warning in both languages", (provider) => {
    expect(sessionDeleteWarning(provider, "alpha", "en")).toContain('Delete session "alpha"?');
    expect(sessionDeleteWarning(provider, "alpha", "zh-CN")).toContain("删除会话「alpha」？");
    expect(sessionDeleteWarning(provider, "alpha", "en")).toContain(provider === "moshi" ? "background-process" : provider);
  });
  it("defaults opt-out off, focuses Cancel by default with no close-X button, cancels with Escape and confirms explicit opt-out", () => {
    const onDelete = vi.fn(); const onCancel = vi.fn();
    const props = { language: "en" as const, name: "alpha", warning: "Its shell will be ended.", onCancel, onDelete };
    const { unmount } = render(<SessionDeleteDialog {...props} />);
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
    const checkbox = screen.getByRole("checkbox", { name: "Don't ask again when deleting sessions" });
    expect(checkbox).not.toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(onDelete).toHaveBeenLastCalledWith(false);
    fireEvent.click(checkbox);
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(onDelete).toHaveBeenLastCalledWith(true);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(onCancel).toHaveBeenCalledOnce();
    unmount(); render(<SessionDeleteDialog {...props} name="beta" />);
    expect(screen.getByRole("checkbox")).not.toBeChecked();
  });
});
