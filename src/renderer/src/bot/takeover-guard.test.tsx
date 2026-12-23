// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExecutionRecord } from "../../../shared/execution-contracts";
import { isUserInput, TakeoverBanner, useTakeoverGuard, type TakeoverGuard } from "./takeover-guard";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function Harness({ onGuard }: { onGuard(guard: TakeoverGuard): void }): React.JSX.Element {
  const guard = useTakeoverGuard();
  onGuard(guard);
  const execution = guard.takeover("s1");
  return execution ? (
    <TakeoverBanner execution={guard.warning("s1") ?? execution} warning={Boolean(guard.warning("s1"))} error={guard.error("s1")} onPause={() => guard.pause("s1")} onContinue={() => guard.continueTyping("s1")} />
  ) : <span>free</span>;
}

function setup(list: ExecutionRecord[], pause: () => Promise<unknown> = async () => undefined) {
  let changed: () => void = () => undefined;
  let current = list;
  const invoke = vi.fn(async (channel: string) => (channel === "execution:list" ? current : pause()));
  vi.stubGlobal("moshi", { invoke, onBotChanged: (listener: () => void) => { changed = listener; return () => undefined; } });
  let guard!: TakeoverGuard;
  render(<Harness onGuard={(value) => { guard = value; }} />);
  return {
    invoke,
    guard: () => guard,
    update: async (next: ExecutionRecord[]) => {
      current = next;
      await act(async () => changed());
    },
  };
}

const exec = (id: string, state: ExecutionRecord["state"]) => ({ id, sessionId: "s1", state, goal: `goal ${id}` } as ExecutionRecord);

describe("takeover guard", () => {
  it("does not re-render its host when a Bot change leaves the active executions as they were", async () => {
    let renders = 0;
    let changed: () => void = () => undefined;
    let current = [exec("e1", "running"), exec("finished", "done")];
    vi.stubGlobal("moshi", {
      invoke: vi.fn(async () => current.map((item) => ({ ...item }))),
      onBotChanged: (listener: () => void) => { changed = listener; return () => undefined; },
    });
    render(<Harness onGuard={() => { renders += 1; }} />);
    expect(await screen.findByText("Bot 接管中")).toBeTruthy();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    const settled = renders;
    for (let event = 0; event < 5; event += 1) await act(async () => changed());
    expect(renders - settled).toBe(0);
    current = [exec("e1", "verifying")];
    await act(async () => changed());
    expect(renders - settled).toBeGreaterThan(0);
  });

  it("holds typing while a Bot drives the session until the user chooses", async () => {
    const t = setup([exec("e1", "running")]);
    expect(await screen.findByText("Bot 接管中")).toBeTruthy();
    expect(t.guard().allowInput("s2", "a")).toBe(true);
    act(() => {
      expect(t.guard().allowInput("s1", "a")).toBe(false);
    });
    expect(screen.getByRole("alert").textContent).toContain("Bot 正在运行中");
    // Focus stays in the terminal; an Enter there must not press the pause button.
    expect(document.activeElement?.textContent).not.toBe("暂停 Bot");
    fireEvent.click(screen.getByRole("button", { name: "继续输入" }));
    expect(t.guard().allowInput("s1", "a")).toBe(true);

    await t.update([exec("e2", "running")]);
    act(() => {
      expect(t.guard().allowInput("s1", "b")).toBe(false);
    });
    fireEvent.click(screen.getByRole("button", { name: "暂停 Bot" }));
    expect(t.invoke).toHaveBeenCalledWith("execution:pause", "e2");
  });

  it("uses the driving execution even when a newer task for the session is queued", async () => {
    const t = setup([exec("queued", "queued"), exec("driving", "running")]);
    await screen.findByText("Bot 接管中");
    act(() => {
      expect(t.guard().allowInput("s1", "x")).toBe(false);
    });
    expect(t.guard().takeover("s1")?.id).toBe("driving");
  });

  it("lets typing through during verification, which runs in a separate shell", async () => {
    const t = setup([exec("e1", "verifying")]);
    await screen.findByText("Bot 接管中");
    expect(t.guard().allowInput("s1", "x")).toBe(true);
  });

  it("never holds mouse reports, focus events, or terminal replies", async () => {
    expect(isUserInput("\u001b[<0;10;5M\u001b[<0;10;5m")).toBe(false);
    expect(isUserInput("\u001b[I")).toBe(false);
    expect(isUserInput("\u001b[O")).toBe(false);
    expect(isUserInput("\u001b[?1;2c")).toBe(false);
    expect(isUserInput("\u001b[12;40R")).toBe(false);
    expect(isUserInput("\u001b[?12;40R")).toBe(false);
    expect(isUserInput("\u001b[0n")).toBe(false);
    expect(isUserInput("\u001b")).toBe(true);
    expect(isUserInput("\u001b[200~pasted\u001b[201~")).toBe(true);
    expect(isUserInput("\u001b]11;rgb:0000/0000/0000\u0007")).toBe(false);
    expect(isUserInput("ls\r")).toBe(true);
    expect(isUserInput("\u001b[A")).toBe(true);
    const t = setup([exec("e1", "running")]);
    await screen.findByText("Bot 接管中");
    expect(t.guard().allowInput("s1", "\u001b[<64;10;5M")).toBe(true);
  });

  it("keeps the warning and shows why when pausing fails", async () => {
    const t = setup([exec("e1", "running")], async () => {
      throw new Error("Error invoking remote method 'execution:pause': Error: 只有推进中的任务可以暂停");
    });
    await screen.findByText("Bot 接管中");
    act(() => {
      t.guard().allowInput("s1", "x");
    });
    fireEvent.click(screen.getByRole("button", { name: "暂停 Bot" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("暂停失败：只有推进中的任务可以暂停"));
  });

  it("asks before Moshi features write into a driven terminal", async () => {
    const t = setup([exec("e1", "running")]);
    await screen.findByText("Bot 接管中");
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    expect(t.guard().confirmWrite("s1")).toBe(false);
    expect(confirm).toHaveBeenCalledOnce();
    expect(t.guard().confirmWrite("s2")).toBe(true);
  });

  it("forgets a warning once the Bot stops driving, so it does not come back later", async () => {
    const t = setup([exec("e1", "running")]);
    await screen.findByText("Bot 接管中");
    act(() => {
      t.guard().allowInput("s1", "x");
    });
    expect(screen.getByRole("alert")).toBeTruthy();
    await t.update([exec("e1", "waiting_approval")]);
    await t.update([exec("e1", "running")]);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
