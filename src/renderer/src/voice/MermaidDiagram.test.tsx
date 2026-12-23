// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mermaid = vi.hoisted(() => ({ initialize: vi.fn(), render: vi.fn() }));
vi.mock("mermaid", () => ({ default: mermaid }));

import { MermaidDiagram } from "./MermaidDiagram";
import { CJK, productText } from "../testing/product-text";

beforeEach(() => {
  mermaid.render.mockReset();
  mermaid.render.mockResolvedValue({ svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 800"><text>架构</text></svg>' });
});
afterEach(cleanup);

describe("Mermaid diagrams in voice replies", () => {
  it("shows the image and opens a zoomable large view", async () => {
    render(<MermaidDiagram source={"flowchart TB\nA --> B"} />);
    const preview = await screen.findByRole("img", { name: "Mermaid 架构图" });
    expect(preview.getAttribute("src")).toMatch(/^data:image\/svg\+xml/u);
    expect(mermaid.initialize).toHaveBeenCalledWith(expect.objectContaining({ htmlLabels: false }));
    expect(mermaid.render).toHaveBeenCalledWith(expect.stringMatching(/^moshi-mermaid-/u), "flowchart TB\nA --> B");
    fireEvent.click(screen.getByRole("button", { name: "放大架构图" }));
    const dialog = screen.getByRole("dialog", { name: "架构图大图" });
    const image = within(dialog).getByRole("img", { name: "Mermaid 架构图大图" });
    const width = image.getAttribute("style");
    fireEvent.click(within(dialog).getByRole("button", { name: "放大架构图" }));
    expect(image.getAttribute("style")).not.toBe(width);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "架构图大图" })).toBeNull();
  });

  it("keeps the source readable if Mermaid cannot render it", async () => {
    mermaid.render.mockRejectedValueOnce(new Error("invalid diagram"));
    render(<MermaidDiagram source="not-a-diagram" />);
    await screen.findByRole("alert");
    expect(screen.getByText("not-a-diagram")).toBeTruthy();
  });

  it("shows source instead of a broken image when SVG markup is invalid", async () => {
    mermaid.render.mockResolvedValueOnce({ svg: '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><br></foreignObject></svg>' });
    render(<MermaidDiagram source={"flowchart TB\nA --> C"} />);
    await screen.findByRole("alert");
    expect(screen.queryByRole("img", { name: "Mermaid 架构图" })).toBeNull();
    expect(document.querySelector(".local-voice-diagram__source code")?.textContent).toContain("flowchart TB");
  });

  it("reuses a finished diagram after remounting instead of flashing a loading state", async () => {
    const source = "flowchart LR\nStart --> End";
    const mounted = render(<MermaidDiagram source={source} />);
    await screen.findByRole("img", { name: "Mermaid 架构图" });
    expect(mermaid.render).toHaveBeenCalledTimes(1);
    mounted.unmount();
    render(<MermaidDiagram source={source} />);
    expect(screen.getByRole("img", { name: "Mermaid 架构图" })).toBeTruthy();
    expect(screen.queryByText("正在绘制架构图…")).toBeNull();
    expect(mermaid.render).toHaveBeenCalledTimes(1);
  });

  it("waits for streaming source changes to settle before drawing", async () => {
    const mounted = render(<MermaidDiagram source={"flowchart LR\nFirst -->"} />);
    mounted.rerender(<MermaidDiagram source={"flowchart LR\nFirst --> Final"} />);
    await screen.findByRole("img", { name: "Mermaid 架构图" });
    expect(mermaid.render).toHaveBeenCalledTimes(1);
    expect(mermaid.render).toHaveBeenCalledWith(expect.any(String), "flowchart LR\nFirst --> Final");
  });

  it("renders controls, overlay, and errors in English when language is en", async () => {
    const view = render(<MermaidDiagram source={"flowchart LR\nOne --> Two"} language="en" />);
    await screen.findByRole("img", { name: "Mermaid diagram" });
    expect(productText(view.container)).not.toMatch(CJK);
    fireEvent.click(screen.getByRole("button", { name: "Expand diagram" }));
    const dialog = screen.getByRole("dialog", { name: "Expanded diagram" });
    expect(productText(dialog)).not.toMatch(CJK);
    fireEvent.click(within(dialog).getByRole("button", { name: "Close diagram" }));
    expect(screen.queryByRole("dialog", { name: "Expanded diagram" })).toBeNull();
  });
});
