// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { HostRecord } from "../../../shared/contracts";
import type { SidebarViewSettings } from "../../../shared/worktrees";
import { SidebarViewSettingsPopover } from "./SidebarViewSettingsPopover";
afterEach(cleanup);
const hosts: HostRecord[] = ["one", "two"].map((id) => ({ id, displayName: id, address: id, sshPort: 22, username: "dev", authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "" }));

it("applies scope, grouping, sorting, path depth, inactivity and reset independently", () => {
  const onChange = vi.fn();
  function Harness(): React.JSX.Element {
    const [value, setValue] = useState<SidebarViewSettings>({});
    return <SidebarViewSettingsPopover language="en" value={value} hosts={hosts} projects={[{ key: "one\0/a", label: "Project A" }]} onChange={(next) => { setValue(next); onChange(next); }} />;
  }
  render(<Harness />);
  const trigger = screen.getByRole("button", { name: "Sidebar view settings" });
  expect(trigger.querySelector("i")).toBeNull();
  fireEvent.click(trigger);
  fireEvent.click(screen.getByText("Hosts", { selector: "summary" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "one" }));
  fireEvent.click(screen.getByText("Projects", { selector: "summary" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Project A" }));
  fireEvent.click(within(screen.getByRole("group", { name: "Group by" })).getByRole("button", { name: "Status" }));
  expect(within(screen.getByRole("group", { name: "Sort by" })).getByRole("button", { name: "Recent activity" })).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(within(screen.getByRole("group", { name: "Sort by" })).getByRole("button", { name: "Manual" }));
  expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ sortBy: "manual" }));
  fireEvent.click(within(screen.getByRole("group", { name: "Sort by" })).getByRole("button", { name: "Name" }));
  fireEvent.click(within(screen.getByRole("group", { name: "Folder path depth" })).getByRole("button", { name: "Auto" }));
  fireEvent.click(within(screen.getByRole("group", { name: "Fold stale empty worktrees" })).getByRole("button", { name: "7d" }));
  fireEvent.click(within(screen.getByRole("group", { name: "Hide inactive" })).getByRole("button", { name: "14d" }));
  const showHost = screen.getByRole("switch", { name: "Show host" });
  expect(showHost).not.toBeChecked();
  fireEvent.click(showHost);
  expect(showHost).toBeChecked();
  const showWorktrees = screen.getByRole("switch", { name: "Show worktrees" });
  expect(showWorktrees).toBeChecked();
  fireEvent.click(showWorktrees);
  expect(showWorktrees).not.toBeChecked();
  fireEvent.click(screen.getByRole("switch", { name: "Hide sleeping" }));
  expect(onChange).toHaveBeenLastCalledWith({ hostIds: ["one"], repoKeys: ["one\0/a"], groupBy: "status", sortBy: "name", directoryPathDepth: "auto", hideEmptyWorktreesDays: 7, hideInactiveDays: 14, showHost: true, hideWorktrees: true, hideSleeping: true });
  expect(trigger.querySelector("i")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Reset" }));
  expect(onChange).toHaveBeenLastCalledWith({});
  expect(screen.queryByRole("button", { name: "Reset" })).toBeNull();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(trigger).toHaveFocus();
  fireEvent.click(trigger);
  fireEvent.mouseDown(document.body);
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("hides redundant host scope with a single host (M8) and opens with 0ms via keyboard (F11)", () => {
  render(
    <SidebarViewSettingsPopover
      language="en"
      value={{}}
      hosts={[hosts[0]]}
      projects={[{ key: "one\0/a", label: "Project A" }]}
      onChange={vi.fn()}
    />,
  );
  const trigger = screen.getByRole("button", { name: "Sidebar view settings" });
  fireEvent.keyDown(trigger, { key: "Enter" });
  const dialog = screen.getByRole("dialog", { name: "Sidebar view settings" });
  expect(dialog).toHaveAttribute("data-instant", "");
  expect(within(dialog).queryByText("Hosts", { selector: "summary" })).toBeNull();
  expect(within(dialog).getByText("Projects", { selector: "summary" })).toBeInTheDocument();
});
