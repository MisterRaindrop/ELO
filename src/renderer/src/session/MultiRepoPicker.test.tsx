// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MultiRepoPicker,
  defaultSelectedRepoPaths,
  type MultiRepoDiscoveryItem,
} from "./MultiRepoPicker";
import { WorktreeNameMenu } from "./NewWorktreeOptions";
import {
  MultiRepoSwitcher,
  type MultiRepoSwitcherItem,
} from "../workbench/git-actions/MultiRepoSwitcher";

function makeRepos(count: number): MultiRepoDiscoveryItem[] {
  return Array.from({ length: count }, (_, idx) => ({
    path: `/workspace/repo-${idx + 1}`,
    name: `repo-${idx + 1}`,
    defaultBranch: idx % 2 === 0 ? "main" : "develop",
    isSubmodule: idx === 1,
    dirty: idx === 0 ? 3 : 0,
  }));
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("MultiRepoPicker", () => {
  it("auto-selects all repositories when count <= 8, renders metadata, filters by search, and supports Select All / Clear All", () => {
    const repos = makeRepos(4);
    const onChange = vi.fn();
    const onImportCodeWorkspace = vi.fn();

    render(
      <MultiRepoPicker
        language="en"
        repositories={repos}
        onChange={onChange}
        onImportCodeWorkspace={onImportCodeWorkspace}
      />,
    );

    expect(defaultSelectedRepoPaths(repos)).toEqual(repos.map((r) => r.path));
    expect(screen.getByText("4 / 4 selected")).toBeInTheDocument();
    expect(screen.getByText("Submodule")).toBeInTheDocument();
    expect(screen.getByText("3 dirty")).toBeInTheDocument();
    expect(screen.getByText("/workspace/repo-1")).toBeInTheDocument();

    // Every checkbox starts checked when <= 8 repos
    const checkboxes = screen.getAllByRole("checkbox");
    expect(checkboxes).toHaveLength(4);
    for (const box of checkboxes) {
      expect(box).toBeChecked();
    }

    // Trigger .code-workspace import button
    fireEvent.click(screen.getByRole("button", { name: "Import .code-workspace" }));
    expect(onImportCodeWorkspace).toHaveBeenCalledOnce();

    // Clear All unchecks every repository
    fireEvent.click(screen.getByRole("button", { name: "Clear All" }));
    expect(onChange).toHaveBeenLastCalledWith([]);
    expect(screen.getByText("0 / 4 selected")).toBeInTheDocument();

    // Filter by search query (matches branch or name)
    const search = screen.getByRole("searchbox", { name: "Filter repositories" });
    fireEvent.change(search, { target: { value: "repo-2" } });
    expect(screen.getAllByRole("checkbox")).toHaveLength(1);
    expect(screen.getByText("repo-2")).toBeInTheDocument();
    expect(screen.queryByText("repo-1")).not.toBeInTheDocument();

    // Select All while filtered selects only visible matches
    fireEvent.click(screen.getByRole("button", { name: "Select All" }));
    expect(onChange).toHaveBeenLastCalledWith(["/workspace/repo-2"]);

    // Clear search and toggle another repo directly
    fireEvent.change(search, { target: { value: "" } });
    expect(screen.getByText("1 / 4 selected")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("checkbox", { name: /repo-3/u }));
    expect(onChange).toHaveBeenLastCalledWith(["/workspace/repo-2", "/workspace/repo-3"]);
  });

  it("leaves repositories unselected by default when count > 8 so the user picks a subset", () => {
    const repos = makeRepos(10);
    const onChange = vi.fn();

    render(<MultiRepoPicker language="en" repositories={repos} onChange={onChange} />);

    expect(defaultSelectedRepoPaths(repos)).toEqual([]);
    expect(screen.getByText("0 / 10 selected")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(/More than 8 repositories discovered/u);

    for (const box of screen.getAllByRole("checkbox")) {
      expect(box).not.toBeChecked();
    }

    fireEvent.click(screen.getByRole("checkbox", { name: /repo-1\b/u }));
    expect(onChange).toHaveBeenLastCalledWith(["/workspace/repo-1"]);
    expect(screen.getByText("1 / 10 selected")).toBeInTheDocument();
  });

  it("integrates into WorktreeNameMenu when multiple repositories are supplied", () => {
    const repos = makeRepos(2);
    const onSelectedRepoPathsChange = vi.fn();
    render(
      <WorktreeNameMenu
        language="en"
        taskName="sync-feature"
        branchName=""
        onTaskName={vi.fn()}
        onBranchName={vi.fn()}
        runSetup={false}
        onRunSetup={vi.fn()}
        multiRepos={repos}
        selectedRepoPaths={[repos[0]!.path]}
        onSelectedRepoPathsChange={onSelectedRepoPathsChange}
        onDone={vi.fn()}
      />,
    );

    expect(screen.getByRole("region", { name: "Repositories" })).toBeInTheDocument();
    expect(screen.getByText("1 / 2 selected")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("checkbox", { name: /repo-2/u }));
    expect(onSelectedRepoPathsChange).toHaveBeenCalledWith(["/workspace/repo-1", "/workspace/repo-2"]);
  });
});

describe("MultiRepoSwitcher", () => {
  it("renders branch, dirty badge, ahead/behind counts and switches the active repository path", () => {
    const repos: MultiRepoSwitcherItem[] = [
      {
        path: "/workspace/core",
        branch: "main",
        dirtyCount: 4,
        ahead: 2,
        behind: 1,
      },
      {
        path: "/workspace/web-app",
        name: "Web App",
        branch: "feat/multi-repo",
        dirtyCount: 0,
        ahead: 0,
        behind: 3,
      },
      {
        path: "/workspace/detached-sub",
        branch: null,
        dirtyCount: 1,
        ahead: null,
        behind: null,
      },
    ];
    const onSelectRepository = vi.fn();

    render(
      <MultiRepoSwitcher
        language="en"
        repositories={repos}
        activePath="/workspace/core"
        onSelectRepository={onSelectRepository}
      />,
    );

    const tabs = screen.getAllByRole("tab");
    expect(tabs).toHaveLength(3);
    expect(tabs[0]).toHaveAttribute("aria-selected", "true");
    expect(tabs[0]).toHaveTextContent("core");
    expect(tabs[0]).toHaveTextContent("main");
    expect(tabs[0]).toHaveTextContent("4");
    expect(tabs[0]).toHaveTextContent("↑2");
    expect(tabs[0]).toHaveTextContent("↓1");

    expect(tabs[1]).toHaveAttribute("aria-selected", "false");
    expect(tabs[1]).toHaveTextContent("Web App");
    expect(tabs[1]).toHaveTextContent("feat/multi-repo");
    expect(tabs[1]).toHaveTextContent("↓3");

    expect(tabs[2]).toHaveTextContent("detached");
    expect(tabs[2]).toHaveTextContent("1");

    fireEvent.click(tabs[1]!);
    expect(onSelectRepository).toHaveBeenCalledWith("/workspace/web-app");
  });
});
