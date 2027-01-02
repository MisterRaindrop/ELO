// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cachedDiagram, renderDiagram } from "./mermaid-renderer";

const mermaid = vi.hoisted(() => ({ initialize: vi.fn(), render: vi.fn() }));
vi.mock("mermaid", () => ({ default: mermaid }));
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });
const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 50"/>';

it("serializes initialization and rendering, deduplicating only within one theme", async () => {
  const calls: string[] = [];
  mermaid.initialize.mockImplementation(({ theme }) => calls.push(theme));
  let complete!: () => void;
  mermaid.render.mockImplementationOnce(() => new Promise(resolve => { complete = () => { calls.push("rendered"); resolve({ svg }); }; }))
    .mockResolvedValueOnce({ svg: svg.replace("40", "80") });
  const dark = renderDiagram("graph TD", "dark");
  const same = renderDiagram("graph TD", "dark");
  const light = renderDiagram("graph TD", "light");
  await vi.waitFor(() => expect(mermaid.render).toHaveBeenCalledOnce());
  expect(calls).toEqual(["dark"]);
  complete();
  expect(await same).toBe(await dark);
  expect((await light).width).toBe(80);
  expect(calls).toEqual(["dark", "rendered", "default"]);
  expect(cachedDiagram("graph TD")?.width).toBe(40);
  expect(cachedDiagram("graph TD", "light")?.width).toBe(80);
  expect(mermaid.render).toHaveBeenCalledTimes(2);
});

it("bounds diagram length and keeps a timed-out render serialized until Mermaid releases it", async () => {
  await expect(renderDiagram("x".repeat(50_001))).rejects.toThrow(/length/);
  vi.useFakeTimers();
  let complete!: () => void;
  mermaid.render.mockImplementationOnce(() => new Promise(resolve => { complete = () => resolve({ svg }); })).mockResolvedValueOnce({ svg });
  const timed = expect(renderDiagram("stalled")).rejects.toThrow(/timed out/);
  await vi.waitFor(() => expect(mermaid.render).toHaveBeenCalledOnce());
  await vi.advanceTimersByTimeAsync(15_000);
  await timed;
  const next = renderDiagram("next", "light");
  await vi.advanceTimersByTimeAsync(100);
  expect(mermaid.initialize).toHaveBeenCalledOnce();
  complete();
  expect((await next).width).toBe(40);
});

it("retries only invalid sequence messages and caches by unmodified source", async () => {
  const valid = "sequenceDiagram\nA->>B: first;B->>A: second";
  mermaid.render.mockResolvedValueOnce({ svg });
  await renderDiagram(valid);
  expect(mermaid.render).toHaveBeenCalledExactlyOnceWith(expect.any(String), valid);
  const source = "sequenceDiagram\nA->>B: completed; verify #59; label";
  mermaid.render.mockRejectedValueOnce(new Error("Parse error on line 2")).mockResolvedValueOnce({ svg });
  const diagram = await renderDiagram(source);
  expect(mermaid.render).toHaveBeenLastCalledWith(expect.any(String), "sequenceDiagram\nA->>B: completed#59; verify #59; label");
  expect(cachedDiagram(source)).toBe(diagram);
  expect(await renderDiagram(source)).toBe(diagram);
  expect(mermaid.render).toHaveBeenCalledTimes(3);
});
