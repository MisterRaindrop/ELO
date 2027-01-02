// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { lazyPage, PageBoundary, PageSkeleton } from "./PageBoundary";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("retains the frame and retries a failed lazy import without reloading the window", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  let reject!: (reason: Error) => void;
  const ready = { default: ({ title }: { title: string }) => <div>{title}</div> };
  const load = vi
    .fn<() => Promise<typeof ready>>()
    .mockImplementationOnce(
      () =>
        new Promise((_, fail) => {
          reject = fail;
        }),
    )
    .mockResolvedValue(ready);
  const Tab = lazyPage(load);
  render(
    <PageBoundary
      language="en"
      label="Editor"
      frame={(content) => (
        <section>
          <button>Close</button>
          {content}
        </section>
      )}
    >
      <Tab title="loaded" />
    </PageBoundary>,
  );
  expect(screen.getByRole("button", { name: "Close" })).toBeTruthy();
  expect(screen.getByRole("status", { name: "Loading Editor" })).toBeTruthy();
  await act(async () => reject(new Error("Offline")));
  expect(screen.getByRole("alert").textContent).toContain("Offline");
  expect(screen.getByRole("button", { name: "Close" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText("loaded")).toBeTruthy();
  expect(load).toHaveBeenCalledTimes(2);
});

it("shares one import across pointer intent, keyboard focus and mounting", async () => {
  const load = vi.fn(async () => ({ default: () => <div>opened</div> }));
  const Page = lazyPage(load);
  Page.preload();
  Page.preload();
  render(
    <PageBoundary label="Board" language="en">
      <Page />
    </PageBoundary>,
  );
  expect(await screen.findByText("opened")).toBeTruthy();
  expect(load).toHaveBeenCalledOnce();
});

it("resets only a failed route and keeps healthy pages mounted when request keys change", () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const onError = vi.fn();
  function Chat({ id }: { id: string }) {
    if (id === "broken") throw new Error("Chat unavailable");
    return <input aria-label="Message" />;
  }
  const route = (id: string) => (
    <PageBoundary language="en" label="Chat" resetKey={id} onError={onError}>
      <Chat id={id} />
    </PageBoundary>
  );
  const view = render(route("broken"));
  expect(screen.getByRole("alert").textContent).toContain("Chat unavailable");
  view.rerender(route("broken"));
  expect(onError).toHaveBeenCalledOnce();
  view.rerender(route("healthy"));
  const input = screen.getByRole("textbox");
  view.rerender(route("another"));
  expect(screen.getByRole("textbox")).toBe(input);
});

it.each([
  ["en", "Editor", "Loading Editor", "30s elapsed. Close and reopen to retry.", "31s"],
  ["zh-CN", "编辑器", "正在加载编辑器", "已用 30 秒。关闭后重新打开即可重试。", "31 秒"],
] as const)(
  "keeps the accessible status quiet until the busy, slow and stalled thresholds (%s)",
  (language, label, loading, hint, next) => {
    vi.useFakeTimers();
    const page = render(<PageSkeleton language={language} label={label} />);
    const status = screen.getByRole("status", { name: loading });
    const advance = (ms: number) =>
      act(() => {
        vi.advanceTimersByTime(ms);
      });
    expect(status.childElementCount).toBe(0);
    advance(199);
    expect(status.childElementCount).toBe(0);
    advance(1);
    expect(status.querySelectorAll(".page-load__lines span")).toHaveLength(5);
    advance(4799);
    expect(status.textContent).toBe("");
    advance(1);
    expect(status.textContent).toBe(loading);
    advance(24999);
    expect(status.textContent).toBe(loading);
    advance(1);
    expect(status.textContent).toContain(hint);
    advance(1000);
    expect(status.textContent).toContain(next);
    page.unmount();
    expect(vi.getTimerCount()).toBe(0);
  },
);

it.each([100, 210])("lets the ready page replace the fallback immediately at %ims", (ms) => {
  vi.useFakeTimers();
  const page = render(<PageSkeleton language="en" label="Chat" />);
  act(() => {
    vi.advanceTimersByTime(ms);
  });
  page.rerender(<div>Ready</div>);
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.getByText("Ready")).toBeTruthy();
  expect(vi.getTimerCount()).toBe(0);
});

it("mounts a prepared handoff synchronously and reuses its page instance", async () => {
  const Page = lazyPage(async () => ({ default: () => <input aria-label="Draft" /> }));
  await Page.prepare();
  const pane = () => (
    <PageBoundary label="Chat" language="en">
      <Page />
    </PageBoundary>
  );
  const page = render(pane());
  expect(screen.queryByRole("status")).toBeNull();
  const draft = screen.getByRole("textbox");
  await Page.prepare();
  page.rerender(pane());
  expect(screen.getByRole("textbox")).toBe(draft);
});

it("preserves the draft when a previously lazy pane is prepared for another handoff", async () => {
  const Page = lazyPage(async () => ({ default: () => <input aria-label="Draft" /> }));
  const pane = () => (
    <PageBoundary language="en" label="Chat">
      <Page />
    </PageBoundary>
  );
  const page = render(pane());
  const draft = await screen.findByRole("textbox");
  fireEvent.change(draft, { target: { value: "keep" } });
  await Page.prepare();
  page.rerender(pane());
  expect(screen.getByDisplayValue("keep")).toBe(draft);
});
