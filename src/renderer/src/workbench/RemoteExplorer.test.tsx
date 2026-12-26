// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { RemoteDirectoryListing } from "../../../shared/contracts";

import { RemoteExplorer, type RemoteExplorerState } from "./RemoteExplorer";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function listing(path: string, entries: RemoteDirectoryListing["entries"] = []): RemoteDirectoryListing {
  return { path, entries };
}

function explorer(state: RemoteExplorerState, onNavigate = vi.fn()): React.JSX.Element {
  return (
    <RemoteExplorer
      language="zh-CN"
      state={state}
      onNavigate={onNavigate}
      onOpenFile={vi.fn()}
      onUploadFiles={vi.fn()}
      onDownloadFile={vi.fn().mockResolvedValue({ status: "cancelled" })}
      onPrepareFileDrag={vi.fn()}
      onStartFileDrag={vi.fn()}
      onRefresh={vi.fn()}
    />
  );
}

describe("RemoteExplorer history", () => {
  it("can go back after entering a symlinked folder that resolves to another path", () => {
    const navigate = vi.fn();
    const home = listing("/home/dev", [
      { name: "project", path: "/home/dev/project", kind: "directory", symbolicLink: true, size: 0 },
    ]);
    const { rerender } = render(explorer({ loading: false, requestedPath: "/home/dev", listing: home }, navigate));

    fireEvent.doubleClick(screen.getByRole("treeitem", { name: /project/ }));
    expect(navigate).toHaveBeenLastCalledWith("/home/dev/project");
    // The remote shell resolves the symlink (pwd -P), so the listing path differs.
    rerender(explorer({ loading: false, requestedPath: "/srv/project", listing: listing("/srv/project") }, navigate));

    fireEvent.click(screen.getByRole("button", { name: "后退" }));
    expect(navigate).toHaveBeenLastCalledWith("/home/dev");
  });

  it("does not record a typed path and its normalized form as two history steps", () => {
    const navigate = vi.fn();
    const { rerender } = render(explorer({ loading: false, requestedPath: "/srv", listing: listing("/srv") }, navigate));

    fireEvent.change(screen.getByRole("textbox", { name: "远端目录" }), { target: { value: "/srv/app/" } });
    fireEvent.submit(screen.getByRole("textbox", { name: "远端目录" }).closest("form")!);
    rerender(explorer({ loading: false, requestedPath: "/srv/app", listing: listing("/srv/app") }, navigate));

    fireEvent.click(screen.getByRole("button", { name: "后退" }));
    expect(navigate).toHaveBeenLastCalledWith("/srv");
    rerender(explorer({ loading: false, requestedPath: "/srv", listing: listing("/srv") }, navigate));
    fireEvent.click(screen.getByRole("button", { name: "前进" }));
    expect(navigate).toHaveBeenLastCalledWith("/srv/app");
  });

  it("prepares a new drag token after the main process ten-minute expiry", async () => {
    let now = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const prepare = vi.fn()
      .mockResolvedValueOnce({ token: "old", remotePath: "/srv/a", name: "a", size: 1, kind: "file" })
      .mockResolvedValueOnce({ token: "new", remotePath: "/srv/a", name: "a", size: 1, kind: "file" });
    const start = vi.fn();
    render(<RemoteExplorer language="zh-CN" state={{ loading: false, listing: listing("/srv", [
      { name: "a", path: "/srv/a", kind: "file", symbolicLink: false, size: 1 },
    ]) }} onNavigate={vi.fn()} onOpenFile={vi.fn()} onUploadFiles={vi.fn()} onDownloadFile={vi.fn()}
      onPrepareFileDrag={prepare} onStartFileDrag={start} onRefresh={vi.fn()} />);
    fireEvent.dragStart(screen.getByRole("treeitem", { name: /a/ }));
    await waitFor(() => expect(start).toHaveBeenCalledWith("old"));
    now += 10 * 60_000;
    fireEvent.dragStart(screen.getByRole("treeitem", { name: /a/ }));
    await waitFor(() => expect(start).toHaveBeenLastCalledWith("new"));
    expect(prepare).toHaveBeenCalledTimes(2);
  });

  it("limits the number of directory reads started by refresh", async () => {
    const pending: Array<() => void> = [];
    let refreshing = false;
    const entries = Array.from({ length: 5 }, (_, index) => ({ name: `folder-${index}`, path: `/srv/folder-${index}`, kind: "directory" as const, symbolicLink: false, size: 0 }));
    const read = vi.fn((path: string) => refreshing
      ? new Promise<RemoteDirectoryListing>((resolve) => pending.push(() => resolve(listing(path))))
      : Promise.resolve(listing(path)));
    const navigate = vi.fn();
    render(<RemoteExplorer language="zh-CN" state={{ loading: false, listing: listing("/srv", entries) }}
      onNavigate={navigate} onReadDirectory={read} onOpenFile={vi.fn()} onUploadFiles={vi.fn()}
      onDownloadFile={vi.fn()} onPrepareFileDrag={vi.fn()} onStartFileDrag={vi.fn()} onRefresh={vi.fn()} />);
    for (const entry of entries) fireEvent.click(screen.getByRole("button", { name: `展开 ${entry.name}` }));
    await waitFor(() => expect(read).toHaveBeenCalledTimes(5));
    refreshing = true;
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    expect(pending.length).toBeLessThanOrEqual(3);
    expect(pending).toHaveLength(3);
    pending[0]();
    await waitFor(() => expect(pending).toHaveLength(4));
    fireEvent.doubleClick(screen.getByRole("treeitem", { name: /folder-0/ }));
    expect(navigate).toHaveBeenCalledWith("/srv/folder-0");
    pending.slice(1).forEach((finish) => finish());
    await Promise.resolve();
    await Promise.resolve();
    expect(pending).toHaveLength(4); // leaving the listing stops the queue
    expect(read).toHaveBeenCalledTimes(9);
  });

  it("refresh reloads the current folder and re-reads expanded subfolders", async () => {
    const refresh = vi.fn();
    const readDirectory = vi.fn()
      .mockResolvedValueOnce(listing("/srv/app/src", []))
      .mockResolvedValueOnce(listing("/srv/app/src", [
        { name: "new.ts", path: "/srv/app/src/new.ts", kind: "file", symbolicLink: false, size: 1 },
      ]));
    render(
      <RemoteExplorer
        language="zh-CN"
        state={{
          loading: false,
          requestedPath: "/srv/app",
          listing: listing("/srv/app", [
            { name: "src", path: "/srv/app/src", kind: "directory", symbolicLink: false, size: 0 },
          ]),
        }}
        onNavigate={vi.fn()}
        onReadDirectory={readDirectory}
        onOpenFile={vi.fn()}
        onUploadFiles={vi.fn()}
        onDownloadFile={vi.fn()}
        onPrepareFileDrag={vi.fn()}
        onStartFileDrag={vi.fn()}
        onRefresh={refresh}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "展开 src" }));
    await waitFor(() => expect(screen.getByText("这个目录是空的")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    expect(refresh).toHaveBeenCalledOnce();
    await waitFor(() => expect(screen.getByRole("treeitem", { name: /new\.ts/ })).toBeTruthy());
    expect(readDirectory).toHaveBeenCalledTimes(2);
  });
});

it("retries the failed path from either action without showing stale files, raw IPC errors or empty hints", () => {
  const navigate = vi.fn();
  const error = "Error invoking remote method 'remote-directory:list': RemoteCommandError: The remote SSH command failed";
  const state = { loading: false, requestedPath: "/missing", error };
  const { rerender } = render(explorer(state, navigate));
  expect(screen.getByRole("alert").textContent).toContain("检查主机连接");
  expect(screen.queryByText(/双击|RemoteCommandError/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  rerender(explorer({ ...state, listing: listing("/previous") }, navigate));
  expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("/missing");
  expect(screen.queryByText(/这个目录是空的/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "刷新" }));
  expect(navigate.mock.calls).toEqual([["/missing"], ["/missing"]]);
});

it("offers a refresh for the initial local directory before the first successful listing", () => {
  const navigate = vi.fn();
  const refresh = vi.fn();
  render(<RemoteExplorer language="en" state={{ loading: false, error: "ENOENT" }} initialPath="/work" isLocalHost
    onNavigate={navigate} onOpenFile={vi.fn()} onUploadFiles={vi.fn()} onDownloadFile={vi.fn()}
    onPrepareFileDrag={vi.fn()} onStartFileDrag={vi.fn()} onRefresh={refresh} />);
  expect(screen.getByRole("alert").textContent).toContain("Directory not found");
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect(navigate).toHaveBeenCalledExactlyOnceWith("/work");
  expect(refresh).not.toHaveBeenCalled();
});
