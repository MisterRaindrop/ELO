// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { defaultDisplaySettings } from "../display-settings";
import { SidebarPage } from "./SidebarPage";
afterEach(cleanup);
it.each(["zh-CN", "en"] as const)("offers independent delete confirmation switches in %s", (language) => {
  const onChange = vi.fn();
  render(<SidebarPage language={language} value={defaultDisplaySettings} onChange={onChange} />);
  const session = screen.getByRole("switch", { name: language === "zh-CN" ? "删除会话前询问确认" : "Ask before deleting a session" });
  const worktree = screen.getByRole("switch", { name: language === "zh-CN" ? "删除干净的工作树前询问确认" : "Ask before deleting a clean worktree" });
  expect(session).toBeChecked(); expect(worktree).toBeChecked();
  fireEvent.click(session);
  expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ confirmDeleteSession: false, confirmDeleteWorktree: true }));
  fireEvent.click(worktree);
  expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ confirmDeleteSession: true, confirmDeleteWorktree: false }));
});
