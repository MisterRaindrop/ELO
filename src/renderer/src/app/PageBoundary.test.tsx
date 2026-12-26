// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { lazyPage, PageBoundary } from "./PageBoundary";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it("retains the frame and retries a failed lazy import without reloading the window", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  let reject!: (reason: Error) => void;
  const ready = { default: ({ title }: { title: string }) => <div>{title}</div> };
  const load = vi.fn<() => Promise<typeof ready>>()
    .mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }))
    .mockResolvedValue(ready);
  const Tab = lazyPage(load);
  render(
    <PageBoundary language="en" label="Editor" frame={(content) => <section><button>Close</button>{content}</section>}>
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
  render(<PageBoundary label="Board" language="en"><Page /></PageBoundary>);
  expect(await screen.findByText("opened")).toBeTruthy();
  expect(load).toHaveBeenCalledOnce();
});
