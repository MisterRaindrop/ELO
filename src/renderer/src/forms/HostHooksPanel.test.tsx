// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { HostHookStatus } from "../../../shared/hook-contracts";
import { HostHooksPanel } from "./HostHooksPanel";

afterEach(cleanup);

const status = (hostId: string, installed: boolean): HostHookStatus => ({
  hostId, scriptCurrent: installed, tmuxSupported: true, installed,
  claude: { available: true, installedEvents: [], complete: installed, untrustedEvents: [] },
  codex: { available: false, installedEvents: [], complete: false, untrustedEvents: [] },
});

describe("HostHooksPanel", () => {
  it("offers only a status retry after a failed lookup", async () => {
    let failed = true;
    const invoke = async () => {
      if (failed) throw new Error("RemoteCommandError");
      return status("a", true);
    };
    render(<HostHooksPanel hostId="a" invoke={invoke as never} />);
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByText("状态未知")).toBeTruthy();
    expect(screen.queryByText("未安装")).toBeNull();
    expect(screen.getAllByRole("button")).toHaveLength(1);
    failed = false;
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByRole("button", { name: "卸载钩子" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("ignores a late answer for the host it showed before", async () => {
    const pending = new Map<string, (value: HostHookStatus) => void>();
    const invoke = (<T,>(_channel: string, hostId?: unknown) => new Promise<T>((resolve) => {
      pending.set(hostId as string, resolve as (value: HostHookStatus) => void);
    })) as never;
    const { rerender } = render(<HostHooksPanel hostId="a" invoke={invoke} />);
    rerender(<HostHooksPanel hostId="b" invoke={invoke} />);
    await act(async () => pending.get("b")!(status("b", false)));
    await act(async () => pending.get("a")!(status("a", true)));
    expect(screen.getByText("未安装")).toBeTruthy();
  });

  it("explains an unsupported tmux version", async () => {
    const invoke = (async () => ({ ...status("a", false), tmuxSupported: false, tmuxVersion: "tmux 2.7" })) as never;
    render(<HostHooksPanel hostId="a" invoke={invoke} />);
    expect(await screen.findByText(/tmux 3.0 或更新版本，这台主机是 tmux 2.7/)).toBeTruthy();
  });

  it("renders English labels and guidance when language is en", async () => {
    const invoke = (async () => ({ ...status("a", false), tmuxSupported: false, tmuxVersion: "tmux 2.7" })) as never;
    const { container } = render(<HostHooksPanel hostId="a" language="en" invoke={invoke} />);
    expect(await screen.findByText(/Hooks require tmux 3.0 or newer/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Install hooks" })).toBeTruthy();
    expect(container.textContent).not.toMatch(/[\u4e00-\u9fff]/u);
  });
});
