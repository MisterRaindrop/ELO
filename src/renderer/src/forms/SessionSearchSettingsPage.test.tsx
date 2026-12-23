// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sessionSearchChannels, type SessionSearchSource } from "../../../shared/session-search";
import { defaultDisplaySettings } from "../display-settings";
import { SettingsWindow } from "./SettingsWindow";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const source = (key: string, extra: Partial<SessionSearchSource> = {}): SessionSearchSource => ({
  key, label: key === "local" ? "" : key.slice(5), local: key === "local", enabled: false, reachable: true, indexing: false, ...extra,
});

function open(initial: SessionSearchSource[], onOpenSessionSearch = vi.fn()) {
  let sources = initial;
  const invoke = vi.fn(async (channel: string, payload?: unknown): Promise<unknown> => {
    const input = (payload ?? {}) as Record<string, unknown>;
    if (channel === sessionSearchChannels.setEnabled) {
      sources = sources.map((entry) => input.all === true ? (entry.reachable ? { ...entry, enabled: true } : entry) : entry.key === input.source ? { ...entry, enabled: input.enabled as boolean } : entry);
    }
    if (channel === sessionSearchChannels.clear) {
      if (input.source === "host:broken") throw new Error("Error invoking remote method 'session-search:clear': Error: 没能删除搜索数据：超时了");
      sources = sources.map((entry) => entry.key === input.source ? { ...entry, enabled: false, status: { built: false } } : entry);
    }
    return sources;
  });
  render(<SettingsWindow language="zh-CN" value={defaultDisplaySettings} onChange={vi.fn()} onLanguageChange={vi.fn()} onClose={vi.fn()}
    initialPage="search" invoke={invoke as never} onOpenSessionSearch={onOpenSessionSearch} />);
  return { invoke };
}

describe("设置 › 对话搜索", () => {
  it("asks each computer how its index is, shows one switch per computer, and turns one on", async () => {
    const { invoke } = open([
      source("local", { enabled: true, status: { built: true, mode: "trigram", sessions: 120, messages: 3400, due: 0 } }),
      source("host:zeta"), source("host:alpha", { enabled: true, indexing: true, status: { built: true, mode: "like", sessions: 2, messages: 5, due: 7 } }),
      source("host:offline", { reachable: false, problem: { code: "offline", at: 0 } }),
    ]);
    expect(screen.getByRole("heading", { level: 1, name: "会话搜索" })).toBeInTheDocument();
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(sessionSearchChannels.sources, { refresh: true }));
    expect(screen.getByText(/每台电脑各自保存一份可搜索的 Agent 对话索引/u)).toBeInTheDocument();
    const switches = await screen.findAllByRole("switch");
    // This Mac, then hosts: on first, then what can be turned on, then what cannot be reached.
    expect(switches.map((element) => element.getAttribute("aria-label"))).toEqual(["在 这台 Mac 上搜索对话", "在 alpha 上搜索对话", "在 zeta 上搜索对话", "在 offline 上搜索对话"]);
    expect(switches.map((element) => (element as HTMLInputElement).checked)).toEqual([true, true, false, false]);
    expect(switches[3]).toBeDisabled();
    expect(screen.getByText("120 个会话 · 3,400 条消息可搜索")).toBeInTheDocument();
    expect(screen.getByText(/2 个会话 · 5 条消息可搜索，还有 7 个会话在建立索引（这台电脑的 SQLite 较旧，搜索会慢一些） · 正在检查…/u)).toBeInTheDocument();
    expect(screen.getByText("已关闭 · 连不上")).toBeInTheDocument();
    fireEvent.click(switches[2]!);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(sessionSearchChannels.setEnabled, { source: "host:zeta", enabled: true }));
    await waitFor(() => expect((screen.getAllByRole("switch")[2] as HTMLInputElement).checked).toBe(true));
  });

  it("shows the computers under React's StrictMode, which unmounts and remounts once in development", async () => {
    const invoke = vi.fn(async () => [source("local", { enabled: true, status: { built: true, mode: "trigram", sessions: 3, messages: 9, due: 0 } })]);
    render(<StrictMode><SettingsWindow language="zh-CN" value={defaultDisplaySettings} onChange={vi.fn()} onLanguageChange={vi.fn()} onClose={vi.fn()}
      initialPage="search" invoke={invoke as never} /></StrictMode>);
    expect(await screen.findByText("3 个会话 · 9 条消息可搜索")).toBeInTheDocument();
    expect(screen.getAllByRole("switch")).toHaveLength(1);
  });

  it("turns search on for every computer it can reach at once", async () => {
    const { invoke } = open([source("local"), source("host:a"), source("host:down", { reachable: false })]);
    fireEvent.click(await screen.findByRole("button", { name: "在所有电脑上开启" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(sessionSearchChannels.setEnabled, { all: true }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "在所有电脑上开启" })).toBeNull());
    expect(screen.getAllByRole("switch").map((element) => (element as HTMLInputElement).checked)).toEqual([true, true, false]);
  });

  it("clears a computer's search data after asking, turning search off first when it is on, and says when it could not", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const { invoke } = open([source("local", { enabled: true }), source("host:old"), source("host:broken")]);
    fireEvent.click(await screen.findByText("高级"));
    const advanced = screen.getByText("清除搜索数据").closest("details")!;
    fireEvent.click(within(advanced).getByRole("button", { name: "关闭并清除" }));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("这会先关闭搜索"));
    expect(invoke).not.toHaveBeenCalledWith(sessionSearchChannels.clear, expect.anything());
    confirm.mockReturnValue(true);
    fireEvent.click(within(advanced).getByRole("button", { name: "关闭并清除" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(sessionSearchChannels.clear, { source: "local" }));
    expect(await screen.findByText("已关闭 这台 Mac 上的搜索并清除了搜索数据。")).toBeInTheDocument();
    // Off now, so every computer's row offers to clear only.
    expect(within(advanced).getAllByText("删除这台电脑上的可搜索副本。你的 Agent 会话不受影响。")).toHaveLength(3);
    const broken = within(advanced).getByText("broken").closest(".settings-row") as HTMLElement;
    fireEvent.click(within(broken).getByRole("button", { name: "清除" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/^没能删除搜索数据：超时了$/u);
  });

  it("does not let a status read that started before a change show the state from before it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let stale: ((value: SessionSearchSource[]) => void) | undefined;
      let enabled = false;
      const invoke = vi.fn(async (channel: string, payload?: unknown): Promise<unknown> => {
        if (channel === sessionSearchChannels.setEnabled) enabled = (payload as { enabled: boolean }).enabled;
        const now = [source("local", { enabled })];
        // The first poll answers late, with what was there before the switch.
        if (channel === sessionSearchChannels.sources && !(payload as { refresh?: boolean }).refresh && !stale) return new Promise((done) => { stale = done; });
        return now;
      });
      render(<SettingsWindow language="zh-CN" value={defaultDisplaySettings} onChange={vi.fn()} onLanguageChange={vi.fn()} onClose={vi.fn()} initialPage="search" invoke={invoke as never} />);
      const toggle = await screen.findByRole("switch");
      await vi.advanceTimersByTimeAsync(10_000);
      await waitFor(() => expect(stale).toBeDefined());
      fireEvent.click(toggle);
      await waitFor(() => expect((screen.getByRole("switch") as HTMLInputElement).checked).toBe(true));
      await act(async () => {
        stale!([source("local", { enabled: false })]);
        await Promise.resolve();
      });
      expect((screen.getByRole("switch") as HTMLInputElement).checked).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens the search page from 设置", async () => {
    const onOpen = vi.fn();
    open([source("local")], onOpen);
    fireEvent.click(await screen.findByRole("button", { name: "打开" }));
    expect(onOpen).toHaveBeenCalled();
  });
});
